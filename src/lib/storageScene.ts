import {
  BoxGeometry, Color, DirectionalLight, DynamicDrawUsage, EdgesGeometry, HemisphereLight, InstancedMesh, LineBasicMaterial, LineSegments,
  MOUSE, Matrix4, Mesh, MeshStandardMaterial, PCFShadowMap, PerspectiveCamera, Plane, Raycaster, Scene, Spherical, Vector2, Vector3, WebGLRenderer,
  type Intersection,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CITY_DEPTH, CITY_WIDTH, type CityBlock } from './city';
import { formatBytes } from './treemap';

export interface ScenePalette { plateTop: string; plateSide: string; outline: string }

export interface SceneEvents {
  /** The block under the pointer changed. */
  hover(block: CityBlock | null): void;
  /** A block was clicked without dragging. */
  pick(block: CityBlock): void;
  /** The wheel turned over the map before it was clicked, so the page scrolled instead of zooming. */
  scrollHint(): void;
}

interface Box { x: number; y: number; z: number; w: number; h: number; d: number }

interface Item {
  block: CityBlock;
  /** The block this one stands on, if any. Its base follows that roof while both move. */
  parent: Item | null;
  from: Box;
  to: Box;
  /** Placement in the current frame. */
  now: Box;
  /** Highest point of this block and everything standing on it, in the current frame. */
  top: number;
  delay: number;
  leaving: boolean;
  color: Color;
}

interface Label { id: number; el: HTMLDivElement; name: HTMLElement; size: HTMLElement; width: number; height: number; visible: boolean }

const MARGIN = 5;
const DEFAULT_PHI = 0.96;
const DEFAULT_THETA = 0.6;
const ENTER_MS = 750;
const UPDATE_MS = 450;
const LEVEL_DELAY_MS = 120;
const CAMERA_MS = 650;
const MAX_LABELS = 36;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (t: number) => 1 - (1 - t) ** 3;
const boxOf = (block: CityBlock): Box => ({ x: block.x, y: block.y, z: block.z, w: block.w, h: block.h, d: block.d });
function mixAngle(a: number, b: number, t: number) {
  let delta = (b - a) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return a + delta * t;
}

/**
 * Renders the storage city with three.js. Blocks share one instanced mesh, so thousands of folders stay
 * cheap, and frames are only drawn while something moves. Throws if WebGL is unavailable.
 */
export class StorageScene {
  private readonly renderer: WebGLRenderer;
  private readonly canvas: HTMLCanvasElement;
  private readonly labelLayer: HTMLDivElement;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(36, 1, 0.5, 5000);
  private readonly controls: OrbitControls;
  private readonly sun = new DirectionalLight(0xfff6ea, 2.1);
  private readonly geometry = new BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  private readonly material = new MeshStandardMaterial({ roughness: 0.78, metalness: 0.02 });
  private readonly plateTop = new MeshStandardMaterial({ roughness: 0.95 });
  private readonly plateSide = new MeshStandardMaterial({ roughness: 0.95 });
  private readonly plate: Mesh;
  private readonly outline: LineSegments<EdgesGeometry, LineBasicMaterial>;
  private mesh: InstancedMesh;
  private items: Item[] = [];
  private live = new Map<number, Item>();
  private labels = new Map<number, Label>();
  private labelOrder: Label[] = [];
  private folderId: number | null = null;
  private cityHeight = 0;
  private transitionStart = 0;
  private transitionMs = 0;
  private animating = false;
  /** Name tags wait while a new folder's blocks rise, then fade in once, instead of flickering as stacks grow. */
  private labelsHeld = false;
  private cameraTween: { start: number; fromTarget: Vector3; toTarget: Vector3; from: Spherical; to: Spherical } | null = null;
  private highlightId: number | null = null;
  private hoverItem: Item | null = null;
  private pointer: { x: number; y: number } | null = null;
  private press: { x: number; y: number; time: number; button: number; dragged: boolean } | null = null;
  private hoverDirty = false;
  private framed = false;
  private framedHeight = 0;
  /** Set once the person moves the camera, so automatic reframing stops fighting them. */
  private userMoved = false;
  private framePoints: Vector3[] = [];
  private width = 0;
  private height = 0;
  private raf = 0;
  private disposed = false;
  private readonly reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  private readonly matrix = new Matrix4();
  private readonly tint = new Color();
  private readonly white = new Color(0xffffff);
  private readonly ndc = new Vector2();
  private readonly raycaster = new Raycaster();
  private readonly hits: Intersection[] = [];
  private readonly point = new Vector3();
  private readonly offset = new Spherical();

  constructor(stage: HTMLElement, private readonly area: HTMLElement, private readonly events: SceneEvents) {
    this.renderer = new WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;
    this.canvas = this.renderer.domElement;
    this.canvas.className = 'city-canvas';
    this.labelLayer = document.createElement('div');
    this.labelLayer.className = 'city-labels';
    stage.append(this.canvas, this.labelLayer);

    const sky = new HemisphereLight(0xffffff, 0x46525f, 1.3);
    this.sun.position.set(-38, 90, 52);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    Object.assign(this.sun.shadow.camera, { left: -72, right: 72, top: 72, bottom: -72, near: 20, far: 260 });
    this.sun.shadow.camera.updateProjectionMatrix();
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.05;
    this.sun.shadow.radius = 2.5;
    const fill = new DirectionalLight(0xdbe6ff, 0.55);
    fill.position.set(70, 35, 5);
    this.scene.add(sky, this.sun, fill);

    const plateGeometry = new BoxGeometry(CITY_WIDTH + MARGIN * 2, 1.4, CITY_DEPTH + MARGIN * 2).translate(0, -0.7, 0);
    this.plate = new Mesh(plateGeometry, [this.plateSide, this.plateSide, this.plateTop, this.plateSide, this.plateSide, this.plateSide]);
    this.plate.receiveShadow = true;
    this.scene.add(this.plate);

    this.mesh = this.createMesh(512);
    this.outline = new LineSegments(new EdgesGeometry(this.geometry), new LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, depthTest: false }));
    this.outline.renderOrder = 2;
    this.outline.visible = false;
    this.scene.add(this.outline);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.085;
    this.controls.screenSpacePanning = false;
    this.controls.minPolarAngle = 0.06;
    this.controls.maxPolarAngle = 1.38;
    this.controls.minDistance = 10;
    this.controls.maxDistance = 520;
    this.controls.zoomToCursor = true;
    this.controls.rotateSpeed = 0.45;
    this.controls.zoomSpeed = 0.9;
    // Until the map is clicked, the wheel scrolls the page instead of zooming.
    this.controls.enableZoom = false;
    this.controls.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.DOLLY, RIGHT: MOUSE.PAN };
    this.controls.addEventListener('change', this.request);
    this.controls.addEventListener('start', this.stopCamera);
    this.camera.position.set(0, 90, 120);

    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerCancel);
    this.canvas.addEventListener('pointerleave', this.onPointerLeave);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: true });
    this.area.addEventListener('pointerleave', this.onAreaLeave);
  }

  setPalette(palette: ScenePalette) {
    this.plateTop.color.set(palette.plateTop);
    this.plateSide.color.set(palette.plateSide);
    this.outline.material.color.set(palette.outline);
    this.request();
  }

  resize(width: number, height: number) {
    if (width < 2 || height < 2) return;
    this.width = width;
    this.height = height;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    if (this.live.size && (!this.framed || !this.userMoved)) this.frameCity(false, false);
    this.request();
  }

  /** Shows a new arrangement. Blocks that persist glide to their new place; new ones rise from their roof. */
  setBlocks(blocks: CityBlock[], folderId: number, cityHeight: number) {
    const now = performance.now();
    const firstData = this.folderId === null;
    const sameFolder = folderId === this.folderId;
    this.advance(now);
    const previous = new Map(this.items.map(item => [item.block.id, item]));
    const next: Item[] = [];
    const live = new Map<number, Item>();
    for (const block of blocks) {
      const parent = block.parentId === null ? null : live.get(block.parentId) ?? null;
      const before = previous.get(block.id);
      const to = boxOf(block);
      let from: Box, delay = 0;
      if (before) from = { ...before.now };
      else {
        from = { ...to, y: parent ? parent.from.y + parent.from.h : 0, h: 0 };
        delay = sameFolder ? 0 : block.level * LEVEL_DELAY_MS;
      }
      const item: Item = { block, parent, from, to, now: { ...from }, top: 0, delay, leaving: false, color: new Color(block.color) };
      next.push(item);
      live.set(block.id, item);
    }
    // Blocks that are gone sink into whatever they stood on.
    const leaving = new Map<number, Item>();
    for (const old of this.items) {
      const id = old.block.id;
      if (live.has(id) || leaving.has(id)) continue;
      const parent = old.parent ? live.get(old.parent.block.id) ?? leaving.get(old.parent.block.id) ?? null : null;
      const from = { ...old.now };
      const item: Item = { block: old.block, parent, from, to: { ...from, y: parent ? parent.to.y + parent.to.h : 0, h: 0 }, now: { ...from }, top: 0, delay: 0, leaving: true, color: old.color };
      next.push(item);
      leaving.set(id, item);
    }
    this.folderId = folderId;
    this.cityHeight = cityHeight;
    this.items = next;
    this.live = live;
    this.transitionStart = now;
    this.transitionMs = this.reducedMotion ? 0 : sameFolder ? UPDATE_MS : ENTER_MS;
    this.animating = true;
    if (!sameFolder && this.transitionMs) this.labelsHeld = true;
    const hovered = this.hoverItem ? live.get(this.hoverItem.block.id) ?? null : null;
    if (this.hoverItem && !hovered) this.events.hover(null);
    this.hoverItem = hovered;
    this.hoverDirty = true;
    this.ensureCapacity(next.length);
    this.advance(now);
    this.writeMatrices();
    this.paint();
    this.syncLabels();
    this.updateFramePoints(blocks);
    if (this.width && blocks.length) {
      if (!this.framed || firstData) this.frameCity(false, false);
      else if (!sameFolder) this.frameCity(true, true);
      else if (!this.userMoved && Math.abs(cityHeight - this.framedHeight) > Math.max(2, this.framedHeight * 0.15)) this.frameCity(true, true);
    }
    this.request();
  }

  /** Highlights a block chosen elsewhere, such as the legend or the folder table. */
  setHighlight(id: number | null) {
    if (this.highlightId === id) return;
    this.highlightId = id;
    this.paint();
    this.request();
  }

  resetView() {
    this.userMoved = false;
    this.frameCity(true, false);
  }

  zoom(factor: number) {
    this.userMoved = true;
    const to = new Spherical().setFromVector3(this.point.copy(this.camera.position).sub(this.controls.target));
    to.radius = clamp(to.radius * factor, this.controls.minDistance, this.controls.maxDistance);
    this.moveCamera(this.controls.target.clone(), to, true);
  }

  orbit(theta: number, phi: number) {
    this.userMoved = true;
    const to = new Spherical().setFromVector3(this.point.copy(this.camera.position).sub(this.controls.target));
    to.theta += theta;
    to.phi = clamp(to.phi + phi, this.controls.minPolarAngle, this.controls.maxPolarAngle);
    this.moveCamera(this.controls.target.clone(), to, true);
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.controls.dispose();
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerCancel);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.area.removeEventListener('pointerleave', this.onAreaLeave);
    this.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
    this.plate.geometry.dispose();
    this.plateTop.dispose();
    this.plateSide.dispose();
    this.outline.geometry.dispose();
    this.outline.material.dispose();
    this.sun.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.canvas.remove();
    this.labelLayer.remove();
  }

  private createMesh(capacity: number) {
    const mesh = new InstancedMesh(this.geometry, this.material, capacity);
    mesh.count = 0;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.setColorAt(0, this.white);
    this.scene.add(mesh);
    return mesh;
  }

  private ensureCapacity(count: number) {
    let capacity = this.mesh.instanceMatrix.count;
    if (count <= capacity) return;
    while (capacity < count) capacity *= 2;
    this.scene.remove(this.mesh);
    this.mesh.dispose();
    this.mesh = this.createMesh(capacity);
  }

  private request = () => {
    if (!this.raf && !this.disposed) this.raf = requestAnimationFrame(this.frame);
  };

  private frame = (time: number) => {
    this.raf = 0;
    let busy = false;
    if (this.animating) {
      busy = this.advance(time);
      this.writeMatrices();
      if (!busy) this.finishTransition();
    }
    if (this.cameraTween) busy = this.stepCamera(time) || busy;
    if (this.controls.update()) busy = true;
    this.keepTargetOnPlate();
    if (this.hoverDirty || busy) this.updateHover();
    this.placeOutline();
    this.renderer.render(this.scene, this.camera);
    this.placeLabels();
    if (busy) this.request();
  };

  /** Moves every block to its place at `time`. Returns whether any block is still moving. */
  private advance(time: number) {
    let moving = false;
    for (const item of this.items) {
      const raw = this.transitionMs > 0 ? (time - this.transitionStart - item.delay) / this.transitionMs : 1;
      if (raw < 1) moving = true;
      const t = ease(clamp(raw, 0, 1));
      const { from, to, now } = item;
      now.x = mix(from.x, to.x, t);
      now.z = mix(from.z, to.z, t);
      now.w = mix(from.w, to.w, t);
      now.d = mix(from.d, to.d, t);
      now.h = mix(from.h, to.h, t);
      now.y = item.parent ? item.parent.now.y + item.parent.now.h : mix(from.y, to.y, t);
      item.top = now.y + now.h;
    }
    // Items are stored parents first, so a reverse pass carries roof heights down to their folders.
    for (let index = this.items.length - 1; index >= 0; index--) {
      const item = this.items[index];
      if (item.parent && !item.leaving) item.parent.top = Math.max(item.parent.top, item.top);
    }
    return moving;
  }

  private finishTransition() {
    this.animating = false;
    this.labelsHeld = false;
    if (!this.items.some(item => item.leaving)) return;
    this.items = this.items.filter(item => !item.leaving);
    this.writeMatrices();
    this.paint();
  }

  private writeMatrices() {
    const { mesh, matrix } = this;
    this.items.forEach((item, index) => {
      const { now } = item;
      matrix.makeScale(Math.max(now.w, 1e-4), Math.max(now.h, 1e-4), Math.max(now.d, 1e-4));
      matrix.setPosition(now.x, now.y, now.z);
      mesh.setMatrixAt(index, matrix);
    });
    mesh.count = this.items.length;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
  }

  private activeItem() {
    if (this.hoverItem) return this.hoverItem;
    return this.highlightId === null ? null : this.live.get(this.highlightId) ?? null;
  }

  private paint() {
    const active = this.activeItem();
    this.items.forEach((item, index) => this.mesh.setColorAt(index, item === active ? this.tint.copy(item.color).lerp(this.white, 0.3) : item.color));
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  private pick(clientX: number, clientY: number): Item | null {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height || !this.items.length) return null;
    this.ndc.set((clientX - rect.left) / rect.width * 2 - 1, 1 - (clientY - rect.top) / rect.height * 2);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    this.hits.length = 0;
    this.raycaster.intersectObject(this.mesh, false, this.hits);
    for (const hit of this.hits) {
      const item = hit.instanceId === undefined ? undefined : this.items[hit.instanceId];
      if (item && !item.leaving) return item;
    }
    return null;
  }

  private updateHover() {
    this.hoverDirty = false;
    const dragging = this.press?.dragged ?? false;
    const item = this.pointer && !dragging ? this.pick(this.pointer.x, this.pointer.y) : null;
    if (!dragging) this.canvas.style.cursor = item ? 'pointer' : '';
    if (item === this.hoverItem) return;
    this.hoverItem = item;
    this.paint();
    this.events.hover(item ? item.block : null);
  }

  private placeOutline() {
    const item = this.activeItem();
    this.outline.visible = !!item;
    if (!item) return;
    const { now } = item;
    this.outline.position.set(now.x, now.y - 0.05, now.z);
    this.outline.scale.set(now.w + 0.1, Math.max(now.h, 0.02) + 0.1, now.d + 0.1);
  }

  private syncLabels() {
    const candidates = this.items
      .filter(item => !item.leaving && item.block.level <= 1)
      .sort((a, b) => a.block.level - b.block.level || b.block.bytes - a.block.bytes)
      .slice(0, MAX_LABELS);
    const keep = new Set<number>();
    this.labelOrder = candidates.map(({ block }) => {
      keep.add(block.id);
      let label = this.labels.get(block.id);
      if (!label) {
        const el = document.createElement('div');
        el.className = 'city-label';
        const name = document.createElement('strong');
        const size = document.createElement('span');
        el.append(name, size);
        this.labelLayer.append(el);
        label = { id: block.id, el, name, size, width: 0, height: 0, visible: false };
        this.labels.set(block.id, label);
      }
      const sizeText = formatBytes(block.bytes);
      if (label.name.textContent !== block.node.name || label.size.textContent !== sizeText) {
        label.name.textContent = block.node.name;
        label.size.textContent = sizeText;
        label.width = 0;
      }
      label.el.classList.toggle('is-nested', block.level > 0);
      return label;
    });
    for (const [id, label] of this.labels) {
      if (keep.has(id)) continue;
      label.el.remove();
      this.labels.delete(id);
    }
  }

  /** Floats a name tag above each block that has room for one, largest first, skipping tags that would overlap. */
  private placeLabels() {
    if (!this.width) return;
    const placed: [number, number, number, number][] = [];
    const active = this.activeItem();
    for (const label of this.labelOrder) {
      const item = this.live.get(label.id);
      let show = false;
      if (item && !this.labelsHeld) {
        const footprint = this.screenFootprint(item.now);
        const minimum = item.block.level === 0 ? 48 : 84;
        const onScreen = footprint && footprint[2] > 0 && footprint[0] < this.width && footprint[3] > 0 && footprint[1] < this.height;
        if (footprint && onScreen && footprint[2] - footprint[0] >= minimum && footprint[3] - footprint[1] >= 12) {
          this.point.set(item.now.x, item.top + 0.6, item.now.z).project(this.camera);
          if (this.point.z < 1) {
            if (!label.width) { label.width = label.el.offsetWidth; label.height = label.el.offsetHeight; }
            // Tags float above their stack but stay inside the view when the stack reaches the edge.
            const left = clamp((this.point.x + 1) / 2 * this.width - label.width / 2, 4, this.width - label.width - 4);
            const top = clamp((1 - this.point.y) / 2 * this.height - label.height - 4, 4, this.height - label.height - 4);
            const box: [number, number, number, number] = [left - 3, top - 3, left + label.width + 3, top + label.height + 3];
            if (!placed.some(other => other[0] < box[2] && box[0] < other[2] && other[1] < box[3] && box[1] < other[3])) {
              placed.push(box);
              label.el.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
              show = true;
            }
          }
        }
        label.el.classList.toggle('is-active', item === active);
      }
      if (show !== label.visible) {
        label.visible = show;
        label.el.classList.toggle('is-visible', show);
      }
    }
  }

  private screenFootprint(box: Box): [number, number, number, number] | null {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const top = box.y + box.h;
    for (const dx of [-0.5, 0.5]) {
      for (const dz of [-0.5, 0.5]) {
        this.point.set(box.x + dx * box.w, top, box.z + dz * box.d).project(this.camera);
        if (this.point.z > 1) return null;
        const x = (this.point.x + 1) / 2 * this.width, y = (1 - this.point.y) / 2 * this.height;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      }
    }
    return [minX, minY, maxX, maxY];
  }

  /** The ground plate's corners and the roof corners of the tallest stacks, with room for their labels: what framing keeps in view. */
  private updateFramePoints(blocks: CityBlock[]) {
    const tops = new Map<number, number>();
    for (const block of blocks) tops.set(block.rootId, Math.max(tops.get(block.rootId) ?? 0, block.y + block.h));
    const x = CITY_WIDTH / 2 + MARGIN, z = CITY_DEPTH / 2 + MARGIN;
    const points: Vector3[] = [];
    for (const px of [-x, x]) for (const pz of [-z, z]) points.push(new Vector3(px, 0, pz), new Vector3(px, -1.4, pz));
    const stacks = blocks.filter(block => block.level === 0).map(block => ({ block, top: (tops.get(block.id) ?? block.h) + 4 })).sort((a, b) => b.top - a.top).slice(0, 80);
    for (const { block, top } of stacks) {
      for (const dx of [-0.5, 0.5]) for (const dz of [-0.5, 0.5]) points.push(new Vector3(block.x + dx * block.w, top, block.z + dz * block.d));
    }
    this.framePoints = points;
  }

  /** Centres the city in the view and backs off until all of it, plus room for labels, fits. */
  private frameCity(animate: boolean, keepAngles: boolean) {
    const angles = new Spherical(1, DEFAULT_PHI, DEFAULT_THETA);
    if (keepAngles && this.framed) {
      const current = new Spherical().setFromVector3(this.point.copy(this.camera.position).sub(this.controls.target));
      angles.phi = current.phi;
      angles.theta = current.theta;
    }
    const probe = this.camera.clone();
    const target = new Vector3();
    const ground = new Plane(new Vector3(0, 1, 0), 0);
    let radius = this.fitDistance(probe, target, angles);
    for (let pass = 0; pass < 2; pass++) {
      this.placeProbe(probe, target, angles, radius);
      const bounds = this.projectedBounds(probe);
      this.ndc.set((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2);
      this.raycaster.setFromCamera(this.ndc, probe);
      if (!this.raycaster.ray.intersectPlane(ground, this.point)) break;
      target.set(clamp(this.point.x, -CITY_WIDTH / 2, CITY_WIDTH / 2), 0, clamp(this.point.z, -CITY_DEPTH / 2, CITY_DEPTH / 2));
      radius = this.fitDistance(probe, target, angles);
    }
    angles.radius = clamp(radius, this.controls.minDistance, this.controls.maxDistance);
    this.framed = true;
    this.framedHeight = this.cityHeight;
    this.moveCamera(target, angles, animate);
  }

  private placeProbe(probe: PerspectiveCamera, target: Vector3, angles: Spherical, radius: number) {
    probe.position.setFromSpherical(this.offset.set(radius, angles.phi, angles.theta)).add(target);
    probe.lookAt(target);
    probe.updateMatrixWorld();
  }

  private projectedBounds(probe: PerspectiveCamera) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, behind = false;
    for (const point of this.framePoints) {
      this.point.copy(point).project(probe);
      if (this.point.z > 1) behind = true;
      minX = Math.min(minX, this.point.x); maxX = Math.max(maxX, this.point.x);
      minY = Math.min(minY, this.point.y); maxY = Math.max(maxY, this.point.y);
    }
    return { minX, minY, maxX, maxY, behind };
  }

  private fitDistance(probe: PerspectiveCamera, target: Vector3, angles: Spherical) {
    let low = 5, high = 2400;
    for (let step = 0; step < 22; step++) {
      const radius = (low + high) / 2;
      this.placeProbe(probe, target, angles, radius);
      const bounds = this.projectedBounds(probe);
      const fits = !bounds.behind && bounds.minX >= -0.9 && bounds.maxX <= 0.9 && bounds.minY >= -0.84 && bounds.maxY <= 0.84;
      if (fits) high = radius; else low = radius;
    }
    return high;
  }

  private moveCamera(target: Vector3, to: Spherical, animate: boolean) {
    if (!animate || this.reducedMotion) {
      this.cameraTween = null;
      this.controls.target.copy(target);
      this.camera.position.setFromSpherical(to).add(target);
      this.camera.lookAt(target);
    } else {
      const from = new Spherical().setFromVector3(this.point.copy(this.camera.position).sub(this.controls.target));
      this.cameraTween = { start: performance.now(), fromTarget: this.controls.target.clone(), toTarget: target, from, to };
    }
    this.request();
  }

  private stepCamera(time: number) {
    const tween = this.cameraTween!;
    const raw = (time - tween.start) / CAMERA_MS;
    const t = ease(clamp(raw, 0, 1));
    this.controls.target.lerpVectors(tween.fromTarget, tween.toTarget, t);
    this.offset.set(mix(tween.from.radius, tween.to.radius, t), mix(tween.from.phi, tween.to.phi, t), mixAngle(tween.from.theta, tween.to.theta, t));
    this.camera.position.setFromSpherical(this.offset).add(this.controls.target);
    this.camera.lookAt(this.controls.target);
    if (raw >= 1) this.cameraTween = null;
    return raw < 1;
  }

  private stopCamera = () => { this.cameraTween = null; };

  /** Panning may wander, but the orbit point stays over the city. */
  private keepTargetOnPlate() {
    const target = this.controls.target;
    const x = clamp(target.x, -CITY_WIDTH / 2, CITY_WIDTH / 2);
    const y = clamp(target.y, 0, Math.max(this.cityHeight, 1));
    const z = clamp(target.z, -CITY_DEPTH / 2, CITY_DEPTH / 2);
    if (x === target.x && y === target.y && z === target.z) return;
    this.camera.position.x += x - target.x;
    this.camera.position.y += y - target.y;
    this.camera.position.z += z - target.z;
    target.set(x, y, z);
  }

  private engage(on: boolean) { this.controls.enableZoom = on; }

  private onPointerDown = (event: PointerEvent) => {
    this.engage(true);
    this.press ={ x: event.clientX, y: event.clientY, time: performance.now(), button: event.button, dragged: false };
  };

  private onPointerMove = (event: PointerEvent) => {
    this.pointer = { x: event.clientX, y: event.clientY };
    if (this.press && !this.press.dragged && Math.hypot(event.clientX - this.press.x, event.clientY - this.press.y) > 4) {
      this.press.dragged = true;
      this.userMoved = true;
      this.canvas.style.cursor = 'grabbing';
    }
    this.hoverDirty = true;
    this.request();
  };

  private onPointerUp = (event: PointerEvent) => {
    const press = this.press;
    this.press = null;
    this.hoverDirty = true;
    this.request();
    if (!press || press.dragged || press.button !== 0 || performance.now() - press.time > 800) return;
    const item = this.pick(event.clientX, event.clientY);
    if (item) this.events.pick(item.block);
  };

  private onPointerCancel = () => { this.press = null; };

  private onPointerLeave = () => {
    if (this.press) return;
    this.pointer = null;
    this.hoverDirty = true;
    this.request();
  };

  private onAreaLeave = () => this.engage(false);

  private onWheel = () => {
    if (this.controls.enableZoom) this.userMoved = true;
    else this.events.scrollHint();
  };
}
