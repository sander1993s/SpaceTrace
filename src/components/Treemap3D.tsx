import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { File, Folder, Map as MapIcon, Minus, MousePointerClick, Plus, RotateCcw } from 'lucide-react';
import type { Metric, NodeInfo } from '../contracts';
import { buildCity, isFolder, sizeOf, type CityBlock } from '../lib/city';
import { useNestedChildren } from '../lib/nestedChildren';
import { lastChange } from '../lib/recency';
import { StorageScene, type ScenePalette } from '../lib/storageScene';
import { formatBytes } from '../lib/treemap';

interface Props {
  scanId: string;
  /** The open folder, or null while it loads. */
  folder: NodeInfo | null;
  nodes: NodeInfo[];
  metric: Metric;
  hovered: number | null;
  onHover: (id: number | null) => void;
  onOpen: (node: NodeInfo) => void;
  running: boolean;
  /** WebGL could not start; the caller should fall back to the flat map. */
  onUnavailable: () => void;
}

function readPalette(): ScenePalette {
  const light = document.documentElement.dataset.theme === 'light';
  const text = getComputedStyle(document.documentElement).getPropertyValue('--text').trim();
  return { plateTop: light ? '#dfe5e7' : '#1d2835', plateSide: light ? '#cbd3d7' : '#141d27', outline: text || (light ? '#183043' : '#f3f3ee') };
}

const percent = (share: number) => share > 0 && share < 0.001 ? '<0.1%' : `${(share * 100).toFixed(1)}%`;

export default function Treemap3D({ scanId, folder, nodes, metric, hovered, onHover, onOpen, running, onUnavailable }: Props) {
  const area = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  const scene = useRef<StorageScene | null>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const handlers = useRef({ onHover, onOpen, onUnavailable });
  handlers.current = { onHover, onOpen, onUnavailable };
  const [tip, setTip] = useState<CityBlock | null>(null);
  const [scrollHint, setScrollHint] = useState(false);
  const folderId = folder?.id ?? null;
  const childrenOf = useNestedChildren(scanId, folderId, nodes, metric, running);
  const city = useMemo(() => buildCity(nodes, childrenOf, metric), [nodes, childrenOf, metric]);
  const byId = useMemo(() => new Map(city.blocks.map(block => [block.id, block])), [city]);

  useEffect(() => {
    if (!stage.current || !area.current) return;
    let instance: StorageScene;
    try {
      instance = new StorageScene(stage.current, area.current, {
        hover: block => { setTip(block); handlers.current.onHover(block ? block.id : null); },
        pick: block => handlers.current.onOpen(block.node),
        scrollHint: () => setScrollHint(true),
      });
    } catch {
      handlers.current.onUnavailable();
      return;
    }
    scene.current = instance;
    instance.setPalette(readPalette());
    const resize = new ResizeObserver(([entry]) => instance.resize(entry.contentRect.width, entry.contentRect.height));
    resize.observe(stage.current);
    const theme = new MutationObserver(() => instance.setPalette(readPalette()));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => { resize.disconnect(); theme.disconnect(); instance.dispose(); scene.current = null; };
  }, []);

  useEffect(() => { if (folderId !== null) scene.current?.setBlocks(city.blocks, folderId, city.height); }, [city, folderId]);
  useEffect(() => { scene.current?.setHighlight(hovered); }, [hovered]);
  useEffect(() => {
    if (!scrollHint) return;
    const timer = setTimeout(() => setScrollHint(false), 2200);
    return () => clearTimeout(timer);
  }, [scrollHint]);

  const placeTooltip = () => {
    const box = area.current, el = tooltip.current, at = pointer.current;
    if (!box || !el || !at) return;
    const bounds = box.getBoundingClientRect();
    let x = at.x - bounds.left + 16, y = at.y - bounds.top + 18;
    if (x + el.offsetWidth > bounds.width - 8) x = at.x - bounds.left - el.offsetWidth - 14;
    if (y + el.offsetHeight > bounds.height - 8) y = at.y - bounds.top - el.offsetHeight - 14;
    el.style.transform = `translate3d(${Math.round(Math.max(8, x))}px, ${Math.round(Math.max(8, y))}px, 0)`;
  };
  useLayoutEffect(placeTooltip, [tip]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const view = scene.current;
    if (!view || event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return;
    const step = event.shiftKey ? 0.4 : 0.15;
    switch (event.key) {
      case 'ArrowLeft': view.orbit(-step, 0); break;
      case 'ArrowRight': view.orbit(step, 0); break;
      case 'ArrowUp': view.orbit(0, -step * 0.6); break;
      case 'ArrowDown': view.orbit(0, step * 0.6); break;
      case '+': case '=': view.zoom(0.8); break;
      case '-': case '_': view.zoom(1.25); break;
      case '0': case 'Home': view.resetView(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  // Keep the tooltip's numbers current while a running scan refreshes the blocks.
  const shown = tip ? byId.get(tip.id) ?? tip : null;
  const parent = shown?.parentId != null ? byId.get(shown.parentId) : undefined;
  const folderBytes = folder ? sizeOf(folder, metric) : 0;
  const empty = folderId !== null && !city.blocks.length;
  return <div
    className="treemap-3d"
    ref={area}
    tabIndex={0}
    role="application"
    aria-roledescription="3D storage map"
    aria-label="3D storage map. Drag to orbit, right-drag to pan, click a block to open it. Arrow keys orbit, plus and minus zoom, and 0 resets the view. The list below holds the same items."
    onKeyDown={onKeyDown}
    onPointerMove={event => { pointer.current = { x: event.clientX, y: event.clientY }; if (tip) placeTooltip(); }}
  >
    <div className="city-stage" ref={stage} />
    <div className="city-controls">
      <button className="city-control" onClick={() => scene.current?.zoom(0.8)} title="Zoom in" aria-label="Zoom in"><Plus size={15} /></button>
      <button className="city-control" onClick={() => scene.current?.zoom(1.25)} title="Zoom out" aria-label="Zoom out"><Minus size={15} /></button>
      <button className="city-control" onClick={() => scene.current?.resetView()} title="Reset view" aria-label="Reset view"><RotateCcw size={14} /></button>
    </div>
    <div className={`city-hint ${scrollHint ? 'is-emphasized' : ''}`} aria-hidden="true">
      {scrollHint ? <><MousePointerClick size={13} />Click the map first to zoom with the scroll wheel</> : 'Drag to orbit · Right-drag to pan · Click a block to open'}
    </div>
    {empty && <div className="map-empty city-empty"><MapIcon size={35} strokeWidth={1.2} /><strong>{running ? 'Mapping your space…' : 'No sized items to display'}</strong><span>{running ? 'Folders appear as the scan discovers them.' : metric === 'allocated' ? 'Allocated size is unavailable or zero for these items.' : 'This folder is empty, inaccessible, or its items are filtered out.'}</span></div>}
    <div ref={tooltip} className={`city-tooltip ${tip ? 'is-visible' : ''}`} aria-hidden="true">
      {shown && <>
        <div className="city-tooltip-name">{isFolder(shown.node) ? <Folder size={15} style={{ color: shown.color }} /> : <File size={15} />}<strong>{shown.node.name}</strong></div>
        <div className="city-tooltip-size"><strong>{formatBytes(metric === 'logical' ? shown.node.logicalBytes : shown.node.allocatedBytes)}</strong>{folderBytes > 0 && folder && <span>{percent(shown.bytes / folderBytes)} of {folder.name}</span>}</div>
        <div className="city-tooltip-meta">
          {isFolder(shown.node) ? `${shown.node.files.toLocaleString()} ${shown.node.files === 1 ? 'file' : 'files'}` : 'File'}
          <span>·</span>Last change {lastChange(shown.node).text}
          {!shown.node.complete && <><span>·</span>{running ? 'still counting' : 'partial'}</>}
        </div>
        {parent && <div className="city-tooltip-path">Inside {parent.node.name}</div>}
        <div className="city-tooltip-action">{isFolder(shown.node) ? 'Click to open this folder' : 'Click for file details'}</div>
      </>}
    </div>
  </div>;
}
