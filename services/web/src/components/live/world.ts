// The 3D live world: a floating island with a control tower at its centre and one cartoon
// robot per agent at its own workstation. Each robot acts out its live state (working,
// idle, waiting, blocked, error, paused, not live), and every run or gateway decision
// becomes a packet that flies from the agent to the tower or bounces off the guardrail ring.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { STATE_META, type LiveAgent, type LiveEvent, type LiveState } from '../../lib/live';

export interface WorldOptions {
  dark: boolean;
  onSelect: (agentId: string | null) => void;
  onHover: (agentId: string | null) => void;
}

const BODY_COLORS = ['#ff8a5b', '#5bc0eb', '#9bc53d', '#fde74c', '#c879ff', '#ff5d8f', '#3dd6b5', '#ffa630', '#7d8cff', '#f25f5c'];
const RING_SPACING = 3.6;
const FIRST_RING = 9.5;
const TOWER_TOP = new THREE.Vector3(0, 9.2, 0);
const GUARD_RADIUS = 6;

function hash(s: string) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const lerp = THREE.MathUtils.lerp;
const damp = (a: number, b: number, k: number, dt: number) => lerp(a, b, 1 - Math.exp(-k * dt));

// ---------- shared resources ----------

function toonGradient() {
  const t = new THREE.DataTexture(new Uint8Array([90, 170, 255]), 3, 1, THREE.RedFormat);
  t.minFilter = THREE.NearestFilter; t.magFilter = THREE.NearestFilter; t.generateMipmaps = false; t.needsUpdate = true;
  return t;
}

function canvasTexture(w: number, h: number, draw: (c: CanvasRenderingContext2D) => void) {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d')!;
  draw(ctx);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function roundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
}

function bubbleTexture(symbol: string, bg: string, fg = '#ffffff') {
  return canvasTexture(128, 128, (c) => {
    c.fillStyle = 'rgba(0,0,0,0.25)'; c.beginPath(); c.arc(66, 68, 50, 0, Math.PI * 2); c.fill();
    c.fillStyle = bg; c.beginPath(); c.arc(64, 62, 50, 0, Math.PI * 2); c.fill();
    c.lineWidth = 6; c.strokeStyle = '#1b1b1f'; c.stroke();
    c.fillStyle = fg; c.font = 'bold 64px system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(symbol, 64, 66);
  });
}

function shieldTexture() {
  return canvasTexture(128, 128, (c) => {
    c.fillStyle = '#f2792b'; c.strokeStyle = '#1b1b1f'; c.lineWidth = 6;
    c.beginPath(); c.moveTo(64, 12); c.lineTo(108, 28); c.lineTo(104, 72); c.quadraticCurveTo(96, 104, 64, 118); c.quadraticCurveTo(32, 104, 24, 72); c.lineTo(20, 28); c.closePath();
    c.fill(); c.stroke();
    c.strokeStyle = '#fff'; c.lineWidth = 12; c.lineCap = 'round';
    c.beginPath(); c.moveTo(44, 48); c.lineTo(84, 88); c.moveTo(84, 48); c.lineTo(44, 88); c.stroke();
  });
}

function zTexture() {
  return canvasTexture(64, 64, (c) => {
    c.font = 'bold 48px system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.lineWidth = 6; c.strokeStyle = '#1b1b1f'; c.strokeText('Z', 32, 34);
    c.fillStyle = '#ffffff'; c.fillText('Z', 32, 34);
  });
}

function labelTexture(name: string, state: LiveState) {
  const meta = STATE_META[state];
  const font = '600 30px Inter, system-ui, sans-serif';
  const small = '500 22px Inter, system-ui, sans-serif';
  const probe = document.createElement('canvas').getContext('2d')!;
  probe.font = font;
  const shown = name.length > 26 ? name.slice(0, 25) + '…' : name;
  const w1 = probe.measureText(shown).width;
  probe.font = small;
  const w2 = probe.measureText(meta.label).width + 30;
  const W = Math.ceil(Math.max(w1, w2) + 36), H = 92;
  const tex = canvasTexture(W, H, (c) => {
    c.fillStyle = 'rgba(16,18,28,0.82)'; roundRect(c, 2, 2, W - 4, H - 4, 18); c.fill();
    c.fillStyle = '#fff'; c.font = font; c.textBaseline = 'top'; c.fillText(shown, 18, 10);
    c.fillStyle = meta.color; c.beginPath(); c.arc(27, 64, 8, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#d6d8e0'; c.font = small; c.fillText(meta.label, 42, 52);
  });
  return { tex, aspect: W / H };
}

// ---------- a cartoon robot ----------

interface Pose {
  y: number; tiltX: number; tiltZ: number; yaw: number; offX: number; offZ: number;
  headYaw: number; headPitch: number; headRoll: number;
  armLx: number; armLz: number; armRx: number; armRz: number; legL: number; legR: number;
  eyes: number; squash: number;
}
const basePose = (): Pose => ({ y: 0, tiltX: 0, tiltZ: 0, yaw: 0, offX: 0, offZ: 0, headYaw: 0, headPitch: 0, headRoll: 0, armLx: 0, armLz: 0.15, armRx: 0, armRz: -0.15, legL: 0, legR: 0, eyes: 1, squash: 1 });

interface Bot {
  id: string;
  data: LiveAgent;
  state: LiveState;
  station: THREE.Group;
  root: THREE.Group;
  body: THREE.Group;
  head: THREE.Group;
  armL: THREE.Group; armR: THREE.Group; legL: THREE.Group; legR: THREE.Group;
  eyes: THREE.Mesh[];
  smile: THREE.Mesh; frown: THREE.Mesh;
  antenna: THREE.MeshToonMaterial;
  bodyMats: THREE.MeshToonMaterial[];
  baseColors: THREE.Color[];
  screen: THREE.MeshBasicMaterial;
  screenMesh: THREE.Mesh;
  bars: THREE.Mesh[];
  ring: THREE.Mesh;
  shield: THREE.Mesh;
  icon: THREE.Sprite;
  label: THREE.Sprite;
  zs: THREE.Sprite[];
  hit: THREE.Mesh;
  pose: Pose;
  phase: number;
  hop: number;
  wave: number;
  nextWave: number;
  wander: { x: number; z: number; tx: number; tz: number; next: number };
  smokeAt: number;
  home: THREE.Vector3;
  labelKey: string;
}

export class World {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private clock = new THREE.Clock();
  private raf = 0;
  private ro: ResizeObserver;
  private bots = new Map<string, Bot>();
  private grad = toonGradient();
  private tex: Record<string, THREE.Texture>;
  private hemi: THREE.HemisphereLight;
  private sun: THREE.DirectionalLight;
  private sky: THREE.Mesh;
  private stars: THREE.Points;
  private island = new THREE.Group();
  private islandRadius = 0;
  private trees: THREE.Group[] = [];
  private clouds: THREE.Group[] = [];
  private beacon!: THREE.MeshToonMaterial;
  private beaconLight!: THREE.PointLight;
  private radar!: THREE.Group;
  private holoRing!: THREE.Mesh;
  private guardRing!: THREE.MeshBasicMaterial;
  private guardFlash = 0;
  private guardFlashColor = new THREE.Color('#f2792b');
  private towerPulse = 0;
  private packets: { mesh: THREE.Mesh; from: THREE.Vector3; to: THREE.Vector3; ctrl: THREE.Vector3; t: number; dur: number; kind: 'tower' | 'bounce' | 'fail' | 'pass'; bounced: boolean; color: THREE.Color }[] = [];
  private packetGeo = new THREE.OctahedronGeometry(0.18, 0);
  private waves: { mesh: THREE.Mesh; t: number }[] = [];
  private puffs: { mesh: THREE.Mesh; v: THREE.Vector3; t: number; life: number }[] = [];
  private puffGeo = new THREE.IcosahedronGeometry(0.2, 0);
  private queue: { at: number; ev: LiveEvent }[] = [];
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2(9, 9);
  private pointerDirty = false;
  private hovered: string | null = null;
  private selected: string | null = null;
  private selRing: THREE.Mesh;
  private focusTarget: THREE.Vector3 | null = null;
  private showLabels = true;
  private dark: boolean;
  private estate: 'ok' | 'warn' | 'bad' = 'ok';
  private downAt = { x: 0, y: 0 };
  private disposed = false;

  constructor(private container: HTMLElement, private opts: WorldOptions) {
    this.dark = opts.dark;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance', preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.domElement.className = 'live-3d-canvas';
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(42, 1, 0.5, 600);
    this.camera.position.set(0, 26, 40);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = 1.38;
    this.controls.minDistance = 6;
    this.controls.maxDistance = 140;
    this.controls.autoRotate = true;
    this.controls.autoRotateSpeed = 0.35;
    this.controls.target.set(0, 1.5, 0);

    this.tex = {
      error: bubbleTexture('!', '#e5484d'),
      waiting: bubbleTexture('?', '#f2b51d', '#1b1b1f'),
      blocked: shieldTexture(),
      z: zTexture()
    };

    // Sky dome with a vertical gradient, and stars for the night theme.
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(400, 32, 16), new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false,
      uniforms: { top: { value: new THREE.Color() }, bottom: { value: new THREE.Color() } },
      vertexShader: 'varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: 'uniform vec3 top; uniform vec3 bottom; varying vec3 vP; void main(){ float h = smoothstep(-0.25, 0.7, vP.y); gl_FragColor = vec4(mix(bottom, top, h), 1.0); }'
    }));
    this.scene.add(this.sky);
    const starPos: number[] = [];
    for (let i = 0; i < 900; i++) {
      const v = new THREE.Vector3().randomDirection();
      if (v.y < -0.05) v.y = -v.y;
      v.multiplyScalar(380);
      starPos.push(v.x, v.y, v.z);
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.Float32BufferAttribute(starPos, 3));
    this.stars = new THREE.Points(sg, new THREE.PointsMaterial({ color: '#ffffff', size: 1.6, sizeAttenuation: false, transparent: true, opacity: 0.85 }));
    this.scene.add(this.stars);

    this.hemi = new THREE.HemisphereLight('#ffffff', '#5a7a3a', 1.2);
    this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight('#ffffff', 2.2);
    this.sun.position.set(30, 50, 22);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0008;
    this.sun.shadow.normalBias = 0.04;
    this.scene.add(this.sun, this.sun.target);
    this.scene.add(this.island);

    this.buildTower();
    this.selRing = new THREE.Mesh(new THREE.RingGeometry(0.85, 1.05, 40), new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.9, side: THREE.DoubleSide }));
    this.selRing.rotation.x = -Math.PI / 2;
    this.selRing.visible = false;
    this.scene.add(this.selRing);
    this.buildIsland(FIRST_RING + 4);
    this.applyTheme();

    const el = this.renderer.domElement;
    el.addEventListener('pointermove', this.onMove);
    el.addEventListener('pointerdown', this.onDown);
    el.addEventListener('pointerup', this.onUp);
    el.addEventListener('pointerleave', this.onLeave);
    this.controls.addEventListener('start', this.onControlStart);

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
    this.loop();
  }

  // ---------- public API ----------

  setTheme(dark: boolean) { this.dark = dark; this.applyTheme(); }
  setAutoRotate(on: boolean) { this.controls.autoRotate = on; }
  setLabels(on: boolean) { this.showLabels = on; for (const b of this.bots.values()) b.label.visible = on; }

  resetCamera() {
    this.focusTarget = new THREE.Vector3(0, 1.5, 0);
    const d = this.islandRadius * 1.6 + 6;
    this.camera.position.set(0, d * 0.6, d);
  }

  select(id: string | null) {
    this.selected = id;
    const b = id ? this.bots.get(id) : null;
    this.selRing.visible = !!b;
    if (b) {
      const p = new THREE.Vector3();
      b.root.getWorldPosition(p);
      this.focusTarget = p.setY(1.2);
      const dir = new THREE.Vector3().subVectors(this.camera.position, this.controls.target).setY(0).normalize();
      const out = b.home.clone().setY(0).normalize();
      if (dir.dot(out) < 0.2) dir.copy(out);
      this.camera.position.copy(p).addScaledVector(dir, 10).setY(8);
    }
  }

  setAgents(agents: LiveAgent[]) {
    const keep = new Set(agents.map((a) => a.agent_id));
    for (const [id, b] of this.bots) if (!keep.has(id)) { this.island.remove(b.station); this.disposeObject(b.station); this.bots.delete(id); }
    // Rings of workstations around the tower; each ring holds as many as fit its circumference.
    const slots: THREE.Vector3[] = [];
    let ring = 0, left = agents.length;
    while (left > 0) {
      const r = FIRST_RING + ring * RING_SPACING;
      const cap = Math.max(6, Math.floor((2 * Math.PI * r) / 3.4));
      const n = Math.min(cap, left);
      const off = ring % 2 ? Math.PI / n : 0;
      for (let i = 0; i < n; i++) { const a = off + (i / n) * Math.PI * 2; slots.push(new THREE.Vector3(Math.sin(a) * r, 0, Math.cos(a) * r)); }
      left -= n; ring++;
    }
    const radius = Math.max(FIRST_RING, FIRST_RING + (ring - 1) * RING_SPACING) + 4.5;
    if (Math.abs(radius - this.islandRadius) > 0.01) this.buildIsland(radius);
    agents.forEach((a, i) => {
      let b = this.bots.get(a.agent_id);
      if (!b) { b = this.makeBot(a); this.bots.set(a.agent_id, b); this.island.add(b.station); }
      b.data = a;
      b.home.copy(slots[i]);
      b.station.position.copy(slots[i]);
      b.station.rotation.y = Math.atan2(slots[i].x, slots[i].z);
      if (b.state !== a.state) this.enterState(b, a.state);
      const key = `${a.name}|${a.state}`;
      if (key !== b.labelKey) this.updateLabel(b);
    });
    const c = { error: 0, blocked: 0, waiting: 0 };
    for (const a of agents) if (a.state in c) c[a.state as keyof typeof c]++;
    this.estate = c.error ? 'bad' : c.blocked || c.waiting ? 'warn' : 'ok';
    if (this.selected && !this.bots.has(this.selected)) { this.selected = null; this.selRing.visible = false; this.opts.onSelect(null); }
  }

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
    this.controls.dispose();
    this.disposeObject(this.scene);
    Object.values(this.tex).forEach((t) => t.dispose());
    this.grad.dispose();
    this.renderer.dispose();
    el.remove();
  }

  /** Render one frame at a given time (used by tests to look at a still). */
  renderOnce() { this.renderer.render(this.scene, this.camera); }

  // ---------- environment ----------

  private toon(color: THREE.ColorRepresentation, extra: Partial<THREE.MeshToonMaterialParameters> = {}) {
    return new THREE.MeshToonMaterial({ color, gradientMap: this.grad, ...extra });
  }

  private mesh(geo: THREE.BufferGeometry, mat: THREE.Material, shadow = true) {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = shadow; m.receiveShadow = true;
    return m;
  }

  private outline(m: THREE.Mesh, scale = 1.06) {
    const o = new THREE.Mesh(m.geometry, new THREE.MeshBasicMaterial({ color: '#1b1b1f', side: THREE.BackSide }));
    o.scale.setScalar(scale);
    o.raycast = () => {};
    m.add(o);
    return o;
  }

  private buildIsland(radius: number) {
    this.islandRadius = radius;
    this.island.children.filter((c) => c.userData.terrain).forEach((c) => { this.island.remove(c); this.disposeObject(c); });
    this.trees = [];
    const terrain = new THREE.Group();
    terrain.userData.terrain = true;
    // Grass top and a rocky underside so it reads as a floating island.
    const top = this.mesh(new THREE.CylinderGeometry(radius, radius * 0.97, 1.2, 72), this.toon('#7cc95a'), false);
    top.position.y = -0.6;
    const rim = this.mesh(new THREE.CylinderGeometry(radius * 0.97, radius * 0.9, 1.4, 72), this.toon('#a0714a'), false);
    rim.position.y = -1.9;
    const rock = this.mesh(facet(new THREE.ConeGeometry(radius * 0.9, radius * 0.9, 14, 3)), this.toon('#7a5638'), false);
    rock.position.y = -2.6 - radius * 0.45;
    rock.rotation.x = Math.PI;
    const rocks2 = this.mesh(facet(new THREE.ConeGeometry(radius * 0.4, radius * 0.5, 9, 2)), this.toon('#6a4a30'), false);
    rocks2.position.set(radius * 0.35, -2.6 - radius * 0.3, -radius * 0.2); rocks2.rotation.x = Math.PI;
    terrain.add(top, rim, rock, rocks2);
    // Plaza, guardrail ring and the paths the workstations sit on.
    const plaza = this.mesh(new THREE.CircleGeometry(GUARD_RADIUS + 0.8, 64), this.toon('#e9e1cf'), false);
    plaza.rotation.x = -Math.PI / 2; plaza.position.y = 0.01;
    terrain.add(plaza);
    for (let r = FIRST_RING; r <= radius - 3; r += RING_SPACING) {
      const path = this.mesh(new THREE.RingGeometry(r - 1.25, r + 1.25, 96), this.toon('#d8c9a3'), false);
      path.rotation.x = -Math.PI / 2; path.position.y = 0.02;
      terrain.add(path);
    }
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const spoke = this.mesh(new THREE.PlaneGeometry(1.4, radius - GUARD_RADIUS - 1), this.toon('#d8c9a3'), false);
      spoke.rotation.x = -Math.PI / 2; spoke.rotation.z = -a;
      const mid = (radius + GUARD_RADIUS) / 2;
      spoke.position.set(Math.sin(a) * mid, 0.015, Math.cos(a) * mid);
      terrain.add(spoke);
    }
    const posts = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.12, 0.14, 1, 8), this.toon('#f4f4f4'), 36);
    const m4 = new THREE.Matrix4();
    for (let i = 0; i < 36; i++) { const a = (i / 36) * Math.PI * 2; m4.makeTranslation(Math.sin(a) * GUARD_RADIUS, 0.5, Math.cos(a) * GUARD_RADIUS); posts.setMatrixAt(i, m4); }
    posts.castShadow = true;
    terrain.add(posts);
    const guard = new THREE.Mesh(new THREE.TorusGeometry(GUARD_RADIUS, 0.09, 8, 96), this.guardRing = new THREE.MeshBasicMaterial({ color: '#3ddc84', transparent: true, opacity: 0.9 }));
    guard.rotation.x = Math.PI / 2; guard.position.y = 1.0;
    terrain.add(guard);
    // Trees and flowers near the edge, kept clear of the workstation rings and the spokes.
    const rnd = mulberry(7);
    const treeCount = Math.round(radius * 2.2);
    for (let i = 0; i < treeCount; i++) {
      const a = rnd() * Math.PI * 2;
      const r = radius - 1.2 - rnd() * 1.8;
      const t = this.makeTree(rnd);
      t.position.set(Math.sin(a) * r, 0, Math.cos(a) * r);
      t.userData.phase = rnd() * 6;
      terrain.add(t); this.trees.push(t);
    }
    const flowerColors = ['#ff6b9a', '#ffd93d', '#ffffff', '#b28dff'];
    const flowers = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(0.12, 0), this.toon('#ffffff'), 140);
    for (let i = 0; i < 140; i++) {
      const a = rnd() * Math.PI * 2, r = GUARD_RADIUS + 1.6 + rnd() * (radius - GUARD_RADIUS - 2.4);
      m4.makeTranslation(Math.sin(a) * r, 0.1, Math.cos(a) * r);
      flowers.setMatrixAt(i, m4);
      flowers.setColorAt(i, new THREE.Color(flowerColors[i % 4]));
    }
    terrain.add(flowers);
    this.island.add(terrain);
    // Clouds drift around the island.
    this.clouds.forEach((c) => { this.scene.remove(c); this.disposeObject(c); });
    this.clouds = [];
    for (let i = 0; i < 9; i++) {
      const c = this.makeCloud(rnd);
      c.userData = { a: (i / 9) * Math.PI * 2, r: radius + 8 + rnd() * 14, y: -4 + rnd() * 18, s: 0.02 + rnd() * 0.03 };
      this.scene.add(c); this.clouds.push(c);
    }
    const s = this.sun.shadow.camera;
    s.left = -radius - 2; s.right = radius + 2; s.top = radius + 2; s.bottom = -radius - 2; s.near = 1; s.far = 140;
    s.updateProjectionMatrix();
    if (!this.selected) this.resetCamera();
  }

  private makeTree(rnd: () => number) {
    const g = new THREE.Group();
    const h = 1 + rnd() * 0.8;
    const trunk = this.mesh(new THREE.CylinderGeometry(0.14, 0.2, h, 6), this.toon('#8b5a2b'));
    trunk.position.y = h / 2;
    g.add(trunk);
    const round = rnd() > 0.5;
    const leaf = this.toon(['#3fa34d', '#5cb85c', '#2e8b57', '#79c267'][Math.floor(rnd() * 4)]);
    if (round) {
      const s = this.mesh(facet(new THREE.IcosahedronGeometry(0.9 + rnd() * 0.3, 1)), leaf);
      s.position.y = h + 0.6; g.add(s); this.outline(s, 1.05);
    } else {
      for (let k = 0; k < 3; k++) {
        const c = this.mesh(facet(new THREE.ConeGeometry(1 - k * 0.22, 1.1, 7)), leaf);
        c.position.y = h + 0.3 + k * 0.6; g.add(c);
      }
    }
    g.scale.setScalar(0.9 + rnd() * 0.6);
    return g;
  }

  private makeCloud(rnd: () => number) {
    const g = new THREE.Group();
    const mat = this.toon('#ffffff', { transparent: true, opacity: 0.95 });
    const n = 4 + Math.floor(rnd() * 3);
    for (let i = 0; i < n; i++) {
      const s = new THREE.Mesh(new THREE.IcosahedronGeometry(1.2 + rnd() * 1.1, 1), mat);
      s.position.set((i - n / 2) * 1.4, rnd() * 0.8, rnd() * 1.2);
      g.add(s);
    }
    g.scale.setScalar(1 + rnd() * 1.2);
    return g;
  }

  private buildTower() {
    const g = new THREE.Group();
    const base = this.mesh(new THREE.CylinderGeometry(2.6, 3, 0.8, 32), this.toon('#f1f1f1'));
    base.position.y = 0.4;
    const shaft = this.mesh(new THREE.CylinderGeometry(1, 1.5, 6, 24), this.toon('#ffffff'));
    shaft.position.y = 3.8; this.outline(shaft, 1.03);
    for (let i = 0; i < 3; i++) {
      const band = this.mesh(new THREE.CylinderGeometry(1.1 + (2 - i) * 0.12, 1.12 + (2 - i) * 0.12, 0.35, 24), this.toon('#ff6b4a'));
      band.position.y = 2 + i * 1.8; g.add(band);
    }
    const deck = this.mesh(new THREE.CylinderGeometry(2.2, 1.4, 0.5, 24), this.toon('#3b3f4e'));
    deck.position.y = 7;
    const cabin = new THREE.Mesh(new THREE.CylinderGeometry(2, 2, 1.4, 24, 1, true), new THREE.MeshToonMaterial({ color: '#7fd3ff', gradientMap: this.grad, transparent: true, opacity: 0.55, emissive: '#2a7fb5', emissiveIntensity: 0.4, side: THREE.DoubleSide }));
    cabin.position.y = 7.95;
    const roof = this.mesh(new THREE.ConeGeometry(2.4, 1.2, 24), this.toon('#3b3f4e'));
    roof.position.y = 9.2; this.outline(roof, 1.04);
    this.beacon = this.toon('#3ddc84', { emissive: '#3ddc84', emissiveIntensity: 1.2 });
    const beacon = this.mesh(new THREE.SphereGeometry(0.42, 20, 14), this.beacon, false);
    beacon.position.y = 10.1;
    this.beaconLight = new THREE.PointLight('#3ddc84', 6, 30, 1.6);
    this.beaconLight.position.y = 10.1;
    this.radar = new THREE.Group();
    const dish = this.mesh(new THREE.SphereGeometry(0.7, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2.4), this.toon('#e6e6e6', { side: THREE.DoubleSide }));
    dish.rotation.x = Math.PI / 2.2; dish.position.set(0, 0.5, 0.2);
    const stick = this.mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.8, 6), this.toon('#9a9a9a'));
    stick.position.y = 0.2;
    this.radar.add(dish, stick);
    this.radar.position.set(1.3, 9.4, 0);
    // A slowly turning holographic ring around the cabin.
    this.holoRing = new THREE.Mesh(new THREE.TorusGeometry(3, 0.05, 6, 80), new THREE.MeshBasicMaterial({ color: '#7fd3ff', transparent: true, opacity: 0.7 }));
    this.holoRing.position.y = 8;
    g.add(base, shaft, deck, cabin, roof, beacon, this.beaconLight, this.radar, this.holoRing);
    this.scene.add(g);
  }

  private applyTheme() {
    const d = this.dark;
    const u = (this.sky.material as THREE.ShaderMaterial).uniforms;
    u.top.value.set(d ? '#070b1f' : '#5fb4f0');
    u.bottom.value.set(d ? '#2b2d5c' : '#d9f1ff');
    this.stars.visible = d;
    this.hemi.color.set(d ? '#9aa8ff' : '#ffffff');
    this.hemi.groundColor.set(d ? '#1d2a3a' : '#5a7a3a');
    this.hemi.intensity = d ? 0.75 : 1.2;
    this.sun.color.set(d ? '#b8c4ff' : '#fff4e0');
    this.sun.intensity = d ? 0.9 : 2.2;
    this.scene.fog = new THREE.Fog(d ? '#1a1c3c' : '#cfeaff', 90, 260);
    for (const b of this.bots.values()) (b.screen.color as THREE.Color).set(STATE_META[b.state].color);
  }

  // ---------- robots ----------

  private makeBot(a: LiveAgent): Bot {
    const station = new THREE.Group();
    const root = new THREE.Group();
    station.add(root);
    const color = new THREE.Color(BODY_COLORS[hash(a.platform ?? a.agent_id) % BODY_COLORS.length]);
    const bodyMat = this.toon(color);
    const darkMat = this.toon(color.clone().multiplyScalar(0.7));
    const faceMat = this.toon('#fdfdfd');
    const black = new THREE.MeshBasicMaterial({ color: '#16161a' });
    const body = new THREE.Group();
    root.add(body);

    const torso = this.mesh(new THREE.CapsuleGeometry(0.4, 0.42, 6, 16), bodyMat);
    torso.position.y = 0.98; this.outline(torso);
    const belly = this.mesh(new THREE.SphereGeometry(0.26, 16, 12), faceMat);
    belly.scale.set(1, 1, 0.45); belly.position.set(0, 0.95, 0.33);
    const light = new THREE.Mesh(new THREE.SphereGeometry(0.07, 10, 8), new THREE.MeshBasicMaterial({ color: STATE_META[a.state].color }));
    light.position.set(0, 1.0, 0.44);
    body.add(torso, belly, light);

    const limb = (x: number, y: number, len: number, r: number, mat: THREE.Material, hand: boolean) => {
      const pivot = new THREE.Group();
      pivot.position.set(x, y, 0);
      const m = this.mesh(new THREE.CapsuleGeometry(r, len, 4, 10), mat);
      m.position.y = -len / 2 - r * 0.6;
      pivot.add(m);
      const end = this.mesh(new THREE.SphereGeometry(hand ? r * 1.35 : r * 1.4, 12, 8), hand ? faceMat : darkMat);
      end.position.y = -len - r * 1.2;
      if (!hand) { end.scale.set(1, 0.6, 1.4); end.position.z = 0.06; }
      pivot.add(end);
      return pivot;
    };
    const armL = limb(0.5, 1.22, 0.36, 0.1, bodyMat, true);
    const armR = limb(-0.5, 1.22, 0.36, 0.1, bodyMat, true);
    const legL = limb(0.18, 0.6, 0.28, 0.12, darkMat, false);
    const legR = limb(-0.18, 0.6, 0.28, 0.12, darkMat, false);
    body.add(armL, armR);
    root.add(legL, legR);

    const head = new THREE.Group();
    head.position.y = 1.42;
    const skull = this.mesh(new THREE.SphereGeometry(0.52, 24, 18), bodyMat);
    skull.scale.set(1.05, 0.92, 0.98); skull.position.y = 0.45; this.outline(skull, 1.05);
    const face = this.mesh(new THREE.SphereGeometry(0.4, 20, 14), faceMat);
    face.scale.set(1, 0.78, 0.45); face.position.set(0, 0.43, 0.32);
    const eyes = [0.15, -0.15].map((x) => {
      const e = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.09, 4, 8), black);
      e.position.set(x, 0.49, 0.48);
      const glint = new THREE.Mesh(new THREE.SphereGeometry(0.022, 6, 6), new THREE.MeshBasicMaterial({ color: '#ffffff' }));
      glint.position.set(0.02, 0.04, 0.04); e.add(glint);
      head.add(e);
      return e;
    });
    const smile = new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.022, 6, 16, Math.PI), black);
    smile.position.set(0, 0.35, 0.49); smile.rotation.z = Math.PI;
    const frown = new THREE.Mesh(new THREE.TorusGeometry(0.08, 0.022, 6, 16, Math.PI), black);
    frown.position.set(0, 0.3, 0.49); frown.visible = false;
    const cheekMat = new THREE.MeshBasicMaterial({ color: '#ff8fa3', transparent: true, opacity: 0.7 });
    [0.27, -0.27].forEach((x) => { const c = new THREE.Mesh(new THREE.CircleGeometry(0.06, 12), cheekMat); c.position.set(x, 0.37, 0.47); c.rotation.y = x > 0 ? 0.5 : -0.5; head.add(c); });
    const ears = [0.55, -0.55].map((x) => { const e = this.mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.12, 12), darkMat); e.rotation.z = Math.PI / 2; e.position.set(x, 0.45, 0); return e; });
    const stalk = this.mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.32, 6), this.toon('#555'));
    stalk.position.y = 1.02;
    const antenna = this.toon(STATE_META[a.state].color, { emissive: STATE_META[a.state].color, emissiveIntensity: 0.8 });
    const ball = this.mesh(new THREE.SphereGeometry(0.1, 12, 10), antenna, false);
    ball.position.y = 1.2;
    head.add(skull, face, smile, frown, ...ears, stalk, ball);
    body.add(head);

    // Workstation: desk, holographic screen, status pad.
    const desk = new THREE.Group();
    desk.position.set(1.15, 0, 0.55);
    desk.rotation.y = -0.65;
    const top = this.mesh(new THREE.BoxGeometry(1.3, 0.08, 0.65), this.toon('#c98b52'));
    top.position.y = 0.72;
    desk.add(top);
    for (const [x, z] of [[-0.58, -0.26], [0.58, -0.26], [-0.58, 0.26], [0.58, 0.26]]) {
      const leg = this.mesh(new THREE.BoxGeometry(0.07, 0.72, 0.07), this.toon('#8a5a32'));
      leg.position.set(x, 0.36, z); desk.add(leg);
    }
    const kb = this.mesh(new THREE.BoxGeometry(0.6, 0.04, 0.2), this.toon('#2f3340'));
    kb.position.set(0, 0.78, -0.12); desk.add(kb);
    const screen = new THREE.MeshBasicMaterial({ color: STATE_META[a.state].color, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false });
    const screenMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 0.62), screen);
    screenMesh.position.set(0, 1.25, 0.2);
    screenMesh.rotation.x = -0.12;
    const bars: THREE.Mesh[] = [];
    const barMat = new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false });
    for (let i = 0; i < 4; i++) {
      const bar = new THREE.Mesh(new THREE.PlaneGeometry(0.8, 0.05), barMat);
      bar.position.set(0, 0.2 - i * 0.13, 0.005);
      screenMesh.add(bar); bars.push(bar);
    }
    const proj = this.mesh(new THREE.CylinderGeometry(0.06, 0.08, 0.2, 8), this.toon('#2f3340'));
    proj.position.set(0, 0.86, 0.2);
    desk.add(screenMesh, proj);
    station.add(desk);

    const ring = new THREE.Mesh(new THREE.RingGeometry(0.62, 0.78, 36), new THREE.MeshBasicMaterial({ color: STATE_META[a.state].color, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.04;
    const pad = this.mesh(new THREE.CircleGeometry(0.62, 32), this.toon('#f4efe2'), false);
    pad.rotation.x = -Math.PI / 2; pad.position.y = 0.03;
    station.add(pad, ring);

    const shield = new THREE.Mesh(new THREE.IcosahedronGeometry(1.35, 1), new THREE.MeshBasicMaterial({ color: '#f2792b', transparent: true, opacity: 0.22, depthWrite: false }));
    const wire = new THREE.LineSegments(new THREE.WireframeGeometry(shield.geometry), new THREE.LineBasicMaterial({ color: '#ffb36b', transparent: true, opacity: 0.8 }));
    shield.add(wire);
    shield.position.y = 1.1; shield.visible = false;
    station.add(shield);

    const icon = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.tex.error, depthTest: false }));
    icon.scale.setScalar(0.75); icon.position.y = 3.3; icon.visible = false; icon.renderOrder = 10;
    station.add(icon);
    const zs = [0, 1, 2].map(() => { const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.tex.z, transparent: true, depthTest: false })); s.visible = false; s.renderOrder = 10; station.add(s); return s; });
    const label = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthTest: false }));
    label.renderOrder = 11; label.visible = this.showLabels;
    station.add(label);

    const hit = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 0.95, 2.8, 8), new THREE.MeshBasicMaterial({ visible: false }));
    hit.position.y = 1.4; hit.userData.agentId = a.agent_id;
    station.add(hit);

    const mats = [bodyMat, darkMat, faceMat];
    const bot: Bot = {
      id: a.agent_id, data: a, state: a.state, station, root, body, head, armL, armR, legL, legR, eyes, smile, frown, antenna,
      bodyMats: mats, baseColors: mats.map((m) => m.color.clone()), screen, screenMesh, bars, ring, shield, icon, label, zs, hit,
      pose: basePose(), phase: (hash(a.agent_id) % 1000) / 100, hop: 0, wave: 0, nextWave: 3 + Math.random() * 8,
      wander: { x: 0, z: 0, tx: 0, tz: 0, next: 2 + Math.random() * 5 }, smokeAt: 0, home: new THREE.Vector3(), labelKey: ''
    };
    (light.material as THREE.MeshBasicMaterial).userData.statusLight = true;
    bot.station.userData.light = light;
    this.enterState(bot, a.state);
    this.updateLabel(bot);
    return bot;
  }

  private updateLabel(b: Bot) {
    const old = b.label.material.map;
    const { tex, aspect } = labelTexture(b.data.name, b.state);
    b.label.material.map = tex;
    b.label.material.needsUpdate = true;
    const h = 0.55;
    b.label.scale.set(h * aspect, h, 1);
    b.label.position.y = 2.75;
    b.labelKey = `${b.data.name}|${b.state}`;
    old?.dispose();
  }

  private enterState(b: Bot, s: LiveState) {
    b.state = s;
    const c = STATE_META[s].color;
    b.screen.color.set(c);
    (b.ring.material as THREE.MeshBasicMaterial).color.set(c);
    b.antenna.color.set(c); b.antenna.emissive.set(c);
    ((b.station.userData.light as THREE.Mesh | undefined)?.material as THREE.MeshBasicMaterial | undefined)?.color.set(c);
    const grey = s === 'paused' || s === 'offline';
    b.bodyMats.forEach((m, i) => {
      const base = b.baseColors[i];
      if (grey) { const l = base.r * 0.3 + base.g * 0.59 + base.b * 0.11; m.color.setRGB(l, l, l).lerp(base, 0.15); } else m.color.copy(base);
      m.transparent = s === 'offline'; m.opacity = s === 'offline' ? 0.55 : 1; m.needsUpdate = true;
    });
    b.antenna.emissiveIntensity = grey ? 0 : 0.8;
    b.shield.visible = s === 'blocked';
    b.icon.visible = s === 'error' || s === 'waiting' || s === 'blocked';
    if (b.icon.visible) { b.icon.material.map = this.tex[s]; b.icon.material.needsUpdate = true; }
    b.zs.forEach((z) => (z.visible = s === 'paused'));
    b.smile.visible = s !== 'error' && s !== 'blocked';
    b.frown.visible = !b.smile.visible;
    b.screenMesh.visible = s !== 'offline' && s !== 'paused';
    b.wander.tx = 0; b.wander.tz = 0;
  }

  // ---------- animation ----------

  private animateBot(b: Bot, t: number, dt: number) {
    const p = basePose();
    const ph = t + b.phase;
    const breathe = Math.sin(ph * 2) * 0.02;
    // Blink every few seconds.
    const blink = (ph % 4.3) < 0.12 ? 0.1 : 1;
    switch (b.state) {
      case 'working': {
        // Turned to the desk, typing fast, head bobbing to the screen.
        p.yaw = -0.75; p.offX = 0.15; p.offZ = 0.05;
        p.tiltX = 0.12;
        p.armLx = -1.25 + Math.sin(ph * 22) * 0.18; p.armRx = -1.25 + Math.sin(ph * 22 + 1.7) * 0.18;
        p.armLz = 0.05; p.armRz = -0.05;
        p.headPitch = 0.12 + Math.sin(ph * 6) * 0.04; p.headYaw = Math.sin(ph * 0.9) * 0.15;
        p.y = Math.abs(Math.sin(ph * 6)) * 0.03; p.eyes = blink;
        break;
      }
      case 'idle': {
        // Strolls around its pad, looks about and waves now and then.
        const w = b.wander;
        w.next -= dt;
        if (w.next <= 0) { const a = Math.random() * Math.PI * 2, r = Math.random() * 1.1; w.tx = Math.sin(a) * r; w.tz = Math.cos(a) * r - 0.2; w.next = 4 + Math.random() * 6; }
        const dx = w.tx - w.x, dz = w.tz - w.z, dist = Math.hypot(dx, dz);
        const moving = dist > 0.05;
        if (moving) { const sp = Math.min(dist, dt * 0.9); w.x += (dx / dist) * sp; w.z += (dz / dist) * sp; }
        p.offX = w.x; p.offZ = w.z;
        p.yaw = moving ? Math.atan2(dx, dz) : Math.sin(ph * 0.4) * 0.3;
        const step = moving ? Math.sin(ph * 9) : 0;
        p.legL = step * 0.5; p.legR = -step * 0.5; p.armLx = -step * 0.5; p.armRx = step * 0.5;
        p.y = moving ? Math.abs(Math.sin(ph * 9)) * 0.06 : breathe;
        p.headYaw = moving ? 0 : Math.sin(ph * 0.7) * 0.6;
        p.headRoll = Math.sin(ph * 0.5) * 0.06;
        b.nextWave -= dt;
        if (b.nextWave <= 0 && !moving) { b.wave = 2.2; b.nextWave = 7 + Math.random() * 10; }
        if (b.wave > 0) { b.wave -= dt; p.armRz = -2.6; p.armRx = Math.sin(ph * 14) * 0.35; p.headRoll = 0.15; }
        p.eyes = blink;
        break;
      }
      case 'waiting': {
        // Arms crossed, tapping a foot, looking up at the tower.
        p.armLx = -1.1; p.armRx = -1.1; p.armLz = -0.75; p.armRz = 0.75;
        p.legL = Math.max(0, Math.sin(ph * 7)) * -0.35;
        p.headPitch = -0.35; p.headRoll = Math.sin(ph * 1.2) * 0.12;
        p.y = breathe; p.eyes = blink;
        break;
      }
      case 'blocked': {
        // Pushing against the guardrail shield and getting nudged back.
        const push = Math.sin(ph * 3);
        p.armLx = -1.5 + push * 0.12; p.armRx = -1.5 + push * 0.12;
        p.tiltX = 0.18 + push * 0.06; p.offZ = 0.1 + push * 0.05;
        p.headPitch = 0.05; p.eyes = 0.6;
        p.legL = 0.25; p.legR = -0.2;
        break;
      }
      case 'error': {
        // Panicking: hopping, shaking, arms flailing, smoke from the head.
        p.offX = Math.sin(ph * 40) * 0.05;
        p.y = Math.abs(Math.sin(ph * 7)) * 0.25;
        p.armLz = 2.4 + Math.sin(ph * 16) * 0.4; p.armRz = -2.4 - Math.sin(ph * 16 + 1) * 0.4;
        p.headRoll = Math.sin(ph * 12) * 0.15; p.eyes = 1.25;
        p.legL = Math.sin(ph * 14) * 0.3; p.legR = -Math.sin(ph * 14) * 0.3;
        if (t > b.smokeAt) { b.smokeAt = t + 0.35; this.spawnPuff(b, '#5a5a62'); }
        break;
      }
      case 'paused': {
        // Asleep and slumped, with Zs drifting up.
        p.tiltX = 0.35; p.headPitch = 0.55; p.headRoll = 0.2; p.eyes = 0.08;
        p.armLx = 0.2; p.armRx = 0.2; p.armLz = 0.35; p.armRz = -0.35;
        p.y = -0.08 + Math.sin(ph * 1.2) * 0.02; p.squash = 1 + Math.sin(ph * 1.2) * 0.03;
        b.zs.forEach((z, i) => {
          const k = ((ph * 0.35 + i / 3) % 1);
          z.position.set(0.35 + k * 0.6, 2.2 + k * 1.4, 0.3);
          z.scale.setScalar(0.25 + k * 0.35);
          z.material.opacity = Math.sin(k * Math.PI);
        });
        break;
      }
      case 'offline': {
        p.eyes = 0.08; p.headPitch = 0.2; p.y = 0;
        break;
      }
    }
    // A short hop on each completed run.
    if (b.hop > 0) { b.hop = Math.max(0, b.hop - dt * 2.2); p.y += Math.sin(b.hop * Math.PI) * 0.5; p.armLz = 1.2; p.armRz = -1.2; }

    const k = 10, q = b.pose;
    (Object.keys(p) as (keyof Pose)[]).forEach((key) => { q[key] = damp(q[key], p[key], key === 'eyes' ? 30 : k, dt); });
    b.root.position.set(q.offX, q.y, q.offZ);
    b.root.rotation.set(q.tiltX, q.yaw, q.tiltZ);
    b.root.scale.set(1, q.squash, 1);
    b.head.rotation.set(q.headPitch, q.headYaw, q.headRoll);
    b.armL.rotation.set(q.armLx, 0, q.armLz);
    b.armR.rotation.set(q.armRx, 0, q.armRz);
    b.legL.rotation.x = q.legL; b.legR.rotation.x = q.legR;
    b.eyes.forEach((e) => (e.scale.y = Math.max(0.05, q.eyes)));
    const hov = this.hovered === b.id || this.selected === b.id;
    const target = hov ? 1.12 : 1;
    b.body.scale.setScalar(damp(b.body.scale.x, target, 12, dt));

    // Station effects.
    const ringMat = b.ring.material as THREE.MeshBasicMaterial;
    ringMat.opacity = b.state === 'offline' ? 0.3 : 0.55 + Math.sin(ph * (b.state === 'error' ? 10 : 3)) * 0.3;
    b.ring.scale.setScalar(1 + (b.state === 'error' || b.state === 'blocked' ? Math.sin(ph * 6) * 0.08 : 0));
    if (b.state === 'working') {
      b.screen.opacity = 0.5 + Math.sin(ph * 30) * 0.06;
      b.bars.forEach((bar, i) => { bar.scale.x = 0.35 + 0.65 * Math.abs(Math.sin(ph * 3 + i * 1.3)); bar.position.x = -0.4 * (1 - bar.scale.x); });
    } else {
      b.screen.opacity = b.state === 'error' ? 0.35 + Math.abs(Math.sin(ph * 8)) * 0.4 : 0.45;
      b.bars.forEach((bar, i) => { bar.scale.x = 0.3 + i * 0.12; bar.position.x = -0.4 * (1 - bar.scale.x); });
    }
    b.antenna.emissiveIntensity = b.state === 'paused' || b.state === 'offline' ? 0 : b.state === 'error' ? (Math.sin(ph * 14) > 0 ? 1.6 : 0.1) : 0.6 + Math.sin(ph * 3) * 0.3;
    if (b.icon.visible) { b.icon.position.y = 3.35 + Math.sin(ph * 4) * 0.12; b.icon.material.rotation = b.state === 'waiting' ? Math.sin(ph * 2) * 0.2 : 0; }
    if (b.shield.visible) {
      const s = 1 + Math.sin(ph * 3) * 0.04;
      b.shield.scale.setScalar(s);
      b.shield.rotation.y += dt * 0.4;
      (b.shield.material as THREE.MeshBasicMaterial).opacity = 0.16 + Math.abs(Math.sin(ph * 3)) * 0.14;
    }
    b.label.position.y = (b.icon.visible ? 2.65 : 2.75) + q.y * 0.5;
  }

  private spawnPuff(b: Bot, color: string) {
    if (this.puffs.length > 160) return;
    const m = new THREE.Mesh(this.puffGeo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.7, depthWrite: false }));
    const p = new THREE.Vector3();
    b.head.getWorldPosition(p);
    m.position.copy(p).add(new THREE.Vector3((Math.random() - 0.5) * 0.4, 1, (Math.random() - 0.5) * 0.4));
    this.scene.add(m);
    this.puffs.push({ mesh: m, v: new THREE.Vector3((Math.random() - 0.5) * 0.4, 1.1 + Math.random() * 0.5, (Math.random() - 0.5) * 0.4), t: 0, life: 1.4 + Math.random() * 0.6 });
  }

  private playEvent(ev: LiveEvent) {
    const b = ev.agent_id ? this.bots.get(ev.agent_id) : null;
    if (!b || this.packets.length > 220) return;
    const from = new THREE.Vector3();
    b.screenMesh.getWorldPosition(from);
    let color = '#2f80ed', kind: 'tower' | 'bounce' | 'fail' | 'pass' = 'tower';
    if (ev.kind === 'run') {
      if (ev.outcome === 'error') { color = '#e5484d'; kind = 'fail'; this.spawnPuff(b, '#e5484d'); }
      else { b.hop = 1; }
    } else if (ev.outcome === 'deny' || ev.outcome === 'throttle') { color = '#f2792b'; kind = 'bounce'; }
    else if (ev.outcome === 'require_approval') { color = '#f2b51d'; kind = 'tower'; }
    else if (ev.outcome === 'redact') { color = '#c879ff'; kind = 'pass'; }
    else { color = '#3ddc84'; kind = 'pass'; }
    const to = kind === 'tower' || kind === 'pass' ? TOWER_TOP.clone().add(new THREE.Vector3((Math.random() - 0.5) * 0.8, -0.8, (Math.random() - 0.5) * 0.8))
      : kind === 'bounce' ? from.clone().setY(0).normalize().multiplyScalar(GUARD_RADIUS).setY(1)
      : from.clone().lerp(TOWER_TOP, 0.45).setY(0.2);
    const ctrl = from.clone().lerp(to, 0.5);
    ctrl.y = Math.max(from.y, to.y) + 3 + Math.random() * 2;
    const mesh = new THREE.Mesh(this.packetGeo, new THREE.MeshBasicMaterial({ color }));
    mesh.position.copy(from);
    this.scene.add(mesh);
    this.packets.push({ mesh, from, to, ctrl, t: 0, dur: kind === 'bounce' ? 1.1 : 1.6 + Math.random() * 0.5, kind, bounced: false, color: new THREE.Color(color) });
  }

  private wave(at: THREE.Vector3, color: THREE.Color, size = 1) {
    if (this.waves.length > 40) return;
    const m = new THREE.Mesh(new THREE.RingGeometry(0.2, 0.32, 32), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }));
    m.position.copy(at);
    m.lookAt(this.camera.position);
    m.userData.size = size;
    this.scene.add(m);
    this.waves.push({ mesh: m, t: 0 });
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
    for (const b of this.bots.values()) this.animateBot(b, t, dt);

    // Packets along quadratic arcs.
    const tmp = new THREE.Vector3();
    this.packets = this.packets.filter((p) => {
      p.t += dt / p.dur;
      const k = Math.min(1, p.t);
      const a = (1 - k) * (1 - k), bq = 2 * (1 - k) * k, c = k * k;
      tmp.set(0, 0, 0).addScaledVector(p.from, a).addScaledVector(p.ctrl, bq).addScaledVector(p.to, c);
      p.mesh.position.copy(tmp);
      p.mesh.rotation.y += dt * 6; p.mesh.rotation.x += dt * 4;
      if (k >= 1) {
        if (p.kind === 'bounce' && !p.bounced) {
          // Hit the guardrail ring: flash it and fly back to the agent.
          p.bounced = true; this.guardFlash = 1; this.guardFlashColor.copy(p.color);
          this.wave(p.to.clone(), p.color, 1.6);
          const back = p.from.clone(); p.from = p.to.clone(); p.to = back;
          p.ctrl = p.from.clone().lerp(p.to, 0.5); p.ctrl.y += 1.5; p.t = 0; p.dur = 0.9;
          return true;
        }
        if (p.kind === 'fail') this.wave(tmp.clone(), p.color, 1.2);
        if (p.kind === 'tower' || p.kind === 'pass') { this.towerPulse = 1; this.wave(tmp.clone(), p.color, 0.8); }
        this.scene.remove(p.mesh); (p.mesh.material as THREE.Material).dispose();
        return false;
      }
      return true;
    });
    this.waves = this.waves.filter((w) => {
      w.t += dt * 1.6;
      const s = (1 + w.t * 6) * (w.mesh.userData.size ?? 1);
      w.mesh.scale.setScalar(s);
      (w.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.9 * (1 - w.t));
      w.mesh.lookAt(this.camera.position);
      if (w.t >= 1) { this.scene.remove(w.mesh); w.mesh.geometry.dispose(); (w.mesh.material as THREE.Material).dispose(); return false; }
      return true;
    });
    this.puffs = this.puffs.filter((p) => {
      p.t += dt;
      p.mesh.position.addScaledVector(p.v, dt);
      p.mesh.scale.setScalar(1 + p.t * 1.5);
      (p.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.7 * (1 - p.t / p.life));
      if (p.t >= p.life) { this.scene.remove(p.mesh); (p.mesh.material as THREE.Material).dispose(); return false; }
      return true;
    });

    // Tower: beacon follows estate health, radar sweeps, ring turns.
    const health = this.estate === 'bad' ? '#e5484d' : this.estate === 'warn' ? '#f2b51d' : '#3ddc84';
    this.beacon.color.set(health); this.beacon.emissive.set(health); this.beaconLight.color.set(health);
    this.towerPulse = Math.max(0, this.towerPulse - dt * 2.5);
    const beat = 0.9 + Math.sin(t * (this.estate === 'bad' ? 8 : 2.5)) * 0.35 + this.towerPulse * 1.2;
    this.beacon.emissiveIntensity = beat;
    this.beaconLight.intensity = (this.dark ? 14 : 5) * (0.6 + beat * 0.4);
    this.radar.rotation.y += dt * 1.6;
    this.holoRing.rotation.z += dt * 0.25;
    this.holoRing.rotation.x = Math.PI / 2 + Math.sin(t * 0.6) * 0.08;
    this.guardFlash = Math.max(0, this.guardFlash - dt * 1.5);
    this.guardRing.color.set('#3ddc84').lerp(this.guardFlashColor, this.guardFlash);
    this.guardRing.opacity = 0.6 + this.guardFlash * 0.4;

    for (const tr of this.trees) { tr.rotation.z = Math.sin(t * 1.1 + tr.userData.phase) * 0.025; tr.rotation.x = Math.cos(t * 0.9 + tr.userData.phase) * 0.02; }
    for (const c of this.clouds) { const u = c.userData; u.a += dt * u.s; c.position.set(Math.sin(u.a) * u.r, u.y + Math.sin(t * 0.2 + u.r) * 0.6, Math.cos(u.a) * u.r); c.rotation.y = u.a; }
    this.island.position.y = Math.sin(t * 0.5) * 0.15;

    if (this.selected) {
      const b = this.bots.get(this.selected);
      if (b) { b.root.getWorldPosition(this.selRing.position); this.selRing.position.y = this.island.position.y + 0.06; this.selRing.rotation.z += dt; }
    }
    if (this.focusTarget) {
      this.controls.target.lerp(this.focusTarget, 1 - Math.exp(-6 * dt));
      if (this.controls.target.distanceTo(this.focusTarget) < 0.02) this.focusTarget = null;
    }
    if (this.pointerDirty) { this.pointerDirty = false; this.pick(); }
    this.controls.update(dt);
  }

  // ---------- picking ----------

  private pick(): string | null {
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects([...this.bots.values()].map((b) => b.hit), false);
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
  private onControlStart = () => { this.focusTarget = null; };

  private resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private disposeObject(o: THREE.Object3D) {
    o.traverse((c: any) => {
      if (c.geometry && c.geometry !== this.packetGeo && c.geometry !== this.puffGeo) c.geometry.dispose();
      const mats = Array.isArray(c.material) ? c.material : c.material ? [c.material] : [];
      for (const m of mats) { if (m.map && !Object.values(this.tex).includes(m.map)) m.map.dispose(); m.dispose(); }
    });
  }
}

/** Non-indexed copy with per-face normals, for a faceted low-poly look under toon shading. */
function facet(g: THREE.BufferGeometry) { const f = g.toNonIndexed(); f.computeVertexNormals(); g.dispose(); return f; }

function mulberry(seed: number) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function webglAvailable(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
  } catch { return false; }
}
