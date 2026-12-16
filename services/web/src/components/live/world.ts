// The 3D live world: an AI operations centre laid out like a mission-control room. A video
// wall at the front shows estate KPIs; tiered rows of workstations face it, one per agent,
// each staffed by an operator in business attire whose posture shows the agent's live state
// (working, idle, waiting, blocked, error, paused, not live). Every run or gateway decision
// becomes a light packet that flies to the video wall or stops at the glass policy gateway.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { STATE_META, type LiveAgent, type LiveEvent, type LiveSnapshot, type LiveState } from '../../lib/live';

export interface WorldOptions {
  dark: boolean;
  onSelect: (agentId: string | null) => void;
  onHover: (agentId: string | null) => void;
}

/** Point the rows face; the video wall stands behind it. */
const FOCUS = new THREE.Vector3(0, 0, -4);
const FIRST_ROW = 11;
const ROW_SPACING = 4.2;
const ROW_RISE = 0.32;
const MAX_ANGLE = THREE.MathUtils.degToRad(62);
const SLOT = 2.9;
const GATE_RADIUS = 6.8;
const WALL_Z = -12.5;
const WALL_W = 26, WALL_H = 8.6, WALL_Y = 1.4;

const SUITS = ['#1f2a44', '#2b2f36', '#3a3f47', '#18202e', '#4a4f57', '#2d3a4f', '#3b2f2f', '#24303a'];
const SHIRTS = ['#ffffff', '#e8eef7', '#f4f1ea', '#dde6f0'];
const TIES = ['#7a1f2b', '#1e3a6e', '#2f4f3f', '#5b4636', '#3d3d6b', '#8a6d2f'];
const SKIN = ['#f1c7a5', '#e0ac85', '#c68a62', '#a86d48', '#7d4e31', '#5c3a24', '#f5d3b8'];
const HAIR = ['#1c1714', '#3b2a1e', '#5a3d27', '#8b6a45', '#b8a07a', '#2a2a2a', '#6e6e6e'];

function hash(s: string) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const damp = (a: number, b: number, k: number, dt: number) => THREE.MathUtils.lerp(a, b, 1 - Math.exp(-k * dt));
const pick = <T,>(arr: T[], h: number, salt: number) => arr[(h >>> salt) % arr.length];

// ---------- textures ----------

function canvasTexture(w: number, h: number, draw: (c: CanvasRenderingContext2D) => void) {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  draw(cv.getContext('2d')!);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function roundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
}

const FONT = 'Inter, "Segoe UI", system-ui, sans-serif';

/** Screen content for each state: a small product-style UI rather than a symbol. */
function screenTexture(state: LiveState | 'code') {
  return canvasTexture(512, 300, (c) => {
    const meta = state === 'code' ? STATE_META.working : STATE_META[state];
    if (state === 'offline') { c.fillStyle = '#0c0e12'; c.fillRect(0, 0, 512, 300); return; }
    c.fillStyle = '#0f1722'; c.fillRect(0, 0, 512, 300);
    if (state === 'code') {
      // Scrolling trace / log view (texture repeats vertically).
      const cols = ['#5aa2ff', '#9fb3c8', '#7ee0a1', '#9fb3c8', '#c9a7ff', '#9fb3c8'];
      for (let i = 0; i < 20; i++) {
        c.fillStyle = cols[i % cols.length];
        const indent = ((i * 37) % 5) * 18;
        c.fillRect(24 + indent, 10 + i * 15, 80 + ((i * 97) % 260), 6);
      }
      return;
    }
    c.fillStyle = '#162233'; c.fillRect(0, 0, 512, 40);
    c.fillStyle = meta.color; c.fillRect(0, 0, 8, 40);
    c.fillStyle = '#e8eef7'; c.font = `600 18px ${FONT}`; c.textBaseline = 'middle';
    c.fillText(state === 'working' ? 'Agent run · live' : meta.label, 22, 21);
    if (state === 'working' || state === 'idle') {
      // Mini dashboard: KPI chips and a chart.
      for (let i = 0; i < 3; i++) { c.fillStyle = '#1b2a3d'; roundRect(c, 20 + i * 160, 56, 148, 56, 8); c.fill(); c.fillStyle = i === 0 ? meta.color : '#9fb3c8'; c.fillRect(32 + i * 160, 92, 60 + i * 14, 8); c.fillStyle = '#5f738a'; c.fillRect(32 + i * 160, 70, 70, 6); }
      c.fillStyle = 'rgba(255,255,255,0.05)'; c.fillRect(20, 130, 472, 150);
      c.strokeStyle = meta.color; c.lineWidth = 4; c.beginPath();
      for (let x = 0; x <= 20; x++) { const y = 240 - Math.sin(x * 0.6) * 30 - x * 3 - ((x * 7) % 5) * 4; if (x) c.lineTo(24 + x * 23, y); else c.moveTo(24, y); }
      c.stroke();
      return;
    }
    // Alert-style panel.
    const sym = state === 'error' ? '!' : state === 'blocked' ? '×' : state === 'waiting' ? '…' : 'II';
    c.fillStyle = meta.color; c.globalAlpha = 0.16; c.fillRect(0, 40, 512, 260); c.globalAlpha = 1;
    c.fillStyle = meta.color; c.beginPath(); c.arc(256, 140, 46, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#0f1722'; c.font = `700 52px ${FONT}`; c.textAlign = 'center'; c.fillText(sym, 256, 144);
    c.fillStyle = '#e8eef7'; c.font = `600 22px ${FONT}`;
    const sub = state === 'error' ? 'Run failed · investigating' : state === 'blocked' ? 'Call blocked by policy' : state === 'waiting' ? 'Awaiting human approval' : 'Agent paused';
    c.fillText(sub, 256, 226);
    c.fillStyle = '#7e8ea3'; c.font = `500 16px ${FONT}`; c.fillText('Gateway decision', 256, 258);
  });
}

function badgeTexture(symbol: string, bg: string) {
  return canvasTexture(128, 128, (c) => {
    c.fillStyle = 'rgba(0,0,0,0.25)'; c.beginPath(); c.arc(64, 67, 46, 0, Math.PI * 2); c.fill();
    c.fillStyle = bg; c.beginPath(); c.arc(64, 64, 46, 0, Math.PI * 2); c.fill();
    c.strokeStyle = 'rgba(255,255,255,0.9)'; c.lineWidth = 5; c.stroke();
    c.fillStyle = '#ffffff'; c.font = `700 54px ${FONT}`; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(symbol, 64, 67);
  });
}

function labelTexture(name: string, state: LiveState) {
  const meta = STATE_META[state];
  const font = `600 30px ${FONT}`, small = `500 22px ${FONT}`;
  const probe = document.createElement('canvas').getContext('2d')!;
  const shown = name.length > 26 ? name.slice(0, 25) + '…' : name;
  probe.font = font; const w1 = probe.measureText(shown).width;
  probe.font = small; const w2 = probe.measureText(meta.label).width + 30;
  const W = Math.ceil(Math.max(w1, w2) + 36), H = 92;
  const tex = canvasTexture(W, H, (c) => {
    c.fillStyle = 'rgba(14,18,26,0.86)'; roundRect(c, 2, 2, W - 4, H - 4, 10); c.fill();
    c.fillStyle = meta.color; c.fillRect(2, 12, 5, H - 24);
    c.fillStyle = '#fff'; c.font = font; c.textBaseline = 'top'; c.fillText(shown, 18, 10);
    c.fillStyle = meta.color; c.beginPath(); c.arc(27, 64, 7, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#cfd6e2'; c.font = small; c.fillText(meta.label, 42, 52);
  });
  return { tex, aspect: W / H };
}

// ---------- an operator ----------

interface Pose {
  y: number; px: number; pz: number; yaw: number; spineX: number; spineZ: number; headX: number; headY: number;
  shLx: number; shLz: number; elL: number; shRx: number; shRz: number; elR: number;
  hipL: number; kneeL: number; hipR: number; kneeR: number; chairZ: number; chairYaw: number;
}
const STAND: Pose = { y: 0.95, px: 0, pz: -0.05, yaw: 0, spineX: 0, spineZ: 0, headX: 0, headY: 0, shLx: 0, shLz: 0.08, elL: -0.15, shRx: 0, shRz: -0.08, elR: -0.15, hipL: 0, kneeL: 0, hipR: 0, kneeR: 0, chairZ: -0.1, chairYaw: 0 };
const SIT: Partial<Pose> = { y: 0.53, pz: -0.12, hipL: -1.5, kneeL: 1.45, hipR: -1.5, kneeR: 1.45, chairZ: -0.12 };

interface Limb { shoulder: THREE.Group; elbow: THREE.Group }
interface Leg { hip: THREE.Group; knee: THREE.Group }

interface Station {
  id: string;
  data: LiveAgent;
  state: LiveState;
  group: THREE.Group;
  person: THREE.Group;
  spine: THREE.Group;
  head: THREE.Group;
  armL: Limb; armR: Limb; legL: Leg; legR: Leg;
  cup: THREE.Mesh;
  chair: THREE.Group;
  screens: THREE.MeshBasicMaterial[];
  led: THREE.MeshStandardMaterial;
  ring: THREE.Mesh;
  badge: THREE.Sprite;
  label: THREE.Sprite;
  hit: THREE.Mesh;
  pose: Pose;
  phase: number;
  hop: number;
  labelKey: string;
}

type Packet = { mesh: THREE.Mesh; from: THREE.Vector3; to: THREE.Vector3; ctrl: THREE.Vector3; t: number; dur: number; kind: 'wall' | 'bounce' | 'fail'; bounced: boolean; color: THREE.Color };

export class World {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private clock = new THREE.Clock();
  private raf = 0;
  private ro: ResizeObserver;
  private stations = new Map<string, Station>();
  private tex: Record<string, THREE.Texture> = {};
  private envMap: THREE.Texture;
  private hemi: THREE.HemisphereLight;
  private key: THREE.DirectionalLight;
  private room = new THREE.Group();
  private tiers = new THREE.Group();
  private floorMat: THREE.MeshStandardMaterial;
  private tierMat: THREE.MeshStandardMaterial;
  private wallTex: THREE.CanvasTexture;
  private wallCtx: CanvasRenderingContext2D;
  private lastSnap: LiveSnapshot | null = null;
  private accent: THREE.MeshBasicMaterial;
  private gateEdge: THREE.MeshBasicMaterial;
  private gateGlass: THREE.MeshStandardMaterial;
  private gateFlash = 0;
  private flashColor = new THREE.Color();
  private wallPulse = 0;
  private leds: THREE.InstancedMesh;
  private ledTimer = 0;
  private packets: Packet[] = [];
  private packetGeo = new THREE.SphereGeometry(0.07, 12, 8);
  private waves: { mesh: THREE.Mesh; t: number; size: number }[] = [];
  private queue: { at: number; ev: LiveEvent }[] = [];
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2(9, 9);
  private pointerDirty = false;
  private hovered: string | null = null;
  private selected: string | null = null;
  private selRing: THREE.Mesh;
  private focusTarget: THREE.Vector3 | null = null;
  private camGoal: THREE.Vector3 | null = null;
  private autoRotate = true;
  private interacting = false;
  private idleSince = 0;
  private swayBase = 0;
  private showLabels = true;
  private dark: boolean;
  private estate: 'ok' | 'warn' | 'bad' = 'ok';
  private depth = FIRST_ROW;
  private downAt = { x: 0, y: 0 };
  private disposed = false;

  constructor(private container: HTMLElement, private opts: WorldOptions) {
    this.dark = opts.dark;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance', preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.domElement.className = 'live-3d-canvas';
    container.appendChild(this.renderer.domElement);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    this.scene.environment = this.envMap;

    this.camera = new THREE.PerspectiveCamera(43, 1, 0.3, 400);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = 1.42;
    this.controls.minDistance = 3;
    this.controls.maxDistance = 90;
    this.controls.minAzimuthAngle = -1.25;
    this.controls.maxAzimuthAngle = 1.25;

    for (const s of ['working', 'idle', 'waiting', 'blocked', 'error', 'paused', 'offline', 'code'] as const) this.tex['screen-' + s] = screenTexture(s);
    this.tex['screen-code'].wrapT = THREE.RepeatWrapping;
    this.tex.error = badgeTexture('!', STATE_META.error.color);
    this.tex.blocked = badgeTexture('×', STATE_META.blocked.color);
    this.tex.waiting = badgeTexture('…', '#c8920e');

    this.hemi = new THREE.HemisphereLight('#ffffff', '#6b7280', 0.6);
    this.key = new THREE.DirectionalLight('#ffffff', 1.6);
    this.key.position.set(-14, 30, 22);
    this.key.castShadow = true;
    this.key.shadow.mapSize.set(2048, 2048);
    this.key.shadow.bias = -0.0005;
    this.key.shadow.normalBias = 0.03;
    this.scene.add(this.hemi, this.key, this.key.target);

    this.floorMat = new THREE.MeshStandardMaterial({ color: '#c9ced6', roughness: 0.35, metalness: 0.05 });
    this.tierMat = new THREE.MeshStandardMaterial({ color: '#384150', roughness: 0.9, metalness: 0 });

    // Video wall canvas, redrawn on each poll.
    const cv = document.createElement('canvas');
    cv.width = 2048; cv.height = Math.round((2048 * WALL_H) / WALL_W);
    this.wallCtx = cv.getContext('2d')!;
    this.wallTex = new THREE.CanvasTexture(cv);
    this.wallTex.colorSpace = THREE.SRGBColorSpace;
    this.wallTex.anisotropy = 8;
    this.accent = new THREE.MeshBasicMaterial({ color: '#27ae60', toneMapped: false });
    this.gateEdge = new THREE.MeshBasicMaterial({ color: '#5aa2ff', toneMapped: false });
    this.gateGlass = new THREE.MeshStandardMaterial({ color: '#a9c8ff', transparent: true, opacity: 0.16, roughness: 0.05, metalness: 0.1, depthWrite: false, side: THREE.DoubleSide });
    this.leds = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.07, 0.035), new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false }), 6 * 3 * 20);
    this.buildRoom();
    this.scene.add(this.room, this.tiers);
    this.buildTiers(1);
    this.drawWall();

    this.selRing = new THREE.Mesh(new THREE.RingGeometry(0.95, 1.08, 48), new THREE.MeshBasicMaterial({ color: '#5aa2ff', transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }));
    this.selRing.rotation.x = -Math.PI / 2;
    this.selRing.visible = false;
    this.scene.add(this.selRing);
    this.applyTheme();

    const el = this.renderer.domElement;
    el.addEventListener('pointermove', this.onMove);
    el.addEventListener('pointerdown', this.onDown);
    el.addEventListener('pointerup', this.onUp);
    el.addEventListener('pointerleave', this.onLeave);
    this.controls.addEventListener('start', this.onControlStart);
    this.controls.addEventListener('end', this.onControlEnd);

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resetCamera(true);
    this.resize();
    this.loop();
  }

  // ---------- public API ----------

  setTheme(dark: boolean) { this.dark = dark; this.applyTheme(); }
  setAutoRotate(on: boolean) { this.autoRotate = on; this.swayBase = this.controls.getAzimuthalAngle(); this.idleSince = this.clock.elapsedTime; }
  setLabels(on: boolean) { this.showLabels = on; for (const s of this.stations.values()) s.label.visible = on; }

  resetCamera(immediate = false) {
    const pos = new THREE.Vector3(0, 9.5 + this.depth * 0.38, FOCUS.z + this.depth + 10.5);
    const target = new THREE.Vector3(0, 2.8, FOCUS.z + 3);
    if (immediate) { this.camera.position.copy(pos); this.controls.target.copy(target); this.camGoal = null; this.focusTarget = null; }
    else { this.camGoal = pos; this.focusTarget = target; }
    this.swayBase = 0;
    this.idleSince = this.clock.elapsedTime;
  }

  select(id: string | null) {
    this.selected = id;
    const s = id ? this.stations.get(id) : null;
    this.selRing.visible = !!s;
    if (!s) return;
    const p = s.group.position.clone();
    const out = p.clone().sub(FOCUS).setY(0).normalize();
    // Over the operator's shoulder, looking at their screens.
    this.focusTarget = p.clone().add(new THREE.Vector3(0, 1.1, 0)).addScaledVector(out, -0.7);
    this.camGoal = p.clone().addScaledVector(out, 4.2).add(new THREE.Vector3(0, 2.8, 0));
  }

  setAgents(agents: LiveAgent[]) {
    const keep = new Set(agents.map((a) => a.agent_id));
    for (const [id, s] of this.stations) if (!keep.has(id)) { this.scene.remove(s.group); this.disposeObject(s.group); this.stations.delete(id); }
    // Fill the rows from the front, each row an arc facing the video wall.
    const slots: { pos: THREE.Vector3; yaw: number }[] = [];
    let row = 0, left = agents.length;
    while (left > 0) {
      const r = FIRST_ROW + row * ROW_SPACING;
      const cap = Math.max(4, Math.floor((2 * MAX_ANGLE * r) / SLOT) + 1);
      const n = Math.min(cap, left);
      const span = n === 1 ? 0 : Math.min(2 * MAX_ANGLE, ((n - 1) * SLOT) / r);
      for (let i = 0; i < n; i++) {
        const a = n === 1 ? 0 : -span / 2 + (i / (n - 1)) * span;
        slots.push({ pos: new THREE.Vector3(FOCUS.x + Math.sin(a) * r, (row + 1) * ROW_RISE, FOCUS.z + Math.cos(a) * r), yaw: a + Math.PI });
      }
      left -= n; row++;
    }
    const rows = Math.max(1, row);
    if (this.tiers.userData.rows !== rows) this.buildTiers(rows);
    agents.forEach((a, i) => {
      let s = this.stations.get(a.agent_id);
      if (!s) { s = this.makeStation(a); this.stations.set(a.agent_id, s); this.scene.add(s.group); }
      s.data = a;
      s.group.position.copy(slots[i].pos);
      s.group.rotation.y = slots[i].yaw;
      if (s.state !== a.state) this.enterState(s, a.state);
      if (`${a.name}|${a.state}` !== s.labelKey) this.updateLabel(s);
    });
    const c = { error: 0, blocked: 0, waiting: 0 };
    for (const a of agents) if (a.state in c) c[a.state as keyof typeof c]++;
    this.estate = c.error ? 'bad' : c.blocked || c.waiting ? 'warn' : 'ok';
    if (this.selected && !this.stations.has(this.selected)) { this.selected = null; this.selRing.visible = false; this.opts.onSelect(null); }
  }

  /** Redraw the video wall from the latest snapshot. */
  setStats(snap: LiveSnapshot) { this.lastSnap = snap; this.drawWall(); }

  /** Play new events, spread over the next poll interval in the order they happened. */
  pushEvents(events: LiveEvent[], spreadMs: number) {
    if (!events.length) return;
    const sorted = [...events].sort((a, b) => a.ts - b.ts).slice(-80);
    const t0 = sorted[0].ts, span = Math.max(1, sorted[sorted.length - 1].ts - t0);
    const now = performance.now();
    sorted.forEach((ev, i) => {
      const f = span > 1 ? (ev.ts - t0) / span : i / Math.max(1, sorted.length);
      this.queue.push({ at: now + f * spreadMs * 0.9 + Math.random() * 150, ev });
    });
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    const el = this.renderer.domElement;
    el.removeEventListener('pointermove', this.onMove);
    el.removeEventListener('pointerdown', this.onDown);
    el.removeEventListener('pointerup', this.onUp);
    el.removeEventListener('pointerleave', this.onLeave);
    this.controls.removeEventListener('start', this.onControlStart);
    this.controls.removeEventListener('end', this.onControlEnd);
    this.controls.dispose();
    this.disposeObject(this.scene);
    Object.values(this.tex).forEach((t) => t.dispose());
    this.wallTex.dispose();
    this.envMap.dispose();
    this.packetGeo.dispose();
    this.renderer.dispose();
    el.remove();
  }

  // ---------- room ----------

  private std(color: THREE.ColorRepresentation, roughness = 0.6, metalness = 0) {
    return new THREE.MeshStandardMaterial({ color, roughness, metalness });
  }

  private mesh(geo: THREE.BufferGeometry, mat: THREE.Material, cast = true) {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = cast; m.receiveShadow = true;
    return m;
  }

  private buildRoom() {
    const r = this.room;
    const floor = this.mesh(new THREE.PlaneGeometry(90, 70), this.floorMat, false);
    floor.rotation.x = -Math.PI / 2; floor.position.set(0, 0, 8);
    r.add(floor);
    const grid = new THREE.GridHelper(90, 45, '#000000', '#000000');
    const gm = grid.material as THREE.Material;
    gm.transparent = true; gm.opacity = 0.06;
    grid.position.set(0, 0.005, 8);
    r.add(grid);

    // Front wall with the video wall, its bezel, and accent strips showing estate health.
    const wall = this.mesh(new THREE.BoxGeometry(48, 13, 0.5), this.std('#1d222b', 0.85), false);
    wall.position.set(0, 6.5, WALL_Z - 0.45);
    const bezel = this.mesh(new THREE.BoxGeometry(WALL_W + 0.6, WALL_H + 0.6, 0.25), this.std('#0b0d11', 0.4, 0.4), false);
    bezel.position.set(0, WALL_Y + WALL_H / 2, WALL_Z - 0.1);
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(WALL_W, WALL_H), new THREE.MeshBasicMaterial({ map: this.wallTex, toneMapped: false }));
    screen.position.set(0, WALL_Y + WALL_H / 2, WALL_Z + 0.04);
    const strip = new THREE.Mesh(new THREE.BoxGeometry(WALL_W + 0.6, 0.08, 0.05), this.accent);
    strip.position.set(0, WALL_Y - 0.25, WALL_Z + 0.05);
    const strip2 = strip.clone(); strip2.position.y = WALL_Y + WALL_H + 0.35;
    r.add(wall, bezel, screen, strip, strip2);
    // Side walls with timber acoustic slats.
    const m4 = new THREE.Matrix4();
    for (const side of [-1, 1]) {
      const sw = this.mesh(new THREE.BoxGeometry(0.4, 9, 34), this.std('#e3e6ea', 0.9), false);
      sw.position.set(side * 24, 4.5, 4.3);
      r.add(sw);
      const slats = new THREE.InstancedMesh(new THREE.BoxGeometry(0.12, 7.5, 0.18), this.std('#9b7b5b', 0.7), 40);
      for (let i = 0; i < 40; i++) { m4.makeTranslation(side * 23.72, 4.4, -12 + i * 0.75); slats.setMatrixAt(i, m4); }
      r.add(slats);
    }
    // Server racks either side of the wall, with blinking status LEDs.
    const rackMat = this.std('#15181e', 0.5, 0.6);
    let li = 0;
    for (const side of [-1, 1]) for (let k = 0; k < 3; k++) {
      const x = side * (WALL_W / 2 + 1.6 + k * 1.35);
      const rack = this.mesh(new THREE.BoxGeometry(1.2, 4.4, 1.1), rackMat);
      rack.position.set(x, 2.2, WALL_Z + 0.4);
      r.add(rack);
      for (let row = 0; row < 20; row++) for (let col = 0; col < 3; col++) {
        m4.makeTranslation(x - 0.35 + col * 0.12, 0.5 + row * 0.18, WALL_Z + 0.96);
        this.leds.setMatrixAt(li, m4);
        this.leds.setColorAt(li, new THREE.Color(Math.random() > 0.2 ? '#38d27a' : '#5aa2ff'));
        li++;
      }
    }
    r.add(this.leds);
    // The glass policy gateway every call passes through on its way to the wall.
    const glass = new THREE.Mesh(new THREE.CylinderGeometry(GATE_RADIUS, GATE_RADIUS, 1.3, 96, 1, true, -1.25, 2.5), this.gateGlass);
    glass.position.set(FOCUS.x, 0.65, FOCUS.z);
    glass.renderOrder = 2;
    const edge = new THREE.Mesh(new THREE.TorusGeometry(GATE_RADIUS, 0.035, 8, 120, 2.5), this.gateEdge);
    edge.rotation.set(-Math.PI / 2, 0, -Math.PI / 2 - 1.25);
    edge.position.set(FOCUS.x, 1.3, FOCUS.z);
    const posts = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.04, 0.04, 1.3, 8), this.std('#aab2bd', 0.3, 0.8), 13);
    for (let i = 0; i < 13; i++) { const a = -1.25 + (i / 12) * 2.5; m4.makeTranslation(FOCUS.x + Math.sin(a) * GATE_RADIUS, 0.65, FOCUS.z + Math.cos(a) * GATE_RADIUS); posts.setMatrixAt(i, m4); }
    r.add(glass, edge, posts);
    // Planters.
    for (const [x, z] of [[-21, -10], [21, -10], [-21, 18], [21, 18], [-9.5, -10.8], [9.5, -10.8]]) r.add(this.makePlant(x, z));
  }

  private makePlant(x: number, z: number) {
    const g = new THREE.Group();
    const pot = this.mesh(new THREE.CylinderGeometry(0.45, 0.35, 0.8, 20), this.std('#e9e6df', 0.5));
    pot.position.y = 0.4;
    g.add(pot);
    const leaf = this.std('#2f6b3f', 0.7);
    for (let i = 0; i < 9; i++) {
      const l = this.mesh(new THREE.SphereGeometry(0.22, 10, 8), leaf);
      const a = (i / 9) * Math.PI * 2;
      l.scale.set(0.5, 2.2, 0.25);
      l.position.set(Math.sin(a) * 0.22, 1.25 + (i % 3) * 0.15, Math.cos(a) * 0.22);
      l.rotation.set(Math.cos(a) * 0.5, a, Math.sin(a) * 0.5);
      g.add(l);
    }
    g.position.set(x, 0, z);
    g.scale.setScalar(1.4);
    return g;
  }

  /** Raised, carpeted tiers under each row of desks. */
  private buildTiers(rows: number) {
    this.tiers.children.forEach((c) => this.disposeObject(c));
    this.tiers.clear();
    this.tiers.userData.rows = rows;
    const a = MAX_ANGLE + 0.14;
    for (let k = 0; k < rows; k++) {
      const r = FIRST_ROW + k * ROW_SPACING;
      const inner = r - ROW_SPACING / 2, outer = r + ROW_SPACING / 2;
      const shape = new THREE.Shape();
      shape.absarc(0, 0, outer, -a - Math.PI / 2, a - Math.PI / 2, false);
      shape.absarc(0, 0, inner, a - Math.PI / 2, -a - Math.PI / 2, true);
      const h = (k + 1) * ROW_RISE;
      const geo = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false, curveSegments: 64 });
      geo.rotateX(-Math.PI / 2);
      const tier = this.mesh(geo, this.tierMat, false);
      tier.position.set(FOCUS.x, 0, FOCUS.z);
      this.tiers.add(tier);
      // A thin light line on each step edge.
      const lip = new THREE.Mesh(new THREE.TorusGeometry(inner, 0.02, 4, 128, 2 * a), new THREE.MeshBasicMaterial({ color: '#7fb2ff', transparent: true, opacity: 0.6, toneMapped: false }));
      lip.rotation.set(-Math.PI / 2, 0, -Math.PI / 2 - a);
      lip.position.set(FOCUS.x, h + 0.01, FOCUS.z);
      this.tiers.add(lip);
    }
    this.depth = FIRST_ROW + (rows - 1) * ROW_SPACING;
    const s = this.key.shadow.camera;
    const ext = this.depth + 8;
    s.left = -ext; s.right = ext; s.top = ext; s.bottom = -ext; s.near = 1; s.far = 120;
    s.updateProjectionMatrix();
    this.key.target.position.set(0, 0, FOCUS.z + this.depth / 2);
    if (!this.selected) this.resetCamera(true);
  }

  private applyTheme() {
    const d = this.dark;
    this.scene.background = new THREE.Color(d ? '#0a0d13' : '#e6e9ee');
    this.scene.fog = new THREE.Fog(d ? '#0a0d13' : '#e6e9ee', 60, 140);
    this.renderer.toneMappingExposure = d ? 0.9 : 1.0;
    this.hemi.intensity = d ? 0.2 : 0.6;
    this.key.intensity = d ? 0.5 : 1.6;
    this.scene.environmentIntensity = d ? 0.3 : 0.8;
    this.floorMat.color.set(d ? '#2a2f38' : '#c9ced6');
    this.tierMat.color.set(d ? '#1e2430' : '#384150');
  }

  private drawWall() {
    const snap = this.lastSnap;
    const c = this.wallCtx, W = c.canvas.width, H = c.canvas.height;
    const g = c.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#0d1420'); g.addColorStop(1, '#070b12');
    c.fillStyle = g; c.fillRect(0, 0, W, H);
    c.textAlign = 'left'; c.textBaseline = 'top';
    c.fillStyle = '#e8eef7'; c.font = `700 54px ${FONT}`;
    c.fillText('AI Control Tower · Live operations', 64, 44);
    const health = this.estate === 'bad' ? STATE_META.error.color : this.estate === 'warn' ? STATE_META.waiting.color : STATE_META.idle.color;
    const healthText = this.estate === 'bad' ? 'Incidents in progress' : this.estate === 'warn' ? 'Attention needed' : 'All systems normal';
    c.fillStyle = health; c.beginPath(); c.arc(W - 520, 72, 16, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#cfd6e2'; c.font = `600 38px ${FONT}`; c.fillText(healthText, W - 490, 50);
    if (!snap) { c.fillStyle = '#7e8ea3'; c.font = `500 34px ${FONT}`; c.fillText('Waiting for telemetry…', 64, 160); this.wallTex.needsUpdate = true; return; }
    c.fillStyle = '#7e8ea3'; c.font = `500 30px ${FONT}`;
    c.fillText(`Updated ${new Date(snap.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`, 64, 112);
    const live = snap.counts.working + snap.counts.idle + snap.counts.waiting + snap.counts.blocked + snap.counts.error;
    const s = snap.summary ?? {}, gd = snap.guard ?? {};
    const fmt = (v: unknown, d = 0) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
    const tiles: [string, string, string?][] = [
      ['Agents live', fmt(live)],
      ['Events / min', fmt(snap.eventsPerMinute, 1)],
      ['Runs, last hour', fmt(s.runs)],
      ['Success rate', s.success_rate == null ? '—' : `${(s.success_rate * 100).toFixed(1)}%`, s.success_rate != null && s.success_rate < 0.95 ? STATE_META.waiting.color : undefined],
      ['Blocked, last hour', fmt(gd.blocked), gd.blocked ? STATE_META.blocked.color : undefined],
      ['Waiting for a person', fmt(gd.waiting_for_person), gd.waiting_for_person ? STATE_META.waiting.color : undefined]
    ];
    const tw = (W - 128 - 5 * 28) / 6;
    tiles.forEach(([label, value, color], i) => {
      const x = 64 + i * (tw + 28), y = 180;
      c.fillStyle = '#121c2b'; roundRect(c, x, y, tw, 180, 18); c.fill();
      c.fillStyle = '#8ea0b7'; c.font = `500 28px ${FONT}`; c.fillText(label, x + 26, y + 24);
      c.fillStyle = color ?? '#ffffff'; c.font = `700 72px ${FONT}`; c.fillText(value, x + 26, y + 72);
    });
    // Activity chart, last 30 minutes, stacked by outcome.
    const cx = 64, cy = 400, cw = Math.round(W * 0.62), chH = H - cy - 48;
    c.fillStyle = '#121c2b'; roundRect(c, cx, cy, cw, chH, 18); c.fill();
    c.fillStyle = '#8ea0b7'; c.font = `500 28px ${FONT}`; c.fillText('Activity, last 30 minutes', cx + 26, cy + 20);
    const series: ['ok' | 'allowed' | 'blocked' | 'errors', string][] = [['ok', STATE_META.working.color], ['allowed', STATE_META.idle.color], ['blocked', STATE_META.blocked.color], ['errors', STATE_META.error.color]];
    const max = Math.max(4, ...snap.perMinute.map((b) => b.ok + b.allowed + b.blocked + b.errors));
    const bw = (cw - 52) / Math.max(1, snap.perMinute.length), base = cy + chH - 24, top = cy + 72;
    snap.perMinute.forEach((b, i) => {
      let acc = 0;
      for (const [k, col] of series) {
        const v = b[k];
        if (!v) continue;
        const h0 = (acc / max) * (base - top), h1 = ((acc + v) / max) * (base - top);
        c.fillStyle = col; c.fillRect(cx + 26 + i * bw + 3, base - h1, bw - 6, Math.max(1, h1 - h0 - 2));
        acc += v;
      }
    });
    // State breakdown.
    const sx = cx + cw + 28, sw = W - sx - 64;
    c.fillStyle = '#121c2b'; roundRect(c, sx, cy, sw, chH, 18); c.fill();
    c.fillStyle = '#8ea0b7'; c.font = `500 28px ${FONT}`; c.fillText('Agents by live state', sx + 26, cy + 20);
    const states: LiveState[] = ['working', 'idle', 'waiting', 'blocked', 'error', 'paused', 'offline'];
    const total = Math.max(1, snap.agents.length);
    let bx = sx + 26;
    for (const st of states) { const w = (snap.counts[st] / total) * (sw - 52); if (w > 0) { c.fillStyle = STATE_META[st].color; c.fillRect(bx, cy + 68, Math.max(0, w - 3), 20); bx += w; } }
    // Two columns of four so the labels stay legible on the wall.
    const rowH = (chH - 110) / 4, colW = (sw - 52) / 2;
    states.forEach((st, i) => {
      const x0 = sx + 26 + Math.floor(i / 4) * colW, y = cy + 104 + (i % 4) * rowH;
      c.fillStyle = STATE_META[st].color; c.beginPath(); c.arc(x0 + 10, y + 13, 8, 0, Math.PI * 2); c.fill();
      c.fillStyle = '#cfd6e2'; c.font = `500 24px ${FONT}`; c.fillText(STATE_META[st].label === 'Waiting for a person' ? 'Waiting' : STATE_META[st].label, x0 + 28, y);
      c.fillStyle = '#ffffff'; c.font = `700 24px ${FONT}`; c.textAlign = 'right'; c.fillText(String(snap.counts[st]), x0 + colW - 24, y); c.textAlign = 'left';
    });
    this.wallTex.needsUpdate = true;
  }

  // ---------- stations ----------

  private makeStation(a: LiveAgent): Station {
    const h = hash(a.agent_id + (a.name ?? ''));
    const group = new THREE.Group();

    // Desk, with a light strip on the operator's edge that shows the state.
    const legMat = this.std('#9aa3ae', 0.3, 0.8);
    const deskTop = this.mesh(new THREE.BoxGeometry(1.7, 0.05, 0.8), this.std('#d9dde3', 0.45));
    deskTop.position.set(0, 0.74, 0.62);
    const panel = this.mesh(new THREE.BoxGeometry(1.7, 0.6, 0.04), this.std('#4b5563', 0.6, 0.2));
    panel.position.set(0, 0.42, 1.0);
    const sides = [-0.82, 0.82].map((x) => { const l = this.mesh(new THREE.BoxGeometry(0.05, 0.72, 0.74), legMat); l.position.set(x, 0.36, 0.62); return l; });
    const led = new THREE.MeshStandardMaterial({ color: '#111111', emissive: STATE_META[a.state].color, emissiveIntensity: 2 });
    const strip = new THREE.Mesh(new THREE.BoxGeometry(1.66, 0.025, 0.02), led);
    strip.position.set(0, 0.725, 0.215);
    const kb = this.mesh(new THREE.BoxGeometry(0.46, 0.02, 0.15), this.std('#2a2f36', 0.5));
    kb.position.set(0, 0.775, 0.42);
    const mouse = this.mesh(new THREE.BoxGeometry(0.06, 0.025, 0.1), this.std('#2a2f36', 0.5));
    mouse.position.set(0.34, 0.775, 0.42);
    group.add(deskTop, panel, ...sides, strip, kb, mouse);
    // Dual monitors facing the operator.
    const screens: THREE.MeshBasicMaterial[] = [];
    const bezelMat = this.std('#15181d', 0.4, 0.5);
    [-0.36, 0.36].forEach((x, i) => {
      const mon = new THREE.Group();
      const bezel = this.mesh(new THREE.BoxGeometry(0.66, 0.4, 0.03), bezelMat);
      const mat = new THREE.MeshBasicMaterial({ map: this.tex['screen-idle'], toneMapped: false });
      const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.62, 0.36), mat);
      scr.position.z = -0.017; scr.rotation.y = Math.PI;
      const stand = this.mesh(new THREE.BoxGeometry(0.04, 0.24, 0.03), legMat);
      stand.position.set(0, -0.28, 0.03);
      const foot = this.mesh(new THREE.BoxGeometry(0.22, 0.015, 0.16), legMat);
      foot.position.set(0, -0.395, 0.03);
      mon.add(bezel, scr, stand, foot);
      mon.position.set(x, 1.17, 0.82);
      mon.rotation.y = i ? -0.2 : 0.2;
      group.add(mon);
      screens.push(mat);
    });
    // Office chair.
    const chair = new THREE.Group();
    const fabric = this.std('#1f2329', 0.85);
    const seat = this.mesh(new THREE.BoxGeometry(0.5, 0.08, 0.48), fabric); seat.position.y = 0.47;
    const backrest = this.mesh(new THREE.BoxGeometry(0.48, 0.6, 0.07), fabric); backrest.position.set(0, 0.86, -0.25); backrest.rotation.x = -0.12;
    const col = this.mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.36, 8), legMat); col.position.y = 0.26;
    chair.add(seat, backrest, col);
    for (let i = 0; i < 5; i++) { const sp = this.mesh(new THREE.BoxGeometry(0.04, 0.03, 0.32), legMat); const ang = (i / 5) * Math.PI * 2; sp.position.set(Math.sin(ang) * 0.14, 0.06, Math.cos(ang) * 0.14); sp.rotation.y = ang; chair.add(sp); }
    group.add(chair);

    // The operator, in business attire.
    const suit = this.std(pick(SUITS, h, 0), 0.75);
    const shirt = this.std(pick(SHIRTS, h, 3), 0.7);
    const tie = this.std(pick(TIES, h, 6), 0.55);
    const skin = this.std(pick(SKIN, h, 9), 0.65);
    const hairMat = this.std(pick(HAIR, h, 12), 0.8);
    const trousers = this.std(new THREE.Color(pick(SUITS, h, 0)).multiplyScalar(0.85), 0.75);
    const shoes = this.std('#141414', 0.35, 0.2);
    const longHair = (h >>> 15) % 3 === 0;
    const glasses = (h >>> 17) % 3 === 0;
    const headset = (h >>> 19) % 2 === 0;
    const noTie = longHair && (h >>> 21) % 2 === 0;

    const person = new THREE.Group();
    const spine = new THREE.Group();
    person.add(spine);
    const torso = this.mesh(new THREE.CapsuleGeometry(0.17, 0.3, 6, 16), suit);
    torso.scale.set(1.25, 1, 0.78); torso.position.y = 0.3;
    const chest = this.mesh(new THREE.PlaneGeometry(0.1, 0.2), shirt);
    chest.position.set(0, 0.47, 0.128); chest.rotation.x = -0.15;
    spine.add(torso, chest);
    if (!noTie) { const t = this.mesh(new THREE.BoxGeometry(0.035, 0.2, 0.012), tie); t.position.set(0, 0.43, 0.137); t.rotation.x = -0.12; spine.add(t); }
    [-1, 1].forEach((sd) => { const lp = this.mesh(new THREE.BoxGeometry(0.05, 0.22, 0.01), suit); lp.position.set(sd * 0.05, 0.45, 0.135); lp.rotation.set(-0.15, 0, sd * 0.35); spine.add(lp); });
    const neck = this.mesh(new THREE.CylinderGeometry(0.048, 0.052, 0.1, 10), skin);
    neck.position.y = 0.6;
    spine.add(neck);
    const head = new THREE.Group();
    head.position.y = 0.64;
    const skull = this.mesh(new THREE.SphereGeometry(0.11, 20, 16), skin);
    skull.scale.set(0.88, 1.08, 0.96); skull.position.y = 0.12;
    const nose = this.mesh(new THREE.SphereGeometry(0.018, 8, 6), skin); nose.position.set(0, 0.11, 0.105);
    const ears = [-1, 1].map((sd) => { const e = this.mesh(new THREE.SphereGeometry(0.022, 8, 6), skin); e.scale.set(0.5, 1, 0.8); e.position.set(sd * 0.098, 0.12, 0); return e; });
    const hair = this.mesh(new THREE.SphereGeometry(0.118, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.52), hairMat);
    hair.scale.set(0.9, 1.08, 1.0); hair.position.set(0, 0.135, -0.008); hair.rotation.x = -0.18;
    head.add(skull, nose, ...ears, hair);
    if (longHair) { const back = this.mesh(new THREE.CapsuleGeometry(0.085, 0.14, 4, 10), hairMat); back.scale.set(1.15, 1, 0.6); back.position.set(0, 0.05, -0.06); head.add(back); }
    if (glasses) {
      const fm = this.std('#1a1a1a', 0.3, 0.5);
      [-0.04, 0.04].forEach((x) => { const rim = new THREE.Mesh(new THREE.TorusGeometry(0.025, 0.004, 6, 16), fm); rim.position.set(x, 0.13, 0.1); head.add(rim); });
    }
    if (headset) {
      const hm = this.std('#222222', 0.4, 0.3);
      const band = new THREE.Mesh(new THREE.TorusGeometry(0.115, 0.008, 6, 24, Math.PI), hm); band.position.y = 0.13; band.rotation.y = Math.PI / 2;
      const cupL = this.mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.025, 12), hm); cupL.rotation.z = Math.PI / 2; cupL.position.set(0.105, 0.11, 0);
      const mic = this.mesh(new THREE.CylinderGeometry(0.005, 0.005, 0.12, 6), hm); mic.rotation.set(Math.PI / 2, 0, 0.6); mic.position.set(0.08, 0.06, 0.06);
      head.add(band, cupL, mic);
    }
    spine.add(head);

    const arm = (sd: number): Limb => {
      const shoulder = new THREE.Group(); shoulder.position.set(sd * 0.225, 0.47, 0);
      const upper = this.mesh(new THREE.CapsuleGeometry(0.056, 0.22, 4, 10), suit); upper.position.y = -0.15;
      const elbow = new THREE.Group(); elbow.position.y = -0.29;
      const fore = this.mesh(new THREE.CapsuleGeometry(0.048, 0.2, 4, 10), suit); fore.position.y = -0.12;
      const cuff = this.mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.03, 10), shirt); cuff.position.y = -0.245;
      const hand = this.mesh(new THREE.SphereGeometry(0.045, 10, 8), skin); hand.scale.set(0.8, 1.2, 0.6); hand.position.y = -0.3;
      elbow.add(fore, cuff, hand);
      shoulder.add(upper, elbow);
      spine.add(shoulder);
      return { shoulder, elbow };
    };
    const armL = arm(1), armR = arm(-1);
    const cup = this.mesh(new THREE.CylinderGeometry(0.038, 0.032, 0.1, 14), this.std('#f4f4f4', 0.4));
    cup.position.set(0, -0.33, 0.05);
    armR.elbow.add(cup);

    const leg = (sd: number): Leg => {
      const hip = new THREE.Group(); hip.position.set(sd * 0.095, 0, 0);
      const thigh = this.mesh(new THREE.CapsuleGeometry(0.075, 0.32, 4, 10), trousers); thigh.position.y = -0.22;
      const knee = new THREE.Group(); knee.position.y = -0.45;
      const shin = this.mesh(new THREE.CapsuleGeometry(0.062, 0.34, 4, 10), trousers); shin.position.y = -0.22;
      const shoe = this.mesh(new THREE.BoxGeometry(0.1, 0.07, 0.25), shoes); shoe.position.set(0, -0.47, 0.05);
      knee.add(shin, shoe);
      hip.add(thigh, knee);
      person.add(hip);
      return { hip, knee };
    };
    const legL = leg(1), legR = leg(-1);
    const pelvis = this.mesh(new THREE.CapsuleGeometry(0.15, 0.08, 4, 12), trousers);
    pelvis.rotation.z = Math.PI / 2; pelvis.scale.set(1, 1.05, 0.85); pelvis.position.y = -0.02;
    person.add(pelvis);
    group.add(person);

    const ring = new THREE.Mesh(new THREE.RingGeometry(0.6, 0.66, 40), new THREE.MeshBasicMaterial({ color: STATE_META[a.state].color, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2; ring.position.set(0, 0.012, -0.1);
    group.add(ring);
    const badge = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.tex.error, depthTest: false }));
    badge.scale.setScalar(0.42); badge.position.set(0, 2.15, 0.1); badge.visible = false; badge.renderOrder = 10;
    const label = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthTest: false }));
    label.renderOrder = 11; label.visible = this.showLabels;
    group.add(badge, label);
    const hit = new THREE.Mesh(new THREE.BoxGeometry(1.8, 2, 1.8), new THREE.MeshBasicMaterial({ visible: false }));
    hit.position.set(0, 1, 0.4); hit.userData.agentId = a.agent_id;
    group.add(hit);

    const st: Station = {
      id: a.agent_id, data: a, state: a.state, group, person, spine, head, armL, armR, legL, legR, cup, chair, screens, led, ring, badge, label, hit,
      pose: { ...STAND, ...SIT }, phase: (h % 1000) / 97, hop: 0, labelKey: ''
    };
    this.enterState(st, a.state);
    this.updateLabel(st);
    return st;
  }

  private updateLabel(s: Station) {
    const old = s.label.material.map;
    const { tex, aspect } = labelTexture(s.data.name, s.state);
    s.label.material.map = tex;
    s.label.material.needsUpdate = true;
    const h = 0.36;
    s.label.scale.set(h * aspect, h, 1);
    s.label.position.set(0, 2.4, 0.1);
    s.labelKey = `${s.data.name}|${s.state}`;
    old?.dispose();
  }

  private enterState(s: Station, state: LiveState) {
    s.state = state;
    const c = STATE_META[state].color;
    s.led.emissive.set(state === 'offline' ? '#000000' : c);
    (s.ring.material as THREE.MeshBasicMaterial).color.set(c);
    s.screens[0].map = this.tex[state === 'working' ? 'screen-code' : `screen-${state}`];
    s.screens[1].map = this.tex[`screen-${state}`];
    s.screens.forEach((m) => { m.color.set('#ffffff'); m.needsUpdate = true; });
    s.person.visible = state !== 'offline';
    s.cup.visible = state === 'idle';
    s.badge.visible = state === 'error' || state === 'blocked' || state === 'waiting';
    if (s.badge.visible) { s.badge.material.map = this.tex[state]; s.badge.material.needsUpdate = true; }
  }

  // ---------- animation ----------

  private animate(s: Station, t: number, dt: number) {
    const p: Pose = { ...STAND };
    const ph = t + s.phase;
    const sit = () => Object.assign(p, SIT);
    switch (s.state) {
      case 'working': {
        // Seated, typing, eyes moving between the two monitors.
        sit();
        p.spineX = 0.14;
        p.shLx = -0.55; p.shRx = -0.55; p.shLz = 0.12; p.shRz = -0.12;
        p.elL = -1.05 + Math.sin(ph * 18) * 0.06; p.elR = -1.05 + Math.sin(ph * 18 + 2) * 0.06;
        const glance = Math.sin(ph * 0.35);
        p.headY = glance > 0.6 ? 0.28 : glance < -0.6 ? -0.28 : 0;
        p.headX = 0.08 + Math.sin(ph * 5) * 0.015;
        p.spineZ = Math.sin(ph * 0.4) * 0.02;
        break;
      }
      case 'idle': {
        // Standing beside the desk with a coffee, sipping now and then.
        p.px = -1.05; p.pz = 0.35; p.yaw = 0.75;
        p.shRx = -0.35; p.shRz = -0.12; p.elR = -1.45;
        p.shLx = 0.02; p.shLz = 0.1;
        const sip = ph % 7 < 1.3;
        if (sip) { p.elR = -2.25; p.shRx = -0.55; p.headX = -0.18; }
        p.spineZ = Math.sin(ph * 0.5) * 0.03;
        p.headY = sip ? 0 : Math.sin(ph * 0.3) * 0.5;
        p.hipL = Math.sin(ph * 0.5) * 0.04;
        p.chairZ = 0.1;
        break;
      }
      case 'waiting': {
        // Standing behind the chair, arms folded, checking the time.
        p.pz = -0.75;
        p.shLx = -0.45; p.shLz = -0.35; p.elL = -1.9;
        p.shRx = -0.4; p.shRz = 0.35; p.elR = -1.95;
        const watch = ph % 6 < 1.6;
        if (watch) { p.shLx = -0.9; p.shLz = -0.15; p.elL = -1.5; p.headX = 0.45; p.headY = 0.2; }
        else { p.headX = -0.05; p.headY = Math.sin(ph * 0.25) * 0.3; }
        p.kneeR = Math.max(0, Math.sin(ph * 6)) * 0.12; p.hipR = -p.kneeR * 0.4;
        break;
      }
      case 'blocked': {
        // Seated, leaning back with a palms-up shrug at the blocked call.
        sit();
        p.spineX = -0.15;
        p.shLx = -0.7; p.shLz = 0.55; p.elL = -1.4;
        p.shRx = -0.7; p.shRz = -0.55; p.elR = -1.4;
        p.headX = -0.05; p.headY = Math.sin(ph * 0.6) * 0.15;
        break;
      }
      case 'error': {
        // Up out of the chair, leaning on the desk with both hands, shaking the head.
        p.pz = 0.02; p.spineX = 0.5;
        p.shLx = -1.05; p.shRx = -1.05; p.shLz = 0.2; p.shRz = -0.2; p.elL = -0.25; p.elR = -0.25;
        p.headX = 0.25; p.headY = Math.sin(ph * 2.6) * 0.3;
        p.hipL = -0.08; p.hipR = -0.08;
        p.chairZ = -0.55; p.chairYaw = 0.5;
        break;
      }
      case 'paused': {
        // Seated back from the desk, arms folded, on hold.
        sit();
        p.pz = -0.22; p.chairZ = -0.22;
        p.spineX = -0.2;
        p.shLx = -0.45; p.shLz = -0.35; p.elL = -1.9; p.shRx = -0.4; p.shRz = 0.35; p.elR = -1.95;
        p.headX = 0.3 + Math.sin(ph * 0.8) * 0.02;
        break;
      }
      case 'offline': {
        p.chairZ = 0.12;
        break;
      }
    }
    // A brief nod when a run completes.
    if (s.hop > 0) { s.hop = Math.max(0, s.hop - dt * 1.6); p.headX += Math.sin(s.hop * Math.PI) * 0.15; }

    const q = s.pose;
    (Object.keys(p) as (keyof Pose)[]).forEach((k) => { q[k] = damp(q[k], p[k], 7, dt); });
    s.person.position.set(q.px, q.y, q.pz);
    s.person.rotation.y = q.yaw;
    s.spine.rotation.set(q.spineX, 0, q.spineZ);
    s.head.rotation.set(q.headX, q.headY, 0);
    s.armL.shoulder.rotation.set(q.shLx, 0, q.shLz); s.armL.elbow.rotation.x = q.elL;
    s.armR.shoulder.rotation.set(q.shRx, 0, q.shRz); s.armR.elbow.rotation.x = q.elR;
    s.legL.hip.rotation.x = q.hipL; s.legL.knee.rotation.x = q.kneeL;
    s.legR.hip.rotation.x = q.hipR; s.legR.knee.rotation.x = q.kneeR;
    s.chair.position.z = q.chairZ; s.chair.rotation.y = q.chairYaw;

    // State cues: LED strip, screen flash, floor ring, badge.
    const pulse = s.state === 'error' ? (Math.sin(ph * 9) > 0 ? 1 : 0.25) : s.state === 'blocked' || s.state === 'waiting' ? 0.65 + Math.sin(ph * 3) * 0.35 : 1;
    s.led.emissiveIntensity = s.state === 'offline' ? 0 : 1.6 * pulse + 0.3;
    if (s.state === 'error') s.screens.forEach((m) => m.color.setScalar(0.55 + 0.45 * pulse));
    const ringMat = s.ring.material as THREE.MeshBasicMaterial;
    ringMat.opacity = this.hovered === s.id ? 0.95 : s.state === 'offline' ? 0.15 : 0.3 + pulse * 0.25;
    if (s.badge.visible) s.badge.position.y = 2.12 + Math.sin(ph * 2.5) * 0.04;
    s.label.position.y = s.badge.visible ? 2.5 : 2.4;
    // Labels and badges right next to the camera would fill the screen: hide them.
    const near = s.group.position.distanceTo(this.camera.position) < 4.2 && this.selected !== s.id;
    s.label.visible = this.showLabels && !near;
    if (near) s.badge.visible = false;
    else if (s.state === 'error' || s.state === 'blocked' || s.state === 'waiting') s.badge.visible = true;
  }

  private playEvent(ev: LiveEvent) {
    const s = ev.agent_id ? this.stations.get(ev.agent_id) : null;
    if (!s || this.packets.length > 240) return;
    const from = s.group.localToWorld(new THREE.Vector3(0, 1.2, 0.85));
    let color = STATE_META.working.color;
    let kind: Packet['kind'] = 'wall';
    if (ev.kind === 'run') {
      if (ev.outcome === 'error') { color = STATE_META.error.color; kind = 'fail'; }
      else s.hop = 1;
    } else if (ev.outcome === 'deny' || ev.outcome === 'throttle') { color = STATE_META.blocked.color; kind = 'bounce'; }
    else if (ev.outcome === 'require_approval') color = STATE_META.waiting.color;
    else if (ev.outcome === 'redact') color = '#b18cff';
    else color = STATE_META.idle.color;
    const dir = from.clone().sub(FOCUS).setY(0).normalize();
    const gatePt = FOCUS.clone().addScaledVector(dir, GATE_RADIUS).setY(0.9);
    const to = kind === 'wall' ? new THREE.Vector3((Math.random() - 0.5) * (WALL_W - 4), WALL_Y + 1 + Math.random() * (WALL_H - 2), WALL_Z + 0.2)
      : kind === 'bounce' ? gatePt
      : from.clone().lerp(gatePt, 0.55).setY(0.4);
    const ctrl = from.clone().lerp(to, 0.5);
    ctrl.y = Math.max(from.y, to.y) + 1.5 + Math.random();
    const mesh = new THREE.Mesh(this.packetGeo, new THREE.MeshBasicMaterial({ color, toneMapped: false }));
    mesh.position.copy(from);
    this.scene.add(mesh);
    this.packets.push({ mesh, from, to, ctrl, t: 0, dur: kind === 'bounce' ? 0.9 : 1.4 + Math.random() * 0.4, kind, bounced: false, color: new THREE.Color(color) });
  }

  private wave(at: THREE.Vector3, color: THREE.Color, size = 1, face?: THREE.Vector3) {
    if (this.waves.length > 40) return;
    const m = new THREE.Mesh(new THREE.RingGeometry(0.15, 0.22, 32), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false, toneMapped: false }));
    m.position.copy(at);
    if (face) m.lookAt(at.clone().add(face)); else m.lookAt(this.camera.position);
    this.scene.add(m);
    this.waves.push({ mesh: m, t: 0, size });
  }

  private loop = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    if (document.hidden) return;
    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.step(dt, this.clock.elapsedTime);
    this.renderer.render(this.scene, this.camera);
  };

  /** Advance the world by dt seconds. */
  step(dt: number, t: number) {
    const now = performance.now();
    if (this.queue.length) {
      const due = this.queue.filter((q) => q.at <= now);
      if (due.length) { this.queue = this.queue.filter((q) => q.at > now); due.forEach((q) => this.playEvent(q.ev)); }
    }
    for (const s of this.stations.values()) this.animate(s, t, dt);
    this.tex['screen-code'].offset.y = (t * 0.08) % 1;

    const tmp = new THREE.Vector3();
    this.packets = this.packets.filter((p) => {
      p.t += dt / p.dur;
      const k = Math.min(1, p.t);
      const a = (1 - k) * (1 - k), b = 2 * (1 - k) * k, c = k * k;
      tmp.set(0, 0, 0).addScaledVector(p.from, a).addScaledVector(p.ctrl, b).addScaledVector(p.to, c);
      p.mesh.position.copy(tmp);
      if (k >= 1) {
        if (p.kind === 'bounce' && !p.bounced) {
          // Stopped at the policy gateway: flash the glass and return to the agent.
          p.bounced = true; this.gateFlash = 1; this.flashColor.copy(p.color);
          this.wave(p.to.clone(), p.color, 0.6, p.to.clone().sub(FOCUS).setY(0));
          const back = p.from.clone(); p.from = p.to.clone(); p.to = back;
          p.ctrl = p.from.clone().lerp(p.to, 0.5); p.ctrl.y += 1; p.t = 0; p.dur = 0.8;
          return true;
        }
        if (p.kind === 'fail') this.wave(tmp.clone(), p.color, 0.6);
        if (p.kind === 'wall') { this.wallPulse = 1; if (Math.random() < 0.35) this.wave(tmp.clone(), p.color, 0.45, new THREE.Vector3(0, 0, 1)); }
        this.scene.remove(p.mesh); (p.mesh.material as THREE.Material).dispose();
        return false;
      }
      return true;
    });
    this.waves = this.waves.filter((w) => {
      w.t += dt * 1.6;
      w.mesh.scale.setScalar((1 + w.t * 5) * w.size);
      (w.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.9 * (1 - w.t));
      if (w.t >= 1) { this.scene.remove(w.mesh); w.mesh.geometry.dispose(); (w.mesh.material as THREE.Material).dispose(); return false; }
      return true;
    });

    // Estate health on the wall accent strips; the gateway glass flashes on blocks.
    const health = this.estate === 'bad' ? STATE_META.error.color : this.estate === 'warn' ? STATE_META.waiting.color : STATE_META.idle.color;
    this.wallPulse = Math.max(0, this.wallPulse - dt * 2);
    this.accent.color.set(health).multiplyScalar(0.75 + 0.25 * Math.sin(t * (this.estate === 'bad' ? 6 : 1.5)) + this.wallPulse * 0.3);
    this.gateFlash = Math.max(0, this.gateFlash - dt * 1.4);
    this.gateEdge.color.set('#5aa2ff').lerp(this.flashColor, this.gateFlash);
    this.gateGlass.color.set('#a9c8ff').lerp(this.flashColor, this.gateFlash);
    this.gateGlass.opacity = 0.14 + this.gateFlash * 0.3;
    this.ledTimer += dt;
    if (this.ledTimer > 0.25) {
      this.ledTimer = 0;
      const col = new THREE.Color();
      for (let i = 0; i < 12; i++) { const idx = Math.floor(Math.random() * this.leds.count); this.leds.setColorAt(idx, col.set(Math.random() > 0.15 ? '#38d27a' : Math.random() > 0.5 ? '#5aa2ff' : '#0f1a12')); }
      if (this.leds.instanceColor) this.leds.instanceColor.needsUpdate = true;
    }

    if (this.selected) {
      const s = this.stations.get(this.selected);
      if (s) { s.group.localToWorld(this.selRing.position.set(0, 0.02, 0.2)); this.selRing.rotation.z += dt * 0.5; }
    }
    // Camera: eased moves to goals, and a slow left-right sweep when auto rotate is on.
    if (this.focusTarget) { this.controls.target.lerp(this.focusTarget, 1 - Math.exp(-4 * dt)); if (this.controls.target.distanceTo(this.focusTarget) < 0.02) this.focusTarget = null; }
    if (this.camGoal) { this.camera.position.lerp(this.camGoal, 1 - Math.exp(-3 * dt)); if (this.camera.position.distanceTo(this.camGoal) < 0.03) { this.camGoal = null; this.idleSince = t; } }
    if (this.autoRotate && !this.selected && !this.interacting && !this.camGoal && t - this.idleSince > 1.5) {
      const off = this.camera.position.clone().sub(this.controls.target);
      const sph = new THREE.Spherical().setFromVector3(off);
      const goal = this.swayBase + Math.sin((t - this.idleSince - 1.5) * 0.07) * 0.55;
      sph.theta = damp(sph.theta, goal, 1.5, dt);
      off.setFromSpherical(sph);
      this.camera.position.copy(this.controls.target).add(off);
    }
    if (this.pointerDirty) { this.pointerDirty = false; this.pick(); }
    this.controls.update(dt);
  }

  // ---------- picking ----------

  private pick(): string | null {
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects([...this.stations.values()].map((s) => s.hit), false);
    const id = (hits[0]?.object.userData.agentId as string | undefined) ?? null;
    if (id !== this.hovered) {
      this.hovered = id;
      this.renderer.domElement.style.cursor = id ? 'pointer' : 'grab';
      this.opts.onHover(id);
    }
    return id;
  }

  private setPointer(e: PointerEvent) {
    const r = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  }
  private onMove = (e: PointerEvent) => { this.setPointer(e); this.pointerDirty = true; };
  private onLeave = () => { this.pointer.set(9, 9); this.pointerDirty = true; };
  private onDown = (e: PointerEvent) => { this.downAt = { x: e.clientX, y: e.clientY }; };
  private onUp = (e: PointerEvent) => {
    if (Math.hypot(e.clientX - this.downAt.x, e.clientY - this.downAt.y) > 5) return;
    this.setPointer(e);
    const id = this.pick();
    this.select(id);
    this.opts.onSelect(id);
  };
  private onControlStart = () => { this.focusTarget = null; this.camGoal = null; this.interacting = true; };
  private onControlEnd = () => { this.interacting = false; this.idleSince = this.clock.elapsedTime; this.swayBase = this.controls.getAzimuthalAngle(); };

  private resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private disposeObject(o: THREE.Object3D) {
    const shared = new Set<THREE.Texture>([...Object.values(this.tex), this.wallTex]);
    o.traverse((c: any) => {
      if (c.geometry && c.geometry !== this.packetGeo) c.geometry.dispose();
      const mats = Array.isArray(c.material) ? c.material : c.material ? [c.material] : [];
      for (const m of mats) { if (m.map && !shared.has(m.map)) m.map.dispose(); m.dispose(); }
    });
  }
}

export function webglAvailable(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
  } catch { return false; }
}
