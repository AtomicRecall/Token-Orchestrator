/* Token Orchestrator: "solar" style.
   A 3D solar system in place of the flat graph: the brain is the sun, the agents are planets, the repository is the
   sky behind them (each top-level folder a constellation, from GET /api/tree), files an agent wrote orbit it as
   moons, Claude Code sessions started outside the app are comets, and your message rides an SLS rocket from planet to
   planet while the planet doing the work lights up with a card saying which model it is and what it is doing.
   app.js loads this module only while the solar style is on (createSolar), forwards its visual calls to it
   (send / spark / pulse / say / float) and hands it read access to its live state (nodes, brain, files, sats). */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { buildWorld, buildMoon, MOON_OF } from './planets.js';
import { paintFlag, flagChoice, FLAG_W, FLAG_H } from './flags.js';
import { createWardrobe, suitFor } from './suits.js';
import { createColonies, createBanter } from './colony.js';
import { buildMissionControl, createRadio, HOUSTON } from './mission.js';

const WHITE = new THREE.Color('#ffffff');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtN = n => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
function hash(s) { let h = 2166136261; for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
const hexRGB = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));

/* ---------------------------------------------------------------- textures (canvas) */
function canvasTex(w, h, draw, srgb = false) {
  const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c); if (srgb) t.colorSpace = THREE.SRGBColorSpace; return t;
}
function glowTex() {
  return canvasTex(128, 128, (g) => {
    const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(.2, 'rgba(255,255,255,.45)'); r.addColorStop(.5, 'rgba(255,255,255,.08)'); r.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = r; g.fillRect(0, 0, 128, 128);
  });
}
// coronal streamers: many thin rays fading outward, hollow in the middle so they start at the limb
function raysTex(seed, count) {
  let s = seed; const rnd = () => (s = (s * 9301 + 49297) % 233280) / 233280;
  return canvasTex(1024, 1024, (g) => {
    g.translate(512, 512); g.globalCompositeOperation = 'lighter';
    for (let i = 0; i < count; i++) {
      const a = rnd() * Math.PI * 2, len = 160 + Math.pow(rnd(), 2.2) * 330, w = .6 + rnd() * 3.5;
      const grad = g.createLinearGradient(0, 0, Math.cos(a) * len, Math.sin(a) * len);
      grad.addColorStop(0, `rgba(255,255,255,${.05 + rnd() * .1})`); grad.addColorStop(.35, `rgba(255,255,255,${.02 + rnd() * .05})`); grad.addColorStop(1, 'rgba(255,255,255,0)');
      g.strokeStyle = grad; g.lineWidth = w;
      g.beginPath(); g.moveTo(0, 0);
      const bend = (rnd() - .5) * .25;
      g.quadraticCurveTo(Math.cos(a + bend) * len * .5, Math.sin(a + bend) * len * .5, Math.cos(a) * len, Math.sin(a) * len); g.stroke();
    }
    g.globalCompositeOperation = 'destination-out';
    const hole = g.createRadialGradient(0, 0, 0, 0, 0, 150); hole.addColorStop(0, 'rgba(0,0,0,1)'); hole.addColorStop(.7, 'rgba(0,0,0,.9)'); hole.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = hole; g.beginPath(); g.arc(0, 0, 150, 0, 7); g.fill();
  });
}
// planet surface, painted in two tones (hex, alt); `base` is the reference brightness of the strokes
function planetTex(style, seed, base, hex = '#ffffff', alt = hex) {
  let s = seed; const rnd = () => (s = (s * 9301 + 49297) % 233280) / 233280;
  const c1 = hexRGB(hex), c2 = hexRGB(alt);
  const tone = (v, a = 1) => {
    const k = v / base, m = rnd();
    const [r, g, b] = c1.map((c, i) => Math.min(255, (c + (c2[i] - c) * m) * k) | 0);
    return `rgba(${r},${g},${b},${a})`;
  };
  return canvasTex(1024, 512, (g, w, h) => {
    g.fillStyle = tone(base); g.fillRect(0, 0, w, h);
    if (style === 'bands') {
      for (let y = 0; y < h;) { const bh = 3 + rnd() * 22; g.fillStyle = tone(base * (.7 + rnd() * .55), .6); g.fillRect(0, y, w, bh); y += bh; }
      for (let i = 0; i < 60; i++) { g.fillStyle = tone(base * (.8 + rnd() * .5), .25); g.beginPath(); g.ellipse(rnd() * w, rnd() * h, 10 + rnd() * 50, 2 + rnd() * 5, 0, 0, 7); g.fill(); }
    } else if (style === 'craters') {
      for (let i = 0; i < 260; i++) {
        const x = rnd() * w, y = rnd() * h, r = Math.pow(rnd(), 3) * 28 + 1.5;
        g.fillStyle = tone(base * .62, .55); g.beginPath(); g.arc(x, y, r, 0, 7); g.fill();
        g.strokeStyle = tone(Math.min(255, base * 1.3), .35); g.lineWidth = Math.max(.6, r * .18); g.beginPath(); g.arc(x - r * .12, y - r * .12, r, 3.4, 5.6); g.stroke();
      }
      for (let i = 0; i < 9; i++) { g.fillStyle = tone(base * .7, .3); g.beginPath(); g.ellipse(rnd() * w, rnd() * h, 40 + rnd() * 120, 25 + rnd() * 60, rnd() * 3, 0, 7); g.fill(); }
    } else if (style === 'marble') {
      for (let i = 0; i < 40; i++) {
        g.strokeStyle = tone(base * (.75 + rnd() * .45), .35); g.lineWidth = 1 + rnd() * 6;
        g.beginPath(); let x = rnd() * w, y = rnd() * h; g.moveTo(x, y);
        for (let k = 0; k < 8; k++) { x += (rnd() - .3) * 120; y += (rnd() - .5) * 40; g.lineTo(x, y); }
        g.stroke();
      }
    } else if (style === 'storm') {
      for (let y = 0; y < h;) { const bh = 6 + rnd() * 30; g.fillStyle = tone(base * (.85 + rnd() * .3), .45); g.fillRect(0, y, w, bh); y += bh; }
      for (let i = 0; i < 6; i++) { g.strokeStyle = tone(Math.min(255, base * 1.6), .35); g.lineWidth = 2; g.beginPath(); g.ellipse(rnd() * w, h * (.3 + rnd() * .4), 20 + rnd() * 30, 8 + rnd() * 10, 0, 0, 7); g.stroke(); }
    }
    for (let i = 0; i < 3000; i++) { g.fillStyle = tone(base * (.6 + rnd() * .8), .12); g.fillRect(rnd() * w, rnd() * h, 1.5, 1.5); }
  }, true);
}

/* ---------------------------------------------------------------- Earth, for the You planet
   The continents are simplified outlines (longitude, latitude) drawn onto an equirectangular map; the coasts are then roughened
   with noise, and land is coloured by latitude and a moisture noise (ice, tundra, forest, grassland, desert, mountains), water
   by its distance from the coast (deep blue, lighter shelves). Noise is sampled on the sphere, so there is no seam. */
const NOISE = `
vec3 mod289(vec3 x){return x-floor(x*(1./289.))*289.;} vec4 mod289(vec4 x){return x-floor(x*(1./289.))*289.;}
vec4 permute(vec4 x){return mod289(((x*34.)+1.)*x);} vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-.85373472095314*r;}
float snoise(vec3 v){const vec2 C=vec2(1./6.,1./3.);const vec4 D=vec4(0.,.5,1.,2.);vec3 i=floor(v+dot(v,C.yyy));vec3 x0=v-i+dot(i,C.xxx);
vec3 g=step(x0.yzx,x0.xyz);vec3 l=1.-g;vec3 i1=min(g.xyz,l.zxy);vec3 i2=max(g.xyz,l.zxy);vec3 x1=x0-i1+C.xxx;vec3 x2=x0-i2+C.yyy;vec3 x3=x0-D.yyy;
i=mod289(i);vec4 p=permute(permute(permute(i.z+vec4(0.,i1.z,i2.z,1.))+i.y+vec4(0.,i1.y,i2.y,1.))+i.x+vec4(0.,i1.x,i2.x,1.));
float n_=.142857142857;vec3 ns=n_*D.wyz-D.xzx;vec4 j=p-49.*floor(p*ns.z*ns.z);vec4 x_=floor(j*ns.z);vec4 y_=floor(j-7.*x_);
vec4 x=x_*ns.x+ns.yyyy;vec4 y=y_*ns.x+ns.yyyy;vec4 h=1.-abs(x)-abs(y);vec4 b0=vec4(x.xy,y.xy);vec4 b1=vec4(x.zw,y.zw);
vec4 s0=floor(b0)*2.+1.;vec4 s1=floor(b1)*2.+1.;vec4 sh=-step(h,vec4(0.));vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy;vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
vec3 p0=vec3(a0.xy,h.x);vec3 p1=vec3(a0.zw,h.y);vec3 p2=vec3(a1.xy,h.z);vec3 p3=vec3(a1.zw,h.w);
vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));p0*=norm.x;p1*=norm.y;p2*=norm.z;p3*=norm.w;
vec4 m=max(.6-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.);m=m*m;
return 42.*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));}`;
const RIM_VERT = `varying vec3 vN; varying vec3 vView; void main(){ vN = normalize(normalMatrix*normal); vec4 mv = modelViewMatrix*vec4(position,1.); vView = normalize(-mv.xyz); gl_Position = projectionMatrix*mv; }`;

/* the agents as planets: surface style, two tones, orbit */
const PLANETS = [
  { id: 'orch',   name: () => 'Orchestrator', style: 'marble',  base: 200, color: '#c4b2ea', alt: '#7d6cb0', orbit: 2.35, size: .35, speed: .13, tilt: .9,   phase: 0.4,   // round the Earth, not the Sun, on the ISS's 51.6°
    about: 'Routes your request: sends it to the planner, hands PLAN.md to the coder, runs the check.' },
  { id: 'claude', name: a => a.planner().name, style: 'bands', base: 185, color: '#e8a874', alt: '#a8562f', orbit: 16, size: 1.7, speed: .045, tilt: -.08, phase: 2.2, ring: true,
    about: 'The planner: reads your request and the brain, then writes PLAN.md.' },
  { id: 'local',  name: a => a.local().name, style: 'storm', base: 150, color: '#6ad4cc', alt: '#2a6f96', orbit: 23, size: 1.5, speed: .035, tilt: .1, phase: 4.1,
    about: 'The local coder: writes the code from PLAN.md. Files it writes circle it as small comets.' },
  { id: 'check',  name: () => 'Mission Control', style: 'craters', base: 160, color: '#a3cc8c', alt: '#587f4e', orbit: 0, size: .2,  speed: 0, tilt: 0, phase: 0,   // a building on the Earth, not a planet
    about: 'NASA\'s Mission Control Center in Houston. Runs the build and the acceptance checks after the coder is done, and talks to the agents by radio.' },
  { id: 'you',    name: () => 'You',   style: 'earth', base: 120, color: '#86aef0', alt: '#33548f', orbit: 41, size: 1.15,  speed: .014, tilt: .16,  phase: 1.2,
    about: 'Earth: where requests start and where results come back. The Moon goes round it.' },
];
/* the planets the planner and the coder can be (Settings → planner / coder → Planet); Earth is always You */
const LOOKS = {
  mercury: { style: 'craters', base: 150, color: '#b9b3aa', alt: '#5e5a54', size: 1.15 },
  venus:   { style: 'bands',   base: 205, color: '#ebc887', alt: '#c9a265', size: 1.45 },
  mars:    { style: 'craters', base: 165, color: '#e2703f', alt: '#7a3018', size: 1.25 },
  jupiter: { style: 'bands',   base: 185, color: '#e0a878', alt: '#8f5c3a', size: 2.0 },
  saturn:  { style: 'bands',   base: 190, color: '#e8cf8c', alt: '#a8884e', size: 1.75, ring: true },
  uranus:  { style: 'storm',   base: 175, color: '#8fe3e8', alt: '#5aa8b8', size: 1.5, ring: 'thin' },
  neptune: { style: 'storm',   base: 150, color: '#5b86ff', alt: '#1f3d9a', size: 1.5 },
};
const titleCase = s => s[0].toUpperCase() + s.slice(1);
function planetsFor(api) {   // the planet list with the planner's and the coder's chosen planets filled in
  return PLANETS.map(d => {
    if (d.id !== 'claude' && d.id !== 'local') return d;
    const want = (d.id === 'claude' ? api.planner() : api.local())?.planet;
    const body = LOOKS[want] ? want : d.id === 'claude' ? 'saturn' : 'uranus';
    return { ...d, ring: false, ...LOOKS[body], planet: body };
  });
}
// what each body is, in words, for its hover tip
function kindOf(d) {
  if (d.id === 'you') return 'Earth · where you are';
  if (d.id === 'claude') return `${titleCase(d.planet)} · the planner`;
  if (d.id === 'local') return `${titleCase(d.planet)} · the coder`;
  return { orch: 'space station · routes your request', check: 'Houston, Earth · build check' }[d.id] || 'planet';
}
const LINKS = [['you', 'orch'], ['orch', 'claude'], ['orch', 'local'], ['claude', 'local'], ['claude', 'brain'], ['local', 'brain']];   // Mission Control has no arc: it is on the radio

export function createSolar(host, api) {
  const disposables = [];
  const keep = x => (disposables.push(x), x);
  const GLOW = keep(glowTex());

  /* ---------------------------------------------------------------- DOM */
  const root = document.createElement('div'); root.className = 'solar-root';
  root.innerHTML = `
    <div class="solar-labels"></div>
    <div class="solar-ctl">
      <button type="button" data-k="orbit" class="on" title="Planets move along their orbits">Orbits</button>
      <button type="button" data-k="repo" class="on" title="Show or hide the repository tree">Repository</button>
      <button type="button" data-k="spin" title="Slowly turn the camera around the system">Auto-rotate</button>
      <button type="button" data-k="rocket" title="The camera watches the rocket and its crew on the planet, and chases it when it flies to the next one">Follow rocket</button>
      <button type="button" data-k="reset" title="Back to the whole system (Esc)">Reset view</button>
    </div>
    <div class="solar-hint">drag to orbit · scroll to zoom · click a body to follow it · click a constellation to face it</div>
    <div class="solar-legend">
      <span><svg width="12" height="12"><circle cx="6" cy="6" r="4.5" fill="#fff"/></svg>sun · brain</span>
      <span><svg width="12" height="12"><circle cx="6" cy="6" r="4" fill="none" stroke="#bbb"/></svg>planet · agent</span>
      <span><svg width="12" height="12"><circle cx="8.5" cy="4" r="1.4" fill="#cfe6ff"/><path d="M7.5 5C6 7.5 4 9 1.5 9.5" fill="none" stroke="#cfe6ff" stroke-opacity=".5"/></svg>small comet · file written</span>
      <span><svg width="12" height="12"><path d="M2 9L5.5 4.5 9 6.5 10.5 2" fill="none" stroke="#999" stroke-width=".8"/><circle cx="2" cy="9" r="1.2" fill="#fff"/><circle cx="5.5" cy="4.5" r="1.6" fill="#fff"/><circle cx="9" cy="6.5" r="1" fill="#ccc"/><circle cx="10.5" cy="2" r="1" fill="#ccc"/></svg>constellation · repository folder</span>
      <span><svg width="12" height="12"><path d="M2 6h1M5 3.5a4 4 0 0 1 0 5M7.5 2a6.5 6.5 0 0 1 0 8M10 .8a9 9 0 0 1 0 10.4" fill="none" stroke="#a3cc8c"/></svg>radio · Mission Control</span>
      <span><svg width="12" height="12"><circle cx="9.5" cy="3.5" r="1.8" fill="#fff"/><path d="M8.5 4.5L1.5 10.5" stroke="#fff" stroke-opacity=".45"/></svg>large comet · outside session</span>
    </div>
    <div class="solar-repo">
      <div class="srh"><span class="k">Repository</span><b></b><span class="pth"></span></div>
      <div class="srt"></div>
      <div class="srf"></div>
    </div>
    <div class="solar-now idle">
      <div class="snr"><i class="dot"></i><div class="who"><b></b><span></span></div><div class="st" hidden></div></div>
    </div>
    <div class="solar-tip" hidden></div>`;
  host.appendChild(root);
  const tip = root.querySelector('.solar-tip');

  /* ---------------------------------------------------------------- renderer, camera, controls */
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.domElement.className = 'solar-canvas';
  root.prepend(renderer.domElement);
  const labelRenderer = new CSS2DRenderer({ element: root.querySelector('.solar-labels') });

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#000000');
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 3000);
  // home: a little lower than straight above, aimed a little up, so the repository sky shows above the system
  const HOME = new THREE.Vector3(0, 30, 96), AIM = new THREE.Vector3(0, 3, 0);
  camera.position.copy(HOME);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.dampingFactor = 0.06;
  controls.minDistance = 2; controls.maxDistance = 240;
  controls.target.copy(AIM);
  controls.autoRotateSpeed = 0.35;

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.85, 0.6, 0.6);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  // the side panel floats over the left of the stage: shift the view so the system is centred in what is left
  let W = 0, H = 0, shift = 0;
  function resize() {
    const r = host.getBoundingClientRect();
    if (r.width < 60 || r.height < 60) return;
    W = r.width; H = r.height;
    const panel = document.getElementById('panel');
    const pr = panel && panel.offsetParent ? panel.getBoundingClientRect() : null;
    const covered = pr ? Math.max(0, Math.min(r.right, pr.right) - r.left) : 0;
    const repoEl = root.querySelector('.solar-repo'), rr = repoEl && !repoEl.hidden && repoEl.offsetParent ? repoEl.getBoundingClientRect() : null;
    const coveredR = rr ? Math.max(0, r.right - Math.max(r.left, rr.left)) : 0;
    shift = W > 1100 && covered + coveredR < W * .7 ? (covered - coveredR) / 2 : 0;   // same rule as the flat graph's layout()
    renderer.setSize(W, H); composer.setSize(W, H); labelRenderer.setSize(W, H);
    bloom.resolution.set(W, H);
    camera.aspect = W / H;
    camera.setViewOffset(W, H, -shift, 0, W, H);
    camera.updateProjectionMatrix();
    root.style.setProperty('--solar-shift', shift + 'px');
  }
  const ro = new ResizeObserver(resize); ro.observe(host);
  const panelEl = document.getElementById('panel'); if (panelEl) ro.observe(panelEl);
  resize();

  /* ---------------------------------------------------------------- deep sky */
  function starLayer(n, rMin, rMax, size, band, opacity) {
    const pos = new Float32Array(n * 3), col = new Float32Array(n * 3);
    const tilt = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(.9, .3, .4)), v = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const r = rMin + Math.random() * (rMax - rMin), th = Math.random() * Math.PI * 2;
      const y = band ? (Math.random() + Math.random() + Math.random() - 1.5) * .18 : Math.random() * 2 - 1;
      const rr = Math.sqrt(Math.max(0, 1 - y * y));
      v.set(Math.cos(th) * rr, y, Math.sin(th) * rr).multiplyScalar(r).applyMatrix4(tilt);
      pos.set([v.x, v.y, v.z], i * 3);
      const b = Math.pow(Math.random(), band ? 2.4 : 3.2); col.set([b, b, b], i * 3);
    }
    const geo = keep(new THREE.BufferGeometry());
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    return new THREE.Points(geo, keep(new THREE.PointsMaterial({ size, vertexColors: true, map: GLOW, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending })));
  }
  const sky = new THREE.Group(); scene.add(sky);
  sky.add(starLayer(5000, 700, 1100, 6, false, 1));
  sky.add(starLayer(16000, 800, 1100, 4, true, .75));
  sky.add(starLayer(250, 650, 900, 14, false, 1));

  scene.add(new THREE.AmbientLight('#ffffff', .05));
  const sunLight = new THREE.PointLight('#ffe2bf', 900, 0, 1.6);
  scene.add(sunLight);

  /* ---------------------------------------------------------------- the sun: the brain */
  const SUN_R = 4.4;
  const sun = new THREE.Group(); scene.add(sun);
  const sunUniforms = { uTime: { value: 0 }, uPulse: { value: 0 } };
  const sunCore = new THREE.Mesh(keep(new THREE.SphereGeometry(SUN_R, 96, 96)), keep(new THREE.ShaderMaterial({
    uniforms: sunUniforms,
    vertexShader: `varying vec3 vPos; varying vec3 vN; varying vec3 vView;
      void main(){ vPos = position; vN = normalize(normalMatrix * normal); vec4 mv = modelViewMatrix * vec4(position,1.); vView = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: NOISE + `
      uniform float uTime; uniform float uPulse; varying vec3 vPos; varying vec3 vN; varying vec3 vView;
      void main(){
        vec3 p = normalize(vPos);
        float cells = snoise(p * 9. + vec3(0., uTime * .05, 0.)) * .5 + snoise(p * 22. - vec3(uTime * .08)) * .3 + snoise(p * 48. + uTime * .1) * .2;
        float big = snoise(p * 2.6 + uTime * .015);
        float spots = smoothstep(.74, .86, snoise(p * 3.4 + vec3(4.1, 0., uTime * .01)));
        float I = .86 + cells * .11 + big * .04 - spots * .3;
        float mu = clamp(dot(vN, vView), 0., 1.);
        I *= .45 + .55 * pow(mu, .5);                       // limb darkening
        vec3 deep = vec3(.9, .2, .01), hot = vec3(1., .55, .1), white = vec3(1., .82, .45);
        vec3 col = mix(deep, hot, smoothstep(.38, .9, I));  // colour follows temperature
        col = mix(col, white, smoothstep(.92, 1.04, I) * .5);
        col *= I * (1.15 + uPulse * .55);
        gl_FragColor = vec4(col, 1.);
      }`,
  })));
  sunCore.userData.brain = true;
  sun.add(sunCore);
  sun.add(new THREE.Mesh(keep(new THREE.SphereGeometry(SUN_R * 1.035, 64, 64)), keep(new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.BackSide, vertexShader: RIM_VERT,
    fragmentShader: `varying vec3 vN; varying vec3 vView; void main(){ float f = 1. - abs(dot(vN, vView)); gl_FragColor = vec4(vec3(1., .5, .12), pow(f, 6.) * 1.4); }`,
  }))));
  const spriteMat = (map, opacity, scale, color = '#fff') => {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map, color, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity }));
    s.scale.setScalar(scale); return s;
  };
  const glowInner = spriteMat(GLOW, .75, SUN_R * 3.8, '#ffae4a'); sun.add(glowInner);
  const glowOuter = spriteMat(GLOW, .1, SUN_R * 11, '#ff7418'); sun.add(glowOuter);
  const rays1 = spriteMat(keep(raysTex(11, 520)), .75, SUN_R * 7.2, '#ffc46a'); sun.add(rays1);
  const rays2 = spriteMat(keep(raysTex(29, 300)), .5, SUN_R * 9.5, '#ff8c34'); sun.add(rays2);

  // knowledge: fine dust caught in the corona, a mote per line of knowledge (capped)
  const motes = new THREE.Points(keep(new THREE.BufferGeometry()), keep(new THREE.PointsMaterial({ size: .22, color: '#ffcf8a', map: GLOW, transparent: true, opacity: .75, depthWrite: false, blending: THREE.AdditiveBlending })));
  motes.frustumCulled = false; sun.add(motes);
  let moteK = -1; const moteData = [];
  function syncKnowledge(k) {
    if (k === moteK) return; moteK = k;
    const n = Math.min(400, Math.round(k * 2));
    while (moteData.length < n) {
      const u = Math.random(), v = Math.random();
      moteData.push({ th: u * Math.PI * 2, ph: Math.acos(2 * v - 1), r: SUN_R * (1.12 + Math.pow(Math.random(), 2) * .9), w: (.05 + Math.random() * .15) * (Math.random() < .5 ? -1 : 1) });
    }
    moteData.length = n;
    motes.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(Math.max(1, n) * 3), 3));
  }

  /* ---------------------------------------------------------------- heat sparks: plasma thrown off the sun that falls back (a few escape) */
  const SPARK_N = 1800, SPARK_G = 9;   // escape speed at the surface ~ sqrt(2 G R) ~ 8.9
  const sPos = new Float32Array(SPARK_N * 3), sCol = new Float32Array(SPARK_N * 3), sSize = new Float32Array(SPARK_N);
  const sparkGeo = keep(new THREE.BufferGeometry());
  sparkGeo.setAttribute('position', new THREE.BufferAttribute(sPos, 3));
  sparkGeo.setAttribute('scol', new THREE.BufferAttribute(sCol, 3));
  sparkGeo.setAttribute('ssize', new THREE.BufferAttribute(sSize, 1));
  const pointMat = () => keep(new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: { uPR: { value: renderer.getPixelRatio() } },
    vertexShader: `attribute vec3 scol; attribute float ssize; uniform float uPR; varying vec3 vC;
      void main(){ vC = scol; vec4 mv = modelViewMatrix * vec4(position, 1.); gl_PointSize = ssize * uPR * (900. / -mv.z); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `varying vec3 vC; void main(){ float d = length(gl_PointCoord - .5) * 2.; float a = smoothstep(1., 0., d); a *= a; gl_FragColor = vec4(vC * a, a); }`,
  }));
  const sparkPts = new THREE.Points(sparkGeo, pointMat());
  sparkPts.frustumCulled = false; sun.add(sparkPts);
  const sparks = Array.from({ length: SPARK_N }, () => ({ p: new THREE.Vector3(), v: new THREE.Vector3(), age: 0, life: 0, size: 0, alive: false }));
  let sparkAt = 0, sunPulse = 0;
  const _t = new THREE.Vector3(), _a = new THREE.Vector3();
  function randomUnit(out) { const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, r = Math.sqrt(1 - u * u); return out.set(r * Math.cos(th), u, r * Math.sin(th)); }
  function emit(n, up, side, life, size) {
    const s = sparks[sparkAt]; sparkAt = (sparkAt + 1) % SPARK_N;
    _t.crossVectors(n, randomUnit(_a)).normalize();
    s.p.copy(n).multiplyScalar(SUN_R * 1.01);
    s.v.copy(n).multiplyScalar(up).addScaledVector(_t, side);
    s.age = 0; s.life = life; s.size = size; s.alive = true;
  }
  function fizz(count) {
    const n = new THREE.Vector3();
    for (let i = 0; i < count; i++) emit(randomUnit(n), 1.2 + Math.random() * 3.4, Math.random() * 1.6, .9 + Math.random() * 1.6, .2 + Math.random() * .3);
  }
  function flare(count = 90, power = 1, toward = null) {   // toward: a direction to throw it (else anywhere)
    const n0 = toward && toward.lengthSq() > 1e-6 ? toward.clone().normalize() : randomUnit(new THREE.Vector3());
    const n = new THREE.Vector3(), lean = randomUnit(new THREE.Vector3()).multiplyScalar(toward ? .15 : .35);
    for (let i = 0; i < count; i++) {
      n.copy(n0).add(lean).addScaledVector(randomUnit(_a), .18).normalize();
      const escape = Math.random() < .08;
      const up = (escape ? 9.5 + Math.random() * 5 : 3 + Math.random() * 4.5) * power;
      emit(n, up, Math.random() * 2.2, escape ? 3 + Math.random() * 2 : 1.6 + Math.random() * 2.2, .3 + Math.random() * .45);
    }
  }
  /* how hard the brain is working: every use (a brain note read or written, knowledge saved) adds heat, which cools
     over about half a minute. A quiet brain barely shimmers; the more it is used the more it fizzes and the more often,
     and the bigger, it flares on its own. */
  let brainHeat = 0, heatAt = performance.now();
  function heatBrain(amount) { brainHeat = Math.min(1.6, brainHeat + amount); }
  let fizzAcc = 0, nextFlare = 2;
  function updateSparks(dt) {
    const now = performance.now();   // cools by the clock, not by frames (frames stall while the window is hidden)
    brainHeat *= Math.exp(-(now - heatAt) / 30000); heatAt = now;
    const h = Math.min(1, brainHeat);
    fizzAcc += dt * (3 + h * 230 + sunPulse * 300); const k = fizzAcc | 0; fizzAcc -= k; fizz(k);
    if ((nextFlare -= dt) <= 0) {
      if (h > .12) flare(25 + h * 130 + Math.random() * 40 * h, .75 + h * .45 + Math.random() * .2);
      nextFlare = (4.2 - h * 3.4) * (.6 + Math.random() * .8);   // ~4 s apart when warm, under a second when hot
    }
    for (let i = 0; i < SPARK_N; i++) {
      const s = sparks[i];
      if (s.alive) {
        const r = s.p.length();
        s.v.addScaledVector(s.p, -SPARK_G * SUN_R * SUN_R / (r * r * r) * dt);
        s.p.addScaledVector(s.v, dt); s.age += dt;
        if (s.age > s.life || (s.age > .15 && s.p.length() < SUN_R * .995)) s.alive = false;
      }
      if (!s.alive) { sSize[i] = 0; continue; }
      const q = s.age / s.life, fade = 1 - q * q;   // white-hot, cooling to orange, then dull red
      let r, g, b;
      if (q < .2) { const m = q / .2; r = 2.6 - .4 * m; g = 1.5 - .6 * m; b = .45 - .35 * m; }
      else if (q < .7) { const m = (q - .2) / .5; r = 2.2 - 1.0 * m; g = .9 - .74 * m; b = .1 - .08 * m; }
      else { const m = (q - .7) / .3; r = 1.2 - .8 * m; g = .18 - .15 * m; b = .02; }
      sPos[i * 3] = s.p.x; sPos[i * 3 + 1] = s.p.y; sPos[i * 3 + 2] = s.p.z;
      sCol[i * 3] = r * fade; sCol[i * 3 + 1] = g * fade; sCol[i * 3 + 2] = b * fade;
      sSize[i] = s.size * (1 - q * .5);
    }
    sparkGeo.attributes.position.needsUpdate = sparkGeo.attributes.scol.needsUpdate = sparkGeo.attributes.ssize.needsUpdate = true;
  }

  /* ---------------------------------------------------------------- bursts: small puffs of light at any body (app's spark()) */
  const BURST_N = 900;
  const bPos = new Float32Array(BURST_N * 3), bCol = new Float32Array(BURST_N * 3), bSize = new Float32Array(BURST_N);
  const burstGeo = keep(new THREE.BufferGeometry());
  burstGeo.setAttribute('position', new THREE.BufferAttribute(bPos, 3));
  burstGeo.setAttribute('scol', new THREE.BufferAttribute(bCol, 3));
  burstGeo.setAttribute('ssize', new THREE.BufferAttribute(bSize, 1));
  const burstPts = new THREE.Points(burstGeo, pointMat()); burstPts.frustumCulled = false; scene.add(burstPts);
  const bursts = Array.from({ length: BURST_N }, () => ({ p: new THREE.Vector3(), v: new THREE.Vector3(), c: new THREE.Color(), life: 0, decay: 1, size: 0 }));
  let burstAt = 0;
  function burst(at, n, color, radius = 1) {
    const c = new THREE.Color(color || '#ffffff').lerp(WHITE, .35);
    for (let i = 0; i < n; i++) {
      const s = bursts[burstAt]; burstAt = (burstAt + 1) % BURST_N;
      randomUnit(s.v); s.p.copy(at).addScaledVector(s.v, radius); s.v.multiplyScalar(1.2 + Math.random() * 2.6);
      s.c.copy(c); s.life = 1; s.decay = .9 + Math.random() * .9; s.size = .12 + Math.random() * .18;
    }
  }
  function updateBursts(dt) {
    for (let i = 0; i < BURST_N; i++) {
      const s = bursts[i];
      if (s.life <= 0) { bSize[i] = 0; continue; }
      s.life -= dt * s.decay; s.p.addScaledVector(s.v, dt); s.v.multiplyScalar(Math.exp(-dt * 2));
      const k = Math.max(0, s.life) * 1.6;
      bPos[i * 3] = s.p.x; bPos[i * 3 + 1] = s.p.y; bPos[i * 3 + 2] = s.p.z;
      bCol[i * 3] = s.c.r * k; bCol[i * 3 + 1] = s.c.g * k; bCol[i * 3 + 2] = s.c.b * k;
      bSize[i] = s.size;
    }
    burstGeo.attributes.position.needsUpdate = burstGeo.attributes.scol.needsUpdate = burstGeo.attributes.ssize.needsUpdate = true;
  }

  /* ---------------------------------------------------------------- labels */
  function makeLabel(cls = '') {
    const el = document.createElement('div'); el.className = 'slbl ' + cls;
    el.innerHTML = '<b></b><span></span>';
    const [b, span] = el.children;
    const obj = new CSS2DObject(el);
    const st = { name: null, sub: null, busy: null };
    return {
      el, obj,
      set(name, sub, busy) {
        if (name !== st.name) b.textContent = st.name = name;
        if (sub !== st.sub) span.textContent = st.sub = sub;
        if (busy !== st.busy) el.classList.toggle('busy', st.busy = !!busy);
      },
    };
  }
  const sunLabel = makeLabel('sun');
  sunLabel.obj.position.set(0, SUN_R * 1.75, 0); sun.add(sunLabel.obj);

  /* ---------------------------------------------------------------- planets */
  const P = {}, pickables = [sunCore];
  const EARTH_AT = new THREE.Vector3(), _mw = new THREE.Vector3(), _mc = new THREE.Vector3(), _seg3 = new THREE.Line3(), _cn = new THREE.Vector3();
  /* the Orchestrator is the International Space Station: the long truss along x, eight solar wings up and down, white radiators,
     the modules fore and aft (+z is the docking end, kept toward the Sun) */
  const ISS_S = .07, ORION_S = .09, DOCK_Z = 7.75;
  const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
  const issMat = (color, o = {}) => keep(new THREE.MeshStandardMaterial({ color, roughness: .6, metalness: .2, emissive: color, emissiveIntensity: .34, ...o }));
  const issWhite = issMat('#9a9a94', { emissiveIntensity: .45 }), issGrey = issMat('#62625e', { metalness: .5 }), issDark = issMat('#232326'), issGold = issMat('#8a6a2c', { metalness: .7, roughness: .35 });
  const cells = (base, line) => keep(canvasTex(128, 512, (g, w, h) => {
    g.fillStyle = base; g.fillRect(0, 0, w, h); g.strokeStyle = line; g.lineWidth = 1.5;
    for (let y = 0; y <= h; y += 8) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
    for (let x = 0; x <= w; x += 16) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); }
  }, true));
  const panelMat = t => keep(new THREE.MeshStandardMaterial({ map: t, emissive: '#ffffff', emissiveMap: t, emissiveIntensity: .55, metalness: .3, roughness: .5, side: THREE.DoubleSide }));
  const ruPanels = panelMat(cells('#33405e', '#c3cbe0'));
  const part = (parent, geo, m, x = 0, y = 0, z = 0) => { const o = new THREE.Mesh(keep(geo), m); o.position.set(x, y, z); parent.add(o); return o; };
  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d), cyl = (r, l, n = 24) => new THREE.CylinderGeometry(r, r, l, n);
  const strut = (parent, a, b, r, m = issGrey) => { const d = b.clone().sub(a), o = part(parent, cyl(r, d.length(), 6), m); o.position.copy(a).addScaledVector(d, .5); o.quaternion.setFromUnitVectors(V3(0, 1, 0), d.normalize()); return o; };
  function buildISS() {
    const g = new THREE.Group(), HALF = 10.6, S = .28;
    for (const [y, z] of [[S, S], [S, -S], [-S, S], [-S, -S]]) strut(g, V3(-HALF, y, z), V3(HALF, y, z), .07);
    for (let x = -HALF, i = 0; x < HALF - .1; x += .66, i++) {
      const u = i % 2 ? S : -S;
      strut(g, V3(x, u, S), V3(x + .66, -u, S), .035); strut(g, V3(x, u, -S), V3(x + .66, -u, -S), .035); strut(g, V3(x, S, u), V3(x + .66, S, -u), .035);
    }
    for (let x = -HALF + .6, i = 0; x < HALF; x += 1.35, i++) part(g, box(.7, .4, .46), i % 3 ? issWhite : issGrey, x);
    const amber = panelMat(cells('#8a4f16', '#e3a53c')), blue = panelMat(cells('#1c2340', '#7f8bb4'));
    for (const x of [-10.2, -7.6, 7.6, 10.2]) {
      part(g, cyl(.22, .7), issGrey, x).rotation.z = Math.PI / 2;
      for (const up of [1, -1]) {
        part(g, cyl(.09, 6.6, 8), issDark, x, up * 3.9);
        for (const side of [-1, 1]) { part(g, box(.8, 6.2, .04), x < 0 ? amber : blue, x + side * .54, up * 4); part(g, box(.06, 6.25, .08), issGold, x + side * .96, up * 4); }
        part(g, box(2, .12, .12), issWhite, x, up * 7.14);
      }
    }
    const radM = issMat('#b4b8ba', { side: THREE.DoubleSide });
    for (const s of [-1, 1]) {
      const bank = new THREE.Group(); bank.position.set(s * 3.9, -.3, -.3); bank.rotation.set(.55, 0, s * -.12); g.add(bank);
      for (let i = -1; i <= 1; i++) part(bank, box(.72, 2.7, .05), radM, i * .82, -1.45);
      for (const x of [s * 7.6, s * 10.2]) part(g, box(.62, 2.1, .05), radM, x, -1.1, -.55).rotation.x = .5;
    }
    const module = (r, l, x, y, z, rx = 0, rz = 0, m = issWhite) => {
      const c = new THREE.Group(); c.position.set(x, y, z); c.rotation.set(rx, 0, rz); g.add(c);
      part(c, cyl(r, l), m);
      for (const k of [-.5, -.17, .17, .5]) part(c, new THREE.TorusGeometry(r, .045, 6, 32), issGrey, 0, k * l).rotation.x = Math.PI / 2;
      for (const k of [-1, 1]) part(c, new THREE.CylinderGeometry(k > 0 ? r * .45 : r, k > 0 ? r : r * .45, .24, 24), issGrey, 0, k * (l / 2 + .12));
    };
    const AX = Math.PI / 2;
    module(.56, 1.9, 0, -.65, .2, AX); module(.6, 1.3, 0, -.65, 2.1, AX); module(.5, 1.5, 0, -.65, -1.7, AX);
    module(.56, 1.8, 1.5, -.65, 2.1, 0, AX); module(.56, 1.6, -1.5, -.65, 2.1, 0, AX);
    module(.62, 1.1, -1.6, .25, 2.1, 0, 0, issGrey);   // Kibo's drum on top
    module(.44, 1.7, 0, -.65, 3.9, AX); module(.52, 1.5, 0, -.65, 5.8, AX); module(.38, 1.1, 0, -1.7, 5.8, 0, 0, issDark);
    for (const s of [-1, 1]) part(g, box(3, .62, .03), ruPanels, s * 2.1, -.65, 5.8).rotation.x = -.5;
    strut(g, V3(-2.6, .35, 0), V3(-1.9, 1.7, .5), .1, issWhite); strut(g, V3(-1.9, 1.7, .5), V3(-.6, 1.5, .9), .09, issWhite);
    for (const x of [.9, 2.4]) { strut(g, V3(x, .3, 0), V3(x, 1.05, 0), .04); part(g, new THREE.SphereGeometry(.34, 20, 10, 0, Math.PI * 2, 0, .9), issWhite, x, 1.3).rotation.x = Math.PI * .85; }
    return g;
  }
  // the Orion capsule, nose along +z: all of the rocket that goes on to the station
  function buildOrion() {
    const g = new THREE.Group(), in_ = new THREE.Group(); in_.rotation.x = Math.PI / 2; g.add(in_);
    part(in_, new THREE.CylinderGeometry(.2, .58, .7, 32), issWhite);
    part(in_, cyl(.56, .8), issWhite, 0, -.75);
    part(in_, new THREE.CylinderGeometry(.2, .34, .35, 20), issDark, 0, -1.32);
    for (let i = 0; i < 4; i++) { const w = new THREE.Group(); w.rotation.y = i * Math.PI / 2 + Math.PI / 4; in_.add(w); part(w, box(1.7, .03, .36), ruPanels, 1.4, -.8); }
    return g;
  }
  let station = null;
  const orion = buildOrion(); orion.scale.setScalar(ORION_S); orion.visible = false; scene.add(orion);

  function keepAll(root) {   // free its GPU memory with the view
    root.traverse(o => { if (!o.material) return; keep(o.geometry); keep(o.material); for (const u of Object.values(o.material.uniforms || {})) if (u.value && u.value.isTexture) keep(u.value); if (o.material.map) keep(o.material.map); });
  }
  for (const d of planetsFor(api)) {
    const pivot = new THREE.Group(); pivot.rotation.x = d.tilt; pivot.rotation.z = d.id === 'orch' ? 0 : d.tilt * .6; scene.add(pivot);
    const pts = []; for (let i = 0; i <= 256; i++) { const a = i / 256 * Math.PI * 2; pts.push(new THREE.Vector3(Math.cos(a) * d.orbit, 0, Math.sin(a) * d.orbit)); }
    const orbitLine = new THREE.Line(keep(new THREE.BufferGeometry().setFromPoints(pts)), keep(new THREE.LineBasicMaterial({ color: '#ffffff', transparent: true, opacity: .018, depthWrite: false })));
    pivot.add(orbitLine);
    const body = new THREE.Group(); pivot.add(body);
    // the real shape of it; the station keeps a plain hidden ball as its frame
    const sunW = new THREE.Vector3(1, 0, 0);
    const kind = d.id === 'you' ? 'earth' : d.planet;
    const w = d.id === 'orch' || d.id === 'check' ? null : buildWorld(kind, sunW);
    const mesh = w ? w.surface : new THREE.Mesh(keep(new THREE.SphereGeometry(d.size, 8, 8)), keep(new THREE.MeshBasicMaterial()));
    if (w) {
      if (w.root) { w.root.scale.setScalar(d.size); body.add(w.root); }
      else { mesh.scale.setScalar(d.size); mesh.rotation.z = d.id === 'you' ? .41 : .3; body.add(mesh); }   // Earth leans 23.4°
      for (const extra of [w.air, w.extra]) if (extra) { extra.scale.multiplyScalar(d.size); body.add(extra); }
      keepAll(w.root || mesh); for (const extra of [w.air, w.extra]) if (extra) keepAll(extra);
    } else body.add(mesh);
    // where the rocket sets down: the planet itself, or for a gas giant one of its moons
    let ground = { obj: mesh, R: d.size, h: w && !w.root ? mesh.userData.height : null, moon: null };
    if (w && MOON_OF[d.planet]) {
      const name = MOON_OF[d.planet], m = buildMoon(name), R = d.size * .3, holder = new THREE.Group(), out = d.size * (d.planet === 'saturn' ? 2.8 : 2.5);
      m.scale.setScalar(R); holder.add(m); body.add(holder); keepAll(m);
      const tag = document.createElement('div'); tag.className = 'smn'; tag.innerHTML = `<b>${titleCase(name)}</b>`;
      const tagO = new CSS2DObject(tag); tagO.position.set(0, -(1 + .4 / R), 0); m.add(tagO);
      ground = { obj: m, R, h: m.userData.height, moon: { holder, a: d.phase + 2, out } };
      holder.position.set(Math.cos(d.phase + 2) * out, out * .12, Math.sin(d.phase + 2) * out);
    }
    let clouds = null, moonPivot = null;
    if (d.id === 'you') {
      // a cloud layer that drifts a little faster than the ground, and the Moon on a slightly tilted orbit
      clouds = w.clouds; clouds.scale.setScalar(d.size); clouds.rotation.z = .41; body.add(clouds); keepAll(clouds);
      moonPivot = new THREE.Group(); moonPivot.rotation.z = .09; body.add(moonPivot);
      const moon = buildMoon('luna'), mr = d.size * .27; moon.scale.setScalar(mr); keepAll(moon);
      moon.position.set(d.size * 2.9, 0, 0); moonPivot.add(moon); moon.material.transparent = true; moonPivot.userData.moon = moon;
      const ml = document.createElement('div'); ml.className = 'smn'; ml.innerHTML = '<b>Moon</b>';
      const mlo = new CSS2DObject(ml); mlo.position.set(0, -(1 + .5 / mr), 0); moon.add(mlo); moonPivot.userData.tag = ml;
    }
    const atmo = new THREE.Mesh(keep(new THREE.SphereGeometry(d.size * 1.06, 48, 48)), keep(new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.BackSide, vertexShader: RIM_VERT,
      uniforms: { uAct: { value: 0 }, uCol: { value: new THREE.Color(d.color).lerp(WHITE, .35) } },
      fragmentShader: `uniform float uAct; uniform vec3 uCol; varying vec3 vN; varying vec3 vView; void main(){ float f = 1. - abs(dot(vN, vView)); gl_FragColor = vec4(uCol, pow(f, 3.5) * (.12 + uAct * 1.2)); }`,
    })));
    body.add(atmo);
    if (d.id === 'orch') {   // a station, not a globe: the hidden mesh still gives the rocket and camera a frame to work in
      mesh.visible = atmo.visible = false; station = buildISS(); station.scale.setScalar(ISS_S); body.add(station);
    }
    if (d.id === 'check') mesh.visible = atmo.visible = orbitLine.visible = false;   // the building goes up once the Earth is there
    const hit = new THREE.Mesh(keep(new THREE.SphereGeometry(d.id === 'orch' ? .75 : d.id === 'check' ? .3 : Math.max(1.8, d.size * 1.9), 12, 12)), keep(new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false })));
    hit.userData.id = d.id; body.add(hit); pickables.push(hit);
    const label = makeLabel(); label.obj.position.set(0, d.id === 'orch' ? .85 : d.size + 1.2, 0); body.add(label.obj);
    P[d.id] = { ...d, pivot, body, mesh, atmo, orbitLine, label, angle: d.phase, act: 0, moons: new Map(), saidT: 0, clouds, moonPivot, ground, world: w, sunW };
  }

  /* ---------------------------------------------------------------- Mission Control: the building in Houston, turning with the Earth */
  const mcc = buildMissionControl(keep), EARTH = P.you;
  {
    const c = P.check, up = HOUSTON, south = new THREE.Vector3(0, -1, 0).addScaledVector(up, up.y).normalize();   // its front looks south
    c.pivot.removeFromParent(); EARTH.mesh.add(c.body);
    c.body.scale.setScalar(1 / EARTH.size);   // the globe is a unit ball scaled up: undo that, so the building is in world units
    c.body.position.copy(up).multiplyScalar(1 + EARTH.mesh.userData.height(up) + .022);
    c.body.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(new THREE.Vector3().crossVectors(up, south), up, south));
    c.body.add(mcc.root);
    c.label.obj.removeFromParent(); EARTH.body.add(c.label.obj);
  }
  const mccUp = out => out.set(0, 1, 0).applyQuaternion(P.check.body.getWorldQuaternion(_mccQ)), _mccQ = new THREE.Quaternion();
  const mccN = { value: new THREE.Vector3(0, 1, 0) };
  EARTH.clouds.material.onBeforeCompile = sh => {   // always clear skies over Houston
    sh.uniforms.mccN = mccN;
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vEW;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvEW = mat3(modelMatrix) * position;');
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nuniform vec3 mccN; varying vec3 vEW;').replace('#include <map_fragment>', '#include <map_fragment>\ndiffuseColor.a *= smoothstep(.25, .5, acos(clamp(dot(normalize(vEW), mccN), -1., 1.)));');
  };
  EARTH.clouds.material.needsUpdate = true;
  const radio = createRadio({ scene, camera, keep, sunR: SUN_R, dishAt: out => mcc.dish.getWorldPosition(out) });
  const _ma = new THREE.Vector3(), _mb = new THREE.Vector3(), _md = new THREE.Vector3(), _mbq = new THREE.Quaternion(), dishDir = new THREE.Vector3(0, 0, 1);
  // how far the Earth has to turn (round its axis) to bring Houston under the Sun; the agents all lie roughly that way
  function toSunward() {
    EARTH.body.getWorldQuaternion(_mbq).invert();
    mccUp(_ma).applyQuaternion(_mbq); EARTH.body.getWorldPosition(_mb).negate().normalize().applyQuaternion(_mbq);
    const a = Math.atan2(-_mb.z, _mb.x) - Math.atan2(-_ma.z, _ma.x);
    return Math.atan2(Math.sin(a), Math.cos(a));
  }
  function updateMission(dt, t) {
    const busy = !!(api.nodes.check || {}).busy;
    if (busy && !radio.far) radio.tune(endpoint(api.nodes.local?.busy ? 'local' : 'claude'));   // the view was opened in the middle of a check
    // on the air (or being looked at): Houston turns into daylight, in sight of whoever it is talking to
    if (busy || radio.level > .3 || follow === 'check') { const turn = toSunward() * Math.min(1, dt * 1.6); EARTH.mesh.rotation.y += turn; EARTH.clouds.rotation.y += turn; }
    EARTH.body.updateWorldMatrix(true, true);
    mccUp(mccN.value);
    mcc.update(t, radio.level);
    if (radio.far && radio.level > .02) {   // the dish follows them, but never points into the ground
      mcc.dish.getWorldPosition(_ma); radio.far(_mb).sub(_ma).normalize();
      const low = .12 - _mb.dot(mccN.value); if (low > 0) _mb.addScaledVector(mccN.value, low).normalize();
      dishDir.lerp(_mb, Math.min(1, dt * 2.5)).normalize();
    } else dishDir.lerp(_mb.copy(mccN.value), Math.min(1, dt * .8)).normalize();   // stowed: straight up
    mcc.dish.lookAt(mcc.dish.getWorldPosition(_ma).add(dishDir));
    radio.update(dt, t, busy);
    // its name: over the roof up close, under the Earth from far away (where the Earth's own name is above it)
    const o = P.check.label.obj, far = camera.position.distanceTo(EARTH.body.getWorldPosition(_ma)) > 9;
    if (far) o.position.set(0, -EARTH.size - 3, 0);
    else { P.check.body.getWorldPosition(_mb).addScaledVector(mccN.value, .27); o.position.copy(EARTH.body.worldToLocal(_mb)); }
  }

  /* ---------------------------------------------------------------- project files: a dust belt; each file has its own mote in it */
  const BELT_N = 900, BELT_R = 28;
  const belt = { pos: new Float32Array(BELT_N * 3), col: new Float32Array(BELT_N * 3), data: [], flash: new Float32Array(BELT_N) };
  for (let i = 0; i < BELT_N; i++) belt.data.push({ a: Math.random() * Math.PI * 2, r: BELT_R + (Math.random() + Math.random() - 1) * 2.4, y: (Math.random() - .5) * .7, w: .012 + Math.random() * .015, b: .12 + Math.random() * .25 });
  const beltGeo = keep(new THREE.BufferGeometry());
  beltGeo.setAttribute('position', new THREE.BufferAttribute(belt.pos, 3));
  beltGeo.setAttribute('color', new THREE.BufferAttribute(belt.col, 3));
  const beltPts = new THREE.Points(beltGeo, keep(new THREE.PointsMaterial({ size: .28, vertexColors: true, map: GLOW, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })));
  beltPts.frustumCulled = false; scene.add(beltPts);
  const beltIndex = path => hash(path) % BELT_N;
  const beltPos = (i, out) => { const d = belt.data[i]; return out.set(Math.cos(d.a) * d.r, d.y, Math.sin(d.a) * d.r); };

  /* ------------------------------------------------- little comets: files an agent wrote, circling that planet */
  const TRAIL = 36;
  const moonHitGeo = keep(new THREE.SphereGeometry(.3, 8, 8)), hitMat = keep(new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false }));
  function addMoon(id, path) {
    const p = P[id]; if (!p || !path) return;
    if (p.moons.has(path)) { p.moons.get(path).flash = 1; return; }
    if (p.moons.size >= 24) {   // keep the newest 24: the oldest moon leaves
      const [oldPath, old] = p.moons.entries().next().value;
      old.orbit.traverse(o => { if (o.isCSS2DObject) o.element.remove(); });
      old.head.material.dispose(); old.tail.geometry.dispose(); old.tail.material.dispose();
      old.orbit.removeFromParent(); pickables.splice(pickables.indexOf(old.hit), 1); p.moons.delete(oldPath);
    }
    const h = hash(path), m = new THREE.Group(), size = .34 + (h % 100) / 100 * .14;
    const head = spriteMat(GLOW, 1, size, '#eaf4ff'); m.add(head);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRAIL * 3), 3)); geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(TRAIL * 3), 3));
    const tail = new THREE.Points(geo, new THREE.PointsMaterial({ size: size * .55, map: GLOW, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    tail.frustumCulled = false;
    const orbit = new THREE.Group(); orbit.rotation.x = ((h >> 8) % 100 / 100 - .5) * 1.2; orbit.rotation.z = ((h >> 16) % 100 / 100 - .5) * 1.2;
    orbit.add(m, tail); p.body.add(orbit);
    const hit = new THREE.Mesh(moonHitGeo, hitMat); hit.userData.file = path; m.add(hit); pickables.push(hit);
    const tg = document.createElement('div'); tg.style.visibility = 'hidden'; tg.className = 'smn file'; tg.innerHTML = `<b>${esc(path.split('/').pop())}</b>`;
    const tgo = new CSS2DObject(tg); tgo.position.set(0, .45, 0); m.add(tgo);
    p.moons.set(path, { m, orbit, hit, head, tail, size, tg, r: p.size + 1 + p.moons.size * .42, a: (h % 628) / 100, w: .7 + (h % 60) / 100, flash: 1 });
  }
  // files written before the style was switched on
  for (const f of api.files.values()) {
    if (!f.writes || api.isBrainFile(f.path)) continue;
    addMoon(f.lastAgent === 'claude' ? 'claude' : 'local', f.path);
  }

  /* ---------------------------------------------------------------- the repository sky
     The whole project, drawn as constellations in the sky behind the system. Each top-level folder is a constellation
     (the files in the project root make one more, named after the project); a folder is a bright star, a file a faint
     one, and the lines follow the folder tree. Folders too big to draw become one star with a count. When an agent
     reads, searches or writes a file, its star flares in that agent's colour, the lines back to its constellation light
     up and a beam joins the agent to it. The Repository panel lists the files touched in this thread: hover a row to
     light its star, click it to turn the sky toward it. */
  const SKY_R = 430, STAR_MAX = 900, DIR_FILES_MAX = 14;
  const AGENT_COL = { claude: P.claude.color, local: P.local.color };
  const agentColor = a => AGENT_COL[a] || '#f2efe8';
  const agentName = a => a === 'claude' ? api.planner().name : a === 'local' ? api.local().name : a === 'ext' ? 'outside' : '';
  const OP_IC = { read: '◉', write: '✎', search: '⌕', list: '☰' };
  const isProjectFile = path => !!path && path !== '.' && !api.isBrainFile(path);
  const projPath = () => String((api.project && api.project()) || '');
  const projName = () => projPath().replace(/\\/g, '/').replace(/\/$/, '').split('/').pop() || 'project';
  const parentDir = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });

  // which files: the project's file list (from the server), plus every project file an agent touched
  const listed = new Set(), touched = new Set();
  let listedFor = null, listLoading = false, skyDirty = true, skyAt = 0, repoDirty = true, hlRow = null, hoverStar = null;
  function loadList() {
    const pr = projPath(); listedFor = pr; listLoading = true;
    fetch('/api/tree' + location.search).then(r => r.ok ? r.json() : { files: [] }).catch(() => ({ files: [] })).then(j => {
      listLoading = false;
      if (projPath() !== pr) return;
      listed.clear(); for (const p of j.files || []) if (isProjectFile(p)) listed.add(p);
      skyDirty = true;
    });
  }
  function syncFiles() {
    if (projPath() !== listedFor && !listLoading) { loadList(); repoDirty = true; }
    let n = 0;
    for (const f of api.files.values()) if (isProjectFile(f.path)) {
      n++;
      if (!touched.has(f.path)) { touched.add(f.path); repoDirty = true; if (!stars.has(f.path)) skyDirty = true; }
    }
    if (n !== touched.size) {   // a new thread: start the touched list again
      touched.clear(); for (const f of api.files.values()) if (isProjectFile(f.path)) touched.add(f.path);
      repoDirty = skyDirty = true;
    }
  }

  // stars: one point cloud (size and colour per star) and the constellation lines
  const stars = new Map();   // key -> star; key is the file path, 'd:' + folder path, folder + '/*' for "N more", '#root'
  let starList = [], edges = [], groups = [];
  const starMat = keep(new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: { uMap: { value: GLOW }, uScale: { value: 500 } },
    vertexShader: `attribute vec3 scol; attribute float ssize; uniform float uScale; varying vec3 vC;
      void main(){ vC = scol; vec4 mv = modelViewMatrix * vec4(position, 1.); gl_PointSize = min(90., ssize * uScale / -mv.z); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform sampler2D uMap; varying vec3 vC; void main(){ vec4 t = texture2D(uMap, gl_PointCoord); gl_FragColor = vec4(vC * t.rgb * t.a, t.a); }`,
  }));
  let starGeo = new THREE.BufferGeometry();
  const starPts = new THREE.Points(starGeo, starMat); starPts.frustumCulled = false; scene.add(starPts);
  let lineGeo = new THREE.BufferGeometry();
  const skyLines = new THREE.LineSegments(lineGeo, keep(new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })));
  skyLines.frustumCulled = false; scene.add(skyLines);
  const groupLabels = new Map();   // constellation name tags, by group key
  const tagPool = [];              // name tags for the stars that are active or hovered right now
  for (let i = 0; i < 12; i++) {
    const el = document.createElement('div'); el.className = 'sast';
    const o = new CSS2DObject(el); o.visible = false; scene.add(o); tagPool.push({ el, o, star: null });
  }

  // what to draw: the folder tree, cut down to STAR_MAX stars (deep folders and long file lists become one star)
  function skyTree() {
    const mk = (name, path) => ({ name, path, dirs: new Map(), files: [], total: 0, hot: false });
    const root = mk(projName(), '');
    for (const p of new Set([...listed, ...touched])) {
      let d = root; const parts = p.split('/'), hot = touched.has(p);
      for (let i = 0; i < parts.length - 1; i++) {
        if (!d.dirs.has(parts[i])) d.dirs.set(parts[i], mk(parts[i], parts.slice(0, i + 1).join('/')));
        d = d.dirs.get(parts[i]); d.total++; if (hot) d.hot = true;
      }
      d.files.push(p); root.total++;
    }
    const fileKids = d => {
      const fl = d.files.slice().sort(byName);
      if (fl.length <= DIR_FILES_MAX) return fl.map(p => ({ kind: 'file', key: p, path: p, name: p.split('/').pop(), kids: [] }));
      const hot = fl.filter(p => touched.has(p));
      return [...hot.map(p => ({ kind: 'file', key: p, path: p, name: p.split('/').pop(), kids: [] })),
        { kind: 'more', key: (d.path ? d.path + '/' : '') + '*', path: d.path, name: `${fl.length - hot.length} more`, count: fl.length - hot.length, kids: [] }];
    };
    let cap = 12;
    const build = (d, depth) => {
      const n = { kind: 'dir', key: 'd:' + d.path, path: d.path, name: d.name, count: d.total, kids: [] };
      if (depth > cap && !d.hot) { n.collapsed = true; return n; }
      for (const k of [...d.dirs.keys()].sort(byName)) n.kids.push(build(d.dirs.get(k), depth + 1));
      n.kids.push(...fileKids(d));
      return n;
    };
    const size = n => 1 + n.kids.reduce((t, k) => t + size(k), 0);
    let tops;
    do {
      tops = [...root.dirs.keys()].sort(byName).map(k => build(root.dirs.get(k), 1));
      if (tops.reduce((t, n) => t + size(n), 0) + root.files.length <= STAR_MAX) break;
    } while (--cap >= 1);
    const out = tops.map(n => ({ key: n.path, name: n.name + '/', count: n.count, root: n }));
    if (root.files.length) out.unshift({ key: '', name: './', count: root.files.length, top: true,
      root: { kind: 'root', key: '#root', path: '', name: projName(), kids: fileKids(root) } });
    return out;
  }

  // where: each constellation as a radial tree (a folder in the middle of its leaves, one ring per level), all of them
  // side by side in one arc of sky behind the sun, as wide as each needs, alternating a little higher and lower
  const leaves = n => n.kids.length ? n.kids.reduce((t, k) => t + leaves(k), 0) : 1;
  const rnd = (s, k) => (hash(s + '#' + k) % 10000) / 10000;
  const UP = new THREE.Vector3(0, 1, 0);
  function layoutSky() {
    skyDirty = false; skyAt = performance.now();
    groups = skyTree();
    let STEP = .04;
    for (const G of groups) {
      G.nodes = []; G.maxR = 0;
      (function place(n, a0, a1, depth, parent) {
        const ang = (a0 + a1) / 2 + (rnd(n.key, 1) - .5) * (a1 - a0) * .5;
        const r = depth ? depth * (.72 + rnd(n.key, 2) * .5) : 0;   // in steps
        const node = { n, depth, parent, u: Math.cos(ang) * r, v: Math.sin(ang) * r * .7 };
        G.nodes.push(node); G.maxR = Math.max(G.maxR, Math.hypot(node.u, node.v));
        const L = leaves(n); let a = a0;
        for (const k of n.kids) { const span = (a1 - a0) * leaves(k) / L; place(k, a, a + span, depth + 1, node); a += span; }
      })(G.root, 0, Math.PI * 2, 0, null);
    }
    const GAP = .035, width = G => G.maxR * 1.5 * STEP + GAP;
    let total = groups.reduce((t, G) => t + width(G), 0);
    if (total > Math.PI * 1.9) { STEP *= Math.PI * 1.9 / total; total = groups.reduce((t, G) => t + width(G), 0); }   // a huge repository: the whole horizon
    const seen = new Set();
    starList = []; edges = [];
    let lon = -total / 2;
    groups.forEach((G, gi) => {
      const w = width(G), lo = lon + w / 2, la = gi % 2 ? .05 : -.04; lon += w;
      const c = new THREE.Vector3(Math.cos(la) * Math.sin(lo), Math.sin(la), -Math.cos(la) * Math.cos(lo));
      const e1 = new THREE.Vector3().crossVectors(UP, c).normalize(), e2 = new THREE.Vector3().crossVectors(c, e1).normalize();
      G.dir = c;
      for (const node of G.nodes) {
        const n = node.n;
        let s = stars.get(n.key);
        if (!s) { s = { key: n.key, flare: 0, color: new THREE.Color('#ffffff'), tw: .5 + rnd(n.key, 3) * 1.8, ph: rnd(n.key, 4) * 6.28, cur: null, k: 0 }; stars.set(n.key, s); }
        Object.assign(s, { kind: n.kind, path: n.path, name: n.name, count: n.count, collapsed: n.collapsed, group: G, depth: node.depth,
          parent: node.parent ? node.parent.star : null, i: starList.length });
        s.goal = c.clone().addScaledVector(e1, node.u * STEP).addScaledVector(e2, node.v * STEP).normalize().multiplyScalar(SKY_R);
        if (!s.cur) s.cur = s.goal.clone();
        s.base = node.depth === 0 ? 22 : n.kind === 'dir' ? (n.collapsed ? 11 + Math.min(6, Math.log2(1 + (n.count || 1))) : 13) : n.kind === 'more' ? 7 + Math.min(6, Math.log2(1 + n.count)) : 6 + rnd(n.key, 5) * 3;
        s.lum = node.depth === 0 ? .95 : n.kind === 'dir' ? .8 : n.kind === 'more' ? .45 : .5;
        node.star = s; starList.push(s); seen.add(n.key);
        if (s.parent) edges.push({ a: s.parent, b: s });
      }
      // the constellation's name, above it
      let L = groupLabels.get(G.key);
      if (!L) {
        const el = document.createElement('div'); el.className = 'scon';
        const o = new CSS2DObject(el); scene.add(o);
        L = { el, o }; groupLabels.set(G.key, L);
        el.addEventListener('click', () => { if (L.G) flyTo({ face: L.G.dir }); });
        el.addEventListener('pointerenter', () => { L.hover = true; }); el.addEventListener('pointerleave', () => { L.hover = false; });
      }
      L.G = G; L.heat = L.heat || 0;
      L.el.innerHTML = `<b>${esc(G.name)}</b><span>${G.count} file${G.count === 1 ? '' : 's'}${G.top ? ' · project root' : ''}</span>`;
      L.o.position.copy(c.clone().addScaledVector(e2, G.maxR * .7 * STEP + .03).normalize().multiplyScalar(SKY_R));
    });
    for (const [k, L] of groupLabels) if (!groups.some(G => G.key === k)) { L.o.removeFromParent(); L.el.remove(); groupLabels.delete(k); }
    for (const k of [...stars.keys()]) if (!seen.has(k)) stars.delete(k);
    // fresh buffers for the new star count
    starGeo.dispose(); starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(starList.length * 3), 3));
    starGeo.setAttribute('scol', new THREE.BufferAttribute(new Float32Array(starList.length * 3), 3));
    starGeo.setAttribute('ssize', new THREE.BufferAttribute(new Float32Array(starList.length), 1));
    starPts.geometry = starGeo;
    lineGeo.dispose(); lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(edges.length * 6), 3));
    lineGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(edges.length * 6), 3));
    skyLines.geometry = lineGeo;
    for (const e of edges) e.heat = e.b.edgeHeat || 0;
  }
  // the star a path is drawn as: its own, or the "N more" / folder star it is folded into
  function starFor(path) {
    if (!path) return stars.get('#root') || null;
    if (stars.has(path)) return stars.get(path);
    for (let d = parentDir(path); ; d = parentDir(d)) {
      const s = stars.get(d + '/*') || stars.get('d:' + d) || (d === '' ? stars.get('#root') : null);
      if (s) return s;
      if (!d) return null;
    }
  }
  function flashFile(path) {
    belt.flash[beltIndex(path)] = 1;
    const s = starFor(path); if (!s) return;
    const f = api.files.get(path);
    s.flare = 1; s.color.set(agentColor(f && f.lastAgent)); s.op = OP_IC[f && f.op] || '';
    for (let t = s; t.parent; t = t.parent) { t.edgeHeat = 1; t.parent.flare = Math.max(t.parent.flare, .4); t.parent.color.copy(s.color); }
    const L = groupLabels.get(s.group.key); if (L) L.heat = 1;
  }

  // the Repository panel: the files touched in this thread, as a tree
  const repoEl = root.querySelector('.solar-repo'), repoTree = repoEl.querySelector('.srt'), repoFoot = repoEl.querySelector('.srf');
  try { if (localStorage.getItem('to-solar-repo') === '0') { repoEl.hidden = true; root.querySelector('.solar-ctl [data-k="repo"]').classList.remove('on'); } } catch { }
  let rows = [], rowEl = new Map(), lastProj = null;
  function buildRows() {
    const mk = (name, path) => ({ name, path, sub: new Map(), files: [] }), base = mk(projName(), '');
    for (const path of touched) {
      let d = base; const parts = path.split('/');
      for (let i = 0; i < parts.length - 1; i++) {
        if (!d.sub.has(parts[i])) d.sub.set(parts[i], mk(parts[i], parts.slice(0, i + 1).join('/')));
        d = d.sub.get(parts[i]);
      }
      d.files.push(path);
    }
    const out = [];
    const walk = (d, depth) => {
      let name = d.name, node = d;
      while (depth > 0 && !node.files.length && node.sub.size === 1) { node = [...node.sub.values()][0]; name += '/' + node.name; }   // a/b/c/ on one row
      const row = { type: depth ? 'dir' : 'root', path: node.path, name: depth ? name + '/' : name, depth, n: 0 };
      out.push(row); const start = out.length;
      for (const k of [...node.sub.keys()].sort(byName)) walk(node.sub.get(k), depth + 1);
      for (const path of node.files.sort(byName)) out.push({ type: 'file', path, name: path.split('/').pop(), depth: depth + 1 });
      row.n = out.slice(start).filter(x => x.type === 'file').length;
    };
    walk(base, 0);
    return out;
  }
  function renderRepo() {
    repoDirty = false;
    rows = buildRows(); rowEl = new Map(); lastProj = projName();
    const pth = repoEl.querySelector('.srh .pth');
    repoEl.querySelector('.srh b').textContent = lastProj;
    pth.textContent = pth.title = projPath();
    const inProject = listed.size ? ` · ${listed.size} in the project` : '';
    if (!touched.size) {
      repoTree.innerHTML = `<div class="sre">No files touched yet. The sky behind the system is this repository: each constellation is a folder. Files the agents read, search or write flare there and are listed here.</div>`;
      repoFoot.textContent = listed.size ? `${listed.size} files in the project` : ''; return;
    }
    repoTree.innerHTML = rows.map((r, i) => `<div class="srow ${r.type}" data-i="${i}" style="--d:${r.depth}"><i></i><span>${esc(r.name)}</span><em>${r.type === 'file' ? '' : r.n}</em></div>`).join('');
    repoTree.querySelectorAll('.srow').forEach(el => { rowEl.set(rows[+el.dataset.i], el); });
    repoFoot.textContent = `${touched.size} touched${inProject}`;
  }
  const rowOf = el => el && el.closest('.srow') ? rows[+el.closest('.srow').dataset.i] : null;
  repoTree.addEventListener('pointerover', e => { hlRow = rowOf(e.target); });
  repoTree.addEventListener('pointerleave', () => { hlRow = null; });
  repoTree.addEventListener('click', e => {
    const r = rowOf(e.target); if (!r) return;
    if (r.type === 'root') return flyTo('__home');
    const s = r.type === 'file' ? starFor(r.path) : stars.get('d:' + r.path) || starFor(r.path + '/x');
    if (s) flyTo({ face: s.group.dir });
  });
  const lit = s => {   // is this star picked out by the hovered row or the pointer?
    if (hoverStar === s) return true;
    if (!hlRow) return false;
    if (hlRow.type === 'file') return starFor(hlRow.path) === s;
    if (hlRow.type === 'root') return true;
    return s.path === hlRow.path || (s.path || '').startsWith(hlRow.path + '/');
  };
  function starTip(s) {
    if (s.kind === 'file') {
      const f = api.files.get(s.path) || {};
      const bits = [f.reads ? `read ${f.reads}×` : '', f.writes ? `written ${f.writes}×` : '', f.searches ? `searched ${f.searches}×` : ''].filter(Boolean).join(' · ');
      return `<b>${esc(s.name)}</b>${esc(s.path)}<br><span class="k">${esc(bits || (touched.has(s.path) ? 'touched in this thread' : 'not touched yet'))}${f.lastAgent ? ' · last: ' + esc(agentName(f.lastAgent)) : ''}</span>`;
    }
    if (s.kind === 'more') return `<b>${esc(s.name)}</b>${esc(s.path ? s.path + '/' : 'project root')}<br><span class="k">files in this folder, drawn as one star</span>`;
    if (s.kind === 'root') return `<b>${esc(s.name)}</b>the project's root folder<br><span class="k">the files that are not in a folder</span>`;
    return `<b>${esc(s.name)}/</b>${esc(s.path)}<br><span class="k">${s.count} file${s.count === 1 ? '' : 's'}${s.collapsed ? ' · too many to draw one by one' : ''}</span>`;
  }
  // which star is under the pointer
  const starRay = new THREE.Raycaster(); starRay.params.Points.threshold = 5;
  function pickStar() {
    if (!starList.length) return null;
    starRay.setFromCamera(mouse, camera);
    const h = starRay.intersectObject(starPts, false)[0];
    return h ? starList[h.index] || null : null;
  }

  const WHITE3 = new THREE.Color('#ffffff'), tmpC = new THREE.Color();
  function updateSky(dt, t, now, doLabels) {
    if (doLabels) syncFiles();
    if (skyDirty && now - skyAt > 250) layoutSky();
    if (repoDirty || (doLabels && projName() !== lastProj)) renderRepo();
    starMat.uniforms.uScale.value = H / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
    const pos = starGeo.attributes.position, col = starGeo.attributes.scol, size = starGeo.attributes.ssize;
    if (!pos) return;
    const ease = Math.min(1, dt * 2);
    for (const s of starList) {
      if (s.kind === 'file') {
        const f = api.files.get(s.path);
        if (f) { const a = Math.max(f.act || 0, (f.heat || 0) * .5); if (a > s.flare) { s.flare = a; s.color.set(agentColor(f.lastAgent)); } }
      }
      s.flare *= Math.exp(-dt * .7);
      s.cur.lerp(s.goal, ease);
      const hl = lit(s); s.k += ((hl ? 1 : 0) - s.k) * Math.min(1, dt * 8);
      const tw = .82 + Math.sin(t * s.tw + s.ph) * .18;
      pos.setXYZ(s.i, s.cur.x, s.cur.y, s.cur.z);
      size.setX(s.i, s.base * (tw + s.flare * 1.6 + s.k * .7));
      tmpC.copy(WHITE3).lerp(s.color, Math.min(1, s.flare * 1.6)).multiplyScalar(s.lum * tw + s.flare * .9 + s.k * .5);
      col.setXYZ(s.i, tmpC.r, tmpC.g, tmpC.b);
    }
    pos.needsUpdate = col.needsUpdate = size.needsUpdate = true;
    const lp = lineGeo.attributes.position, lc = lineGeo.attributes.color;
    edges.forEach((e, i) => {
      e.b.edgeHeat = (e.b.edgeHeat || 0) * Math.exp(-dt * .8);
      const hl = e.b.k > .3;
      lp.setXYZ(i * 2, e.a.cur.x, e.a.cur.y, e.a.cur.z); lp.setXYZ(i * 2 + 1, e.b.cur.x, e.b.cur.y, e.b.cur.z);
      const v = .09 + e.b.edgeHeat * .7 + (hl ? .3 : 0);
      tmpC.copy(WHITE3).lerp(e.b.color, Math.min(1, e.b.edgeHeat * 1.4)).multiplyScalar(v);
      lc.setXYZ(i * 2, tmpC.r * .7, tmpC.g * .7, tmpC.b * .7); lc.setXYZ(i * 2 + 1, tmpC.r, tmpC.g, tmpC.b);
    });
    lp.needsUpdate = lc.needsUpdate = true;
    for (const L of groupLabels.values()) {
      L.heat *= Math.exp(-dt * .6);
      L.el.classList.toggle('hot', L.heat > .25 || !!L.hover || (hoverStar && hoverStar.group === L.G) || (!!hlRow && hlRow.type !== 'root' && L.G && (L.G.key === hlRow.path.split('/')[0] || (L.G.top && !hlRow.path.includes('/') && hlRow.type === 'file'))));
    }
    // name tags: the most active or highlighted stars
    if (doLabels) {
      const want = starList.filter(s => s.kind !== 'root' && s.kind !== 'dir' ? s.flare > .12 || s.k > .5 : s.k > .5 && hoverStar === s)
        .sort((a, b) => (b.flare + b.k) - (a.flare + a.k)).slice(0, tagPool.length);
      tagPool.forEach((tg, i) => {
        const s = want[i]; tg.star = s || null; tg.o.visible = !!s;
        tg.el.classList.toggle('on', !!s);
        if (s) tg.el.textContent = (s.flare > .12 && s.op ? s.op + ' ' : '') + (s.kind === 'dir' ? s.name + '/' : s.name);
      });
    }
    for (const tg of tagPool) if (tg.star) tg.o.position.copy(tg.star.cur);
    // the Repository panel rows follow their stars
    if (!doLabels || repoEl.hidden) return;
    for (const [row, el] of rowEl) {
      let act = 0, op = '', who = '';
      if (row.type === 'file') {
        const f = api.files.get(row.path) || {};
        act = Math.min(1, Math.max(f.act || 0, (f.heat || 0) * .55));
        op = OP_IC[f.op] || '·';
        who = act > .06 ? agentName(f.lastAgent) : '';
        if (act > .85 && !el.classList.contains('hot')) el.scrollIntoView({ block: 'nearest' });
      } else {
        for (const p of touched) if (row.type === 'root' || p.startsWith(row.path + '/')) { const f = api.files.get(p); if (f) act = Math.max(act, Math.min(1, Math.max(f.act || 0, (f.heat || 0) * .55))); }
      }
      el.style.setProperty('--a', act.toFixed(2));
      el.classList.toggle('hot', act > .06);
      el.classList.toggle('hl', hlRow === row);
      if (row.type === 'file') { el.firstChild.textContent = op; el.lastChild.textContent = who; }
    }
  }

  // beams: a thin line of light from an agent to a star while something travels between them
  const beams = [];
  function beam(ea, eb, color, dur) {
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
    const line = new THREE.Line(g, new THREE.LineBasicMaterial({ color: color || '#ffffff', transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
    line.frustumCulled = false; scene.add(line);
    beams.push({ line, ea, eb, t: 0, dur, life: dur + 1.4 });
  }
  const bA = new THREE.Vector3(), bB = new THREE.Vector3();
  function updateBeams(dt) {
    for (let i = beams.length - 1; i >= 0; i--) {
      const b = beams[i]; b.t += dt;
      b.ea(bA); b.eb(bB);
      b.line.geometry.attributes.position.setXYZ(0, bA.x, bA.y, bA.z); b.line.geometry.attributes.position.setXYZ(1, bB.x, bB.y, bB.z);
      b.line.geometry.attributes.position.needsUpdate = true;
      b.line.material.opacity = .4 * (b.t < b.dur ? .35 + .65 * b.t / b.dur : Math.max(0, 1 - (b.t - b.dur) / (b.life - b.dur)));
      if (b.t >= b.life) { b.line.removeFromParent(); b.line.geometry.dispose(); b.line.material.dispose(); beams.splice(i, 1); }
    }
  }

  /* ---------------------------------------------------------------- outside sessions: comets on long, tilted ellipses */
  const comets = new Map();
  function makeComet(sid) {
    const h = hash(sid), g = new THREE.Group(); scene.add(g);
    const head = spriteMat(GLOW, 1, 1.4); g.add(head);
    const TAIL = 70, tp = new Float32Array(TAIL * 3), tc = new Float32Array(TAIL * 3), geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(tp, 3)); geo.setAttribute('color', new THREE.BufferAttribute(tc, 3));
    const tail = new THREE.Points(geo, new THREE.PointsMaterial({ size: .42, vertexColors: true, map: GLOW, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    tail.frustumCulled = false; scene.add(tail);
    const hit = new THREE.Mesh(keep(new THREE.SphereGeometry(1.6, 8, 8)), hitMat); hit.userData.sat = sid; g.add(hit); pickables.push(hit);
    return { g, head, tail, tp, tc, TAIL, trail: [], hit, a: (h % 628) / 100, ax: 46 + h % 14, e: .55 + (h >> 4) % 15 / 100,
      rot: new THREE.Euler(((h >> 8) % 100 / 100 - .5) * 1.1, (h >> 12) % 628 / 100, ((h >> 16) % 100 / 100 - .5) * .6), flash: 0 };
  }
  function dropComet(sid) {
    const c = comets.get(sid); if (!c) return;
    c.g.removeFromParent(); c.tail.removeFromParent(); c.tail.geometry.dispose(); c.tail.material.dispose(); c.head.material.dispose();
    pickables.splice(pickables.indexOf(c.hit), 1); comets.delete(sid);
  }
  function syncComets() {
    for (const sid of api.sats.keys()) if (!comets.has(sid)) comets.set(sid, makeComet(sid));
    for (const sid of [...comets.keys()]) if (!api.sats.has(sid)) dropComet(sid);
  }
  const cometV = new THREE.Vector3();
  function updateComets(dt, orbiting) {
    for (const [sid, c] of comets) {
      if (orbiting) c.a += dt * .035;
      const r = c.ax * (1 - c.e * c.e) / (1 + c.e * Math.cos(c.a));
      cometV.set(Math.cos(c.a) * r, 0, Math.sin(c.a) * r).applyEuler(c.rot);
      c.g.position.copy(cometV);
      c.trail.unshift(cometV.clone()); if (c.trail.length > c.TAIL) c.trail.pop();
      c.flash *= Math.exp(-dt * 1.5);
      const n = api.sats.get(sid), act = Math.max(c.flash, n ? n.act || 0 : 0);
      c.head.scale.setScalar(1.4 + act * 1.6);
      for (let i = 0; i < c.TAIL; i++) {
        const p = c.trail[Math.min(i, c.trail.length - 1)], k = Math.pow(1 - i / c.TAIL, 1.6) * (.8 + act * .6);
        c.tp.set([p.x, p.y, p.z], i * 3); c.tc.set([k * 1, k * .93, k * .84], i * 3);
      }
      c.tail.geometry.attributes.position.needsUpdate = c.tail.geometry.attributes.color.needsUpdate = true;
    }
  }

  /* ---------------------------------------------------------------- who is working: halo, spinning ring, beacon and card on a busy planet
     Every busy planet gets a halo and a ring turning round it, and its orbit lights up. The main one (check, then the coder,
     then the planner, then the orchestrator) also gets a line rising to a card: model, what it is doing, a live meter, time. */
  const WORK_ORDER = ['check', 'local', 'claude', 'orch'];
  function modelOf(id) {
    if (id === 'claude') {
      const p = api.planner() || {};
      return p.kind === 'opencode' ? `OpenCode Zen · ${p.model || 'free model'}` : p.kind === 'cloud' ? `${p.preset_label || 'cloud'} · ${p.model || ''}` : 'Claude Code CLI';
    }
    if (id === 'local') { const l = api.local() || {}; return String(l.model_id || l.runner || l.mode || 'local model').split(/[\\/]/).pop(); }
    return { orch: 'token router', check: 'build + acceptance check', you: 'operator' }[id] || '';
  }
  const fmtS = ms => { const s = Math.max(0, ms / 1000); return s < 60 ? s.toFixed(1) + ' s' : `${Math.floor(s / 60)}m ${String(Math.floor(s % 60)).padStart(2, '0')}s`; };
  for (const p of Object.values(P)) {
    p.halo = spriteMat(GLOW, 0, p.size * 6, p.color); p.body.add(p.halo);
    p.spin = new THREE.Mesh(keep(new THREE.TorusGeometry(p.size * 1.95, p.id === 'check' ? .005 : .04, 8, 96, Math.PI * 1.4)), keep(new THREE.MeshBasicMaterial({ color: p.color, transparent: true, opacity: 0, depthWrite: false })));
    p.spin.rotation.x = Math.PI / 2; p.body.add(p.spin);
    const stem = p.id === 'check' ? EARTH : p, top = stem.size + (p.id === 'check' ? 1 : 5.5);   // Mission Control's card stands beside the Earth, clear of the radio link
    p.beacon = new THREE.Line(keep(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, stem.size + .4, 0), new THREE.Vector3(0, top, 0)])),
      keep(new THREE.LineBasicMaterial({ color: p.color, transparent: true, opacity: 0, depthWrite: false })));
    stem.body.add(p.beacon);
    const card = document.createElement('div'); card.className = 'sact'; card.style.setProperty('--c', p.color);
    card.innerHTML = `<div class="k">Now running</div><b></b><span class="m"></span><div class="st"></div><div class="say"></div><div class="eq">${'<i></i>'.repeat(14)}</div><div class="nums"><span class="tok"></span><span class="tm"></span></div>`;
    [...card.querySelectorAll('.eq i')].forEach((i, k) => { i.style.animationDelay = (-(k * 137) % 900) + 'ms'; });
    p.card = card; p.cardEls = { name: card.querySelector('b'), model: card.querySelector('.m'), st: card.querySelector('.st'), say: card.querySelector('.say'), tok: card.querySelector('.tok'), tm: card.querySelector('.tm') };
    const cardO = new CSS2DObject(card); cardO.position.set(0, top + .3, 0); cardO.center.set(p.id === 'check' ? -.35 : .5, 1); stem.body.add(cardO);   // grows upward from the beacon
    p.work = 0; p.busyAt = 0; p.tok0 = 0;
  }
  function primaryWorker() { for (const id of WORK_ORDER) if (api.nodes[id] && api.nodes[id].busy) return id; return null; }

  /* ---------------------------------------------------------------- your message: an SLS rocket that carries it from planet to planet
     Built in metres from the real proportions (orange core stage, two white five-segment boosters, the tapered stage adapter, the white
     Orion stack under its abort-system fairing and tower, four RS-25 bells), then scaled down. It follows the message: each send between
     two planets that starts where the message is makes it fly there, and that send's light lands when the rocket does. */
  const rocket = new THREE.Group(); scene.add(rocket);
  const ROCKET_LEN = 2.8, RM = ROCKET_LEN / 103;            // the stack spans about -5.5 m (engine bells) to 97.5 m (tower tip)
  const TAIL = 52 * RM;                                     // from the middle of the stack to the bottom of the bells
  const plumeU = { uThrust: { value: 0 }, uTime: { value: 0 } };
  {
    const sls = new THREE.Group(); sls.rotation.x = Math.PI / 2; sls.scale.setScalar(RM); rocket.add(sls);   // +y (nose) -> +z
    const stack = new THREE.Group(); stack.position.y = -46; sls.add(stack);
    const tex = (w, h, draw) => { const t = keep(canvasTex(w, h, draw, true)); t.anisotropy = 8; return t; };
    const rnd = (a, b) => a + Math.random() * (b - a);
    const roll = (g, x, y, s) => { g.fillStyle = '#111'; g.fillRect(x, y, s, s); g.fillRect(x + s, y + s, s, s); g.fillStyle = '#f2f2ee'; g.fillRect(x + s, y, s, s); g.fillRect(x, y + s, s, s); };   // roll marks
    const coreTex = tex(1024, 2048, (g, w, h) => {   // sprayed-on orange foam, weathered streaks, weld rings, the intertank band
      const grd = g.createLinearGradient(0, 0, 0, h); grd.addColorStop(0, '#d0762f'); grd.addColorStop(.5, '#c4652a'); grd.addColorStop(1, '#b85a25');
      g.fillStyle = grd; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 900; i++) { g.fillStyle = Math.random() < .5 ? `rgba(90,30,5,${rnd(.03, .09)})` : `rgba(255,190,120,${rnd(.02, .07)})`; g.fillRect(rnd(0, w), rnd(0, h), rnd(1, 4), rnd(40, 400)); }
      g.fillStyle = 'rgba(120,45,12,.3)'; g.fillRect(0, h * .17, w, h * .09);
      for (let x = 0; x < w; x += 9) { g.fillStyle = 'rgba(70,25,5,.18)'; g.fillRect(x, h * .17, 2, h * .09); }
      for (const f of [.012, .1, .17, .26, .45, .62, .8, .93]) { g.fillStyle = 'rgba(255,205,140,.45)'; g.fillRect(0, h * f, w, 5); }
      for (const [u, f] of [[.25, .05], [.25, .3], [.25, .55], [.75, .14], [.75, .4], [.25, .88], [.75, .72]]) roll(g, w * u, h * f, 14);
      for (const f of [.33, .36, .39]) { g.fillStyle = '#e9e5dc'; g.beginPath(); g.arc(w * .25 + 30, h * f, 7, 0, Math.PI * 2); g.fill(); }
    });
    const ringTex = (base, lines) => tex(512, 512, (g, w, h) => {
      g.fillStyle = base; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 200; i++) { g.fillStyle = `rgba(90,30,5,${rnd(.02, .07)})`; g.fillRect(rnd(0, w), rnd(0, h), rnd(1, 3), rnd(30, 200)); }
      for (const f of lines) { g.fillStyle = 'rgba(255,205,140,.5)'; g.fillRect(0, h * f, w, 5); }
    });
    const srbTex = tex(512, 2048, (g, w, h) => {   // white boosters, grey joints between the five segments, roll marks
      g.fillStyle = '#d9d7d1'; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 300; i++) { g.fillStyle = `rgba(120,115,105,${rnd(.02, .06)})`; g.fillRect(rnd(0, w), rnd(0, h), rnd(1, 3), rnd(30, 300)); }
      for (const f of [.04, .21, .39, .57, .75, .93]) { g.fillStyle = 'rgba(80,78,72,.55)'; g.fillRect(0, h * f, w, 6); g.fillStyle = 'rgba(160,156,148,.4)'; g.fillRect(0, h * f + 6, w, 10); }
      for (const [u, f] of [[.25, .08], [.25, .3], [.75, .16], [.75, .48], [.25, .66], [.75, .82]]) roll(g, w * u, h * f, 12);
      g.fillStyle = '#151515'; for (let i = 0; i < 3; i++) g.fillRect(w * .25 + 4, h * (.44 + i * .03), 10, 30);
    });
    const whiteTex = tex(512, 512, (g, w, h) => {
      g.fillStyle = '#d6d5d0'; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 120; i++) { g.fillStyle = `rgba(110,110,105,${rnd(.02, .05)})`; g.fillRect(rnd(0, w), rnd(0, h), rnd(1, 3), rnd(20, 120)); }
      for (const f of [.1, .5]) { g.fillStyle = 'rgba(90,90,85,.35)'; g.fillRect(0, h * f, w, 3); }
      roll(g, w * .25, h * .3, 12); roll(g, w * .75, h * .65, 12); g.fillStyle = '#151515'; g.fillRect(w * .25 + 40, h * .7, 22, 22);
    });
    // a faint glow of its own (emissive = its own colours) so the shadow side still reads against black space
    const mat = (o) => keep(new THREE.MeshStandardMaterial({ roughness: .75, metalness: .05, ...o, emissive: o.color || '#ffffff', emissiveMap: o.map || null, emissiveIntensity: .2 }));
    const orange = mat({ map: coreTex, roughness: .85 }), white = mat({ map: whiteTex, roughness: .55 }), srbM = mat({ map: srbTex, roughness: .6 });
    const metal = mat({ color: '#4c4b48', roughness: .35, metalness: .85, side: THREE.DoubleSide }), grey = mat({ color: '#9c9a94', roughness: .6, metalness: .3 });
    const offWhite = mat({ color: '#d4d3ce', roughness: .5 }), skirt = mat({ color: '#d2d0ca', roughness: .6 }), nose = mat({ color: '#d9d7d1', roughness: .55 });
    const add = (geo, m, x, y, z = 0) => { const o = new THREE.Mesh(keep(geo), m); o.position.set(x, y, z); stack.add(o); return o; };
    const lathe = (fn, n = 24, seg = 40) => new THREE.LatheGeometry(Array.from({ length: n + 1 }, (_, i) => fn(i / n)), seg);
    // core stage (8.4 m wide, 65 m tall), its engine section and four RS-25 bells
    add(new THREE.CylinderGeometry(4.2, 4.2, 65, 64, 1, true), orange, 0, 32.5);
    add(new THREE.CylinderGeometry(4.2, 3.7, 1.6, 64), grey, 0, -.8);
    for (const [x, z] of [[-1.7, -1.7], [1.7, -1.7], [-1.7, 1.7], [1.7, 1.7]]) {
      add(new THREE.CylinderGeometry(.5, .55, 1.1, 16), metal, x, -2.1, z);
      add(lathe(t => new THREE.Vector2(.42 + .85 * Math.sqrt(t), -t * 3.6)), metal, x, -2.5, z);
    }
    add(new THREE.CylinderGeometry(.28, .28, 44, 12), mat({ map: ringTex('#c8692c', [.2, .5, .8]) }), 0, 27, 4.45);   // the oxygen feed line
    add(new THREE.SphereGeometry(.4, 12, 12), grey, 0, 49.2, 4.45);
    // launch vehicle stage adapter (orange taper), the white Orion stage adapter, Orion under its fairing, the abort tower
    add(new THREE.CylinderGeometry(2.75, 4.2, 8.5, 64, 1, true), mat({ map: ringTex('#cf7330', [.05, .35, .7, .95]), roughness: .85 }), 0, 69.25);
    add(new THREE.CylinderGeometry(2.75, 2.75, 6.5, 64, 1, true), white, 0, 76.75);
    add(lathe(t => new THREE.Vector2(2.75 * (1 - Math.pow(t, 1.7) * .82), t * 10)), white, 0, 80);
    add(new THREE.CylinderGeometry(.42, .5, 5, 20), offWhite, 0, 92.5);
    add(new THREE.CylinderGeometry(.62, .62, 1.1, 20), grey, 0, 93.2);
    add(new THREE.ConeGeometry(.42, 2.6, 20), offWhite, 0, 96.3);
    // two five-segment solid rocket boosters: flared aft skirt, white body, pointed nose, nozzle, attach struts
    for (const x of [-6.35, 6.35]) {
      add(new THREE.CylinderGeometry(1.85, 2.45, 4.5, 40), skirt, x, .75);
      add(new THREE.CylinderGeometry(1.85, 1.85, 45.5, 40, 1, true), srbM, x, 25.75);
      add(lathe(t => new THREE.Vector2(1.85 * Math.pow(1 - t, .75) + .02, t * 5.6)), nose, x, 48.5);
      add(lathe(t => new THREE.Vector2(.85 + .8 * Math.sqrt(t), -t * 3)), metal, x, -1.5);
      for (const y of [5, 46]) add(new THREE.BoxGeometry(Math.abs(x) - 5.3, .5, .9), grey, Math.sign(x) * 5.05, y);
    }
    // exhaust, as at an SLS launch: the two boosters throw long columns of fire, white-hot at the nozzle, bright yellow down most of
    // their length and orange only at the tail, rippling and flickering; the four RS-25s under the core burn paler and shorter.
    // Full length in flight, a low idle burn while circling a planet.
    const plumeMat = (hot, tip) => keep(new THREE.ShaderMaterial({
      uniforms: plumeU, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`,
      fragmentShader: `uniform float uThrust, uTime; varying vec2 vUv;
        void main(){ float t = 1. - vUv.y; float th = uThrust; float len = .18 + .82 * th; float k = t / len;
          float body = pow(max(0., 1. - k), 1.15);
          float flick = .82 + .18 * sin(uTime * 53. + t * 40.) * sin(uTime * 29. - vUv.x * 31.);
          float ripple = .86 + .14 * sin(t * 70. - uTime * 34.);
          float a = body * th * flick * ripple * ${hot.toFixed(2)};
          vec3 c = mix(vec3(1.5, 1.35, .9), vec3(1.45, .95, .16), smoothstep(0., .12, k));    // white-hot, then a saturated yellow
          c = mix(c, vec3(1.3, .5, .07), smoothstep(.55, 1., k) * ${tip.toFixed(2)});         // orange at the tail
          gl_FragColor = vec4(c * a, a); }`,
    }));
    const plume = (x, y, r0, r1, len, hot, tip = 1) => add(new THREE.CylinderGeometry(r0, r1, len, 32, 1, true), plumeMat(hot, tip), x, y - len / 2);
    plume(0, -5.6, 2.4, 5.2, 34, .32);                         // the core stage's RS-25s
    for (const x of [-6.35, 6.35]) {
      plume(x, -4.8, 1.9, 8.5, 82, .5);                       // the booster's fire column
      plume(x, -4.8, 1.5, 4.2, 40, .56, .3);                  // its bright yellow body
      plume(x, -4.8, 1.2, 1.7, 9, .6, 0);                     // the white-hot core at the nozzle
    }
  }
  // glows along the fire, so it reads as a thick column from any side: x (m), size, distance behind the nozzle, colour, opacity
  const flames = [[0, .3, 0, '#ffd890', .5]];
  for (const x of [-6.35, 6.35]) flames.push([x, .36, 0, '#ffeeb0', .8], [x, .55, .45, '#ffc830', .45], [x, .6, 1.05, '#ffa020', .3], [x, .5, 1.7, '#ff7a14', .16]);
  for (const fl of flames) {
    const [x, s, d, col, o] = fl, f = spriteMat(GLOW, o, s, col);
    f.position.set(x * RM, 0, -TAIL - .05 - d); f.userData = { s, d, o }; rocket.add(f); fl.sprite = f;
  }
  // the small manoeuvring thrusters: four at the nose end, four at the tail. They are what turns the ship
  const jets = [], jetGeo = keep(new THREE.ConeGeometry(.09, 1, 12, 8, true));
  jetGeo.rotateX(Math.PI); jetGeo.translate(0, .5, 0);   // the narrow end on the hull, widening outwards along +y
  { const at = jetGeo.attributes.position, c = new Float32Array(at.count * 3);   // bright at the hull, thinning to nothing
    for (let i = 0; i < at.count; i++) c.fill(Math.pow(Math.max(0, 1 - at.getY(i)), 2.2), i * 3, i * 3 + 3);
    jetGeo.setAttribute('color', new THREE.BufferAttribute(c, 3)); }
  for (const [z, r] of [[TAIL * .6, .13], [-TAIL * .72, .25]]) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const dir = new THREE.Vector3(dx, dy, 0), at = new THREE.Vector3(dx * r, dy * r, z);
    const jet = new THREE.Mesh(jetGeo, keep(new THREE.MeshBasicMaterial({ color: '#cfe6ff', vertexColors: true, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide })));
    jet.position.copy(at); jet.quaternion.setFromUnitVectors(UP, dir); jet.visible = false; rocket.add(jet);
    // gas leaving along dir pushes the other way, so this is the turn it gives the ship
    jets.push({ mesh: jet, turn: at.clone().cross(dir.clone().negate()).setZ(0).normalize(), on: 0 });
  }
  const rTagEl = document.createElement('div'); rTagEl.className = 'srkt'; rTagEl.hidden = true;
  const rTag = new CSS2DObject(rTagEl); scene.add(rTag);
  // exhaust: puffs that drift back and cool
  const EX = 900, exPos = new Float32Array(EX * 3), exCol = new Float32Array(EX * 3), ex = Array.from({ length: EX }, () => ({ p: new THREE.Vector3(), v: new THREE.Vector3(), life: 1, age: 1 }));
  const exGeo = keep(new THREE.BufferGeometry()); exGeo.setAttribute('position', new THREE.BufferAttribute(exPos, 3)); exGeo.setAttribute('color', new THREE.BufferAttribute(exCol, 3));
  const exPts = new THREE.Points(exGeo, keep(new THREE.PointsMaterial({ size: .15, map: GLOW, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })));
  exPts.frustumCulled = false; scene.add(exPts);
  let exAt = 0;
  const rBack = new THREE.Vector3(), rTail = new THREE.Vector3(), rJit = new THREE.Vector3();
  const NOZZLES = [-6.35, 6.35, -6.35, 6.35, 0];   // mostly the boosters
  function puff(n, thrust) {
    rBack.set(0, 0, -1).applyQuaternion(rocket.quaternion);
    for (let i = 0; i < n; i++) {
      const e = ex[exAt]; exAt = (exAt + 1) % EX;
      rTail.set(NOZZLES[exAt % NOZZLES.length] * RM, 0, -TAIL - .3 - Math.random() * 1.4 * Math.min(1, thrust)).multiplyScalar(rocket.scale.x).applyQuaternion(rocket.quaternion).add(rocket.position);
      e.p.copy(rTail).add(randomUnit(rJit).multiplyScalar(.1));
      e.v.copy(rBack).multiplyScalar(2 + Math.random() * 3 * thrust).add(randomUnit(rJit).multiplyScalar(.25));
      e.age = 0; e.life = .5 + Math.random() * .7;
    }
  }

  /* the crew: while the rocket waits on a planet for that agent's answer, three astronauts climb out, bounce about in the low
     gravity and plant flags (white, with an orange envelope: your message was here). The flags stay when the rocket leaves. */
  const wardrobe = createWardrobe(keep);
  function makeAstro() {   // the bare frame: a body and four limbs that swing; the wardrobe puts the suit on it
    const g = new THREE.Group(), body = new THREE.Group(); g.add(body);
    const limb = (x, y) => { const p = new THREE.Group(); p.position.set(x, y, 0); g.add(p); return p; };
    const legL = limb(-.0085, .027), legR = limb(.0085, .027), armL = limb(-.021, .058), armR = limb(.021, .058);
    g.visible = false; scene.add(g);
    return { g, body, legL, legR, armL, armR, suit: null, d: new THREE.Vector3(), target: new THREE.Vector3(), fwd: new THREE.Vector3(1, 0, 0), state: 'off', t: 0, wait: 0, ph: Math.random() * 6, planted: 0, flagged: false, size: 0 };
  }
  const crew = [makeAstro(), makeAstro(), makeAstro()];
  // the planted flag: whichever was picked in Settings, repainted when that changes (here or in another tab)
  const flagTex = keep(canvasTex(FLAG_W, FLAG_H, () => {}, true));
  const dressCrew = () => { for (const a of crew) wardrobe.dress(a, suitFor(flagChoice())); };   // the suit goes with the flag
  dressCrew();
  const repaintFlag = () => dressCrew() || paintFlag(flagTex.image, () => { flagTex.needsUpdate = true; });
  repaintFlag();
  addEventListener('to-flag', repaintFlag);
  const onFlagStore = e => { if (e.key === 'to-flag' || e.key === 'to-flag-img') repaintFlag(); };
  addEventListener('storage', onFlagStore);
  const clothMat = keep(new THREE.MeshStandardMaterial({ map: flagTex, emissiveMap: flagTex, emissive: '#ffffff', emissiveIntensity: .12, side: THREE.DoubleSide, roughness: .8, alphaTest: .5 }));
  const poleMat = keep(new THREE.MeshStandardMaterial({ color: '#d8d8d4', metalness: .6, roughness: .35, emissive: '#ffffff', emissiveIntensity: .12 }));
  const gPole = keep(new THREE.CylinderGeometry(.0017, .0017, .1, 6).translate(0, .05, 0)), gCloth = keep(new THREE.PlaneGeometry(.052, .033).translate(.026, 0, 0));
  const flags = {};   // planet id -> the flags planted there
  // what has been built on each world, and the crew's chatter
  const colonies = createColonies(keep), banter = createBanter(crew);
  for (const id of ['claude', 'local']) { const g = P[id].ground; colonies.restore(id, g.obj, g.R, g.h); }
  let grewAt = 0;
  const grow = (id, now) => { const g = P[id].ground; colonies.grow(id, g.obj, g.R, g.h, J.site.local, now); grewAt = now; };
  const portAxis = out => out.set(0, 0, 1).applyQuaternion(station.getWorldQuaternion(_cq));
  const dockPoint = out => station.localToWorld(out.set(0, -.65, DOCK_Z));
  let crewOn = null, crewT = 0;
  const crewSite = new THREE.Vector3(), _ax = new THREE.Vector3(), _bw = new THREE.Vector3(), _bx = new THREE.Vector3(), _bz = new THREE.Vector3(), _bm = new THREE.Matrix4();
  const _cc = new THREE.Vector3(), _cd = new THREE.Vector3(), _cf = new THREE.Vector3(), _cq = new THREE.Quaternion();
  function stand(obj, C, R, dW, fW, lift = 0) {   // stand obj on a sphere (centre C, radius R) at the world normal dW, facing fW
    _bz.copy(fW).addScaledVector(dW, -fW.dot(dW));
    if (_bz.lengthSq() < 1e-8) _bz.crossVectors(dW, Math.abs(dW.y) < .9 ? UP : _bw.set(1, 0, 0));
    _bz.normalize(); _bx.crossVectors(dW, _bz);
    obj.quaternion.setFromRotationMatrix(_bm.makeBasis(_bx, dW, _bz));
    obj.position.copy(C).addScaledVector(dW, R + lift);
  }
  const randAround = (s, minD, maxD, R, out) => {   // a point on the surface minD..maxD (world units) away from direction s
    _ax.set(Math.random() - .5, Math.random() - .5, Math.random() - .5).cross(s);
    if (_ax.lengthSq() < 1e-8) _ax.set(1, 0, 0).cross(s);
    return out.copy(s).applyAxisAngle(_ax.normalize(), (minD + Math.random() * (maxD - minD)) / R);
  };
  function plantFlag(id, local, fwd) {
    const g = new THREE.Group(); g.add(new THREE.Mesh(gPole, poleMat));
    const cloth = new THREE.Mesh(gCloth, clothMat); cloth.position.set(.0017, .083, 0); g.add(cloth); scene.add(g);
    const list = flags[id] || (flags[id] = []);
    list.push({ g, cloth, d: local.clone(), fwd: fwd.clone(), born: crewT, ph: Math.random() * 6 });
    if (list.length > 8) scene.remove(list.shift().g);   // the oldest one goes
  }
  function disembark(id) {
    crewOn = id;
    crewSite.copy(J.site.local); const R = P[id].ground.R;
    crew.forEach((a, i) => {
      randAround(crewSite, .075, .09, R, a.d);                       // at the foot of the rocket
      a.fwd.copy(a.d).sub(crewSite);                                 // facing away from it
      randAround(crewSite, .16, .42, R, a.target);
      a.state = 'walk'; a.t = -.5 - i * .6; a.planted = 0; a.flagged = false; a.size = 0;   // out one after another
    });
  }
  function boardAll() { for (const a of crew) if (a.state !== 'off') { a.state = 'board'; a.t = 0; } }
  const WALK = .045;   // world units a second: a slow, bouncy moonwalk
  function updateCrew(dt, t) {
    crewT = t;
    for (const id in flags) {   // flags turn with their planet's surface; a new one rises out of the ground
      const C = centerOf(id, _cc); P[id].ground.obj.getWorldQuaternion(_cq);
      for (const fl of flags[id]) {
        const k = Math.min(1, (t - fl.born) / .6);
        stand(fl.g, C, radOf(id, fl.d), _cd.copy(fl.d).applyQuaternion(_cq), _cf.copy(fl.fwd).applyQuaternion(_cq), -(1 - k) * .1);
        fl.cloth.rotation.y = Math.sin(t * 1.7 + fl.ph) * .12 * (.35 + .65 * Math.exp(-(t - fl.born) * .8));
      }
    }
    if (!crewOn) return;
    const id = crewOn, C = centerOf(id, _cc), R = P[id].ground.R; P[id].ground.obj.getWorldQuaternion(_cq);
    let anyone = false;
    for (const a of crew) {
      if (a.state === 'off') continue;
      anyone = true; a.t += dt;
      if (a.t < 0) { a.g.visible = false; continue; }
      a.g.visible = true;
      let moving = false;
      if (a.state === 'board') {   // hurry back to the rocket and climb in
        a.size = Math.max(0, 1 - a.t / 1.2); a.d.lerp(crewSite, Math.min(1, dt * 3)).normalize(); moving = true;
        if (a.size <= 0) { a.state = 'off'; a.g.visible = false; continue; }
      } else {
        a.size = Math.min(1, a.size + dt * 3);
        if (a.state === 'walk') {
          const ang = a.d.angleTo(a.target), step = WALK * dt / R;
          if (ang > step) {
            a.fwd.copy(a.target).addScaledVector(a.d, -a.target.dot(a.d));
            a.d.applyAxisAngle(_ax.crossVectors(a.d, a.target).normalize(), step); moving = true;
          } else if (a.planted < 1 && crew.reduce((n, c) => n + c.planted, 0) < 3 && Math.random() < .7) { a.state = 'plant'; a.t = 0; }
          else { a.state = 'look'; a.t = 0; a.wait = .8 + Math.random() * 1.8; }
        } else if (a.state === 'plant') {   // kneel, drive the flag in, stand back
          if (a.t > .5 && !a.flagged) {
            a.flagged = true; a.planted++;
            plantFlag(id, a.d.clone().applyAxisAngle(_ax.crossVectors(a.d, a.fwd).normalize(), .03 / R), a.fwd);
          }
          if (a.t > 1.6) { a.flagged = false; a.state = 'look'; a.t = 0; a.wait = .7; }
        } else if (a.state === 'look') {
          a.fwd.applyAxisAngle(a.d, dt * .9 * (a.ph % 2 > 1 ? 1 : -1));   // looks about
          if (a.t > a.wait) { randAround(crewSite, .14, .46, R, a.target); a.state = 'walk'; a.t = 0; }
        }
      }
      a.ph += dt * (moving ? (a.state === 'board' ? 16 : 8) : 0);
      const dW = _cd.copy(a.d).applyQuaternion(_cq), fW = _cf.copy(a.fwd).applyQuaternion(_cq);
      stand(a.g, C, radOf(id, a.d), dW, fW, moving ? Math.abs(Math.sin(a.ph)) * .016 : 0);
      a.g.scale.setScalar(Math.max(.001, a.size));
      const sw = moving ? Math.sin(a.ph) * .55 : 0, kneel = a.state === 'plant' ? Math.sin(Math.min(1, a.t / 1.6) * Math.PI) : 0;
      a.legL.rotation.x = sw - kneel * .9; a.legR.rotation.x = -sw + kneel * .5;
      a.armL.rotation.x = -sw * .8 - kneel * .4; a.armR.rotation.x = sw * .8 - kneel * 1.5;   // the right arm drives the flag in
    }
    if (!anyone) crewOn = null;
  }

  /* the journey: where the message is, where it is going next, and how long each stage took */
  const HOPS = new Set(['you', 'orch', 'claude', 'local']);   // not Mission Control: the rocket stays put and the check goes by radio
  const J = { at: 'you', queue: [], fly: null, cargo: '', msg: '', active: false, visited: new Set(), times: {}, t0: 0, doneAt: 0, stopped: false, site: null, up: false, pod: null };   // up: the message is at the station; the rocket waits
  // landing: the rocket stands on the planet (shrunk: planets here are small next to an SLS), on the side it came in from
  const LAND_S = .3;
  const _mq = new THREE.Quaternion(), _m4 = new THREE.Matrix4(), ZERO3 = new THREE.Vector3();
  const centerOf = (id, out) => P[id].ground.obj.getWorldPosition(out);   // the planet, or the moon the rocket uses
  const radOf = (id, local) => { const g = P[id].ground; return g.R * (1 + (g.h ? g.h(local) : 0)); };      // the ground under a direction
  const surfToWorld = (id, local, out) => { P[id].ground.obj.getWorldQuaternion(_mq); return out.copy(local).applyQuaternion(_mq); };   // a direction fixed to the turning surface
  const worldToSurf = (id, nW, out) => { P[id].ground.obj.getWorldQuaternion(_mq); return out.copy(nW).applyQuaternion(_mq.invert()); };
  const qLook = (dir, out) => out.setFromRotationMatrix(_m4.lookAt(dir, ZERO3, UP));   // +z (the nose) along dir
  const smooth01 = (a, b, v) => { const x = Math.max(0, Math.min(1, (v - a) / (b - a))); return x * x * (3 - 2 * x); };
  const upFrom = dir => { if (dir.lengthSq() < 1e-6) dir.set(1, 0, 0); return dir.normalize().multiplyScalar(Math.cos(.6)).addScaledVector(UP, Math.sin(.6)).normalize(); };
  const landingNormal = (id, from) => {   // on the sunlit side, leaning toward the way it comes in, up from the equator, so the landing is lit and seen
    const C = centerOf(id, new THREE.Vector3()), dirIn = from.clone().sub(C).setY(0), sun = C.clone().negate().setY(0);
    if (dirIn.lengthSq() > 1e-6) dirIn.normalize(); if (sun.lengthSq() > 1e-6) sun.normalize();
    return upFrom(dirIn.multiplyScalar(.5).add(sun.multiplyScalar(2)));
  };
  // the rocket never comes down on Mission Control: a landing site too close to it slides away over the ground
  const KEEP_OFF = .9, _kh = new THREE.Vector3(), _kx = new THREE.Vector3();
  const clearOf = (id, n) => {
    if (id !== 'you') return n;
    const h = mccUp(_kh), a = h.angleTo(n); if (a >= KEEP_OFF) return n;
    _kx.crossVectors(h, n); if (_kx.lengthSq() < 1e-4) _kx.crossVectors(h, UP);
    return n.copy(h).applyAxisAngle(_kx.normalize(), KEEP_OFF);
  };
  const defaultN = id => clearOf(id, upFrom(centerOf(id, new THREE.Vector3()).negate().setY(0)));            // the sunlit side
  const hopDur = (a, b) => Math.max(4.5, Math.min(9, a.distanceTo(b) / 5));
  const HOLD = 1.4;   // seconds on the pad before lift-off, while the crew climbs in
  const cargoText = (label, prev) => {
    const l = String(label || '');
    if (!l || /^prompt/.test(l)) return prev;
    return { reply: 'the answer', review: 'summary · to review', summary: 'summary', task: 'task' }[l] || l;
  };
  const _jp = new THREE.Vector3(), _jq = new THREE.Vector3();
  const where = () => J.fly ? J.fly.to : J.pod ? (J.pod.up ? 'orch' : J.at) : J.up ? 'orch' : J.at;
  const podDur = () => Math.max(3, Math.min(6, centerOf(J.at, _jp).distanceTo(P.orch.body.getWorldPosition(_jq)) / 5)) / (J.queue.length > 1 ? 1.4 : 1);
  function eta() {   // seconds until the last queued hop lands
    let s = 0, at = J.fly ? J.fly.to : J.at, up = J.up;
    if (J.fly) s = J.fly.dur - J.fly.t;
    if (J.pod) { s = J.pod.dur - J.pod.t; up = J.pod.up; }
    for (const h of J.queue) {
      if (h.to === 'orch') { if (!up) s += podDur(); up = true; continue; }
      if (up) s += podDur();
      up = false;
      if (h.to !== at) s += hopDur(P[at].body.getWorldPosition(_jp), P[h.to].body.getWorldPosition(_jq)) / (J.queue.length > 1 ? 1.6 : 1) + HOLD;
      at = h.to;
    }
    return s;
  }
  function rocketHop(from, to, o) {
    if (typeof from !== 'string' || typeof to !== 'string' || from === to || !HOPS.has(from) || !HOPS.has(to)) return 0;
    const last = J.queue.length ? J.queue[J.queue.length - 1].to : where();
    if (from === 'you') {   // a new message: the journey starts again from home
      J.queue.length = 0; J.active = true; J.stopped = false; J.visited = new Set(['you']); J.times = {}; J.t0 = performance.now(); J.doneAt = 0;
      J.cargo = J.msg = o.cargo ? String(o.cargo).replace(/\s+/g, ' ').trim() : 'your message';
      if (where() !== 'you') J.queue.push({ to: 'you', cargo: J.cargo });
    } else if (from !== last) return 0;   // the message is not there: other traffic, no rocket
    J.queue.push({ to, cargo: cargoText(o.label, J.queue.length ? J.queue[J.queue.length - 1].cargo : J.cargo) });
    return eta();
  }
  function rocketHome(why) {   // stopped: drop what is queued and come home
    J.queue.length = 0; J.stopped = true;
    if (where() !== 'you') J.queue.push({ to: 'you', cargo: why || 'aborted' });
    else if (!J.fly && !J.pod && J.active) { J.active = false; J.doneAt = performance.now(); }   // it never left home
  }
  function arrive(id, now) {
    if (!J.active) return;
    J.visited.add(id);
    if (id === 'you' && (J.visited.size > 1 || J.stopped) && !J.queue.length) { J.active = false; J.doneAt = now; }
  }
  function startPod(up, cargo) {
    J.pod = { up, t: 0, dur: podDur(), from: null };
    J.cargo = cargo; orion.visible = true;
  }
  function startHop(now) {
    const next = J.queue[0];
    if (next.to === 'orch') { J.queue.shift(); if (J.up) arrive('orch', now); else startPod(true, next.cargo); return; }
    if (J.up) return startPod(false, next.cargo);   // the answer comes down to the rocket first
    if (next.to === J.at) { J.queue.shift(); J.cargo = next.cargo; arrive(next.to, now); return; }
    const h = J.queue.shift(), from = rocket.position.clone();
    const fromN = J.site ? surfToWorld(J.site.id, J.site.local, new THREE.Vector3()) : UP.clone();
    if (J.site) burst(centerOf(J.site.id, new THREE.Vector3()).addScaledVector(fromN, radOf(J.site.id, J.site.local)), 14, P[J.site.id].color, .3);   // lift-off dust
    J.padded = J.site;
    J.fly = { at: J.at, to: h.to, cargo: h.cargo, from, fromN, toN: landingNormal(h.to, from), t: 0, dur: 1 };
    J.fly.home = colonies.anchor(h.to); J.fly.from0N = J.fly.toN.clone();
    J.site = null; J.cargo = h.cargo;
    J.fly.dur = hopDur(from, P[h.to].body.getWorldPosition(_jp)) / (J.queue.length ? 1.6 : 1);
    if (J.padded) { J.fly.pad = J.padded; J.fly.t = -HOLD; }
    boardAll();   // the crew climbs back in
    rocket.visible = true;
  }
  const fP1 = new THREE.Vector3(), fP2 = new THREE.Vector3(), fP3 = new THREE.Vector3(), rPrev = new THREE.Vector3(), rVel = new THREE.Vector3();
  const qA = new THREE.Quaternion(), qB = new THREE.Quaternion(), _rc = new THREE.Vector3(), _rn = new THREE.Vector3();
  /* attitude: the ship has spin and can only change it by firing thrusters, so it starts a turn with one set of
     jets, drifts, and stops it with the opposite set */
  const att = new THREE.Quaternion(), spinW = new THREE.Vector3(), torque = new THREE.Vector3(), _nose = new THREE.Vector3(), _axis = new THREE.Vector3(), _want = new THREE.Vector3(), _aim = new THREE.Vector3(), _dq = new THREE.Quaternion();
  const BURN = .3;   // share of a flight spent speeding up, and again slowing down; engines off in between
  const profile = k => k < BURN ? k * k / (2 * BURN * (1 - BURN)) : k > 1 - BURN ? 1 - (1 - k) * (1 - k) / (2 * BURN * (1 - BURN)) : (k - BURN / 2) / (1 - BURN);
  function steer(dir, dt, agility) {
    const wMax = 2.4 * agility, aMax = 4.5 * agility * agility;
    _nose.set(0, 0, 1).applyQuaternion(att);
    _axis.crossVectors(_nose, dir);
    const sin = _axis.length(), angle = Math.atan2(sin, _nose.dot(dir));
    if (sin < 1e-4) _axis.set(1, 0, 0).applyQuaternion(att); else _axis.divideScalar(sin);   // dead astern: any side will do
    const rate = Math.min(wMax, Math.sqrt(2 * aMax * angle) * .8, angle * 5);   // fast, but able to stop in time
    torque.copy(_axis).multiplyScalar(rate).sub(spinW);
    const step = aMax * dt; if (torque.length() > step) torque.setLength(step);
    spinW.add(torque); torque.divideScalar(Math.max(1e-4, step));   // 1 = jets flat out
    const w = spinW.length();
    if (w > 1e-5) att.premultiply(_dq.setFromAxisAngle(_axis.copy(spinW).divideScalar(w), w * dt)).normalize();
  }
  function fireJets(dt) {
    _axis.copy(torque).applyQuaternion(_dq.copy(att).invert());   // the wanted turn, seen from the ship
    const hard = _axis.length();
    for (const j of jets) {
      const want = J.fly && hard > .12 ? Math.max(0, j.turn.dot(_axis) - .25 * hard) : 0;
      j.on += (Math.min(1, want * 1.6) - j.on) * Math.min(1, dt * 30);
      j.mesh.visible = rocket.visible && j.on > .04;
      j.mesh.material.opacity = j.on * (.65 + Math.random() * .3);
      j.mesh.scale.set(.6 + j.on * .6, (.25 + j.on * .55) * (.85 + Math.random() * .3), .6 + j.on * .6);
    }
  }
  let burning = false;

  /* not flying through things: the planned curve is only where the ship would like to be. It looks a little way
     ahead, swings wide of anything solid, is tugged by the gravity of what it passes, and has to steer back */
  const dev = new THREE.Vector3(), devV = new THREE.Vector3(), devA = new THREE.Vector3(), _goal = new THREE.Vector3(), _alt = new THREE.Vector3();
  const _bq = new THREE.Vector3(), _ba = new THREE.Vector3(), _bc = new THREE.Vector3(), _bd = new THREE.Vector3(), _pull = new THREE.Vector3();
  const bez = (from, e, out) => { const u = 1 - e; return out.set(0, 0, 0).addScaledVector(from, u * u * u).addScaledVector(fP1, 3 * u * u * e).addScaledVector(fP2, 3 * u * e * e).addScaledVector(fP3, e * e * e); };
  function solids(f, fn) {   // every body in the way: centre, size, and whether the flight starts or ends on it
    fn(_bc.set(0, 0, 0), SUN_R * 1.15, false);
    for (const p of Object.values(P)) {
      if (p.id === 'check') continue;   // part of the Earth
      const g = p.ground, mine = p.id === f.to || p.id === f.at;
      if (p.id === 'orch') { fn(p.body.getWorldPosition(_bc), .6, false); continue; }
      if (g.moon) { fn(p.body.getWorldPosition(_bc), p.size * 1.4, false); fn(g.obj.getWorldPosition(_bc), g.R, mine); }   // a giant, rings and all, and its moon
      else fn(p.body.getWorldPosition(_bc), p.size * 1.08, mine);
      const m = p.moonPivot && p.moonPivot.userData.moon; if (m) fn(m.getWorldPosition(_bc), p.size * .27, false);
    }
  }
  // how far a point of the planned path has to move to clear everything
  function detour(f, q, out) {
    _bq.copy(q);
    const padIn = q.distanceTo(fP3), padOut = q.distanceTo(f.from), room = TAIL * rocket.scale.x + .5;
    solids(f, (C, R, mine) => {
      const K = R + (mine ? Math.min(room, .15 + .5 * Math.min(padIn, padOut)) : room);   // closer only to the ground it uses
      const d = _bd.subVectors(_bq, C).length();
      if (d >= K * 2) return;
      if (d < 1e-3) _bd.set(0, 1, 0); else _bd.divideScalar(d);
      _bq.copy(C).addScaledVector(_bd, mine ? Math.max(d, K) : K + d * d / (4 * K));   // a smooth swing wide, no corner
    });
    return out.subVectors(_bq, q);
  }
  function fly(f, k, e, dt) {
    if (f.t <= 0) { dev.set(0, 0, 0); devV.set(0, 0, 0); devA.set(0, 0, 0); bez(f.from, e, rocket.position); return; }
    bez(f.from, e, _ba);
    detour(f, _ba, _goal);
    detour(f, bez(f.from, profile(Math.min(1, k + .1)), _alt), _alt);   // what is coming up
    if (_alt.lengthSq() > _goal.lengthSq()) _goal.copy(_alt);
    _pull.set(0, 0, 0);
    _alt.copy(_ba).add(dev);
    solids(f, (C, R, mine) => {
      if (mine) return;
      const d = _bd.subVectors(C, _alt).length();
      if (d < R * 6) _pull.addScaledVector(_bd, 2.2 * R * R / (d * Math.max(d * d, R * R)) * Math.min(d, 3));
    });
    for (let left = dt; left > 0; left -= .02) {   // small steps, so a slow frame cannot fling it
      const h = Math.min(.02, left);
      devA.subVectors(_goal, dev).multiplyScalar(12).addScaledVector(devV, -5.2).add(_pull);
      devV.addScaledVector(devA, h); dev.addScaledVector(devV, h);
    }
    rocket.position.copy(_ba).addScaledVector(dev, 1 - smooth01(.9, 1, k));   // all of it taken out again by touchdown
    solids(f, (C, R, mine) => {   // and never inside the ground
      const d = _bd.subVectors(rocket.position, C).length(), K = R + (mine ? .12 : .3);
      if (d < K && d > 1e-3) rocket.position.copy(C).addScaledVector(_bd, K / d);
    });
  }
  const podGlow = spriteMat(GLOW, 0, .34, '#ffd9a0'); scene.add(podGlow);
  const _pa = new THREE.Vector3(), _pb = new THREE.Vector3(), _pc = new THREE.Vector3(), _pd = new THREE.Vector3(), _pn = new THREE.Vector3(), _pp = new THREE.Vector3(), _pv = new THREE.Vector3();
  function updatePod(dt, now) {
    station.updateWorldMatrix(true, false);
    const pod = J.pod;
    if (!pod) {   // parked at the port while the message is up there
      orion.visible = J.up; podGlow.material.opacity = 0;
      if (J.up) { dockPoint(orion.position); orion.scale.setScalar(ORION_S); qLook(portAxis(_pn).negate(), orion.quaternion); }
      return;
    }
    pod.t += dt;
    const k = Math.min(1, pod.t / pod.dur);
    // one end beside the rocket (on ground that is turning), the other at the docking port (which is flying round)
    const n = surfToWorld(J.at, J.site.local, _pn), ground = centerOf(J.at, _pa).addScaledVector(n, radOf(J.at, J.site.local) + .14);
    const port = dockPoint(_pb), out = portAxis(_pc), lift = .6 + ground.distanceTo(port) * .3;
    const e = pod.up ? (1 - Math.cos(Math.PI * k)) / 2 : (1 + Math.cos(Math.PI * k)) / 2;   // the same road, either way
    const u = 1 - e, q1 = _pd.copy(ground).addScaledVector(n, lift), q2 = _pp.copy(port).addScaledVector(out, lift);
    _pv.copy(orion.position);
    orion.position.set(0, 0, 0).addScaledVector(ground, u * u * u).addScaledVector(q1, 3 * u * u * e).addScaledVector(q2, 3 * u * e * e).addScaledVector(port, e * e * e);
    const mid = smooth01(0, .25, k) * (1 - smooth01(.75, 1, k));
    solids({ to: J.at, at: J.at }, (C, R, mine) => {   // round anything in the way
      if (mine) return;
      const d = _want.subVectors(orion.position, C).length(), K = R + .5;
      if (d < K && d > 1e-3) orion.position.copy(C).addScaledVector(_want, K / d);
    });
    orion.scale.setScalar(ORION_S * (1 + 2.4 * mid));
    _pv.subVectors(orion.position, _pv);
    if (pod.t > dt * 1.5 && _pv.lengthSq() > 1e-10) qLook(_pv.normalize(), orion.quaternion); else qLook(pod.up ? n : _pn.copy(out).negate(), orion.quaternion);
    podGlow.position.copy(orion.position).addScaledVector(_want.set(0, 0, 1).applyQuaternion(orion.quaternion), -.16 * orion.scale.x / ORION_S);
    podGlow.material.opacity = mid * (.6 + Math.random() * .3);
    if (k >= 1) {
      J.pod = null; J.up = pod.up;
      if (pod.up) arrive('orch', now);
      else burst(_pa.copy(ground), 8, P.orch.color, .2);
    }
  }
  function updateRocket(dt, t, now) {
    {   // flown like the real one: truss across the orbit, docking end forward, the same side always down to the Earth
      const c = Math.cos(P.orch.angle), sn = Math.sin(P.orch.angle);
      station.quaternion.setFromRotationMatrix(_m4.makeBasis(_jp.set(0, -1, 0), _jq.set(c, 0, sn), _rn.set(-sn, 0, c)));
    }
    if (!J.fly && !J.pod && J.queue.length) startHop(now);
    burning = false; torque.set(0, 0, 0);
    if (J.fly) {
      const f = J.fly; f.t += dt;
      if (f.pad && f.t < 0) {   // still on the ground, which is still moving
        const n = surfToWorld(f.pad.id, f.pad.local, f.fromN);
        f.from.copy(centerOf(f.pad.id, _jp)).addScaledVector(n, radOf(f.pad.id, f.pad.local) + TAIL * LAND_S);
      }
      const k = Math.max(0, Math.min(1, f.t / f.dur)), C = centerOf(f.to, _rc), R = radOf(f.to, worldToSurf(f.to, f.toN, _jq));
      if (f.home) f.toN.copy(f.from0N).lerp(surfToWorld(f.to, f.home, _jp), smooth01(0, .6, k)).normalize();   // a colony there: come down on its pad
      if (f.to === 'you') clearOf('you', f.toN.copy(f.from0N));
      fP3.copy(C).addScaledVector(f.toN, R + TAIL * LAND_S);         // standing on the landing site
      const d = f.from.distanceTo(fP3);
      fP1.copy(f.from).addScaledVector(f.fromN, d * .3 + .6);             // straight up off the ground...
      fP2.copy(fP3).addScaledVector(f.toN, d * .3 + .6);                  // ...and straight down onto the site
      const e = profile(k), u = 1 - e;   // burn, coast, braking burn
      rocket.scale.setScalar(LAND_S + (1 - LAND_S) * Math.min(smooth01(0, .3, k), 1 - smooth01(.62, 1, k)));
      fly(f, k, e, dt);
      // where the engines have to point: along the path to speed up, then turned round to brake, tail first
      _aim.set(0, 0, 0).addScaledVector(_want.subVectors(fP1, f.from), 3 * u * u).addScaledVector(_want.subVectors(fP2, fP1), 6 * u * e).addScaledVector(_want.subVectors(fP3, fP2), 3 * e * e);
      const pace = (profile(Math.min(1, k + .005)) - profile(Math.max(0, k - .005))) / (.01 * f.dur);
      _aim.multiplyScalar(Math.max(.02, pace)).add(devV).normalize();
      const braking = k > BURN + .04;   // the flip happens during the coast
      if (k < .08) _aim.copy(f.fromN);
      else if (braking) _aim.negate();
      const push = devA.length(), correcting = k > .08 && k < .88 && push > 2.5;
      if (correcting) _aim.addScaledVector(devA, Math.min(1.5, push * .15) / push).normalize();
      if (!f.att) { f.att = true; att.copy(rocket.quaternion); spinW.set(0, 0, 0); }
      if (f.t > 0) steer(_aim, dt, Math.max(1, 6 / f.dur));
      rocket.quaternion.copy(att);
      if (k > .9) rocket.quaternion.slerp(qLook(f.toN, qB), smooth01(.9, 1, k));   // the legs-down settle
      _nose.set(0, 0, 1).applyQuaternion(att);
      burning = f.t > -.6 && (k < BURN || correcting || (k > 1 - BURN && k < .985)) && _nose.dot(_aim) > .8;   // no thrust until it is lined up
      if (burning) puff(6, 1.3);   // the engines light just before lift-off
      if (k >= 1) {
        J.at = f.to; J.fly = null;
        J.site = { id: f.to, local: worldToSurf(f.to, f.toN, new THREE.Vector3()) };
        burst(_rn.copy(C).addScaledVector(f.toN, R), 14, P[f.to].color, .3);   // touchdown dust
        if (f.to !== 'you') { disembark(f.to); grow(f.to, now); }   // at home the crew stays aboard
        arrive(f.to, now);
      }
    } else {   // standing on the planet the message is at, turning with its surface
      rocket.visible = true;
      if (!J.site || J.site.id !== J.at) J.site = { id: J.at, local: worldToSurf(J.at, defaultN(J.at), new THREE.Vector3()) };
      const C = centerOf(J.at, _rc), n = surfToWorld(J.at, J.site.local, _rn);
      rocket.position.copy(C).addScaledVector(n, radOf(J.at, J.site.local) + TAIL * LAND_S);
      qLook(n, rocket.quaternion); rocket.scale.setScalar(LAND_S);
    }
    updatePod(dt, now);
    updateCrew(dt, t);
    // a long stay builds too; and the talk, shown when the camera is near enough to see who is speaking
    if (crewOn && !J.fly && J.at === crewOn && now - grewAt > 40000) grow(crewOn, now);
    colonies.update(now);
    banter.update(now, { onPlanet: !!crewOn, buildings: crewOn ? colonies.count(crewOn) : 0, near: !!crewOn && camera.position.distanceTo(centerOf(crewOn, _jp)) < 9 });
    fireJets(dt);
    plumeU.uThrust.value += ((burning ? 1 : 0) - plumeU.uThrust.value) * Math.min(1, dt * 7); plumeU.uTime.value = t;
    const th = plumeU.uThrust.value;
    for (const { sprite: f } of flames) {
      const u = f.userData, far = u.d > 0;
      f.position.z = -TAIL - .05 - u.d * th;                               // the fire grows with the thrust
      f.material.opacity = u.o * th;   // engines off on the ground
      f.scale.setScalar(u.s * (.45 + .55 * th) * (1 + Math.random() * (far ? .35 : .22)));
    }
    for (let i = 0; i < EX; i++) {
      const e = ex[i]; e.age += dt; const q = e.age / e.life;
      if (q >= 1) { exCol[i * 3] = exCol[i * 3 + 1] = exCol[i * 3 + 2] = 0; continue; }
      e.p.addScaledVector(e.v, dt); e.v.multiplyScalar(Math.exp(-dt * 2.5));
      exPos[i * 3] = e.p.x; exPos[i * 3 + 1] = e.p.y; exPos[i * 3 + 2] = e.p.z;
      const f = 1 - q; exCol[i * 3] = 1.2 * f; exCol[i * 3 + 1] = Math.max(.2, .85 - q * .8) * f; exCol[i * 3 + 2] = Math.max(0, .18 - q * .4) * f;   // yellow, cooling to orange
    }
    exGeo.attributes.position.needsUpdate = exGeo.attributes.color.needsUpdate = true;
    rTag.position.copy(J.pod || J.up ? orion.position : rocket.position);   // the label stays with the message
  }

  /* who is running now: a card at the top of the Stream panel */
  const nowEl = root.querySelector('.solar-now'), nowWho = nowEl.querySelector('.who b'), nowModel = nowEl.querySelector('.who span'), nowSt = nowEl.querySelector('.st');
  // the card lives at the top of the Stream panel, so nothing sits over the system itself
  const streamTab = document.getElementById('tab-stream'); if (streamTab) streamTab.insertBefore(nowEl, streamTab.firstChild);
  let hudT = 0, lastTag = '';
  const _hp = new THREE.Vector3();
  function updateWork(dt, t, now) {
    const main = primaryWorker();
    // the current stage: where the rocket is going, else who is working, else where the message is
    let cur = null;
    if (J.active || J.fly || J.pod) cur = J.fly ? (J.fly.to === 'you' && J.visited.size > 1 ? 'answer' : J.fly.to) : main || where();
    if (J.active && cur) J.times[cur] = (J.times[cur] || 0) + dt * 1000;
    for (const p of Object.values(P)) {
      const n = api.nodes[p.id] || {}, busy = !!n.busy && p.id !== 'you';
      if (busy && !p.busyAt) { p.busyAt = now; p.tok0 = (api.metrics && api.metrics().local) || 0; }
      if (!busy) p.busyAt = 0;
      // the orchestrator is busy for the whole run (it routes it): it only lights up while it is the one working
      const want = busy && (p.id !== 'orch' || main === 'orch') ? (p.id === main ? 1 : .55) : ((J.fly && J.fly.to === p.id) || (J.pod && J.pod.up && p.id === 'orch') ? .3 : 0);
      p.work += (want - p.work) * Math.min(1, dt * 3);
      const farK = smooth01(p.size * 2.5, p.size * 7, camera.position.distanceTo(p.body.getWorldPosition(_hp)));   // up close the halo would fill the view
      p.halo.material.opacity = p.work * (.5 + Math.sin(t * 4) * .14) * farK;
      p.halo.scale.setScalar(p.size * (5 + Math.sin(t * 2.5) * .5));
      p.spin.material.opacity = p.work * .85 * farK; p.spin.rotation.z += dt * (.6 + p.work * 1.4);
      p.orbitLine.material.opacity = Math.max(p.orbitLine.material.opacity, p.work * .35);
      const showCard = busy && p.id === main;
      p.beacon.material.opacity = showCard && p.id !== 'check' ? p.work * .7 * farK : 0;
      if (p.card.classList.contains('on') !== showCard) p.card.classList.toggle('on', showCard);
      if (showCard && now - hudT > 150) {
        const e = p.cardEls, nm = p.name(api), md = modelOf(p.id), st = n.state || '';
        if (e.name.textContent !== nm) e.name.textContent = nm;
        if (e.model.textContent !== md) e.model.textContent = md;
        if (e.st.textContent !== st) e.st.textContent = st;
        const tok = p.id === 'local' && api.metrics ? api.metrics().local - p.tok0 : 0;
        e.tok.textContent = tok > 0 ? `≈${fmtN(tok)} tokens` : '';
        e.tm.textContent = fmtS(now - p.busyAt);
      }
    }
    if (now - hudT < 150) return;
    hudT = now;
    // top bar: in transit, working, just answered, or standing by
    let col, who, model, st;
    if (J.fly && (J.active || J.stopped)) { const id = J.fly.to; col = P[id].color; who = `→ ${id === 'you' ? 'You' : P[id].name(api)}`; model = J.stopped ? 'coming home' : 'your message is in transit'; st = `arriving in ${Math.max(0, J.fly.dur - J.fly.t).toFixed(1)} s`; }
    else if (J.pod && (J.active || J.stopped)) { col = P.orch.color; who = J.pod.up ? `→ ${P.orch.name(api)}` : `→ ${J.at === 'you' ? 'You' : P[J.at].name(api)}`; model = J.pod.up ? 'a pod is carrying it up' : 'a pod is bringing it down'; st = `arriving in ${Math.max(0, J.pod.dur - J.pod.t).toFixed(1)} s`; }
    else if (main) { const n = api.nodes[main]; col = P[main].color; who = P[main].name(api); model = modelOf(main); st = n.state || 'working'; }
    else if (J.doneAt && now - J.doneAt < 20000) { col = J.stopped ? '#8a8a86' : P.you.color; who = J.stopped ? 'Aborted' : 'Answer delivered'; model = J.stopped ? 'the run was stopped · back home' : 'back home'; st = `${fmtS(J.doneAt - J.t0)} in all`; }
    else { col = '#8a8a86'; who = J.active ? 'Waiting' : 'Standing by'; model = J.active ? `message at ${where() === 'you' ? 'home' : P[where()].name(api)}` : 'ready for launch'; st = ''; }
    nowEl.style.setProperty('--c', col);
    if (nowWho.textContent !== who) nowWho.textContent = who;
    if (nowModel.textContent !== model) nowModel.textContent = model;
    const stH = st ? `${esc(st)}${J.active ? `<span class="t">${fmtS(now - J.t0)}</span>` : ''}` : '';
    if (nowSt.innerHTML !== stH) nowSt.innerHTML = stH;
    nowSt.hidden = !st;
    nowEl.classList.toggle('idle', !main && !J.fly && !J.pod && !(J.doneAt && now - J.doneAt < 20000) && !J.active);
    // the rocket's tag: what it is carrying
    const recent = J.active || J.fly || J.pod || (J.doneAt && now - J.doneAt < 20000);
    const tagT = recent && J.cargo ? (J.cargo.length > 46 ? J.cargo.slice(0, 44) + '…' : J.cargo) : '';
    const tagH = tagT ? `<i>${J.cargo === J.msg ? '✉' : 'carrying'}</i>${esc(tagT)}` : '';
    if (tagH !== lastTag) { lastTag = tagH; rTagEl.innerHTML = tagH; rTagEl.hidden = !tagH; }
  }

  /* ---------------------------------------------------------------- where things are: ids, files and sessions as points in space */
  const _w = new THREE.Vector3();
  function endpoint(x) {
    if (typeof x === 'string') return x === 'brain' ? out => out.set(0, 0, 0) : P[x] ? out => P[x].body.getWorldPosition(out) : null;
    if (x && x.file) {
      if (x.brain) {   // knowledge notes live in the corona
        const h = hash(x.file), dir = new THREE.Vector3(((h % 200) / 100 - 1), (((h >> 8) % 200) / 100 - 1), (((h >> 16) % 200) / 100 - 1)).normalize();
        return out => out.copy(dir).multiplyScalar(SUN_R * 1.7);
      }
      if (isProjectFile(x.file)) {   // a star in the repository sky (until it is laid out: the folder star it belongs to)
        if (!touched.has(x.file)) syncFiles();
        return out => { const s = starFor(x.file); return s ? out.copy(s.cur) : beltPos(beltIndex(x.file), out); };
      }
      const i = beltIndex(x.file);
      return out => beltPos(i, out);
    }
    if (x && x.sat) return out => (comets.get(x.sat) ? out.copy(comets.get(x.sat).g.position) : out.set(0, 0, 0));
    return null;
  }

  /* ---------------------------------------------------------------- arcs between the core bodies */
  const SEG = 64;
  const links = LINKS.map(([a, b]) => {
    const geo = keep(new THREE.BufferGeometry());
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array((SEG + 1) * 3), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array((SEG + 1) * 3), 3));
    const line = new THREE.Line(geo, keep(new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })));
    line.frustumCulled = false; scene.add(line);
    return { a, b, ea: endpoint(a), eb: endpoint(b), line, heat: 0, curve: new THREE.QuadraticBezierCurve3(new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()) };
  });
  const tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3(), tmpP = new THREE.Vector3();
  function shapeCurve(curve, ea, eb, bend = 1) {   // bend < 1: flatter (the long way out to a star)
    ea(curve.v0); eb(curve.v2);
    const mid = tmpA.addVectors(curve.v0, curve.v2).multiplyScalar(.5), d = curve.v0.distanceTo(curve.v2);
    const away = tmpB.copy(mid).setY(0); if (away.lengthSq() < 1e-4) away.set(1, 0, 0);
    away.normalize().multiplyScalar(d * .12 * bend);
    curve.v1.copy(mid).add(away); curve.v1.y += d * .22 * bend;
  }
  function updateLink(L) {
    shapeCurve(L.curve, L.ea, L.eb);
    const pos = L.line.geometry.attributes.position, col = L.line.geometry.attributes.color, base = .02 + L.heat * .6;
    for (let i = 0; i <= SEG; i++) {
      const t = i / SEG; L.curve.getPoint(t, tmpP); pos.setXYZ(i, tmpP.x, tmpP.y, tmpP.z);
      const v = base * (Math.sin(t * Math.PI) * .7 + .3); col.setXYZ(i, v, v, v);
    }
    pos.needsUpdate = col.needsUpdate = true;
  }
  function linkFor(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return null;
    return links.find(L => (L.a === a && L.b === b) || (L.a === b && L.b === a)) || null;
  }

  /* ---------------------------------------------------------------- packets: sparks of light that travel between bodies */
  const packets = [];
  const ease = t => t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  function send(from, to, o = {}) {
    const ea = endpoint(from), eb = endpoint(to);
    if (!ea || !eb) { o.onArrive && o.onArrive(); return; }
    if (from === 'check' || to === 'check') {   // over the radio
      const out = from === 'check', other = out ? to : from;
      P.check.act = Math.max(P.check.act, .7);
      radio.send(out ? eb : ea, out, { color: o.color || (typeof other === 'string' && P[other] ? P[other].color : null), dur: Math.max(1.8, o.dur || 0), label: o.label,
        done: () => { if (typeof to === 'string' && P[to]) P[to].act = Math.max(P[to].act, .7); o.onArrive && o.onArrive(); } });
      return;
    }
    const riding = rocketHop(from, to, o);   // the message itself: the rocket flies it, and this lands when the rocket does
    const head = spriteMat(GLOW, 1, 1.2 + (o.size || 3.6) * .08); scene.add(head);
    const trail = [];
    for (let i = 0; i < 10; i++) { const s = spriteMat(GLOW, .45 * (1 - i / 10), .9 * (1 - i * .07)); scene.add(s); trail.push(s); }
    if (riding) { head.visible = false; for (const s of trail) s.visible = false; }
    let tag = null;
    if (o.label && !riding) {
      const el = document.createElement('div'); el.className = 'spkt'; el.textContent = String(o.label).slice(0, 40);
      tag = new CSS2DObject(el); tag.position.set(0, .9, 0); head.add(tag);
    }
    const write = to && to.file && /^✎|writes/.test(o.label || '');
    const far = [from, to].some(x => x && x.file && !x.brain && isProjectFile(x.file));   // to or from a star in the sky
    if (far) beam(ea, eb, o.color, o.dur || 1.3);
    packets.push({ ea, eb, link: linkFor(from, to), curve: new THREE.QuadraticBezierCurve3(new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()),
      t: 0, dur: riding ? Math.max(.4, riding) : o.dur || 1.3, head, trail, tag, onArrive: o.onArrive, from, to, write, far });
  }
  function finishPacket(k) {
    scene.remove(k.head, ...k.trail);
    k.head.material.dispose(); for (const s of k.trail) s.material.dispose();
    if (k.tag) { k.tag.removeFromParent(); k.tag.element.remove(); }
    if (k.to && k.to.file && !k.to.brain) flashFile(k.to.file);
    if (k.from && k.from.file && !k.from.brain) flashFile(k.from.file);
    if (k.write && (k.from === 'local' || k.from === 'claude')) addMoon(k.from, k.to.file);
    if (typeof k.to === 'string') { if (k.to === 'brain') sunPulse = Math.max(sunPulse, .5); else if (P[k.to]) P[k.to].act = Math.max(P[k.to].act, .7); }
    // the brain was used: something reached it or came out of it (a note read or written, knowledge saved)
    const touchesBrain = x => x === 'brain' || (x && x.file && x.brain);
    if (touchesBrain(k.to) || touchesBrain(k.from)) {
      heatBrain(.14);
      const toward = k.curve.v1.clone();   // flare out on the side the traffic came from
      flare(14 + Math.min(1, brainHeat) * 50, .8 + Math.min(1, brainHeat) * .3, toward);
    }
    try { k.onArrive && k.onArrive(); } catch (err) { console.error('solar onArrive', err); }
  }

  /* ---------------------------------------------------------------- app calls: spark / pulse / float / say */
  function spark(id, n, color) {
    if (id === 'brain') { heatBrain(.06 + Math.min(.2, n * .006)); flare(Math.min(300, 20 + n * 6), 1); sunPulse = Math.max(sunPulse, .35); return; }
    const e = endpoint(id); if (!e) return;
    const p = typeof id === 'string' ? P[id] : null;
    burst(e(_w), Math.min(40, n), p ? p.color : '#ffffff', p ? p.size * 1.05 : .3);
  }
  function pulse(id, color, big) {
    if (id === 'brain') { heatBrain(big ? .35 : .2); sunPulse = 1; flare(big ? 260 : 120, big ? 1.25 : 1); if (big) flare(120, 1); return; }
    if (typeof id === 'string' && P[id]) { P[id].act = 1; if (big) burst(P[id].body.getWorldPosition(_w), 24, P[id].color, P[id].size * 1.1); return; }
    if (id && id.file && !id.brain) { flashFile(id.file); return; }
    if (id && id.sat && comets.get(id.sat)) comets.get(id.sat).flash = 1;
  }
  const floats = [];
  function float(id, text) {
    const e = endpoint(id); if (!e || !text) return;
    const el = document.createElement('div'); el.className = 'sflt'; el.textContent = text;
    const o = new CSS2DObject(el); e(o.position); o.position.y += (typeof id === 'string' && P[id] ? P[id].size : SUN_R) + 1.6;
    scene.add(o); floats.push({ o, t: 0 });
  }
  function say(id, text) {
    const p = P[id]; if (!p) return;
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    p.cardEls.say.textContent = t.length > 90 ? '…' + t.slice(-88) : t; p.saidT = performance.now();   // what it is saying goes in its card
  }

  /* ---------------------------------------------------------------- input: click to follow, hover for details, buttons */
  const ray = new THREE.Raycaster(), mouse = new THREE.Vector2();
  let follow = null, flyT = 1, orbiting = true, rDest = null;
  const rPrevN = new THREE.Vector3(0, 1, 0), rPrevC = new THREE.Vector3(), _rq = new THREE.Quaternion();
  const mccPrevQ = new THREE.Quaternion(), mccPrevC = new THREE.Vector3();
  const flyFrom = new THREE.Vector3(), flyTargetFrom = new THREE.Vector3();
  function pick(e) {
    const r = renderer.domElement.getBoundingClientRect();
    mouse.set((e.clientX - r.left) / r.width * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(mouse, camera);
    const hits = ray.intersectObjects(pickables, false), first = hits[0]?.object;
    if (first?.userData.id === 'you') {   // the building stands inside the Earth's own target: it wins when it is on this side
      const m = hits.find(h => h.object.userData.id === 'check');
      if (m && mccUp(_kh).dot(_kx.subVectors(camera.position, m.point)) > 0) return m.object;
    }
    return first;
  }
  function flyTo(id) { follow = id; flyT = 0; flyFrom.copy(camera.position); flyTargetFrom.copy(controls.target); rDest = id === '__rocket' ? (J.fly ? '>' : J.pod ? 'pod' : where()) : null; }
  let downAt = null;
  const onDown = e => { downAt = [e.clientX, e.clientY]; };
  const onUp = e => {
    if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return;   // that was a drag
    const o = pick(e); if (!o) return;
    if (o.userData.brain) flyTo('brain'); else if (o.userData.id) flyTo(o.userData.id);

    else if (o.userData.sat) flyTo({ sat: o.userData.sat });
  };
  const onMove = e => {
    const o = pick(e); let html = null;
    if (o?.userData.brain) html = `<b>Brain</b>The project's knowledge, burning at the centre. Each note is a mote in its corona; it flares when it learns or is read. ${fmtN(api.brain.k)} lines.`;
    else if (o?.userData.id) { const p = P[o.userData.id], n = api.nodes[p.id]; html = `<b>${esc(p.name(api))}</b><span class="k">${esc(kindOf(p))}</span><br>${esc(p.about)}<br><span class="k">now: ${esc(n ? n.state : '')}</span>`; }
    else if (o?.userData.file) html = `<b>${esc(o.userData.file.split('/').pop())}</b>${esc(o.userData.file)}<br><span class="k">written in this thread</span>`;

    else if (o?.userData.sat) html = `<b>Outside session</b><span class="k">${esc(api.sats.get(o.userData.sat)?.name || 'claude code session')}</span><br>A Claude Code session started outside this app (read-only). See Tasks.`;
    hoverStar = !html ? pickStar() : null;
    if (hoverStar) html = starTip(hoverStar);
    renderer.domElement.style.cursor = html ? 'pointer' : '';
    tip.hidden = !html;
    if (html) {
      const r = root.getBoundingClientRect();
      tip.innerHTML = html; tip.style.left = (e.clientX - r.left + 16) + 'px'; tip.style.top = (e.clientY - r.top + 16) + 'px';
    }
  };
  const onLeave = () => { tip.hidden = true; hoverStar = null; };
  const onKey = e => { if (e.key === 'Escape' && !document.querySelector('.modal:not([hidden])') && document.activeElement?.tagName !== 'TEXTAREA') flyTo('__home'); };
  renderer.domElement.addEventListener('pointerdown', onDown);
  renderer.domElement.addEventListener('pointerup', onUp);
  renderer.domElement.addEventListener('pointermove', onMove);
  renderer.domElement.addEventListener('pointerleave', onLeave);
  addEventListener('keydown', onKey);
  for (const b of root.querySelectorAll('.solar-ctl button')) b.onclick = () => {
    if (b.dataset.k === 'orbit') { orbiting = !orbiting; b.classList.toggle('on', orbiting); }
    else if (b.dataset.k === 'repo') { repoEl.hidden = !repoEl.hidden; b.classList.toggle('on', !repoEl.hidden); try { localStorage.setItem('to-solar-repo', repoEl.hidden ? '0' : '1'); } catch { } resize(); }
    else if (b.dataset.k === 'spin') { controls.autoRotate = !controls.autoRotate; b.classList.toggle('on', controls.autoRotate); }
    else if (b.dataset.k === 'rocket') { if (follow === '__rocket') flyTo('__home'); else flyTo('__rocket'); }
    else flyTo('__home');
  };

  const rocketBtn = root.querySelector('.solar-ctl [data-k="rocket"]');

  /* ---------------------------------------------------------------- frame */
  EARTH.body.position.set(Math.cos(EARTH.angle) * EARTH.orbit, 0, Math.sin(EARTH.angle) * EARTH.orbit); EARTH.body.updateWorldMatrix(true, true);
  EARTH.mesh.rotation.y += toSunward() + 1.05; EARTH.body.updateWorldMatrix(true, true);   // the day starts with Houston in the light, beside the rocket
  const clock = new THREE.Clock();
  let warned = false, labelT = 0, cometT = 0, dead = false;
  function tick() {
    if (dead) return;   // destroyed: its WebGL context is gone
    const dt = Math.min(api.maxStep(), clock.getDelta()), t = clock.elapsedTime, now = performance.now();
    try {
      // sun
      sunPulse *= Math.exp(-dt * 1.3);
      sunUniforms.uTime.value = t; sunUniforms.uPulse.value = sunPulse;
      sunCore.rotation.y += dt * .02;
      rays1.material.rotation += dt * .006; rays2.material.rotation -= dt * .004;
      const breathe = 1 + Math.sin(t * .6) * .015;
      const warm = Math.min(1, brainHeat);   // a busy brain also burns a little bigger and brighter
      rays1.scale.setScalar(SUN_R * 7.2 * breathe * (1 + sunPulse * .25 + warm * .12));
      rays2.scale.setScalar(SUN_R * 9.5 * (1 + sunPulse * .35 + warm * .18));
      rays1.material.opacity = .7 + sunPulse * .3; rays2.material.opacity = .45 + sunPulse * .4;
      glowInner.material.opacity = .7 + warm * .1 + sunPulse * .2; glowOuter.material.opacity = .08 + warm * .08 + sunPulse * .12;
      sunLight.intensity = 900 + sunPulse * 500;
      syncKnowledge(api.brain.k || 0);
      const mp = motes.geometry.attributes.position;
      for (let i = 0; i < moteData.length; i++) {
        const m = moteData[i]; m.th += dt * m.w; const r = m.r * (1 + sunPulse * .12);
        mp.setXYZ(i, r * Math.sin(m.ph) * Math.cos(m.th), r * Math.cos(m.ph), r * Math.sin(m.ph) * Math.sin(m.th));
      }
      mp.needsUpdate = true;
      updateSparks(dt);
      updateBursts(dt);

      // planets: position, glow from the app's activity, labels from its state
      const doLabels = now - labelT > 200; if (doLabels) labelT = now;
      for (const p of Object.values(P)) {
        if (orbiting) p.angle += dt * p.speed;
        if (p.id !== 'check') p.body.position.set(Math.cos(p.angle) * p.orbit, 0, Math.sin(p.angle) * p.orbit);
        if (p.id === 'orch') P.you.body.getWorldPosition(p.pivot.position);
        p.body.getWorldPosition(p.sunW).negate().normalize();
        if (p.world && p.world.update) p.world.update(t);
        if (p.world && p.world.fade) p.world.fade(smooth01(p.size * 2.6, p.size * 5.5, camera.position.distanceTo(p.body.getWorldPosition(_cn))));
        // a planet with the rocket on it keeps the same face to the Sun (as it goes round, it turns once a year), so the crew stays in daylight
        const landed = !J.fly && J.at === p.id;
        p.spinK = (p.spinK ?? 1) + ((landed ? 0 : 1) - (p.spinK ?? 1)) * Math.min(1, dt * 1.2);
        const held = .08 * p.spinK - (orbiting ? p.speed : 0) * (1 - p.spinK), mn = p.ground.moon;
        const spin = mn ? .08 : held;
        p.mesh.rotation.y += dt * spin;
        if (mn) {
          mn.a += dt * .022 * p.spinK; mn.holder.position.set(Math.cos(mn.a) * mn.out, mn.out * .12, Math.sin(mn.a) * mn.out);
          p.ground.obj.rotation.y += dt * held;
        }
        if (p.clouds) p.clouds.rotation.y += dt * (spin + .016 * p.spinK);
        if (p.moonPivot) {
          p.moonPivot.rotation.y += dt * .11;
          const tag = p.moonPivot.userData.tag; p.body.getWorldPosition(EARTH_AT);   // the Moon's name only when the camera is near Earth
          if (tag) tag.style.opacity = Math.max(0, Math.min(1, (26 - camera.position.distanceTo(EARTH_AT)) / 8));
          // the Moon fades while it passes between the camera and what it looks at (the rocket on its pad, say)
          const moon = p.moonPivot.userData.moon; moon.getWorldPosition(_mw);
          const dT = camera.position.distanceTo(controls.target), dM = camera.position.distanceTo(_mw);
          _seg3.set(camera.position, controls.target);
          const off = _seg3.closestPointToPoint(_mw, true, _mc).distanceTo(_mw), r = p.size * .27;
          const hide = dM < dT ? 1 - smooth01(r * 1.1, r * 2.2, off) : 0;
          moon.material.opacity += ((1 - hide) - moon.material.opacity) * Math.min(1, dt * 8); moon.visible = moon.material.opacity > .02;
        }
        p.act *= Math.exp(-dt * 1.2);
        const n = api.nodes[p.id] || {}, busy = !!n.busy, act = Math.max(p.act, (n.act || 0) * .8);
        p.atmo.material.uniforms.uAct.value = act + (busy ? .3 + Math.sin(t * 5) * .15 : 0);
        if (p.mesh.material) p.mesh.material.emissiveIntensity = act * .08;   // a gas giant is a group
        p.orbitLine.material.opacity = .018 + act * .15 + (busy ? .05 : 0);
        const named = p.moons.size && camera.position.distanceTo(p.body.getWorldPosition(_cn)) < p.size * 16 ? '' : 'hidden';   // file names only up close
        for (const m of p.moons.values()) {
          if (m.tg.style.visibility !== named) m.tg.style.visibility = named;
          m.a += dt * m.w * .4; m.m.position.set(Math.cos(m.a) * m.r, 0, Math.sin(m.a) * m.r);
          m.flash *= Math.exp(-dt * .7);
          // the tail streams back along the path, drifting a little outward; a fresh write makes it longer and brighter
          const len = (1.1 + m.flash * 1.8) / m.r, at = m.tail.geometry.attributes.position, col = m.tail.geometry.attributes.color;
          for (let i = 0; i < TRAIL; i++) {
            const q = (i + 1) / TRAIL, ang = m.a - q * len, r = m.r + q * q * .25, f = (1 - q) * (1 - q) * (.8 + m.flash * .6);
            at.setXYZ(i, Math.cos(ang) * r, 0, Math.sin(ang) * r); col.setXYZ(i, .62 * f, .8 * f, f);
          }
          at.needsUpdate = col.needsUpdate = true;
          m.head.scale.setScalar(m.size * (1 + m.flash * .9));
        }
        if (doLabels) {
          p.label.set(p.name(api), n.state || '', busy);
          if (p.saidT && now - p.saidT > 9000) { p.cardEls.say.textContent = ''; p.saidT = 0; }
        }
      }
      if (doLabels) sunLabel.set('Brain', `knowledge · ${fmtN(api.brain.k || 0)}${warm > .5 ? ' · busy' : warm > .15 ? ' · warm' : ''}`, sunPulse > .3 || warm > .5);

      // belt
      for (let i = 0; i < BELT_N; i++) {
        const d = belt.data[i]; if (orbiting) d.a += dt * d.w;
        belt.pos[i * 3] = Math.cos(d.a) * d.r; belt.pos[i * 3 + 1] = d.y; belt.pos[i * 3 + 2] = Math.sin(d.a) * d.r;
        belt.flash[i] *= Math.exp(-dt * 1.2);
        const v = d.b + belt.flash[i] * (1.6 - d.b);
        belt.col[i * 3] = belt.col[i * 3 + 1] = belt.col[i * 3 + 2] = v;
      }
      beltGeo.attributes.position.needsUpdate = beltGeo.attributes.color.needsUpdate = true;

      // the repository: the sky of constellations, beams to it, and the tree panel
      updateSky(dt, t, now, doLabels);
      updateBeams(dt);

      updateMission(dt, t);

      // the rocket carrying your message, and who is working
      updateRocket(dt, t, now);
      updateWork(dt, t, now);

      // comets
      if (now - cometT > 500) { cometT = now; syncComets(); }
      updateComets(dt, orbiting);

      // arcs and packets
      for (const L of links) { L.heat *= Math.exp(-dt * 1.1); updateLink(L); }
      for (let i = packets.length - 1; i >= 0; i--) {
        const k = packets[i]; k.t += dt / k.dur;
        const tt = ease(Math.min(1, k.t));
        if (k.link) { k.link.heat = Math.max(k.link.heat, .8); k.curve = k.link.curve; if (k.link.a !== k.from) { k.head.position.copy(k.curve.getPoint(1 - tt)); } else k.head.position.copy(k.curve.getPoint(tt)); }
        else { shapeCurve(k.curve, k.ea, k.eb, k.far ? .025 : 1); k.head.position.copy(k.curve.getPoint(tt)); }
        const rev = k.link && k.link.a !== k.from;
        k.trail.forEach((s, j) => {
          const back = rev ? Math.min(1, (1 - tt) + (j + 1) * .018) : Math.max(0, tt - (j + 1) * .018);
          s.position.copy(k.curve.getPoint(back));
        });
        if (k.t >= 1) { packets.splice(i, 1); finishPacket(k); }
      }

      // floating words rise and fade
      for (let i = floats.length - 1; i >= 0; i--) {
        const f = floats[i]; f.t += dt; f.o.position.y += dt * .9; f.o.element.style.opacity = String(Math.max(0, 1 - f.t / 2.4));
        if (f.t > 2.4) { f.o.removeFromParent(); f.o.element.remove(); floats.splice(i, 1); }
      }

      sky.rotation.y += dt * .002;

      // camera: follow the rocket (its planet, or the rocket in flight), fly to / follow a body, or back home
      if (rocketBtn.classList.contains('on') !== (follow === '__rocket')) rocketBtn.classList.toggle('on', follow === '__rocket');
      if (follow === '__rocket') {   // the planet while the rocket circles it; the rocket itself while it flies
        const mode = J.fly ? '>' : J.pod ? 'pod' : where();
        if (mode !== rDest) { rDest = mode; flyT = 0; flyFrom.copy(camera.position); flyTargetFrom.copy(controls.target); }   // switch: blend over
        if (J.pod) {   // ride alongside the pod
          const away = orion.position.clone().sub(P.you.body.getWorldPosition(new THREE.Vector3())).setY(0);
          if (away.lengthSq() < 1e-6) away.set(0, 0, 1); away.normalize();
          const camGoal = orion.position.clone().addScaledVector(away, 2.4).addScaledVector(new THREE.Vector3().crossVectors(away, UP), 1.6); camGoal.y += 1.2;
          if (flyT < 1) {
            flyT = Math.min(1, flyT + dt / 2); const k = ease(flyT);
            camera.position.lerpVectors(flyFrom, camGoal, k); controls.target.lerpVectors(flyTargetFrom, orion.position, k);
          } else { camera.position.lerp(camGoal, Math.min(1, dt * 1.6)); controls.target.lerp(orion.position, Math.min(1, dt * 5)); }
        } else if (J.fly) {   // chase: a three-quarter view from behind (the hop's direction, so the landing flip does not swing it), the rocket in profile
          const back = J.fly.from.clone().sub(centerOf(J.fly.to, new THREE.Vector3())).setY(0);
          if (back.lengthSq() < 1e-6) back.set(0, 0, -1); back.normalize();
          const side = new THREE.Vector3().crossVectors(back, UP).normalize(), sc = Math.max(.5, rocket.scale.x);
          const camGoal = rocket.position.clone().addScaledVector(back, 2.6 * sc).addScaledVector(side, 3.4 * sc); camGoal.y += 1.1 * sc;
          if (flyT < 1) {   // quick, so most of the hop is seen up close
            flyT = Math.min(1, flyT + dt / 2.4); const k = ease(flyT);
            camera.position.lerpVectors(flyFrom, camGoal, k); controls.target.lerpVectors(flyTargetFrom, rocket.position, k);
          } else { camera.position.lerp(camGoal, Math.min(1, dt * 1.6)); controls.target.lerp(rocket.position, Math.min(1, dt * 4)); }
        } else {   // on the ground: a low view across the planet at the rocket and its crew, turning with the surface
          const id = where(), C = centerOf(id, new THREE.Vector3()), n = id === 'orch' ? portAxis(new THREE.Vector3()) : J.site ? surfToWorld(id, J.site.local, new THREE.Vector3()) : UP.clone();
          if (flyT < 1) {
            flyT = Math.min(1, flyT + dt / 2.8);
            // from the sunward side, so the Sun is behind the camera and lights the rocket and the crew
            const aim = C.clone().addScaledVector(n, P[id].ground.R + .3), toSun = aim.clone().negate().normalize();
            const across = toSun.addScaledVector(n, -toSun.dot(n));
            if (across.lengthSq() < 1e-4) across.crossVectors(UP, n);
            across.normalize();
            const side = new THREE.Vector3().crossVectors(n, across).normalize();
            const camGoal = aim.clone().addScaledVector(across, 1.15).addScaledVector(side, .45).addScaledVector(n, 1.55);   // high over the site: the crew is seen, and Earth's Moon passes below
            if (id === 'orch') {   // off the docking end and to one side: the capsule, the walkers and the wings
              const across = new THREE.Vector3().crossVectors(n, UP).normalize();
              aim.copy(C).addScaledVector(n, .5);
              const out = C.clone().sub(P.you.body.getWorldPosition(new THREE.Vector3())).normalize();   // from above, with the Earth below
              aim.copy(C).addScaledVector(n, .15);
              camGoal.copy(aim).addScaledVector(n, 1.1).addScaledVector(across.crossVectors(n, out).normalize(), 1.2).addScaledVector(out, 1.5);
            }
            const k = ease(flyT);
            camera.position.lerpVectors(flyFrom, camGoal, k); controls.target.lerpVectors(flyTargetFrom, aim, k);
          } else {   // ride along (dragging and zooming still work)
            _rq.setFromUnitVectors(rPrevN, n);
            camera.position.sub(rPrevC).applyQuaternion(_rq).add(C); controls.target.sub(rPrevC).applyQuaternion(_rq).add(C);
          }
          rPrevN.copy(n); rPrevC.copy(C);
        }
      }
      else if (follow === 'check') {   // in front of the building, a little above it, turning with the Earth
        const C = P.check.body.getWorldPosition(new THREE.Vector3()), q = P.check.body.getWorldQuaternion(new THREE.Quaternion());
        if (flyT < 1) {
          flyT = Math.min(1, flyT + dt / 2.8); const k = ease(flyT);
          const n = mccUp(new THREE.Vector3()), low = n.clone().multiplyScalar(n.y).sub(UP).normalize();   // from the side where the building stands upright on the screen
          camera.position.lerpVectors(flyFrom, C.clone().addScaledVector(n, .36).addScaledVector(low, .74), k);
          controls.target.lerpVectors(flyTargetFrom, new THREE.Vector3(0, .06, 0).applyQuaternion(q).add(C), k);
        } else {   // ride along (dragging and zooming still work)
          _rq.copy(q).multiply(mccPrevQ.invert());
          camera.position.sub(mccPrevC).applyQuaternion(_rq).add(C); controls.target.sub(mccPrevC).applyQuaternion(_rq).add(C);
        }
        mccPrevQ.copy(q); mccPrevC.copy(C);
      }
      else if (follow) {
        const goal = follow === '__home' || follow.face ? AIM.clone() : (endpoint(follow) || (o => o.set(0, 0, 0)))(new THREE.Vector3());
        if (flyT < 1) {
          flyT = Math.min(1, flyT + dt / 2.6);
          let camGoal;
          if (follow === '__home') camGoal = HOME;
          else if (follow.face) {   // swing round so that constellation sits behind the sun (worked out once, at the start)
            if (!follow.camGoal) {
              const dist = Math.min(140, Math.max(80, flyFrom.distanceTo(AIM)));
              follow.camGoal = follow.face.clone().setY(0).normalize().multiplyScalar(-dist); follow.camGoal.y = 30 * dist / 100;
            }
            camGoal = follow.camGoal;
          }
          else if (follow === 'brain') camGoal = new THREE.Vector3(0, SUN_R * 2.5, SUN_R * 7);
          else {   // the sunward side, a little off to one side, so the lit face is toward the camera
            const s = P[follow] ? P[follow].size : 1, dir = goal.clone().setY(0).normalize().applyAxisAngle(new THREE.Vector3(0, 1, 0), 2.3);
            camGoal = goal.clone().add(dir.multiplyScalar(s * 5 + 4)); camGoal.y += s * 1.6 + 1;
          }
          const k = ease(flyT);
          camera.position.lerpVectors(flyFrom, camGoal, k);
          controls.target.lerpVectors(flyTargetFrom, goal, k);
          if (flyT >= 1 && (follow === '__home' || follow.face)) follow = null;
        } else {
          const delta = goal.clone().sub(controls.target);
          controls.target.add(delta); camera.position.add(delta);
        }
      }

      controls.minDistance = follow === 'check' ? .35 : 2;
      controls.update();
      // the bloom is tuned for the whole system; right by a sunlit planet it would wash everything out
      let near = Infinity;
      for (const p of Object.values(P)) { if (p.id === 'check') continue; const r = p.id === 'orch' ? .75 : p.size; near = Math.min(near, (camera.position.distanceTo(p.body.getWorldPosition(_cn)) - r) / r);
        if (p.ground.moon) near = Math.min(near, (camera.position.distanceTo(p.ground.obj.getWorldPosition(_cn)) - p.ground.R) / p.ground.R); }
      const close = 1 - smooth01(1.5, 4, near);
      bloom.strength = .85 - .62 * close; bloom.threshold = .6 + .32 * close; 
      const sunK = Math.max(.4, Math.min(1, Math.pow(camera.position.length() / 16, 1.6)));   // sunlight falls off with distance: the inner planets get much more
      renderer.toneMappingExposure = 1.05 - close * (1.05 - .73 * sunK);
      composer.render();
      labelRenderer.render(scene, camera);
    } catch (err) {
      if (!warned) { warned = true; console.error('solar frame', err); }
    }
  }
  tick();
  const stopTicking = api.paced(tick);

  function destroy() {
    dead = true; stopTicking(); nowEl.remove();
    for (const k of packets.splice(0)) { try { k.onArrive && k.onArrive(); } catch { } }   // nothing waiting on a packet is left hanging
    radio.destroy(); ro.disconnect();
    removeEventListener('keydown', onKey);
    removeEventListener('to-flag', repaintFlag); removeEventListener('storage', onFlagStore);
    controls.dispose();
    scene.traverse(o => { if (o.isSprite) o.material.dispose(); });
    for (const c of comets.keys()) dropComet(c);
    starGeo.dispose(); lineGeo.dispose(); skyLines.material.dispose();
    for (const b of beams) { b.line.geometry.dispose(); b.line.material.dispose(); }
    for (const d of disposables) { try { d.dispose(); } catch { } }
    composer.dispose?.();
    renderer.dispose(); renderer.forceContextLoss();
    root.remove();
  }

  return { send, spark, pulse, float, say, resize, destroy, rocketHome };
}
