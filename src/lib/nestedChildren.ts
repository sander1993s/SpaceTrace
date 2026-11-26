import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { BrowseResult, Metric, NodeInfo } from '../contracts';
import { native } from '../components/Modal';
import { isFolder, sizeOf } from './city';

/** Folders holding at least this share of the open folder show their own contents on their roof. */
const NEST_SHARE = 0.01;
const FOLDERS_PER_LEVEL = 24;
/** Largest children loaded per folder, one and two levels below the open folder. */
const CHILD_LIMIT = [60, 30];
const CONCURRENCY = 4;
const LIVE_REFRESH_MS = 4000;
const CACHE_LIMIT = 600;
const EMPTY: ReadonlyMap<number, NodeInfo[]> = new Map();

function largestFolders(nodes: NodeInfo[], metric: Metric, total: number) {
  return nodes
    .filter(node => isFolder(node) && sizeOf(node, metric) / total >= NEST_SHARE)
    .sort((a, b) => sizeOf(b, metric) - sizeOf(a, metric))
    .slice(0, FOLDERS_PER_LEVEL);
}

async function loadChildren(scanId: string, ids: number[], limit: number, metric: Metric) {
  const loaded = new Map<number, NodeInfo[]>();
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const nodeId = ids[next++];
      try {
        const page = await invoke<BrowseResult>('browse', { scanId, nodeId, search: '', offset: 0, limit, metric });
        loaded.set(nodeId, page.children);
      } catch {
        // Not discovered yet or unreadable: the folder stays a solid block.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));
  return loaded;
}

/**
 * Loads the largest children of the open folder's big subfolders, and of their big subfolders in turn,
 * so the 3D map can stack each folder's contents on top of it. Results are cached per scan, so drilling
 * into a folder shows its contents immediately. While a scan runs, the contents refresh periodically.
 */
export function useNestedChildren(scanId: string, folderId: number | null, nodes: NodeInfo[], metric: Metric, running: boolean): ReadonlyMap<number, NodeInfo[]> {
  const [published, setPublished] = useState<{ scanId: string; children: ReadonlyMap<number, NodeInfo[]> }>({ scanId, children: EMPTY });
  const cache = useRef<{ scanId: string; children: Map<number, NodeInfo[]> }>({ scanId, children: new Map() });
  const latestNodes = useRef(nodes);
  latestNodes.current = nodes;
  const total = nodes.reduce((sum, node) => sum + sizeOf(node, metric), 0);
  const signature = total ? largestFolders(nodes, metric, total).map(node => node.id).join(',') : '';

  useEffect(() => {
    if (!native || folderId === null) return;
    if (cache.current.scanId !== scanId) cache.current = { scanId, children: new Map() };
    const store = cache.current.children;
    let cancelled = false, busy = false;
    const remember = (loaded: Map<number, NodeInfo[]>) => {
      loaded.forEach((children, id) => { store.delete(id); store.set(id, children); });
      for (const id of store.keys()) { if (store.size <= CACHE_LIMIT) break; store.delete(id); }
    };
    const publish = () => { if (!cancelled) setPublished({ scanId, children: new Map(store) }); };
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const current = latestNodes.current;
        const sum = current.reduce((value, node) => value + sizeOf(node, metric), 0);
        if (!sum) return;
        const first = largestFolders(current, metric, sum);
        const level1 = await loadChildren(scanId, first.map(node => node.id), CHILD_LIMIT[0], metric);
        if (cancelled) return;
        remember(level1);
        publish();
        const second = largestFolders(first.flatMap(node => store.get(node.id) ?? []), metric, sum);
        const level2 = await loadChildren(scanId, second.map(node => node.id), CHILD_LIMIT[1], metric);
        if (cancelled) return;
        remember(level2);
        publish();
      } finally {
        busy = false;
      }
    };
    publish();
    void load();
    const timer = running ? window.setInterval(() => void load(), LIVE_REFRESH_MS) : undefined;
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [scanId, folderId, metric, signature, running]);

  return published.scanId === scanId ? published.children : EMPTY;
}
