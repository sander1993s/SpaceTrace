import type { Metric, NodeInfo } from '../contracts';
import { byteValue, layoutTreemap, nodeColor } from './treemap';

/** Ground footprint of the 3D storage map, in scene units. */
export const CITY_WIDTH = 100;
export const CITY_DEPTH = 62;
/** Height of an item that fills the whole folder. Heights follow the square root of an item's share. */
export const HEIGHT_SCALE = 30;
/** Deepest level drawn: 0 is the open folder's own items, 2 is two folders further down. */
export const MAX_LEVEL = 2;

/** Contents standing on a folder are drawn at a reduced height scale, so deep folders stay terraces rather than spires. */
const LEVEL_SCALE = [1, 0.55, 0.4];
const GAP = [0.8, 0.45, 0.28];
const MIN_HEIGHT = [0.5, 0.3, 0.22];
const MIN_SIDE = 0.2;
const NEST_MIN_SIDE = 2.4;

export interface CityBlock {
  id: number;
  node: NodeInfo;
  /** 0 for items in the open folder, 1 for their contents, 2 one level further. */
  level: number;
  parentId: number | null;
  /** The level-0 ancestor, whose colour the block's family shares. */
  rootId: number;
  /** Footprint centre and size on the ground. */
  x: number; z: number; w: number; d: number;
  /** Base and height. Children stand on their folder's roof. */
  y: number; h: number;
  color: string;
  /** Fraction of everything shown in the open folder. */
  share: number;
  bytes: number;
}

export interface City { blocks: CityBlock[]; total: number; height: number }

export const isFolder = (node: NodeInfo) => node.kind === 'directory';
export const sizeOf = (node: NodeInfo, metric: Metric) => byteValue(metric === 'logical' ? node.logicalBytes : node.allocatedBytes);
export function blockHeight(share: number, level: number) {
  const index = Math.min(level, LEVEL_SCALE.length - 1);
  return Math.max(MIN_HEIGHT[index], HEIGHT_SCALE * LEVEL_SCALE[index] * Math.sqrt(Math.max(0, share)));
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const hash = (text: string) => { let value = 0; for (let i = 0; i < text.length; i++) value = (value * 31 + text.charCodeAt(i)) >>> 0; return value; };

function toHsl(hex: string): [number, number, number] {
  const value = parseInt(hex.slice(1), 16);
  const r = (value >> 16 & 255) / 255, g = (value >> 8 & 255) / 255, b = (value & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

function toHex(h: number, s: number, l: number): string {
  const channel = (n: number) => {
    const k = (n + h * 12) % 12;
    const value = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255).toString(16).padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

/** Items in the open folder keep the colours used by the flat map and legend; their contents take lighter shades of the same family. */
export function blockColor(node: NodeInfo, root: NodeInfo, level: number): string {
  if (level === 0) return nodeColor(node.name);
  const [h, s, l] = toHsl(nodeColor(root.name));
  const folder = isFolder(node);
  const lightness = l + level * 0.08 + ((hash(node.name) % 5) - 2) * 0.022 - (folder ? 0 : 0.03);
  const saturation = s * (folder ? 1 : 0.6) - level * 0.04;
  return toHex(h, clamp(saturation, 0.05, 1), clamp(lightness, 0.18, 0.82));
}

/**
 * Lays out the open folder as a nested treemap city. Footprint area follows size like the flat map,
 * height follows the square root of each item's share, and folders carry their contents on their roof
 * (at a reduced height scale per level).
 * `childrenOf` holds the largest children of folders whose contents have been loaded.
 */
export function buildCity(nodes: NodeInfo[], childrenOf: ReadonlyMap<number, NodeInfo[]>, metric: Metric): City {
  const blocks: CityBlock[] = [];
  const items = nodes.map(node => ({ data: node, value: sizeOf(node, metric) }));
  const total = items.reduce((sum, item) => sum + item.value, 0);
  if (!total) return { blocks, total: 0, height: 0 };
  let height = 0;
  const place = (node: NodeInfo, bytes: number, x: number, z: number, width: number, depth: number, level: number, parent: CityBlock | null, root: NodeInfo) => {
    const gap = GAP[level];
    const w = width - gap, d = depth - gap;
    if (w < MIN_SIDE || d < MIN_SIDE) return;
    const share = bytes / total;
    const block: CityBlock = {
      id: node.id, node, level, parentId: parent ? parent.id : null, rootId: root.id,
      x: x + width / 2 - CITY_WIDTH / 2, z: z + depth / 2 - CITY_DEPTH / 2, w, d,
      y: parent ? parent.y + parent.h : 0, h: blockHeight(share, level),
      color: blockColor(node, root, level), share, bytes,
    };
    blocks.push(block);
    height = Math.max(height, block.y + block.h);
    if (level >= MAX_LEVEL || !isFolder(node)) return;
    const children = childrenOf.get(node.id);
    if (!children?.length) return;
    const pad = clamp(Math.min(w, d) * 0.07, 0.5, 1.8);
    const innerWidth = w - pad * 2, innerDepth = d - pad * 2;
    if (innerWidth < NEST_MIN_SIDE || innerDepth < NEST_MIN_SIDE) return;
    const inner: { data: NodeInfo | null; value: number }[] = children.map(child => ({ data: child, value: sizeOf(child, metric) }));
    const known = inner.reduce((sum, item) => sum + item.value, 0);
    // Whatever the loaded children do not cover (smaller items, unreadable content) stays as open roof.
    if (bytes > known) inner.push({ data: null, value: bytes - known });
    const originX = x + gap / 2 + pad, originZ = z + gap / 2 + pad;
    for (const tile of layoutTreemap(inner, innerWidth, innerDepth)) {
      if (tile.data) place(tile.data, tile.value, originX + tile.x, originZ + tile.y, tile.width, tile.height, level + 1, block, root);
    }
  };
  for (const tile of layoutTreemap(items, CITY_WIDTH, CITY_DEPTH)) place(tile.data, tile.value, tile.x, tile.y, tile.width, tile.height, 0, null, tile.data);
  return { blocks, total, height };
}
