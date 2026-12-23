'use strict';
/* Token Orchestrator front end.
   Events come from /api/events (SSE). Each event updates the neural canvas
   (nodes, packets, file neurons, brain) and the side panel (stream, brain, plan). */

const $ = (s, r = document) => r.querySelector(s);
const TAB = new URLSearchParams(location.search).get('tab') || '1';   // which project tab this page is (static/tabs.html)
const shell = () => window.desktop || (window.parent !== window ? window.parent.desktop : null);   // the desktop window's bridge
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtN = n => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
const stamp = t => new Date((t || Date.now() / 1000) * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const COL = { you: '#8fb3ff', orch: '#a98bff', claude: '#ff8a4c', local: '#2ff3e0', brain: '#ff4fd8', check: '#4dff9a', bad: '#ff4d6d', file: '#b5aa9d', warn: '#ffd166' };
COL.ext = '#e8c39e';   // work started outside the app (Claude Code sessions, offload runs)
const AGENT_COL = { claude: COL.claude, local: COL.local, ext: COL.ext };  // 'claude' = whichever planner is active
function rgba(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${Math.max(0, Math.min(1, a))})`;
}
function hash(s) { let h = 2166136261; for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }

let live = false;           // false while replaying the backlog: no animations then

/* ---- mood (hall / plaster): canvas colours + procedural marble texture */
const THEME = {};
function marbleSVG(rgb, seed) {
  const m = `0 0 0 0 ${rgb[0] / 255}  0 0 0 0 ${rgb[1] / 255}  0 0 0 0 ${rgb[2] / 255}`;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='900' height='900'>
  <filter id='v' x='0' y='0' width='100%' height='100%'><feTurbulence type='turbulence' baseFrequency='0.0028 0.0085' numOctaves='6' seed='${seed}'/>
    <feColorMatrix type='matrix' values='${m}  1 0 0 0 0'/><feComponentTransfer><feFuncA type='table' tableValues='1 .55 .18 .04 0 0 0 0 0 0 0 0'/></feComponentTransfer></filter>
  <filter id='h' x='0' y='0' width='100%' height='100%'><feTurbulence type='turbulence' baseFrequency='0.006 0.018' numOctaves='4' seed='${seed + 9}'/>
    <feColorMatrix type='matrix' values='${m}  1 0 0 0 0'/><feComponentTransfer><feFuncA type='table' tableValues='.6 .12 0 0 0 0 0 0 0 0'/></feComponentTransfer></filter>
  <filter id='c'><feTurbulence type='fractalNoise' baseFrequency='0.0035' numOctaves='3' seed='${seed + 3}'/><feColorMatrix type='matrix' values='${m}  0 0 0 .35 -.05'/></filter>
  <rect width='100%' height='100%' filter='url(#c)'/><rect width='100%' height='100%' filter='url(#h)' opacity='.6'/><rect width='100%' height='100%' filter='url(#v)'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
function readTheme() {
  const light = document.documentElement.dataset.theme === 'plaster';
  Object.assign(THEME, {
    light, glow: light ? 'source-over' : 'lighter', haloK: light ? .45 : 1,
    ink: light ? '#1a1714' : '#f3ece2', dim: light ? 'rgba(70,63,56,' : 'rgba(201,189,173,',
    dust: light ? 'rgba(92,74,58,' : 'rgba(255,226,196,', flow: light ? 'rgba(26,23,20,' : 'rgba(255,248,240,',
    shadow: light ? 0 : 8, edgeA: light ? .3 : .14, brainFront: light ? '#c93aa8' : '#ffc2f3',
  });
  COL.file = light ? '#8a7f73' : '#b5aa9d';
  document.documentElement.style.setProperty('--marble-img', marbleSVG(light ? [92, 74, 58] : [255, 236, 214], 7));
}
let project = '';

/* ---- the planner: Claude Code or another cloud AI (name + colour come from the server) */
let PLANNER = { kind: 'claude', name: 'Claude', color: '#ff8a4c', model: '', preset: '', preset_label: '' };
const PN = () => esc(PLANNER.name);
/* ---- the local coder (Inkling by default; Settings > Local coder can swap it) */
let LOCALC = { name: 'Inkling', color: '#2ff3e0', mode: 'llama', model_id: '' };
const LN = () => esc(LOCALC.name);
function tint(hex, k) {
  const n = parseInt(hex.slice(1), 16), m = v => Math.round(v + (255 - v) * k).toString(16).padStart(2, '0');
  return '#' + m(n >> 16 & 255) + m(n >> 8 & 255) + m(n & 255);
}

/* ================================================================ API */
async function api(path, body) {
  const opt = body === undefined ? { headers: { 'X-Tab': TAB } } : {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Token-Orchestrator': '1', 'X-Tab': TAB },
  };
  const r = await fetch(path, opt);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

/* ================================================================ CANVAS */
const cv = $('#net'), cx = cv.getContext('2d');
let W = 0, H = 0, DPR = 1, UW = 0;   // UW: width the graph uses (the notification panel floats over the rest)

const CORE = {
  you:    { label: 'YOU',          sub: 'operator',     color: COL.you,    fx: .07, fy: .50, r: 18 },
  orch:   { label: 'ORCHESTRATOR', sub: 'token router', color: COL.orch,   fx: .22, fy: .50, r: 21 },
  claude: { label: 'CLAUDE',       sub: 'planner',      color: COL.claude, fx: .41, fy: .22, r: 28 },
  local:  { label: 'INKLING',      sub: 'local coder',  color: COL.local,  fx: .41, fy: .78, r: 28 },
  check:  { label: 'CHECK',        sub: 'acceptance',   color: COL.check,  fx: .25, fy: .92, r: 14 },
  brain:  { label: 'BRAIN',        sub: 'knowledge',    color: COL.brain,  fx: .63, fy: .50, r: 40 },
};
const nodes = {};
for (const [id, o] of Object.entries(CORE)) nodes[id] = { id, ...o, x: 0, y: 0, act: 0, busy: false, state: o.sub, spin: 0 };

const EDGES = [['you', 'orch', 0], ['orch', 'claude', -.16], ['orch', 'local', .16], ['claude', 'local', .38],
  ['claude', 'brain', -.14], ['local', 'brain', .14], ['local', 'check', -.2], ['orch', 'check', .25]];
const edges = EDGES.map(([a, b, bend]) => ({ a, b, bend, heat: 0 }));
function edgeFor(a, b) {
  for (const e of edges) { if (e.a === a && e.b === b) return [e, e.bend]; if (e.a === b && e.b === a) return [e, -e.bend]; }
  return [null, .14];
}

const files = new Map();   // key path -> file neuron
const packets = [], sparks = [], pulses = [], floats = [];
const dust = Array.from({ length: 70 }, () => ({ x: Math.random(), y: Math.random(), vx: (Math.random() - .5) * .012, vy: (Math.random() - .5) * .012 }));
const brain = { k: 0, neurons: [], rot: 0, links: [], R: 40 };

function layout() {
  const r = cv.parentElement.getBoundingClientRect();
  if (r.width < 60 || r.height < 60) return;   // minimised or mid-resize: keep the last good layout
  DPR = Math.min(2, window.devicePixelRatio || 1);
  W = r.width; H = r.height;
  cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR);
  cv.style.width = W + 'px'; cv.style.height = H + 'px';   // CSS size = stage size, whatever the pixel ratio (zoom, display scaling)
  // the graph is centred on the window; it keeps the panel's width clear on BOTH sides so it never runs under it
  const reserve = W > 1100 ? Math.max(0, $('#panel').offsetWidth - 20) : 0;
  UW = Math.max(560, W - 2 * reserve);
  cv.parentElement.style.setProperty('--reserve', reserve + 'px');
  for (const n of Object.values(nodes)) n.x = n.fx * UW;
  // minimum gaps shrink with the window, so a narrow (snapped / half-screen) window still shows the whole graph
  const k = Math.max(.55, Math.min(1, UW / 1000));
  nodes.you.x = Math.max(W < 900 ? 48 : 128, nodes.you.x);
  nodes.orch.x = Math.max(nodes.you.x + 130 * k, nodes.orch.x);
  nodes.claude.x = nodes.local.x = Math.max(nodes.orch.x + 120 * k, nodes.claude.x);
  nodes.check.x = Math.max(nodes.orch.x + 10, nodes.check.x);
  nodes.brain.x = Math.max(nodes.claude.x + 150 * k, nodes.brain.x);
  for (const id of ['you', 'orch', 'claude', 'local', 'check', 'brain']) nodes[id].r = CORE[id].r * (id === 'brain' ? 1 : Math.max(.75, k));
  nodes.brain.r = brain.R;
  layoutPedestal();
  const top = 58;
  for (const n of Object.values(nodes)) n.y = top + n.fy * (G.bottom - top);
  for (const f of files.values()) anchorFile(f, true);
  layoutTree();
  for (const f of files.values()) if (inTree(f)) { f.x = f.ax; f.y = f.ay; }
  for (const r of TREE.rows) r.dy = 0;
  layoutSats();
}
/* pedestal geometry (numbers match the .cyl rules in style.css) */
const G = { bottom: 500, discY: 560, right: 1000 };
function layoutPedestal() {
  const st = cv.parentElement.style;
  const scale = Math.max(.65, Math.min(1.25, Math.min(W, H) / 760));
  let left = Math.max(W < 900 ? 16 : 96, nodes.you.x - 72);
  const right = Math.min(UW - (W < 900 ? 16 : 40), nodes.brain.x + brain.R + 240 * scale);
  const pw = Math.max(200, right - left);
  // the stone itself: a narrow, tall pedestal under the middle of the graph (not as wide as the graph)
  const sw = Math.max(240, Math.min(pw * .5, 560 * scale)), disc = Math.max(22, Math.min(40, sw * .1));
  const slabT = Math.round(14 * scale), drumT = Math.round(70 * scale), plinthT = Math.round(12 * scale), stepT = Math.round(10 * scale);
  // the graph is sized in UW, then the pedestal (and the whole graph with it) is centred on the window,
  // clear of the notification panel on the left where the window is wide enough
  // centre the six nodes themselves (not the frame, which keeps room on the right for the brain's notes)
  const edge = W < 900 ? 16 : 24, off = Math.max(0, (W - UW) / 2);
  const core = ['you', 'orch', 'claude', 'local', 'check', 'brain'].map(id => nodes[id]);
  const lo = Math.min(...core.map(n => n.x - n.r - 40)), hi = Math.max(...core.map(n => n.x + n.r + 40));
  const dx = Math.max(off + edge - lo, Math.min(W / 2 - (lo + hi) / 2, W - edge - hi));
  for (const n of Object.values(nodes)) n.x += dx;
  left += dx;
  G.right = left + pw;
  const pc = (lo + hi) / 2 + dx;   // the pedestal stands under the middle of the nodes
  // each .cyl is t + E tall (E = disc * r) and overlaps the one above by E / 2 (numbers match style.css)
  const pedH = (slabT + disc) + (drumT + .31 * disc) + (plinthT + .4 * disc) + (stepT + .46 * disc);
  const hall = layoutHall(pw, pc);     // the pedestal stands on the hall floor, on the hall's axis
  G.discY = hall.baseY - pedH + disc / 2;
  G.bottom = G.discY - 8;
  st.setProperty('--ped-l', (pc - sw / 2) + 'px'); st.setProperty('--ped-w', sw + 'px'); st.setProperty('--disc', disc + 'px');
  st.setProperty('--slab-t', slabT + 'px'); st.setProperty('--drum-t', drumT + 'px');
  st.setProperty('--plinth-t', plinthT + 'px'); st.setProperty('--step-t', stepT + 'px');
  st.setProperty('--ped-c', pc + 'px'); st.setProperty('--ped-cx', pc + 'px');
  st.setProperty('--disc-y', G.discY + 'px'); st.setProperty('--ped-bottom', (H - hall.baseY) + 'px');
}

/* ---- short 3D hallway: a box of CSS planes seen through one perspective.
   Screen y of a floor point at depth z: eye + (H - eye) * P / (P + z). */
const HALL = { cols: [] };
function layoutHall(pw, pcx) {
  const el = $('#hall');
  const P = Math.max(760, W * .9), eye = H * .38;
  const D = Math.max(700, W * .8);               // short: the back wall is close
  const zPed = D * .26, sPed = P / (P + zPed);
  const baseY = eye + (H - eye) * sPed;
  const roomW = Math.max(2 * Math.max(pcx, W - pcx) * 1.12, (pw + 180) / sPed), roomL = pcx - roomW / 2, top = -H * .08, h = H - top;
  el.style.perspective = P + 'px'; el.style.perspectiveOrigin = `${pcx}px ${eye}px`;
  const set = (q, css) => Object.assign(el.querySelector(q).style, css);
  set('.back', { left: roomL + 'px', top: top + 'px', width: roomW + 'px', height: h + 'px', transform: `translateZ(${-D}px)` });
  set('.ceil', { left: roomL + 'px', top: (top - D) + 'px', width: roomW + 'px', height: D + 'px', transformOrigin: '50% 100%', transform: 'rotateX(90deg)' });
  set('.floor', { left: roomL + 'px', top: H + 'px', width: roomW + 'px', height: D + 'px', transformOrigin: '50% 0', transform: 'rotateX(-90deg)' });
  set('.wall.l', { left: roomL + 'px', top: top + 'px', width: D + 'px', height: h + 'px', transformOrigin: '0 50%', transform: 'rotateY(90deg)' });
  set('.wall.r', { left: (roomL + roomW - D) + 'px', top: top + 'px', width: D + 'px', height: h + 'px', transformOrigin: '100% 50%', transform: 'rotateY(-90deg)' });
  // columns: three pairs along the walls, inserted far to near so nearer ones paint on top
  const depths = [.84, .5, .1], cw = 74, inset = 86;
  if (!HALL.cols.length) {
    const fog = el.querySelector('.fog');
    for (const z of depths) for (const side of ['l', 'r']) {
      const c = document.createElement('div'); c.className = 'col';
      c.innerHTML = '<div class="abacus stone"></div><div class="echinus stone"></div><div class="shaft stone marble"></div><div class="cbase stone"></div>';
      el.insertBefore(c, fog); HALL.cols.push({ c, z, side });
    }
  }
  for (const { c, z, side } of HALL.cols) {
    const cx = side === 'l' ? roomL + inset : roomL + roomW - inset;
    Object.assign(c.style, { left: (cx - cw / 2) + 'px', top: top + 'px', width: cw + 'px', height: h + 'px', transform: `translateZ(${-z * D}px)` });
    c.style.setProperty('--fog', (z * .55).toFixed(2));
  }
  return { baseY };
}
new ResizeObserver(layout).observe(cv.parentElement);

const isBrainFile = p => /^(Brain\.md|STATE\.md|memory\/.+|MEMORY\.md)$/i.test(p);

/* ---- project tree: files of the project (not the brain notes) shown where they sit in the folder,
   like a file explorer. Only touched files and their folders are listed; the newest stay in view. */
const TREE = { dirty: true, rows: [], dirs: new Map(), x: 0, y: 66, w: 0, h: 0, more: 0, moreY: 0, lh: 15, head: 30, title: '', pathTxt: '' };
const inTree = f => !isBrainFile(f.path);
const treeX = d => TREE.x + 16 + d * 13;
function touchTree(f, op) { f.lastT = performance.now(); f.op = op; TREE.dirty = true; }
function layoutTree() {
  TREE.dirty = false;
  if (!W || !H) return;
  // where: the top right corner of the hall, down to just above the nodes below it (or the message box)
  const cr = cv.getBoundingClientRect(), comp = $('#composer');
  const w = Math.max(200, Math.min(320, W * .24));
  TREE.w = w;
  TREE.x = W - w - 16;
  TREE.y = 14;
  cv.parentElement.style.setProperty('--tree-w', (w + 16) + 'px');   // the legend keeps clear of it
  let bottom = comp ? comp.getBoundingClientRect().top - cr.top - 10 : H - 90;
  for (const n of Object.values(nodes)) {   // stop above any node (and its label / brain notes) under the card
    const isB = n === nodes.brain, half = isB ? brain.R + 70 : n.r + 70;
    if (TREE.x < n.x + half && TREE.x + w > n.x - half) bottom = Math.min(bottom, n.y - (isB ? brain.R + 56 : n.r + 16));
  }
  if (!(bottom > TREE.y + TREE.head + 3 * TREE.lh)) bottom = TREE.y + TREE.head + 3 * TREE.lh + 10;
  const lh = TREE.lh, top = TREE.y + TREE.head;
  const maxRows = Math.max(3, Math.floor((bottom - top - 10) / lh));
  // root folder name and its full path
  const pr = (project || '').replace(/\\/g, '/').replace(/\/$/, '');
  TREE.title = pr.split('/').pop() || '(project)';
  const all = [...files.values()].filter(f => inTree(f) && f.path !== '.')
    .sort((a, b) => (b.lastT || b.born) - (a.lastT || a.born));
  const ancestors = f => { const p = f.path.split('/'), out = []; for (let i = 1; i < p.length; i++) out.push(p.slice(0, i).join('/')); return out; };
  const allDirs = new Set(); for (const f of all) ancestors(f).forEach(d => allDirs.add(d));
  const budget = 1 + all.length + allDirs.size <= maxRows ? maxRows : maxRows - 1;   // one row for "+N more"
  const shown = new Set(), dirs = new Set(); let used = 1;   // the root row
  for (const f of all) {
    const add = ancestors(f).filter(d => !dirs.has(d));
    if (used + 1 + add.length > budget) continue;
    shown.add(f); add.forEach(d => dirs.add(d)); used += 1 + add.length;
  }
  // build, then flatten: folders first, then files, by name (like Explorer); single-child folder chains are merged
  const mk = (name, path) => ({ name, path, sub: new Map(), files: [] });
  const root = mk(TREE.title, '');
  for (const f of shown) {
    let d = root; const parts = f.path.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts.slice(0, i + 1).join('/');
      if (!d.sub.has(parts[i])) d.sub.set(parts[i], mk(parts[i], p));
      d = d.sub.get(parts[i]);
    }
    d.files.push(f);
  }
  const rows = [], byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  cx.font = '10.5px "Geist Mono", Consolas, monospace';
  const fit = (s, x) => clipLine(s, Math.max(30, TREE.x + TREE.w - 10 - x));
  const walk = (d, depth, parent) => {
    let name = d.name, node = d;
    while (depth > 0 && node.files.length === 0 && node.sub.size === 1) { node = [...node.sub.values()][0]; name += '/' + node.name; }
    const row = { type: depth ? 'dir' : 'root', path: node.path, depth, parent, files: [], y: 0 };
    row.text = fit(depth ? name + '/' : name, treeX(depth) + 8);
    rows.push(row);
    for (const s of [...node.sub.values()].sort(byName)) row.files.push(...walk(s, depth + 1, row));
    for (const f of node.files.slice().sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'base' }))) {
      const r = { type: 'file', f, depth: depth + 1, parent: row, y: 0 };
      r.text = f.treeText = fit(f.path.split('/').pop(), treeX(depth + 1) + 8);
      rows.push(r); row.files.push(f);
    }
    return row.files;
  };
  walk(root, 0, null);
  if (files.has('.')) rows[0].files.push(files.get('.'));   // listing the project root lights the root row
  rows.forEach((r, i) => { r.y = top + i * lh + lh / 2; });
  TREE.more = all.length - shown.size;
  TREE.moreY = top + rows.length * lh + lh / 2;
  TREE.h = TREE.head + (rows.length + (TREE.more ? 1 : 0)) * lh + 10;
  TREE.rows = rows;
  // full path in the header, cut from the left so the end (the folder itself) stays readable
  cx.font = '9.5px "Geist Mono", Consolas, monospace';
  let pt = pr || 'no project linked';
  const maxPW = TREE.w - 22;
  if (cx.measureText(pt).width > maxPW) { while (pt.length > 4 && cx.measureText('…' + pt).width > maxPW) pt = pt.slice(1); pt = '…' + pt; }
  TREE.pathTxt = pt;
  // park every file neuron on its row; files that do not fit wait on the "+N more" row
  for (const f of files.values()) {
    if (!inTree(f)) continue;
    const r = f.path === '.' ? rows[0] : rows.find(x => x.f === f);
    f.hidden = !r && f.path !== '.';
    f.ax = r ? treeX(r.depth) : treeX(1); f.ay = r ? r.y : TREE.moreY;
    if (f.path === '.') f.hidden = true, f.ax = treeX(0), f.ay = rows[0].y;
    if (f.x == null) { f.x = f.ax; f.y = f.ay; }
  }
  // folder rows ease into place too
  for (const r of rows) if (r.type !== 'file') {
    const old = TREE.dirs.get(r.path || '/');
    r.dy = old ? old.dy + (old.y - r.y) : 0;
    TREE.dirs.set(r.path || '/', r);
  }
}
function treeRowColor(files) {
  let act = 0, c = null;
  for (const f of files) if (f.act > act) { act = f.act; c = AGENT_COL[f.lastAgent] || COL.file; }
  return [act, c];
}
const OP_TAG = { read: 'reading', write: 'writing', search: 'searching' };
function drawTree(now) {
  if (TREE.dirty) layoutTree();
  const has = TREE.rows.length > 1 || [...files.values()].some(f => inTree(f));
  if (!has) return;
  const { x, y, w, h, lh } = TREE;
  cx.save();
  // glass card
  cx.fillStyle = THEME.light ? 'rgba(250,245,238,.72)' : 'rgba(16,12,10,.62)';
  cx.strokeStyle = THEME.light ? 'rgba(84,58,44,.16)' : 'rgba(255,236,214,.12)'; cx.lineWidth = 1;
  cx.beginPath(); cx.roundRect ? cx.roundRect(x, y, w, h, 12) : cx.rect(x, y, w, h); cx.fill(); cx.stroke();
  cx.textAlign = 'left';
  cx.font = '500 9px "Geist Mono", Consolas, monospace'; cx.fillStyle = `${THEME.dim}.75)`;
  cx.fillText('P R O J E C T', x + 11, y + 13);
  cx.font = '9.5px "Geist Mono", Consolas, monospace'; cx.fillStyle = `${THEME.dim}.55)`;
  cx.fillText(TREE.pathTxt, x + 11, y + 25);
  cx.beginPath(); cx.rect(x, y + TREE.head - 2, w, h - TREE.head + 2); cx.clip();
  const rowY = r => r.type === 'file' ? r.f.y : r.y + (r.dy || 0);
  // guide lines: faint for all, lit along the path to a file being used
  const elbow = (r, col, a, lw) => {
    if (!r.parent) return;
    const px = treeX(r.parent.depth) + 3, py = rowY(r.parent) + 5, ry = rowY(r), rx = treeX(r.depth) - (r.type === 'file' ? 5 : 4);
    cx.strokeStyle = col.startsWith('#') ? rgba(col, a) : `${col}${a})`; cx.lineWidth = lw;
    cx.beginPath(); cx.moveTo(px, py); cx.lineTo(px, ry); cx.lineTo(rx, ry); cx.stroke();
  };
  for (const r of TREE.rows) elbow(r, THEME.dim, .22, 1);
  for (const r of TREE.rows) {
    const [act, c] = r.type === 'file' ? [r.f.act, AGENT_COL[r.f.lastAgent] || COL.file] : treeRowColor(r.files);
    if (act > .04 && r.type === 'file') {
      // light the whole branch from the root down to this file
      for (let q = r; q && q.parent; q = q.parent) elbow(q, c, .25 + act * .7, 1.2 + act);
    }
  }
  for (const r of TREE.rows) {
    const yy = rowY(r);
    if (r.type === 'file') {
      const f = r.f, c = AGENT_COL[f.lastAgent] || COL.file;
      if (f.act > .04) {   // highlight bar behind the row being read or written
        cx.fillStyle = rgba(c, f.act * .2);
        cx.beginPath(); cx.roundRect ? cx.roundRect(f.x - 7, yy - 7, x + w - 6 - (f.x - 7), 14, 5) : cx.rect(f.x - 7, yy - 7, x + w - 6 - (f.x - 7), 14); cx.fill();
      }
      continue;   // the file neuron and its name are drawn by drawFiles
    }
    const [act, c] = treeRowColor(r.files);
    cx.font = (r.type === 'root' ? '600 ' : '500 ') + '10.5px "Geist Mono", Consolas, monospace';
    cx.fillStyle = act > .04 ? rgba(c, .55 + act * .45) : (r.type === 'root' ? THEME.ink : `${THEME.dim}.8)`);
    const tx = treeX(r.depth);
    // folder glyph
    cx.strokeStyle = cx.fillStyle; cx.lineWidth = 1;
    cx.beginPath(); cx.moveTo(tx - 4, yy - 3); cx.lineTo(tx - 1, yy - 3); cx.lineTo(tx, yy - 2); cx.lineTo(tx + 4, yy - 2); cx.lineTo(tx + 4, yy + 3); cx.lineTo(tx - 4, yy + 3); cx.closePath(); cx.stroke();
    cx.fillText(r.text, tx + 8, yy + 3.5);
  }
  if (TREE.more) {
    cx.font = 'italic 10px "Geist Mono", Consolas, monospace'; cx.fillStyle = `${THEME.dim}.55)`;
    cx.fillText(`+${TREE.more} more file${TREE.more === 1 ? '' : 's'}`, treeX(1) + 8, TREE.moreY + 3.5);
  }
  cx.restore();
}


function anchorFile(f, snap) {
  const b = nodes.brain, scale = Math.max(.65, Math.min(1.25, Math.min(W, H) / 760));
  let ang, rad;
  if (isBrainFile(f.path)) {
    const brainOnes = [...files.values()].filter(x => isBrainFile(x.path));
    const i = brainOnes.indexOf(f), n = Math.max(1, brainOnes.length);
    const span = Math.min(Math.PI * 1.15, .62 * (n - 1));
    ang = -Math.PI / 2 - span / 2 + (n === 1 ? span / 2 : (i / (n - 1)) * span);
    rad = brain.R + 26 + (i % 2) * 30;
  } else {   // project files live in the project tree
    TREE.dirty = true;
    if (f.x == null) layoutTree();
    return;
  }
  f.ax = Math.max(40, Math.min(Math.min(W - 24, G.right + 60) - Math.min(150, f.label.length * 6.2), b.x + Math.cos(ang) * rad));
  f.ay = Math.max(50, Math.min(G.bottom, b.y + Math.sin(ang) * rad));
  if (snap || f.x == null) { f.x = f.ax; f.y = f.ay; }
}

function fileNode(path) {
  path = (path || '.').replace(/\\/g, '/').replace(/^\.\//, '') || '.';
  let f = files.get(path);
  if (!f) {
    f = { path, label: path === '.' ? '(project)' : path.startsWith('memory/') ? '◈ ' + path.slice(7).replace(/\.md$/, '') : path.split('/').pop(), color: COL.file, act: 0, heat: 0,
      reads: 0, writes: 0, searches: 0, by: {}, lastAgent: null, lastOp: '', x: null, y: null, born: performance.now() };
    files.set(path, f);
    anchorFile(f);
    if (isBrainFile(path)) for (const g of files.values()) if (isBrainFile(g.path)) anchorFile(g);
  }
  return f;
}

function ref(id) { return typeof id === 'string' ? nodes[id] : id; }

/* ---- solar style: a 3D solar system (static/solar.js) that takes over the drawing while that style is on.
   The calls below (send, spark, pulse, floatText, say) go to it instead of the canvas; it reads nodes, brain,
   files and sats itself. The canvas keeps updating its state underneath, so switching back loses nothing. */
let SOLAR = null, solarLoading = null;
function vid(x) {   // a thing on the graph, as the solar view names it
  if (typeof x === 'string') return x;
  if (!x) return null;
  if (x.path != null) return { file: x.path, brain: isBrainFile(x.path) };
  if (x.sid != null) return { sat: x.sid };
  if (x.id && nodes[x.id] === x) return x.id;
  return null;
}
function syncStyle() {
  const want = document.documentElement.dataset.view === 'solar';
  if (want && !SOLAR && !solarLoading) {
    solarLoading = import('./solar.js')
      .then(m => {
        if (document.documentElement.dataset.view !== 'solar') return;
        SOLAR = m.createSolar($('#solar'), { paced, maxStep, nodes, brain, files, sats, isBrainFile, planner: () => PLANNER, local: () => LOCALC, project: () => project, metrics: () => metrics, planets: PLANET_LIST });
      })
      .catch(err => { console.error('solar view', err); toast('The solar system view could not start: ' + err.message); setView('graph'); })
      .finally(() => { solarLoading = null; syncStyle(); });
  } else if (!want && SOLAR) { const s = SOLAR; SOLAR = null; s.destroy(); }
}

function restartSolar() { if (!SOLAR) return; const s = SOLAR; SOLAR = null; s.destroy(); syncStyle(); }
function send(from, to, o = {}) {
  if (!live) { o.onArrive && o.onArrive(); return; }
  if (SOLAR) { SOLAR.send(vid(from), vid(to), o); return; }
  const a = ref(from), b = ref(to);
  if (!a || !b) return;
  const [e, bend] = typeof from === 'string' && typeof to === 'string' ? edgeFor(from, to) : [null, o.bend ?? .18];
  if (e) e.heat = 1;
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  packets.push({ a, b, bend, t: 0, dur: o.dur || Math.max(.55, Math.min(1.5, d / 420)), color: o.color || a.color,
    label: o.label || '', size: o.size || 3.6, onArrive: o.onArrive, edge: e });
}
function spark(id, n, color) {
  if (!live) return;
  if (SOLAR) { SOLAR.spark(vid(id), n, color); return; }
  const a = ref(id); if (!a) return;
  for (let i = 0; i < n; i++) {
    const ang = Math.random() * Math.PI * 2, sp = 25 + Math.random() * 70;
    sparks.push({ x: a.x + Math.cos(ang) * a.r, y: a.y + Math.sin(ang) * a.r, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp,
      life: 1, decay: .9 + Math.random() * .9, color: color || a.color, s: 1 + Math.random() * 1.4 });
  }
  if (sparks.length > 900) sparks.splice(0, sparks.length - 900);
}
function pulse(id, color, big) { if (!live) return; if (SOLAR) { SOLAR.pulse(vid(id), color, big); return; } const a = ref(id); if (!a) return; pulses.push({ a, r: a.r || 6, life: 1, color: color || a.color, big }); }
function floatText(id, text, color) {
  if (!live) return; if (SOLAR) { SOLAR.float(vid(id), text); return; }
  const a = ref(id); if (!a) return;
  floats.push({ x: a.x, y: a.y - (a.r || 8) - 14, text, color: color || a.color, life: 1 });
}
function setNode(id, state, busy) { const n = nodes[id]; if (state != null) n.state = state; if (busy != null) n.busy = busy; n.act = Math.max(n.act, .6); }

/* ---- brain: rotating sphere of mini neurons, one per line of knowledge (capped) */
function setKnowledge(k, flash) {
  brain.k = Math.max(0, k);
  const target = Math.min(240, brain.k);
  const now = performance.now();
  while (brain.neurons.length < target) {
    const u = Math.random(), v = Math.random();
    brain.neurons.push({ th: u * Math.PI * 2, ph: Math.acos(2 * v - 1), born: flash && live ? now : 0, j: Math.random() * 6 });
  }
  if (brain.neurons.length > target) brain.neurons.length = target;
  // links: each neuron to its 2 nearest on the unit sphere
  const ns = brain.neurons, P = ns.map(n => [Math.sin(n.ph) * Math.cos(n.th), Math.cos(n.ph), Math.sin(n.ph) * Math.sin(n.th)]);
  brain.links = [];
  for (let i = 0; i < ns.length; i++) {
    let b1 = -1, b2 = -1, d1 = 9, d2 = 9;
    for (let j = 0; j < ns.length; j++) {
      if (i === j) continue;
      const d = (P[i][0] - P[j][0]) ** 2 + (P[i][1] - P[j][1]) ** 2 + (P[i][2] - P[j][2]) ** 2;
      if (d < d1) { d2 = d1; b2 = b1; d1 = d; b1 = j; } else if (d < d2) { d2 = d; b2 = j; }
    }
    if (b1 > i) brain.links.push([i, b1]); if (b2 > i) brain.links.push([i, b2]);
  }
  const R = 34 + Math.min(62, Math.sqrt(brain.k) * 4.2);
  if (Math.abs(R - brain.R) > .5) { brain.R = R; nodes.brain.r = R; if (W) layout(); }
  $('#mBrain').textContent = fmtN(brain.k);
}

function qpt(a, b, bend, t) {
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, dx = b.x - a.x, dy = b.y - a.y;
  const qx = mx - dy * bend, qy = my + dx * bend, u = 1 - t;
  return [u * u * a.x + 2 * u * t * qx + t * t * b.x, u * u * a.y + 2 * u * t * qy + t * t * b.y, qx, qy];
}

/* ---- update + draw */
/* Frame limits: a 400 Hz monitor would otherwise have the app draw 400 times a second, next to a game or not. */
const FPS = 144, FPS_AWAY = 10;   // while you use this window / while another window has the focus
let AWAY = false;
function syncAway() { AWAY = !document.hasFocus(); document.documentElement.classList.toggle('away', AWAY); }
addEventListener('focus', syncAway); addEventListener('blur', syncAway); syncAway();
const maxStep = () => AWAY ? .15 : .05;   // longest time step of an animation, so it keeps its speed at FPS_AWAY
function paced(fn) {   // calls fn(now) for every frame that is due; returns a function that stops it
  let raf = 0, timer = 0, next = 0, off = false;
  const ask = () => { raf = requestAnimationFrame(step); };
  function step(now) {
    if (off) return;
    const hidden = window.frameElement?.classList.contains('off');   // another project tab is in front
    if (AWAY || hidden) timer = setTimeout(ask, 1000 / FPS_AWAY); else ask();   // first, so one bad frame can never stop the animation for good
    if (hidden) return;
    if (!AWAY) { if (now < next - .5) return; next = Math.max(next + 1000 / FPS, now); }
    fn(now);
  }
  ask();
  return () => { off = true; cancelAnimationFrame(raf); clearTimeout(timer); };
}
let lastT = performance.now();
function frame(now) {
  const dt = Math.min(maxStep(), Math.max(0, (now - lastT) / 1000)); lastT = now;
  if (!W || !H) return;
  try { update(dt, now); if (!SOLAR) draw(now); }
  catch (err) {
    if (!frame.warned) { frame.warned = true; console.error('frame', err); }
    heal();
  }
}
/* put anything that went non-finite (a resize to zero, a bad radius) back where it belongs */
function heal() {
  cx.setTransform(1, 0, 0, 1, 0, 0); cx.globalCompositeOperation = 'source-over'; cx.setLineDash([]); cx.shadowBlur = 0; cx.globalAlpha = 1;
  packets.length = 0; sparks.length = 0; pulses.length = 0; floats.length = 0;
  for (const n of Object.values(nodes)) if (!isFinite(n.act)) n.act = 0;
  for (const n of sats.values()) if (!isFinite(n.x) || !isFinite(n.y)) n.x = n.y = null;
  if (!isFinite(brain.R) || brain.R <= 0) brain.R = nodes.brain.r = 40;
  layout();
  for (const f of files.values()) if (!isFinite(f.x) || !isFinite(f.y) || !isFinite(f.act)) { f.act = 0; f.heat = 0; anchorFile(f, true); }
}
addEventListener('resize', () => layout());
(function watchDpr() {   // zoom / moving to another monitor changes the pixel ratio without resizing the stage
  const mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  mq.addEventListener('change', () => { layout(); watchDpr(); }, { once: true });
})();
function update(dt, now) {
  for (const n of Object.values(nodes)) { n.act *= Math.exp(-dt * 1.4); n.spin += dt * (n.busy ? 2.2 : .3); }
  for (const e of edges) e.heat *= Math.exp(-dt * 1.1);
  for (const d of dust) { d.x = (d.x + d.vx * dt + 1) % 1; d.y = (d.y + d.vy * dt + 1) % 1; }
  for (const f of files.values()) {
    f.act *= Math.exp(-dt * 1.6); f.heat *= Math.exp(-dt * .5);
    f.x += (f.ax - f.x) * Math.min(1, dt * 3); f.y += (f.ay - f.y) * Math.min(1, dt * 3);
  }
  // light repulsion so labels don't pile up
  for (const r of TREE.rows) if (r.dy) { r.dy *= Math.exp(-dt * 7); if (Math.abs(r.dy) < .3) r.dy = 0; }
  const arr = [...files.values()].filter(f => !inTree(f));
  for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) {
    const a = arr[i], b = arr[j], dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
    if (!isFinite(d)) continue;
    if (d < 34) { const p = (34 - d) * .5 * dt * 6; a.x -= dx / d * p; a.y -= dy / d * p; b.x += dx / d * p; b.y += dy / d * p; }
  }
  for (let i = packets.length - 1; i >= 0; i--) {
    const p = packets[i]; p.t += dt / p.dur;
    if (p.edge) p.edge.heat = Math.max(p.edge.heat, .8);
    if (p.t >= 1) {
      packets.splice(i, 1);
      p.b.act = 1; pulses.push({ a: p.b, r: p.b.r || 6, life: 1, color: p.color });
      p.onArrive && p.onArrive();
    }
  }
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s = sparks[i]; s.x += s.vx * dt; s.y += s.vy * dt; s.vx *= .97; s.vy *= .97; s.life -= dt * s.decay;
    if (s.life <= 0) sparks.splice(i, 1);
  }
  for (let i = pulses.length - 1; i >= 0; i--) { pulses[i].life -= dt * (pulses[i].big ? .55 : 1.3); if (pulses[i].life <= 0) pulses.splice(i, 1); }
  for (let i = floats.length - 1; i >= 0; i--) { floats[i].life -= dt * .45; floats[i].y -= dt * 18; if (floats[i].life <= 0) floats.splice(i, 1); }
  brain.rot += dt * (.12 + nodes.brain.act * .8);
  for (const n of sats.values()) {
    n.act *= Math.exp(-dt * 1.4); n.spin += dt * (n.state === 'working' ? 2 : .3);
    if (n.tx != null) { n.x += (n.tx - n.x) * Math.min(1, dt * 4); n.y += (n.ty - n.y) * Math.min(1, dt * 4); }
  }
}

function draw(now) {
  cx.setTransform(DPR, 0, 0, DPR, 0, 0);
  cx.clearRect(0, 0, W, H);

  // ambient plexus
  for (let i = 0; i < dust.length; i++) {
    const a = dust[i], ax = a.x * W, ay = a.y * H;
    for (let j = i + 1; j < dust.length; j++) {
      const b = dust[j], bx = b.x * W, by = b.y * H, d = Math.hypot(ax - bx, ay - by);
      if (ay > G.discY || by > G.discY) continue;
      if (d < 120) { cx.strokeStyle = `${THEME.dust}${.05 * (1 - d / 120)})`; cx.lineWidth = .6; cx.beginPath(); cx.moveTo(ax, ay); cx.lineTo(bx, by); cx.stroke(); }
    }
    if (ay < G.discY) { cx.fillStyle = THEME.dust + '.28)'; cx.fillRect(ax, ay, 1.2, 1.2); }
  }

  // synapses (static edges)
  for (const e of edges) {
    const a = nodes[e.a], b = nodes[e.b], [, , qx, qy] = qpt(a, b, e.bend, 0);
    const g = cx.createLinearGradient(a.x, a.y, b.x, b.y);
    g.addColorStop(0, rgba(a.color, THEME.edgeA + e.heat * .55)); g.addColorStop(1, rgba(b.color, THEME.edgeA + e.heat * .55));
    cx.strokeStyle = g; cx.lineWidth = 1 + e.heat * 2.2;
    cx.beginPath(); cx.moveTo(a.x, a.y); cx.quadraticCurveTo(qx, qy, b.x, b.y); cx.stroke();
    if (e.heat > .04) {
      cx.setLineDash([3, 11]); cx.lineDashOffset = -now / 28; cx.lineWidth = 1.4;
      cx.strokeStyle = `${THEME.flow}${e.heat * .55})`;
      cx.beginPath(); cx.moveTo(a.x, a.y); cx.quadraticCurveTo(qx, qy, b.x, b.y); cx.stroke(); cx.setLineDash([]);
    }
  }

  // dendrites to files that are still warm
  for (const f of files.values()) {
    if (f.heat < .03 || !f.lastAgent) continue;
    const a = f.lastNode || nodes[f.lastAgent];
    if (!a || a.hidden) continue;
    const [, , qx, qy] = qpt(a, f, .18, 0);
    cx.strokeStyle = rgba(AGENT_COL[f.lastAgent] || COL.file, f.heat * .35); cx.lineWidth = .8 + f.heat;
    cx.beginPath(); cx.moveTo(a.x, a.y); cx.quadraticCurveTo(qx, qy, f.x, f.y); cx.stroke();
  }
  // faint tether from brain files to brain
  for (const f of files.values()) if (isBrainFile(f.path)) {
    cx.strokeStyle = rgba(COL.brain, .18 + f.act * .5); cx.lineWidth = 1;
    cx.beginPath(); cx.moveTo(nodes.brain.x, nodes.brain.y); cx.lineTo(f.x, f.y); cx.stroke();
  }

  drawBrain(now);
  for (const id of ['you', 'orch', 'check', 'claude', 'local']) drawNode(nodes[id], now);
  drawSats(now);
  drawTree(now);
  drawFiles(now);
  drawBubble('claude', now); drawBubble('local', now);

  // packets with comet tails
  cx.globalCompositeOperation = THEME.glow;
  for (const p of packets) {
    for (let k = 9; k >= 0; k--) {
      const t = Math.max(0, p.t - k * .022), [x, y] = qpt(p.a, p.b, p.bend, t);
      cx.fillStyle = rgba(p.color, (1 - k / 10) * .55); cx.beginPath(); cx.arc(x, y, p.size * (1 - k / 13), 0, 7); cx.fill();
    }
    const [x, y] = qpt(p.a, p.b, p.bend, p.t);
    const g = cx.createRadialGradient(x, y, 0, x, y, p.size * 5);
    g.addColorStop(0, 'rgba(255,255,255,.95)'); g.addColorStop(.25, rgba(p.color, .9)); g.addColorStop(1, rgba(p.color, 0));
    cx.fillStyle = g; cx.beginPath(); cx.arc(x, y, p.size * 5, 0, 7); cx.fill();
    if (p.label && p.t < .92) {
      cx.globalCompositeOperation = 'source-over';
      cx.font = '500 10px "Geist Mono", Consolas, monospace'; cx.textAlign = 'center';
      cx.fillStyle = THEME.light ? `${THEME.dim}${Math.min(1, (.92 - p.t) * 4)})` : rgba(p.color, Math.min(1, (.92 - p.t) * 4)); cx.fillText(p.label, x, y - p.size - 8);
      cx.globalCompositeOperation = THEME.glow;
    }
  }
  for (const s of sparks) { cx.fillStyle = rgba(s.color, s.life * .8); cx.beginPath(); cx.arc(s.x, s.y, s.s, 0, 7); cx.fill(); }
  for (const p of pulses) {
    const r = p.r + (1 - p.life) * (p.big ? 90 : 34);
    cx.strokeStyle = rgba(p.color, p.life * .7); cx.lineWidth = p.big ? 2.5 : 1.6;
    cx.beginPath(); cx.arc(p.a.x, p.a.y, r, 0, 7); cx.stroke();
  }
  cx.globalCompositeOperation = 'source-over';
  cx.textAlign = 'center';
  for (const f of floats) {
    cx.font = '500 12px Geist, "Segoe UI", sans-serif';
    cx.fillStyle = rgba(f.color, f.life); cx.shadowColor = f.color; cx.shadowBlur = 10;
    cx.fillText(f.text, f.x, f.y); cx.shadowBlur = 0;
  }
}

/* ---- thought bubbles: what the planner and the local coder are thinking / doing right now */
const bubbles = { claude: null, local: null };
const STREAMING = { think: 1, write: 1, say: 1 };   // text that grows token by token
/* plain words for the bubble: no markdown marks, code blocks shown as [code] */
function bubbleText(s) {
  return String(s).replace(/```[\s\S]*?(```|$)/g, ' [code] ').replace(/\*\*|__|`/g, '')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1').replace(/(^|\n)\s*>\s?/g, '$1').replace(/\s+/g, ' ').trim();
}
function say(id, text, kind) {
  if (!live || !text) return;
  const t = bubbleText(text);
  if (SOLAR) SOLAR.say(id, t, kind);
  let b = bubbles[id];
  if (!b || b.kind !== kind || !STREAMING[kind]) b = bubbles[id] = { kind, text: '', lines: [], cur: '', done: 0, total: 0, off: 0, w: 0 };
  // streamed text: lines already laid out stay put, unless the text before them changed
  if (STREAMING[kind] && b.done && !t.startsWith(b.text.slice(0, b.done))) { b.lines = []; b.cur = ''; b.done = 0; }
  b.text = t; b.t = performance.now(); b.dirty = true;
}
/* lay out only the new words: a finished line never moves or changes, so the text reads like a teleprompter */
function flowBubble(b, maxW) {
  if (b.w !== maxW) { b.w = maxW; b.lines = []; b.cur = ''; b.done = 0; b.dirty = true; }
  if (!b.dirty) return;
  b.dirty = false;
  const re = /\S+/g; re.lastIndex = b.done;
  let cur = '', m, added = 0;
  while ((m = re.exec(b.text))) {
    const t = cur ? cur + ' ' + m[0] : m[0];
    if (cur && cx.measureText(t).width > maxW) { b.lines.push(cur); b.done = m.index; cur = m[0]; added++; }
    else cur = t;
  }
  b.cur = cur;
  if (b.lines.length > 8) b.lines.splice(0, b.lines.length - 8);
  if (added && b.total) b.off = Math.min(1.6, b.off + added);   // slide the old lines up instead of jumping
  b.total += added;
}
function clipLine(s, maxW) {
  if (cx.measureText(s).width <= maxW) return s;
  while (s.length > 1 && cx.measureText(s + '…').width > maxW) s = s.slice(0, -1);
  return s + '…';
}
function wrapLines(text, maxW, maxLines) {
  const words = text.split(' '), lines = [];
  let cur = '';
  for (const w of words) {
    const t = cur ? cur + ' ' + w : w;
    if (cx.measureText(t).width > maxW && cur) { lines.push(cur); cur = w; if (lines.length >= maxLines) break; } else cur = t;
  }
  if (lines.length < maxLines && cur) lines.push(cur);
  if (lines.join(' ').length < text.length) lines[lines.length - 1] += '…';
  return lines;
}
const BUBBLE_TAG = { think: 'thinking', write: 'writing', tool: 'doing', read: 'reading', edit: 'editing', say: 'says', run: 'running' };
const BUBBLE_ROWS = 3;
function drawBubble(id, now) {
  const b = bubbles[id]; if (!b) return;
  const age = (now - b.t) / 1000, a = age < 7 ? 1 : 1 - (age - 7) / 1.5;
  if (a <= 0) { bubbles[id] = null; return; }
  const n = nodes[id], col = n.color, stream = !!STREAMING[b.kind];
  const font = (b.kind === 'think' ? 'italic 400 ' : '400 ') + '12px Geist, "Segoe UI", sans-serif';
  cx.font = font;
  const maxW = Math.round(Math.min(320, Math.max(180, W * .2)));
  let rows, w;
  if (stream) {
    flowBubble(b, maxW);
    const all = b.cur ? [...b.lines, b.cur] : b.lines.slice();
    rows = all.slice(-(BUBBLE_ROWS + 1));        // one extra above, hidden unless sliding
    if (rows.length <= BUBBLE_ROWS) rows.unshift(null);
    w = maxW + 22;                               // fixed width: the box does not breathe with every word
    const dt = Math.min(.05, Math.max(0, (now - (b.drawn || now)) / 1000));
    b.off *= Math.exp(-dt * 9); if (b.off < .01) b.off = 0;
  } else {
    rows = [null, ...wrapLines(b.text, maxW, BUBBLE_ROWS)];
    w = Math.max(...rows.slice(1).map(l => cx.measureText(l).width), 60) + 22;
  }
  b.drawn = now;
  const shown = Math.max(1, rows.length - 1), lh = 16, h = shown * lh + 28;
  let x = n.x - w / 2, y = id === 'claude' ? n.y - n.r - 30 - h : n.y + n.r + 48;
  x = Math.max(8, Math.min(W - w - 8, x)); y = Math.max(52, y);
  cx.globalAlpha = Math.max(0, Math.min(1, a));
  const bg = THEME.light ? 'rgba(255,251,245,.94)' : 'rgba(14,11,9,.88)';
  cx.fillStyle = bg;
  cx.strokeStyle = rgba(col, .55); cx.lineWidth = 1;
  cx.beginPath(); cx.roundRect ? cx.roundRect(x, y, w, h, 10) : cx.rect(x, y, w, h); cx.fill(); cx.stroke();
  // tail toward the node
  const tx = Math.max(x + 14, Math.min(x + w - 14, n.x)), ty = id === 'claude' ? y + h : y;
  cx.beginPath(); cx.moveTo(tx - 6, ty); cx.lineTo(n.x, id === 'claude' ? n.y - n.r - 12 : n.y + n.r + 40); cx.lineTo(tx + 6, ty);
  cx.fillStyle = bg; cx.fill();
  cx.textAlign = 'left';
  cx.font = '500 9.5px "Geist Mono", Consolas, monospace'; cx.fillStyle = rgba(col, .95);
  const dot = age < 1.2 ? ' ●' : '';
  cx.fillText(`${(id === 'claude' ? PLANNER.name : LOCALC.name).toUpperCase()} · ${BUBBLE_TAG[b.kind] || b.kind}${dot}`, x + 11, y + 15);
  cx.font = font; cx.fillStyle = THEME.ink;
  cx.save();
  cx.beginPath(); cx.rect(x + 1, y + 20, w - 2, h - 22); cx.clip();
  const off = stream ? b.off : 0, base = y + 32;
  rows.forEach((l, i) => {
    if (!l) return;
    const ly = base + (i - 1 + off) * lh;
    // older lines fade a little so the eye lands on the newest one
    cx.globalAlpha = Math.max(0, Math.min(1, a)) * (stream && rows.length > 2 && i < rows.length - 1 ? .78 : 1);
    cx.fillText(clipLine(l, maxW), x + 11, ly);
  });
  cx.restore();
  cx.globalAlpha = 1;
}

/* ---- outside sessions: small dashed-ring nodes in the top-left of the stage */
const sats = new Map();   // session id -> node
let satMore = 0;
function layoutSats() {
  const list = [...sats.values()].sort((a, b) => (b.state === 'working') - (a.state === 'working') || b.last_t - a.last_t);
  const cols = [nodes.you.x, nodes.orch.x], y0 = 92, step = 60;
  const rows = Math.max(1, Math.floor((Math.max(y0 + step, nodes.you.y - 74) - y0) / step) + 1);
  list.forEach((n, i) => {
    n.hidden = i >= rows * 2;
    n.tx = cols[i % 2]; n.ty = y0 + Math.floor(i / 2) * step;
    if (n.x == null) { n.x = n.tx; n.y = n.ty - 24; }
  });
  satMore = Math.max(0, list.length - rows * 2);
}
function drawSats(now) {
  for (const n of sats.values()) {
    if (n.hidden || n.x == null) continue;
    const { x, y, r } = n, c = n.color, a = n.act, w = n.state === 'working';
    if (n.offloading) {   // tether to Inkling while its offload run is going
      cx.setLineDash([2, 6]); cx.lineDashOffset = -now / 30; cx.strokeStyle = rgba(COL.local, .45); cx.lineWidth = 1.2;
      cx.beginPath(); cx.moveTo(x, y); cx.lineTo(nodes.local.x, nodes.local.y); cx.stroke(); cx.setLineDash([]);
    }
    cx.globalCompositeOperation = THEME.glow;
    const R = r * (2.6 + a * 2.2), h = cx.createRadialGradient(x, y, 1, x, y, R);
    h.addColorStop(0, rgba(c, (.2 + a * .45) * THEME.haloK)); h.addColorStop(1, rgba(c, 0));
    cx.fillStyle = h; cx.beginPath(); cx.arc(x, y, R, 0, 7); cx.fill();
    cx.globalCompositeOperation = 'source-over';
    cx.setLineDash([2.5, 4]); cx.lineDashOffset = w ? -now / 45 : 0;
    cx.strokeStyle = rgba(c, w ? .9 : .4); cx.lineWidth = 1.2;
    cx.beginPath(); cx.arc(x, y, r + 6, 0, 7); cx.stroke(); cx.setLineDash([]);
    const g = cx.createRadialGradient(x - r * .3, y - r * .3, 1, x, y, r);
    g.addColorStop(0, '#ffffff'); g.addColorStop(.3, rgba(c, w ? .95 : .55)); g.addColorStop(1, rgba(c, .18));
    cx.fillStyle = g; cx.beginPath(); cx.arc(x, y, r, 0, 7); cx.fill();
    cx.textAlign = 'center';
    cx.font = '500 10.5px Geist, "Segoe UI", sans-serif'; cx.fillStyle = THEME.ink; cx.globalAlpha = w ? 1 : .7;
    cx.fillText(n.label, x, y + r + 18);
    cx.font = '9.5px "Geist Mono", Consolas, monospace'; cx.fillStyle = `${THEME.dim}.95)`;
    cx.fillText(n.sub, x, y + r + 30); cx.globalAlpha = 1;
  }
  if (satMore) {
    cx.font = '10px "Geist Mono", Consolas, monospace'; cx.fillStyle = `${THEME.dim}.8)`; cx.textAlign = 'left';
    cx.fillText(`+${satMore} more outside (Tasks)`, nodes.you.x - 30, nodes.you.y - 44);
  }
}

function drawNode(n, now) {
  const { x, y, r, color } = n, a = n.act;
  cx.globalCompositeOperation = THEME.glow;
  const halo = cx.createRadialGradient(x, y, r * .4, x, y, r * (2.6 + a * 1.6));
  halo.addColorStop(0, rgba(color, (.28 + a * .35) * THEME.haloK)); halo.addColorStop(1, rgba(color, 0));
  cx.fillStyle = halo; cx.beginPath(); cx.arc(x, y, r * (2.6 + a * 1.6), 0, 7); cx.fill();
  cx.globalCompositeOperation = 'source-over';
  // orbit ring + spinning arcs
  cx.strokeStyle = rgba(color, .35 + a * .4); cx.lineWidth = 1;
  cx.beginPath(); cx.arc(x, y, r + 7, 0, 7); cx.stroke();
  cx.lineWidth = n.busy ? 2.4 : 1.4; cx.strokeStyle = rgba(color, n.busy ? .95 : .45);
  for (let i = 0; i < 3; i++) {
    const s = n.spin + i * Math.PI * 2 / 3;
    cx.beginPath(); cx.arc(x, y, r + 7, s, s + (n.busy ? 1.1 : .45)); cx.stroke();
  }
  if (n.busy) {
    cx.strokeStyle = rgba(color, .25 + .2 * Math.sin(now / 200)); cx.lineWidth = 1;
    cx.beginPath(); cx.arc(x, y, r + 14 + 3 * Math.sin(now / 300), 0, 7); cx.stroke();
  }
  // core
  const g = cx.createRadialGradient(x - r * .3, y - r * .3, 1, x, y, r);
  g.addColorStop(0, '#ffffff'); g.addColorStop(.25, rgba(color, .95)); g.addColorStop(1, rgba(color, .25));
  cx.fillStyle = g; cx.beginPath(); cx.arc(x, y, r, 0, 7); cx.fill();
  // inner circuitry
  cx.strokeStyle = 'rgba(255,255,255,.25)'; cx.lineWidth = .8;
  for (let i = 0; i < 5; i++) {
    const t = n.spin * .3 + i * 1.256;
    cx.beginPath(); cx.moveTo(x + Math.cos(t) * r * .25, y + Math.sin(t) * r * .25); cx.lineTo(x + Math.cos(t + .5) * r * .75, y + Math.sin(t + .5) * r * .75); cx.stroke();
  }
  // labels
  cx.textAlign = 'center';
  cx.font = '500 11.5px Geist, "Segoe UI", sans-serif';
  cx.fillStyle = THEME.ink; cx.shadowColor = color; cx.shadowBlur = THEME.shadow;
  cx.fillText(n.label.split('').join('\u200A'), x, y + r + 24); cx.shadowBlur = 0;
  cx.font = '10.5px "Geist Mono", Consolas, monospace';
  cx.fillStyle = THEME.light ? THEME.dim + '.95)' : rgba(color, .85);
  const st = n.state.length > 34 ? n.state.slice(0, 33) + '…' : n.state;
  cx.fillText(st, x, y + r + 37);
}

function drawBrain(now) {
  const n = nodes.brain, { x, y } = n, R = brain.R, a = n.act;
  cx.globalCompositeOperation = THEME.glow;
  const halo = cx.createRadialGradient(x, y, R * .2, x, y, R * 2.3);
  halo.addColorStop(0, rgba(COL.brain, (.22 + a * .3) * THEME.haloK)); halo.addColorStop(.6, rgba(COL.orch, .06)); halo.addColorStop(1, 'rgba(0,0,0,0)');
  cx.fillStyle = halo; cx.beginPath(); cx.arc(x, y, R * 2.3, 0, 7); cx.fill();
  // membrane
  cx.globalCompositeOperation = 'source-over';
  cx.setLineDash([2, 6]); cx.lineDashOffset = now / 60;
  cx.strokeStyle = rgba(COL.brain, .35 + a * .4); cx.lineWidth = 1;
  cx.beginPath(); cx.arc(x, y, R + 10, 0, 7); cx.stroke(); cx.setLineDash([]);
  // neurons
  const pts = brain.neurons.map(nr => {
    const th = nr.th + brain.rot, sx = Math.sin(nr.ph) * Math.cos(th), sy = Math.cos(nr.ph), sz = Math.sin(nr.ph) * Math.sin(th);
    const wob = 1 + .03 * Math.sin(now / 700 + nr.j);
    return [x + sx * R * wob, y + sy * R * .92 * wob, sz, nr];
  });
  cx.globalCompositeOperation = THEME.glow;
  cx.lineWidth = .6;
  for (const [i, j] of brain.links) {
    const p = pts[i], q = pts[j]; if (!p || !q) continue;
    const dz = (p[2] + q[2]) / 2;
    cx.strokeStyle = rgba(COL.brain, .08 + (dz + 1) * .1 + a * .15);
    cx.beginPath(); cx.moveTo(p[0], p[1]); cx.lineTo(q[0], q[1]); cx.stroke();
  }
  for (const [px, py, pz, nr] of pts) {
    const age = nr.born ? Math.max(0, (now - nr.born) / 1000) : 99, fresh = age < 2.5 ? 1 - age / 2.5 : 0;
    const s = 1 + (pz + 1) * .9 + fresh * 3;
    cx.fillStyle = fresh > 0 ? `rgba(255,255,255,${.5 + fresh * .5})` : rgba(pz > 0 ? THEME.brainFront : COL.brain, .35 + (pz + 1) * .3);
    cx.beginPath(); cx.arc(px, py, s, 0, 7); cx.fill();
    if (fresh > 0) { cx.strokeStyle = rgba(COL.brain, fresh); cx.beginPath(); cx.arc(px, py, s + 6 * (1 - fresh) + 2, 0, 7); cx.stroke(); }
  }
  // nucleus
  const g = cx.createRadialGradient(x, y, 0, x, y, R * .45);
  g.addColorStop(0, rgba('#ffffff', .5 + a * .4)); g.addColorStop(.4, rgba(COL.brain, .35)); g.addColorStop(1, rgba(COL.brain, 0));
  cx.fillStyle = g; cx.beginPath(); cx.arc(x, y, R * .45, 0, 7); cx.fill();
  cx.globalCompositeOperation = 'source-over';
  cx.textAlign = 'center';
  cx.font = '500 11.5px Geist, "Segoe UI", sans-serif'; cx.fillStyle = THEME.ink;
  cx.shadowColor = COL.brain; cx.shadowBlur = THEME.shadow;
  cx.fillText('B\u200AR\u200AA\u200AI\u200AN', x, y + R + 26); cx.shadowBlur = 0;
  cx.font = '10.5px "Geist Mono", Consolas, monospace'; cx.fillStyle = THEME.light ? THEME.dim + '.95)' : rgba(COL.brain, .9);
  cx.fillText(`${fmtN(brain.k)} lines of knowledge`, x, y + R + 39);
}

function drawFiles(now) {
  cx.textAlign = 'left';
  for (const f of files.values()) {
    if (inTree(f)) { drawTreeFile(f, now); continue; }
    const c = f.lastAgent ? AGENT_COL[f.lastAgent] : (isBrainFile(f.path) ? COL.brain : COL.file);
    const r = 3.2 + Math.min(5, (f.reads + f.writes * 2 + f.searches) * .35), born = Math.max(.01, Math.min(1, (now - f.born) / 600));   // the frame clock can lag performance.now()
    cx.globalCompositeOperation = THEME.glow;
    if (f.act > .02) {
      const g = cx.createRadialGradient(f.x, f.y, 0, f.x, f.y, r * 6);
      g.addColorStop(0, rgba(c, f.act * .7)); g.addColorStop(1, rgba(c, 0));
      cx.fillStyle = g; cx.beginPath(); cx.arc(f.x, f.y, r * 6, 0, 7); cx.fill();
    }
    cx.globalCompositeOperation = 'source-over';
    if (f.writes > 0) { cx.fillStyle = rgba(c, .9 * born); cx.beginPath(); cx.arc(f.x, f.y, r * born, 0, 7); cx.fill(); }
    cx.strokeStyle = rgba(c, .9 * born); cx.lineWidth = 1.4;
    cx.beginPath(); cx.arc(f.x, f.y, r * born + (f.writes ? 2 : 0), 0, 7); cx.stroke();
    cx.font = '10.5px "Geist Mono", Consolas, monospace';
    cx.fillStyle = `${THEME.dim}${(.55 + f.act * .45) * born})`;
    const leftSide = f.x < nodes.brain.x - 6;   // labels point away from the brain
    cx.textAlign = leftSide ? 'right' : 'left';
    cx.fillText(f.label, leftSide ? f.x - r - 6 : f.x + r + 6, f.y + 3);
  }
}

/* a file row of the project tree: its neuron, its name, and what is happening to it right now */
function drawTreeFile(f, now) {
  if (f.hidden) return;
  const c = f.lastAgent ? AGENT_COL[f.lastAgent] || COL.file : COL.file;
  const r = 2.6 + Math.min(2, (f.reads + f.writes * 2 + f.searches) * .2), born = Math.max(.01, Math.min(1, (now - f.born) / 600));
  if (f.act > .02) {
    cx.globalCompositeOperation = THEME.glow;
    const g = cx.createRadialGradient(f.x, f.y, 0, f.x, f.y, r * 5);
    g.addColorStop(0, rgba(c, f.act * .7)); g.addColorStop(1, rgba(c, 0));
    cx.fillStyle = g; cx.beginPath(); cx.arc(f.x, f.y, r * 5, 0, 7); cx.fill();
    cx.globalCompositeOperation = 'source-over';
  }
  if (f.writes > 0) { cx.fillStyle = rgba(c, .9 * born); cx.beginPath(); cx.arc(f.x, f.y, r * born, 0, 7); cx.fill(); }
  cx.strokeStyle = rgba(c, .9 * born); cx.lineWidth = 1.3;
  cx.beginPath(); cx.arc(f.x, f.y, r * born + (f.writes ? 1.5 : 0), 0, 7); cx.stroke();
  cx.font = (f.act > .3 ? '500 ' : '') + '10.5px "Geist Mono", Consolas, monospace';
  cx.textAlign = 'left';
  cx.fillStyle = f.act > .04 ? rgba(c, Math.min(1, .6 + f.act * .4) * born) : THEME.light ? `${THEME.dim}${.85 * born})` : `rgba(243,236,226,${.78 * born})`;
  const label = f.treeText || f.label;
  cx.fillText(label, f.x + 8, f.y + 3.5);
  // "reading" / "writing" tag at the right end of the row while it is in use
  if (f.act > .12 && f.op && OP_TAG[f.op]) {
    cx.font = '500 9px "Geist Mono", Consolas, monospace';
    const tag = OP_TAG[f.op], tw = cx.measureText(tag).width, right = TREE.x + TREE.w - 12;
    if (f.x + 8 + cx.measureText(label).width + 10 + tw < right + 1) {
      cx.textAlign = 'right'; cx.fillStyle = rgba(c, Math.min(1, f.act * 1.4)); cx.fillText(tag, right, f.y + 3.5); cx.textAlign = 'left';
    }
  }
}

/* ---- hover tooltip */
const tip = $('#tip');
cv.addEventListener('mousemove', ev => {
  const rc = cv.getBoundingClientRect(), mx = ev.clientX - rc.left, my = ev.clientY - rc.top;
  let best = null, bd = 1e9;
  for (const n of Object.values(nodes)) { const d = Math.hypot(n.x - mx, n.y - my) - n.r; if (d < bd) { bd = d; best = ['n', n]; } }
  for (const f of files.values()) {
    if (f.hidden) continue;
    const row = inTree(f) && mx > f.x - 8 && mx < TREE.x + TREE.w - 6 && Math.abs(my - f.y) < TREE.lh / 2;
    const d = row ? -1 : Math.hypot(f.x - mx, f.y - my) - 6; if (d < bd) { bd = d; best = ['f', f]; }
  }
  for (const n of sats.values()) { if (n.hidden) continue; const d = Math.hypot(n.x - mx, n.y - my) - n.r - 4; if (d < bd) { bd = d; best = ['s', n]; } }
  if (!best || bd > 14) { tip.hidden = true; cv.style.cursor = ''; cv._hit = null; return; }
  const [k, o] = best;
  tip.innerHTML = k === 's'
    ? `<b>${esc(o.name)}</b><br><span class="k">outside · ${esc(o.entry)}</span> ${esc(shortPath(o.project))}<br><span class="k">state</span> ${esc(o.state)}${o.tool ? '<br><span class="k">now</span> ' + esc(o.tool) : ''}<br><span class="k">click to open in Tasks</span>`
    : k === 'n'
    ? `<b>${esc(o.label)}</b><br><span class="k">state</span> ${esc(o.state)}` + (o.id === 'brain' ? `<br><span class="k">knowledge</span> ${brain.k} lines` : '')
    : `<b>${esc(o.path)}</b>${inTree(o) && project ? `<br><span class="k">in</span> ${esc(project.replace(/[\\/]$/, '') + (o.path === '.' ? '' : '\\' + o.path.replace(/\//g, '\\')))}` : ''}<br><span class="k">reads</span> ${o.reads} · <span class="k">writes</span> ${o.writes} · <span class="k">searches</span> ${o.searches}` +
      `<br><span class="k">by</span> ${Object.entries(o.by).map(([a, c]) => `${a} ×${c}`).join(', ') || '—'}<br><span class="k">last</span> ${esc(o.lastOp || '—')}`;
  tip.hidden = false;
  tip.style.left = Math.min(mx + 16, W - 330) + 'px'; tip.style.top = (my + 14) + 'px';
  cv.style.cursor = k === 's' ? 'pointer' : 'help';
  cv._hit = best;
});
cv.addEventListener('click', () => {
  const h = cv._hit;
  if (h && h[0] === 's') { OUT.open.add('s:' + h[1].sid); showTab('tasks'); renderTasks(true); }
});
cv.addEventListener('mouseleave', () => { tip.hidden = true; });

/* ================================================================ PANEL */
/* Stream = notifications. Each event becomes a card that slides in, stays while it is
   updating, hovered or opened, and fades out NOTE_MS after its last update. History shows
   every card of the thread. */
const stream = $('#stream');
const jump = $('#jump');
const NOTE_MS = 10000;
let follow = true;   // history view: sticky to the bottom unless the user scrolls up
const inHistory = () => stream.classList.contains('history');
const atBottom = () => stream.scrollHeight - stream.scrollTop - stream.clientHeight < 60;
function keep(fn) {
  const r = fn();
  if (inHistory()) { if (follow || !live) stream.scrollTop = stream.scrollHeight; else jump.hidden = false; }
  return r;
}
stream.addEventListener('scroll', () => { if (!inHistory()) return; follow = atBottom(); if (follow) jump.hidden = true; });
jump.onclick = () => { follow = true; stream.scrollTop = stream.scrollHeight; jump.hidden = true; };
function el(tag, cls, html) { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }
function item(who, metaHtml, t, bodyHtml, cls) {
  const e = el('div', `item who-${who}` + (cls ? ' ' + cls : '') + (bodyHtml == null ? ' nobody' : ''));
  e.innerHTML = `<div class="meta"><span class="chev">▸</span>${metaHtml}<span class="t">${stamp(t)}</span><button class="x" title="Dismiss">×</button></div>` +
    (bodyHtml != null ? `<div class="peek"></div><div class="body">${bodyHtml}</div>` : '');
  e._until = performance.now() + NOTE_MS;
  if (!live) e.classList.add('gone');   // replaying the backlog: straight into history, no toast
  keep(() => stream.appendChild(e));
  countNotes();
  return e;
}
function mini(html) { return item('sys', `<span class="lbl">${html}</span>`, null, null, 'small'); }
function divider(text) { return item('orch', `<span class="dot"></span><span class="lbl">${esc(text)}</span>`, null, null, 'small'); }
function countNotes() { $('#histCount').textContent = stream.childElementCount; }
/* a new prompt starts a new operation: fade out the cards of earlier ones (they stay in History),
   keeping only those still running, so every card on screen belongs to the current operation */
const isRunning = it => it.classList.contains('pending') || it.classList.contains('active') || !!it.querySelector('.streaming');
function clearOldNotes() {
  for (const it of stream.children) {
    if (it.classList.contains('gone') || it.classList.contains('out') || isRunning(it)) continue;
    it.classList.remove('open', 'pinned');
    dismiss(it, 300);
  }
}
function dismiss(it, ms = 450) {
  it.classList.add('out');
  setTimeout(() => { it.classList.add('gone'); it.classList.remove('out'); }, ms);
}
/* one-line preview of a card's body (latest text for streaming cards) */
const peekQ = new Set(); let peekRaf = 0;
function queuePeek(it) { peekQ.add(it); if (!peekRaf) peekRaf = requestAnimationFrame(flushPeek); }
function textOf(n) {   // text of a card body, without <summary> labels such as "Thinking"
  let t = '';
  for (const c of n.childNodes) t += c.nodeType === 3 ? c.data : c.nodeType === 1 && c.tagName !== 'SUMMARY' ? ' ' + textOf(c) : '';
  return t;
}
function flushPeek() {
  peekRaf = 0;
  for (const it of peekQ) {
    const pk = it.querySelector(':scope > .peek'), body = it.querySelector(':scope > .body');
    if (!pk || !body) continue;
    let t = '';
    if (it._console) { const l = it._console.lastElementChild; t = l ? l.textContent : ''; }
    else if (!it.classList.contains('tool')) t = textOf(body);
    t = t.replace(/\s+/g, ' ').trim();
    const tail = it._console || it.querySelector('.streaming');   // live text: show the newest words
    if (tail && t.length > 400) t = '…' + t.slice(-400);   // finished text is shown whole (the preview scrolls)
    if (pk.textContent !== t) pk.textContent = t;
  }
  peekQ.clear();
}
/* t: the time of the event that made these changes. A card an event changes shows that time top right,
   so a long-running card shows when its status last changed (the start time stays in its tooltip). */
function onCardChanges(recs, t) {
  const now = performance.now(), touched = new Set();
  for (const r of recs) {
    const node = r.target.nodeType === 1 ? r.target : r.target.parentElement;
    if (!node || node === stream || node.closest('.peek') || node.closest('.meta > .t')) continue;
    const it = node.closest('.item');
    if (!it || it.parentElement !== stream) continue;
    it._until = now + NOTE_MS;
    if (live && !it._dismissed && it.classList.contains('gone')) it.classList.remove('gone');  // new activity: show again
    queuePeek(it);
    touched.add(it);
  }
  if (t != null) for (const it of touched) {
    const ts = it.querySelector(':scope > .meta > .t');
    if (!ts) continue;
    const s = stamp(t);
    if (!ts.title) ts.title = 'started ' + ts.textContent;
    if (ts.textContent !== s) { ts.textContent = s; ts.title = ts.title.split(' · ')[0] + ' · last update ' + s; }
  }
}
const cardObs = new MutationObserver(recs => onCardChanges(recs));
cardObs.observe(stream, { childList: true, subtree: true, characterData: true });
setInterval(() => {
  if (!live || inHistory()) return;
  const now = performance.now();
  for (const it of stream.children) {
    if (it.classList.contains('gone') || it.classList.contains('out')) continue;
    if (it.classList.contains('open') || it.classList.contains('pending') || it.classList.contains('active') || it.classList.contains('pinned')
      || it.matches(':hover') || it.querySelector('.streaming')) { it._until = now + NOTE_MS; continue; }
    if (now > it._until) dismiss(it);
  }
}, 300);
stream.addEventListener('click', ev => {
  const it = ev.target.closest('.item');
  if (!it || it.parentElement !== stream) return;
  if (ev.target.closest('.rd')) { openReader(it); return; }
  if (ev.target.closest('.x')) { it._dismissed = true; it.classList.remove('open', 'pinned'); dismiss(it, 300); return; }
  if (ev.target.closest('.meta') && !it.classList.contains('nobody')) {
    it.classList.toggle('open'); it._until = performance.now() + NOTE_MS;
    if (it._console && it.classList.contains('open')) it._console.scrollTop = it._console.scrollHeight;
  }
});

function md(src) {
  const whole = String(src || ''), typed = whole.match(/^[ \t]*# *PLAN\b[\s\S]*?(?=^\s*\**\s*HANDOFF:)/im);   // a plan typed into the reply
  if (typed) return `${md(whole.slice(0, typed.index))}<details class="planfold"><summary>The plan (saved as PLAN.md)</summary>${md(typed[0])}</details>${md(whole.slice(typed.index + typed[0].length))}`;
  const parts = String(src || '').split('```');
  return parts.map((b, i) => {
    if (i % 2) { const nl = b.indexOf('\n'); const code = nl >= 0 && /^[\w+#.-]*$/.test(b.slice(0, nl).trim()) ? b.slice(nl + 1) : b; return `<pre class="code">${esc(code.replace(/\n$/, ''))}</pre>`; }
    let s = esc(b);
    s = s.replace(/^#### (.*)$/gm, '<h5>$1</h5>').replace(/^### (.*)$/gm, '<h5>$1</h5>').replace(/^## (.*)$/gm, '<h4>$1</h4>').replace(/^# (.*)$/gm, '<h3>$1</h3>');
    s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
    s = s.replace(/^\s*[-*] (.*)$/gm, '<li>$1</li>').replace(/^\s*(\d+)\. (.*)$/gm, '<li><span class="n">$1.</span> $2</li>');
    s = s.replace(/(?:<li>.*<\/li>\n?)+/g, m => '<ul>' + m.replace(/\n/g, '') + '</ul>');
    s = s.replace(/^\s*HANDOFF:\s*offload\s*$/gmi, `<span class="handoff-tag">Handoff → ${LN()}</span>`);
    s = s.replace(/\n{2,}/g, '<br><br>').replace(/\n/g, '<br>').replace(/(<\/(?:h3|h4|h5|ul)>)(?:<br>)+/g, '$1').replace(/^(<br>)+/, '');
    return s;
  }).join('');
}

function relPath(p) {
  if (!p) return '';
  let s = String(p).replace(/\\/g, '/');
  const pr = project.replace(/\\/g, '/');
  if (pr && s.toLowerCase().startsWith(pr.toLowerCase())) s = s.slice(pr.length).replace(/^\//, '');
  return s;
}
const TOOL_IC = { read_file: '◉', write_file: '✚', edit_file: '✎', search: '⌕', find_files: '⌕', list_dir: '☰', git: '⎇', Read: '◉', Edit: '✎', Write: '✚', MultiEdit: '✎', Grep: '⌕', Glob: '⌕', LS: '☰', Bash: '›_', PowerShell: '›_', Task: '⧉', Agent: '⧉', TodoWrite: '☑', WebFetch: '⇣', WebSearch: '⌕' };
function toolArg(name, inp) {
  if (!inp || typeof inp !== 'object') return '';
  if (inp.file_path) return relPath(inp.file_path);
  if (inp.command) return inp.command + (inp.args ? ' ' + inp.args : '');
  if (inp.pattern) return inp.pattern + (inp.path ? '  in ' + relPath(inp.path) : '');
  if (inp.path) return relPath(inp.path);
  if (inp.description) return inp.description;
  const k = Object.keys(inp)[0]; return k ? `${k}: ${String(inp[k])}` : '';
}

/* ---- state for the current thread */
const msgs = new Map();      // msg id -> { blocks: {index: {kind, el, raw}}, root }
const tools = new Map();     // tool id -> { card, name, input, files }
let localBox = null, localConsole = null;
let metrics = { in: 0, cached: 0, ctx: 0, out: 0, cost: 0, local: 0 };
let oldCost = { sid: null, seen: 0, cur: null };   // for turns saved before costs were counted per turn
let lastClaudeRoot = null;
let lastReply = null;        // the card holding the planner's latest answer text
/* the final answer stays open and on screen until you close it; ⤢ opens it full size */
function pinReply(it) {
  it.classList.add('reply', 'open', 'pinned'); it.classList.remove('gone'); it._dismissed = false;
  const meta = it.querySelector('.meta');
  if (!meta.querySelector('.rd')) meta.querySelector('.x').insertAdjacentHTML('beforebegin', '<button class="rd" title="Read full size">⤢</button>');
}
function openReader(it) {
  $('#readerTitle').innerHTML = it.querySelector('.meta').innerHTML.replace(/<button[\s\S]*$/, '').replace(/<span class="chev">.*?<\/span>/, '');
  $('#readerBody').innerHTML = it.querySelector(':scope > .body').innerHTML;
  $('#reader').hidden = false;
}
$('#readerClose').onclick = () => { $('#reader').hidden = true; };
$('#reader').addEventListener('mousedown', ev => { if (ev.target === $('#reader')) $('#reader').hidden = true; });
const brainFiles = new Map(); // name -> { lines, kind, hist: [] }
let feedCount = 0;

function setMetrics() {
  $('#mInBox').title = `Tokens the planner had to read at full price. On top of that, ${fmtN(metrics.cached)} came from the provider's cache (much cheaper).`
    + (metrics.ctx ? ` The conversation now holds ${fmtN(metrics.ctx)} tokens.` : '');
  $('#mIn').textContent = fmtN(metrics.in); $('#mOut').textContent = fmtN(metrics.out);
  $('#mLocal').textContent = fmtN(metrics.local); $('#mCost').textContent = '$' + metrics.cost.toFixed(metrics.cost < 10 ? 3 : 2);
}
/* top bar: hide / shorten things step by step until it fits, so New thread, minimise and X stay on screen
   (pill texts change all the time, and a maximised window shows the extra pills that narrow ones hide) */
const HUD_FIT = ['fit1', 'fit2', 'fit3', 'fit4'];
let hudFitting = false;
function fitHud() {
  const h = $('#hud');
  if (!h || hudFitting) return;
  hudFitting = true;
  // measure with the pills at full size, so things are hidden before any pill text is cut short
  h.classList.remove(...HUD_FIT);
  h.classList.add('measure');
  for (const c of HUD_FIT) { if (h.scrollWidth <= h.clientWidth + 1) break; h.classList.add(c); }
  h.classList.remove('measure');   // whatever still does not fit: the pill texts shrink with "…"
  hudFitting = false;
}
{
  let queued = false;
  const later = () => { if (!queued) { queued = true; queueMicrotask(() => { queued = false; fitHud(); }); } };
  new ResizeObserver(later).observe($('#hud'));
  new MutationObserver(later).observe($('#hud'), { subtree: true, childList: true, characterData: true });
  addEventListener('resize', later);
}
function pill(id, text, cls) {
  const p = $('#' + id); p.className = 'pill' + (cls ? ' ' + cls : '');
  if (text != null) p.querySelector('span').textContent = text;
}

function claudeRoot(msg) {
  let m = msgs.get(msg);
  if (!m) { m = { blocks: {}, root: null }; msgs.set(msg, m); }
  return m;
}
function ensureClaudeItem(m, t) {
  if (!m.root) { m.root = item('claude', `<span class="dot"></span>${PN()} <span class="flow">${PLANNER.kind === 'cloud' ? 'cloud planner' : PLANNER.kind === 'opencode' ? 'OpenCode planner' : 'planner'}</span>`, t, '', 'tail'); m.body = m.root.querySelector('.body'); }
  return m.body;
}

function toolCard(id, name, t) {
  let tc = tools.get(id);
  if (tc) return tc;
  const card = item('claude', `<span class="ic">${TOOL_IC[name] || '⚙'}</span><span class="nm">${esc(name || 'tool')}</span>` +
    `<span class="arg"></span><span class="st">…</span>`, t, '<div class="files"></div><pre class="inp"></pre>', 'tool pending');
  tc = { card, name, input: null, files: [], raw: '' };
  tools.set(id, tc);
  return tc;
}
function fillTool(tc, b) {
  tc.input = b.input; tc.files = b.files || [];
  tc.card.querySelector('.arg').textContent = toolArg(b.name, b.input);
  const inp = tc.card.querySelector('.inp');
  inp.textContent = JSON.stringify(b.input, null, 2);
  narrateTool(b);
  tc.card.querySelector('.files').innerHTML = tc.files.map(f => `<span class="chip ${f.op === 'write' ? 'w' : ''}">${f.op} · ${esc(f.path)}</span>`).join('');
  if (/(^|\/)PLAN\.md$/i.test(relPath(b.input?.file_path || '')) && typeof b.input?.content === 'string') showPlan(b.input.content);
}

/* say in words what a planner tool call does */
function narrateTool(b) {
  if (!live || !b) return;
  const i = b.input || {}, n = b.name || '', P = WHO.planner();
  const path = relPath(i.file_path || i.path || i.notebook_path || '') || '.';
  let txt, kind = 'tool';
  if (/^(read_file|Read)$/.test(n)) { kind = 'read'; txt = `${P} reads ${code(path)}${i.offset ? ` (from line ${i.offset}${i.limit ? `, ${i.limit} lines` : ''})` : ''}`; }
  else if (/^(search|Grep)$/.test(n)) txt = `${P} searches for ${code(i.pattern || '')} in ${code(path)}`;
  else if (/^(find_files|Glob)$/.test(n)) txt = `${P} looks for files ${code(i.pattern || '')}`;
  else if (/^(list_dir|LS)$/.test(n)) txt = `${P} lists ${code(path)}`;
  else if (/^(write_file|Write)$/.test(n)) { kind = 'edit'; txt = `${P} writes ${code(path)}${typeof i.content === 'string' ? ` (${i.content.split('\n').length} lines)` : ''}`; }
  else if (/^(edit_file|Edit|MultiEdit)$/.test(n)) { kind = 'edit'; txt = `${P} edits ${code(path)}`; }
  else if (/^(git|Bash)$/.test(n)) txt = `${P} runs ${code((n === 'git' ? 'git ' : '') + (i.command || '') + (i.args ? ' ' + i.args : ''))}`;
  else txt = `${P} uses ${code(n)} ${esc(toolArg(n, i))}`;
  step(txt, PLANNER.color);
  say('claude', txt.replace(/<[^>]+>/g, ''), kind);
  SFX.play(kind === 'edit' ? 'write' : 'tick');
  if (PROG.v < 50) progCreep(46, 3, `${PLANNER.name} is reading the repo`); else progCreep(97, 1.5, `${PLANNER.name} is reviewing`);
}

function newLocalBox(run, t) {
  localBox = item('local', `<span class="dot"></span>${LN()} <span class="flow">local run ${run}</span>`, t, '', 'tail active');
  localConsole = el('div', 'console');
  localBox._console = localConsole;
  localBox._meter = el('div', 'meter', '');
  localBox._live = el('div', 'live', '');
  localBox._live.hidden = true;
  const lv = localBox._live;
  lv.addEventListener('scroll', () => { if (lv.clientHeight) lv._stick = lv.scrollHeight - lv.scrollTop - lv.clientHeight < 40; });
  const body = localBox.querySelector('.body');
  body.appendChild(localBox._meter); body.appendChild(localBox._live); body.appendChild(localConsole);
  liveCur = null;
  return localBox;
}

/* ---- live view of the local coder (streamed from opencode serve while offload.ps1 runs; not stored) */
let liveCur = null;
const TOOL_VERB = { read: 'reading', edit: 'editing', write: 'writing', patch: 'patching', bash: 'running', grep: 'searching', glob: 'looking for', list: 'listing', todowrite: 'updating its to-do list', webfetch: 'fetching' };
function liveBlock(kind, label) {
  if (!localBox) newLocalBox('?', null);
  const box = localBox._live; box.hidden = false;
  const b = el('div', 'lv ' + kind, label ? `<span class="lvl">${label}</span>` : '');
  const tx = el('span', 'lvt', ''); b.appendChild(tx);
  box.appendChild(b);
  while (box.childElementCount > 60) box.firstChild.remove();
  liveCur = { kind, tx, text: '' };
  return liveCur;
}
function liveScroll() {   // follows the newest text unless you scrolled up to read
  const box = localBox && localBox._live;
  if (box && box._stick !== false) box.scrollTop = box.scrollHeight;
}
function onLocalLive(e) {
  if (!live) return;
  const L = LOCALC.name;
  if (e.kind === 'start_think') { liveBlock('think', `${esc(L)} · thinking`); nodes.local.act = 1; setNode('local', 'thinking', true); }
  else if (e.kind === 'start_say') { liveBlock('say', `${esc(L)} · writing`); setNode('local', 'writing', true); }
  else if (e.kind === 'think' || e.kind === 'say') {
    const c = liveCur && liveCur.kind === e.kind ? liveCur : liveBlock(e.kind, `${esc(L)} · ${e.kind === 'think' ? 'thinking' : 'writing'}`);
    c.text += e.delta; c.tx.textContent = c.text;
    say('local', c.text, e.kind === 'think' ? 'think' : 'say');
    nodes.local.act = Math.min(1, nodes.local.act + .08);
    if (Math.random() < .25) spark('local', 2, e.kind === 'think' ? tint(COL.local, .5) : COL.local);
    liveScroll();
  }
  else if (e.kind === 'tool') {
    const verb = TOOL_VERB[e.tool] || ('using ' + e.tool);
    const b = liveBlock('tool', ''); b.tx.innerHTML = `▸ ${esc(verb)} ${e.target ? code(e.target) : ''}`;
    liveCur = null;
    say('local', `${verb} ${e.target || ''}`, /edit|write|patch/.test(e.tool) ? 'edit' : e.tool === 'bash' ? 'run' : 'read');
    setNode('local', verb, true);
    liveScroll();
  }
  else if (e.kind === 'step') { liveCur = null; }
  else if (e.kind === 'retry') { const b = liveBlock('tool', ''); b.tx.textContent = '↻ ' + (e.text || 'retrying'); liveCur = null; }
}
function onLocalMeter(e) {
  if (!live || !localBox) return;
  const m = localBox._meter, L = LOCALC.name;
  let txt = '', cls = 'meter';
  if (e.stage === 'prompt') {
    txt = `${L} is reading the prompt${e.pct != null ? ` · ${Math.round(e.pct * 100)}%` : ''}${e.tps != null ? ` · ${e.tps} tok/s` : ''}${e.secs ? ` · ${e.secs}s` : ''}`;
    setNode('local', e.pct != null ? `reading prompt ${Math.round(e.pct * 100)}%` : 'reading prompt', true);
  } else if (e.stage === 'gen') {
    txt = `${L} is generating · ${e.tokens} tokens${e.tps != null ? ` · ${e.tps} tok/s` : ''}`;
    progCreep(78, .4, `${L} is coding`);
  } else if (e.stage === 'idle') txt = '';
  if (e.slow) {
    cls += ' slow';
    const g = e.gpu || {};
    const top = (g.top || []).map(([n, mb]) => `${esc(n)} ${(mb / 1024).toFixed(1)} GB`).join(', ');
    const mem = g.total_mb ? `GPU memory ${(g.used_mb / 1024).toFixed(1)} of ${(g.total_mb / 1024).toFixed(1)} GB` : '';
    const full = g.total_mb && g.used_mb / g.total_mb > .94;
    const it = item('bad', `<span class="dot"></span>${esc(L)} is very slow`, null,
      `<div>${esc(txt)}</div>` + (full ? `<div><b>${mem}</b>: the model no longer fits and is being swapped in and out of system memory.${top ? ` Other programs using the GPU: ${top}.` : ''} Close what you can (browsers and wallpaper apps count), or lower the context in Settings → Local coder.</div>`
        : `<div>${mem ? esc(mem) + '. ' : ''}The model server is answering very slowly.</div>`), 'open');
    it.classList.add('pinned');
    SFX.play('error');
    step(`${WHO.local()} is very slow${full ? ': GPU memory is full' : ''}`, COL.bad);
  }
  m.className = cls; m.textContent = txt;
}
function consoleLine(text, cls) {
  if (!localConsole) newLocalBox('?', null);
  const stick = localConsole.scrollHeight - localConsole.scrollTop - localConsole.clientHeight < 40;
  keep(() => {
    const l = el('div', 'l ' + cls); l.textContent = text; localConsole.appendChild(l);
    while (localConsole.childElementCount > 4000) localConsole.firstChild.remove();
  });
  if (stick || !live) localConsole.scrollTop = localConsole.scrollHeight;
}

function showPlan(text) {
  $('#planView').innerHTML = text ? md(text) : '<div class="empty">No PLAN.md yet.</div>';
}

/* ---- brain tab */
function renderBrainFiles(flashName) {
  const box = $('#brainFiles');
  const max = Math.max(1, ...[...brainFiles.values()].map(b => b.lines));
  box.innerHTML = [...brainFiles.entries()].map(([name, b]) =>
    `<div class="bfile ${name === flashName ? 'flash' : ''}"><div class="nm">${esc(name)}<span class="kind">${esc(b.kind)}</span></div>` +
    `<div class="ct">${b.lines}</div><div class="bar"><i style="width:${(b.lines / max * 100).toFixed(1)}%"></i></div></div>`).join('')
    || '<div class="empty">No knowledge files found (Brain.md, STATE.md, Claude memory).</div>';
  let total = 0; for (const b of brainFiles.values()) total += b.lines;
  setKnowledge(total, !!flashName);
}
let brainTextTimer = 0;
function refreshBrainText() {
  clearTimeout(brainTextTimer);
  brainTextTimer = setTimeout(async () => {
    try {
      const { files: fs } = await api('/api/brain');
      const open = new Set([...document.querySelectorAll('#brainText details[open]')].map(d => d.dataset.n));
      $('#brainText').innerHTML = fs.map(f => `<details data-n="${esc(f.name)}" ${open.has(f.name) ? 'open' : ''}><summary>${esc(f.name)} · ${f.lines} lines</summary><pre>${esc(f.text)}</pre></details>`).join('');
    } catch { /* server away */ }
  }, 400);
}
function feed(file, lines, t) {
  const box = $('#brainFeed');
  if (!feedCount) box.innerHTML = '';
  for (const l of lines) {
    feedCount++;
    const e = el('div', 'fe', `<div class="h">${esc(file)} · ${stamp(t)}</div><div class="x">${esc(l)}</div>`);
    box.prepend(e);
  }
  while (box.childElementCount > 120) box.lastChild.remove();
}

/* ================================================================ FLOW, PROGRESS, SOUND */
/* flow: numbered steps of the current request, in words, above the composer ("3 · Gemini reads build.py") */
const flowEl = $('#flow');
let stepN = 0, flowTimer = 0;
function step(html, color) {
  if (!live) return;
  stepN++;
  const e = el('div', 'st', `<b>${stepN}</b><span>${html}</span>`);
  e.style.setProperty('--c', color || COL.orch);
  flowEl.appendChild(e);
  while (flowEl.childElementCount > 4) flowEl.firstChild.remove();
  flowEl.classList.remove('idle');
  clearTimeout(flowTimer); flowTimer = setTimeout(() => flowEl.classList.add('idle'), 15000);
}
const WHO = { planner: () => `<i style="color:${PLANNER.color}">${PN()}</i>`, local: () => `<i style="color:${LOCALC.color}">${LN()}</i>`,
  you: () => `<i style="color:${COL.you}">You</i>`, orch: () => `<i style="color:${COL.orch}">Orchestrator</i>`, brain: () => `<i style="color:${COL.brain}">Brain</i>`,
  check: () => `<i style="color:${COL.check}">Check</i>` };
const code = t => `<code>${esc(t)}</code>`;

/* progress of the current request: 50% = the plan is ready and handed off, 100% = the answer is back */
const PROG = { el: $('#progress'), v: 0, hideT: 0 };
function prog(v, label, cls) {
  if (!live) return;
  clearTimeout(PROG.hideT);
  PROG.v = v < 0 ? 0 : Math.max(PROG.v, v);
  const e = PROG.el; e.hidden = false;
  e.className = cls || '';
  e.querySelector('.pbar i').style.width = PROG.v + '%';
  if (label) e.querySelector('.plabel').textContent = label;
  e.querySelector('.ppct').textContent = Math.round(PROG.v) + '%';
}
function progCreep(max, by, label) { if (PROG.v < max) prog(Math.min(max, PROG.v + by), label); }
function progEnd(label, cls) { prog(100, label, cls); PROG.hideT = setTimeout(() => { PROG.el.hidden = true; PROG.v = 0; }, 6000); }

/* sounds: small synthesized cues (no files). Off switch in the top bar, remembered. */
const SFX = (() => {
  let ctx = null, master = null, on = localStorage.getItem('to-sound') !== 'off';
  const last = {};
  function ac() {
    if (!ctx) {
      try {
        ctx = new (window.AudioContext || window.webkitAudioContext)();
        master = ctx.createGain(); master.gain.value = .55;
        const comp = ctx.createDynamicsCompressor(); master.connect(comp); comp.connect(ctx.destination);
      } catch { return null; }
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }
  function tone(f, t0, dur, o = {}) {
    const osc = ctx.createOscillator(), g = ctx.createGain(), vol = o.vol ?? .1;
    osc.type = o.type || 'sine'; osc.frequency.setValueAtTime(f, t0);
    if (o.glide) osc.frequency.exponentialRampToValueAtTime(f * o.glide, t0 + dur);
    g.gain.setValueAtTime(.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + (o.attack || .01));
    g.gain.exponentialRampToValueAtTime(.0001, t0 + dur);
    osc.connect(g); g.connect(master); osc.start(t0); osc.stop(t0 + dur + .05);
  }
  function whoosh(t0, dur, vol, f0, f1) {
    const n = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * dur), ctx.sampleRate), d = n.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource(), bp = ctx.createBiquadFilter(), g = ctx.createGain();
    src.buffer = n; bp.type = 'bandpass'; bp.Q.value = 1.2;
    bp.frequency.setValueAtTime(f0, t0); bp.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
    g.gain.setValueAtTime(.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + dur * .4); g.gain.exponentialRampToValueAtTime(.0001, t0 + dur);
    src.connect(bp); bp.connect(g); g.connect(master); src.start(t0); src.stop(t0 + dur);
  }
  const S = {
    send:    t => { tone(523, t, .14, { vol: .09 }); tone(784, t + .07, .22, { vol: .09 }); },
    learn:   t => [1047, 1319, 1568, 2093].forEach((f, i) => tone(f, t + i * .06, .3, { vol: .035, type: 'triangle' })),
    think:   t => tone(196, t, .5, { vol: .05, glide: 1.5, attack: .08 }),
    tick:    t => tone(1760, t, .035, { vol: .025, type: 'square' }),
    read:    t => tone(1175, t, .06, { vol: .03, type: 'triangle' }),
    write:   t => { tone(880, t, .09, { vol: .05, type: 'triangle' }); tone(1319, t + .06, .14, { vol: .045, type: 'triangle' }); },
    reply:   t => { tone(659, t, .2, { vol: .06 }); tone(988, t + .08, .3, { vol: .05 }); },
    halfway: t => { whoosh(t, .55, .06, 300, 2600); [392, 523, 659, 784].forEach((f, i) => tone(f, t + .12 + i * .08, .4, { vol: .07 })); },
    coder:   t => { tone(110, t, .45, { vol: .08, type: 'triangle', glide: 2 }); tone(220, t + .2, .4, { vol: .05, type: 'triangle', glide: 1.5 }); },
    check:   t => { tone(740, t, .06, { vol: .05 }); tone(740, t + .16, .06, { vol: .05 }); tone(988, t + .32, .1, { vol: .05 }); },
    pass:    t => [523, 659, 784, 1047].forEach((f, i) => tone(f, t + i * .08, .45, { vol: .075 })),
    fail:    t => { tone(330, t, .28, { vol: .08, type: 'triangle' }); tone(247, t + .2, .45, { vol: .08, type: 'triangle' }); },
    brain:   t => [1568, 2093, 2637].forEach((f, i) => tone(f, t + i * .045, .32, { vol: .03 })),
    done:    t => { [523, 659, 784].forEach(f => tone(f, t, 1.1, { vol: .055, attack: .02 })); tone(1047, t + .14, 1.1, { vol: .045 }); },
    error:   t => tone(150, t, .4, { vol: .07, type: 'square', glide: .7 }),
  };
  /* the astral set, used in the solar system view: soft swelling tones in a very large room with long echoes,
     like radio from far off, instead of the short plain beeps */
  let space = null;
  function room() {
    if (space) return space;
    space = ctx.createGain(); space.gain.value = 1.8;
    const dry = ctx.createGain(); dry.gain.value = .6; space.connect(dry); dry.connect(master);
    const len = Math.ceil(ctx.sampleRate * 3.8), ir = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) { const d = ir.getChannelData(c); let low = 0; for (let i = 0; i < len; i++) { low += (Math.random() * 2 - 1 - low) * .35; d[i] = low * Math.pow(1 - i / len, 3.2); } }
    const verb = ctx.createConvolver(), wet = ctx.createGain(); verb.buffer = ir; wet.gain.value = .5; space.connect(verb); verb.connect(wet); wet.connect(master);
    const echo = ctx.createDelay(1), back = ctx.createGain(), dull = ctx.createBiquadFilter(), tail = ctx.createGain();
    echo.delayTime.value = .37; back.gain.value = .34; dull.type = 'lowpass'; dull.frequency.value = 1900; tail.gain.value = .35;
    space.connect(echo); echo.connect(dull); dull.connect(back); back.connect(echo); dull.connect(tail); tail.connect(verb); tail.connect(master);
    return space;
  }
  // one voice: two slightly detuned sines (a slow shimmer), optionally sliding, with a slow swell and a long fade
  function star(f, t0, dur, o = {}) {
    const g = ctx.createGain(), vol = o.vol ?? .06;
    g.gain.setValueAtTime(.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + (o.attack || .04));
    g.gain.exponentialRampToValueAtTime(.0001, t0 + dur); g.connect(room());
    for (const cents of [-7, 7]) {
      const osc = ctx.createOscillator(); osc.type = o.type || 'sine'; osc.detune.value = cents; osc.frequency.setValueAtTime(f, t0);
      if (o.glide) osc.frequency.exponentialRampToValueAtTime(f * o.glide, t0 + dur);
      const half = ctx.createGain(); half.gain.value = .5; osc.connect(half); half.connect(g); osc.start(t0); osc.stop(t0 + dur + .05);
    }
  }
  // solar wind: filtered noise sweeping from one pitch to another
  function wind(t0, dur, vol, f0, f1) {
    const n = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * dur), ctx.sampleRate), d = n.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource(), bp = ctx.createBiquadFilter(), g = ctx.createGain();
    src.buffer = n; bp.type = 'bandpass'; bp.Q.value = 3.5;
    bp.frequency.setValueAtTime(f0, t0); bp.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
    g.gain.setValueAtTime(.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + dur * .45); g.gain.exponentialRampToValueAtTime(.0001, t0 + dur);
    src.connect(bp); bp.connect(g); g.connect(room()); src.start(t0); src.stop(t0 + dur);
  }
  const chord = (t, notes, gap, dur, o) => notes.forEach((f, i) => star(f, t + i * gap, dur, o));
  const A = {
    send:    t => { wind(t, 1.1, .09, 220, 2400); star(196, t, 1.2, { vol: .07, glide: 2, attack: .2 }); star(1175, t + .5, 1.1, { vol: .025 }); },
    learn:   t => chord(t, [784, 1175, 1568, 2349, 3136], .09, 1.4, { vol: .022 }),
    think:   t => { star(98, t, 2.2, { vol: .075, attack: .6 }); star(147, t + .1, 2, { vol: .04, attack: .7 }); star(392, t + .3, 1.6, { vol: .014, glide: 1.06, attack: .5 }); },
    tick:    t => star(2637, t, .09, { vol: .014, attack: .005 }),
    read:    t => star(1760, t, .28, { vol: .022, glide: .92, attack: .008 }),
    write:   t => chord(t, [988, 1480], .1, .7, { vol: .035, attack: .012 }),
    reply:   t => chord(t, [587, 880, 1319], .14, 1.3, { vol: .04 }),
    halfway: t => { wind(t, 1.6, .08, 180, 3200); chord(t + .3, [294, 440, 587, 880], .16, 1.8, { vol: .045, attack: .12 }); },
    coder:   t => { wind(t, 1.4, .05, 90, 700); star(73, t, 1.8, { vol: .09, glide: 2, attack: .35 }); star(220, t + .5, 1.3, { vol: .03, glide: 1.5, attack: .2 }); },
    check:   t => chord(t, [1397, 1397, 1865], .22, .4, { vol: .03, attack: .006 }),
    pass:    t => chord(t, [440, 659, 880, 1109, 1319], .11, 2, { vol: .04, attack: .06 }),
    fail:    t => { star(311, t, 1.5, { vol: .06, glide: .84, attack: .08 }); star(220, t + .3, 1.6, { vol: .06, glide: .8, attack: .1 }); },
    brain:   t => chord(t, [2093, 2794, 3520], .07, 1.1, { vol: .016 }),
    done:    t => { chord(t, [196, 294, 392, 587], 0, 3.2, { vol: .045, attack: .5 }); chord(t + .5, [880, 1175, 1568], .2, 2.2, { vol: .022 }); wind(t, 2.2, .03, 2400, 300); },
    error:   t => { star(82, t, 1.2, { vol: .09, type: 'triangle', glide: .7 }); star(87, t, 1.2, { vol: .07, type: 'triangle', glide: .7 }); wind(t, .8, .05, 700, 120); },
  };
  const GAP = { tick: 80, read: 90 };
  function play(name) {
    if (!on || !live || !S[name]) return;
    const now = performance.now();
    if (now - (last[name] || 0) < (GAP[name] || 160)) return;
    last[name] = now;
    if (!ac()) return;
    const set = document.documentElement.dataset.view === 'solar' ? A : S;
    try { set[name](ctx.currentTime + .02); } catch { }
  }
  function sync() { const b = $('#btnSound'); b.classList.toggle('muted', !on); b.title = on ? 'Sounds on (click to mute)' : 'Sounds off (click to turn on)'; }
  $('#btnSound').onclick = () => { on = !on; localStorage.setItem('to-sound', on ? 'on' : 'off'); sync(); if (on) { ac(); play('reply'); } };
  addEventListener('pointerdown', () => { if (on) ac(); }, { once: true });   // browsers unlock audio on the first click
  sync();
  return { play };
})();

/* the briefing: what the planner was given about the project (Brain.md, STATE.md, instructions, file map, git) */
let primedFor = '';
async function prime(force) {
  let c;
  try { c = await api('/api/context'); } catch { return; }
  if (!c.items || !c.items.length) return;
  const key = project + '|' + PLANNER.name + '|' + PLANNER.model;
  if (primedFor === key && !force) return;
  primedFor = key;
  const parts = c.items.map(i => `<b>${esc(i.name)}</b>${i.group === 'map' ? ` (${esc(i.note)})` : i.group === 'brain' || i.group === 'instructions' ? ` (${i.lines} lines)` : ''}`);
  item('brain', `<span class="dot"></span>${PN()} <span class="flow">briefed on ${esc(project.split(/[\\/]/).pop())}</span>`, null,
    `<div class="note">Given to ${PN()} when a conversation starts; after that only the lines that change (≈${fmtN(c.tokens)} tokens): ${parts.join(' · ')}.</div>` +
    `<div class="note">It already knows the repo and the procedure: just type what you want. It plans, writes PLAN.md and hands the coding to ${LN()} by itself.</div>`);
  setNode('claude', 'briefed · knows the repo', false);
  if (!live) return;
  SFX.play('learn');
  let k = 0;
  for (const i of c.items) {
    const src = (i.group === 'brain' || i.group === 'instructions' || i.group === 'plan') && !/ outline$|^memory notes$/.test(i.name) ? fileNode(i.name.replace(/^previous /, '')) : nodes.brain;
    setTimeout(() => send(src, 'claude', { color: i.group === 'brain' ? COL.brain : i.group === 'git' ? COL.check : COL.file, label: i.name, size: 3.4, bend: -.2,
      onArrive: () => { spark('claude', 6, COL.brain); } }), k++ * 220);
  }
  setTimeout(() => { pulse('claude', COL.brain, true); floatText('claude', 'knows the repo', '#ffb5f0'); }, k * 220 + 900);
}

/* ================================================================ EVENTS */
const H_ = {};
let runningDemo = false;

H_.thread_reset = () => {
  stream.innerHTML = ''; msgs.clear(); tools.clear(); files.clear(); TREE.dirty = true; TREE.dirs.clear(); localBox = localConsole = null;
  metrics = { in: 0, cached: 0, ctx: 0, out: 0, cost: 0, local: 0 }; oldCost = { sid: null, seen: 0, cur: null }; setMetrics();
  feedCount = 0; $('#brainFeed').innerHTML = '<div class="empty">Nothing learned yet in this thread.</div>';
  showPlan(''); divider('new thread');
  flowEl.innerHTML = ''; stepN = 0; bubbles.claude = bubbles.local = null; primedFor = '';
  for (const n of Object.values(nodes)) { n.busy = false; n.state = CORE[n.id].sub; }
  pill('pClaude', 'idle'); pill('pCheck', '—'); pill('pOrch', 'idle');
};
H_.project = e => {
  project = e.path || ''; TREE.dirty = true;
  divider('linked to ' + (project.split(/[\\/]/).pop() || project));
  loadPlan();
  if (live) { checkBrain(); setTimeout(() => prime(true), 900); }
};
H_.run_start = e => {
  runningDemo = !!e.demo; $('#sim').hidden = !runningDemo;
  if (live) { flowEl.innerHTML = ''; stepN = 0; prog(-1); prog(4, 'sent to the orchestrator'); }
  setBusy(true); setNode('orch', 'routing', true); pill('pOrch', 'routing', 'busy');
};
H_.run_end = e => {
  setTimeout(checkBrain, 600);   // the run may have created (or still lack) the brain files
  setBusy(false); setNode('orch', 'idle', false); pill('pOrch', 'idle');
  for (const id of ['claude', 'local', 'check']) nodes[id].busy = false;
  $('#sim').hidden = true; runningDemo = false;
  if (e.stopped) { mini('<b>run stopped</b>'); if (live) { progEnd('stopped', 'bad'); step('Run stopped', COL.bad); if (SOLAR) SOLAR.rocketHome('aborted'); } }
  else if (live && !PROG.el.hidden && PROG.v < 100) progEnd('finished');
};
H_.claude_turn_start = e => {
  if (e.source === 'user') {
    if (live) clearOldNotes();
    const fs = e.files || [];
    const atts = fs.length ? `<div class="atts">${fs.map(f => f.kind === 'image'
      ? `<a class="img" href="${esc(f.url)}" target="_blank" rel="noopener" title="${esc(f.name)} · ${fmtSize(f.size)}" style="background-image:url('${esc(f.url)}')"></a>`
      : `<a class="file" href="${esc(f.url)}" title="Download ${esc(f.name)}"><span>📎</span><b>${esc(f.name)}</b>${fmtSize(f.size)}</a>`).join('')}</div>` : '';
    item('you', `<span class="dot"></span>You <span class="flow">to ${PN()}${fs.length ? ` · ${fs.length} attachment${fs.length > 1 ? 's' : ''}` : ''}</span>`, e.t, esc(e.text) + atts);
    nodes.you.act = 1; spark('you', 10);
    const lbl = fs.length ? `prompt + 📎${fs.length}` : 'prompt';
    if (live) {
      SFX.play('send'); prog(10, `briefing ${PLANNER.name}`);
      step(`${WHO.you()} → ${WHO.orch()}: your prompt (${(e.text || '').length} chars${fs.length ? `, ${fs.length} attachment${fs.length > 1 ? 's' : ''}` : ''})`, COL.you);
    }
    send('you', 'orch', { label: lbl, cargo: e.text || lbl, size: fs.length ? 4.6 : 3.6, onArrive: () => {
      step(`${WHO.orch()} → ${WHO.planner()}: prompt${e.resume ? '' : ' + project briefing'}`, COL.orch);
      send('orch', 'claude', { label: lbl, size: fs.length ? 5 : 4 });
    } });
  } else {
    const it = item('orch', `<span class="dot"></span>Orchestrator <span class="flow">to ${PN()}</span>`, e.t,
      `<details><summary class="note">${esc((e.text || '').split('\n')[0])}</summary><pre>${esc(e.text)}</pre></details>`);
    it.classList.add('sysmsg');
    const fromRun = /^\[Token Orchestrator\] offload/.test(e.text || '');
    if (live) {
      step(fromRun ? `${WHO.orch()} → ${WHO.planner()}: ${LN()}'s summary, to review` : `${WHO.orch()} → ${WHO.planner()}: ${esc((e.text || '').replace(/^\[Token Orchestrator\]\s*/, '').split('\n')[0])}`, COL.orch);
      if (fromRun) prog(88, `${PLANNER.name} is reviewing ${LOCALC.name}'s work`); else prog(10, `briefing ${PLANNER.name}`);
    }
    if (fromRun) send('local', 'orch', { label: 'summary', onArrive: () => send('orch', 'claude', { label: 'review' }) });
    else send('orch', 'claude', { label: 'task' });
  }
  setNode('claude', 'waking…', true); pill('pClaude', 'waking', 'busy');
};
H_.context_attached = e => {
  if (!live) return;
  const items = e.items || [];
  const names = items.map(i => i.group === 'map' ? `file map (${i.note})` : i.name);
  step(`${WHO.orch()} ${e.update ? 'adds what changed in the briefing' : 'attaches the briefing'} → ${WHO.planner()}: ${esc(names.join(' · '))} (≈${fmtN(e.tokens || 0)} tokens)`, COL.brain);
  prog(15, `${PLANNER.name} is getting the project briefing`);
  SFX.play('learn');
  let k = 0;
  for (const i of items) {
    if (i.group !== 'brain' && i.group !== 'instructions') continue;
    if (/ outline$|^memory notes$/.test(i.name)) continue;
    const f = fileNode(i.name);
    setTimeout(() => send(f, 'orch', { color: COL.brain, label: i.name, size: 3, bend: .22 }), 120 * k++);
  }
  setTimeout(() => send('brain', 'orch', { color: COL.brain, label: 'briefing', size: 4, bend: -.2,
    onArrive: () => send('orch', 'claude', { color: COL.brain, label: `briefing ≈${fmtN(e.tokens || 0)} tok`, size: 4.5 }) }), 120 * k);
};
H_.claude_init = e => {
  oldCost.cur = e.session_id;
  pill('pClaude', 'connected', 'busy');
  mini(e.session_id === 'cloud' ? `${PN()} · model <b>${esc(e.model || '?')}</b> · ${e.tools} tools · ${esc(e.permission || '')}`
    : `${PN()} · session <b>${esc((e.session_id || '').slice(0, 8))}</b> · model <b>${esc(e.model || '?')}</b> · ${e.tools} tools`);
};
H_.claude_msg_start = e => { claudeRoot(e.msg); };
H_.claude_block_start = e => {
  const m = claudeRoot(e.msg);
  if (e.kind === 'tool') {
    const tc = toolCard(e.tool_id, e.name, e.t);
    m.blocks[e.index] = { kind: 'tool', tc };
    setNode('claude', `calling ${e.name}`, true); pill('pClaude', e.name, 'busy');
    spark('claude', 6);
    return;
  }
  if (e.kind === 'thinking') {
    const body = ensureClaudeItem(m, e.t);
    const d = el('details', 'think'); d.open = live; d.innerHTML = '<summary>Thinking</summary><div class="tx"></div>';
    keep(() => body.appendChild(d));
    m.blocks[e.index] = { kind: 'thinking', el: d.querySelector('.tx'), box: d, raw: '' };
    setNode('claude', 'thinking…', true); pill('pClaude', 'thinking', 'busy');
    if (live) { step(`${WHO.planner()} is thinking`, PLANNER.color); SFX.play('think'); progCreep(30, 4, `${PLANNER.name} is thinking`); say('claude', '…', 'think'); }
    return;
  }
  // text: start a fresh bubble if tool cards were added after the last one
  if (m.root && stream.lastElementChild !== m.root) m.root = null;
  const body = ensureClaudeItem(m, e.t);
  const d = el('div', 'body md streaming');
  keep(() => body.appendChild(d));
  m.blocks[e.index] = { kind: 'text', el: d, raw: '' };
  m.hadText = true; lastReply = m.root;
  setNode('claude', 'writing', true); pill('pClaude', 'writing', 'busy');
};
H_.claude_delta = e => {
  const m = claudeRoot(e.msg), b = m.blocks[e.index];
  if (!b) return;
  if (b.kind === 'tool') { b.tc.raw += e.text; return; }
  b.raw += e.text;
  keep(() => { b.el.textContent = b.raw; });
  if (live) say('claude', b.raw, b.kind === 'thinking' ? 'think' : 'write');
  if (b.kind === 'thinking') b.el.scrollTop = b.el.scrollHeight;
  if (live) { nodes.claude.act = Math.min(1, nodes.claude.act + .08); spark('claude', Math.min(4, 1 + (e.text.length >> 4)), b.kind === 'thinking' ? tint(COL.claude, .45) : COL.claude); }
};
H_.claude_block_stop = e => {
  const m = msgs.get(e.msg), b = m && m.blocks[e.index];
  if (!b) return;
  if (b.kind === 'text') { b.el.classList.remove('streaming'); keep(() => { b.el.innerHTML = md(b.raw); }); }
  if (b.kind === 'thinking') { if (!b.raw.trim()) b.box.remove(); else b.box.open = false; }
};
H_.claude_assistant = e => {
  const m = claudeRoot(e.msg);
  for (const b of e.blocks || []) {
    if (b.kind === 'tool') { fillTool(toolCard(b.id, b.name, e.t), b); }
    else if (b.kind === 'text' && !m.hadText && b.text) {
      const body = ensureClaudeItem(m, e.t);
      keep(() => body.appendChild(el('div', 'body md', md(b.text))));
      m.hadText = true;
    }
  }
};
H_.tool_result = e => {
  const tc = tools.get(e.tool_id);
  if (!tc) return;
  tc.card.classList.remove('pending'); tc.card.classList.add(e.is_error ? 'err' : 'ok');
  tc.card.querySelector('.st').textContent = e.is_error ? '✗' : '✓';
  const det = el('details', 'out');
  det.innerHTML = `<summary>${e.is_error ? 'error' : 'result'} · ${fmtN(e.size || 0)} chars</summary><pre></pre>`;
  det.querySelector('pre').textContent = e.text || '(empty)';
  if (e.is_error && live) det.open = true;
  keep(() => tc.card.querySelector(':scope > .body').appendChild(det));
  for (const f of tc.files) if (f.op !== 'write') send(fileNode(f.path), 'claude', { color: COL.file, label: fmtN(e.size || 0) + ' ch', bend: -.18, size: 3 });
  if (live) {
    const f = tc.files[0];
    if (e.is_error) step(`${esc(tc.name)} failed → ${WHO.planner()}: ${esc((e.text || '').split('\n')[0])}`, COL.bad);
    else if (f && f.op !== 'write') { step(`${code(f.path)} → ${WHO.planner()}: ${fmtN(e.size || 0)} chars`, COL.file); SFX.play('read'); }
  }
  setNode('claude', e.is_error ? 'tool error' : 'reading result', true);
};
H_.file_touch = e => {
  const f = fileNode(e.path);
  f.by[e.agent] = (f.by[e.agent] || 0) + 1;
  if (e.op === 'write') f.writes++; else if (e.op === 'read') f.reads++; else f.searches++;
  f.lastAgent = e.agent; f.lastNode = null; f.lastOp = `${e.agent} ${e.op} via ${e.via}`; touchTree(f, e.op);
  const color = AGENT_COL[e.agent] || COL.file;
  send(e.agent, f, { color, label: (e.op === 'write' ? '✎ ' : e.op === 'read' ? '◉ ' : '⌕ ') + f.label, size: e.op === 'write' ? 4 : 3,
    onArrive: () => {
      f.act = 1; f.heat = 1;
      if (e.op === 'write') pulse(f, color);
      else if (e.agent === 'local') send(f, 'local', { color: COL.file, label: e.op === 'read' ? 'contents' : 'matches', size: 2.8, bend: -.18 });
    } });
  if (live && e.op === 'write') SFX.play('write');
  if (!live) { f.heat = 0; }
};
/* Claude Code reports what the whole session cost so far. New events carry the turn's own cost (and cost_total);
   events saved by older versions hold the running total, so take the difference. */
function turnCost(e) {
  if (e.cost_total !== undefined || !oldCost.cur || oldCost.cur === 'cloud' || oldCost.cur === 'demo') return e.cost || 0;
  const c = e.cost || 0, d = oldCost.sid === oldCost.cur && c >= oldCost.seen ? c - oldCost.seen : c;
  oldCost.sid = oldCost.cur; oldCost.seen = c;
  return d;
}
H_.context_rotated = e => {
  $('#credits [data-slot="fresh"]')?.remove();
  mini(`<b>fresh conversation</b> · ${PN()} starts ${e.manual ? 'your next' : 'this'} request with a short recap instead of carrying ${fmtN(e.tokens || 0)} tokens`);
  if (live && !e.manual) step(`${WHO.orch()} starts a fresh conversation for ${WHO.planner()} (${fmtN(e.tokens || 0)} tokens put away, recap attached)`, COL.orch);
};
/* the conversation is big and between tasks: say so, and let the user start fresh (the thread on screen stays) */
H_.fresh_hint = e => {
  mini(`<b>big conversation</b> · ${fmtN(e.tokens || 0)} tokens: a fresh start would likely save usage`);
  if (!live) return;
  const box = $('#credits');
  box.querySelector('[data-slot="fresh"]')?.remove();
  const p = el('div', 'cpop low', `<b class="h">A fresh start would likely help</b><p>${PN()} now re-reads about ${fmtN(e.tokens || 0)} tokens on every step. Starting fresh keeps this thread on screen; ${PN()} gets a short recap of your last requests, so details it was only told in chat may be lost. Worth it if you have a couple more features to do.</p><p class="err" hidden></p><div class="acts"><button type="button" class="cta">Start fresh</button><button type="button" class="ghost">Keep going</button></div><button class="x" title="Dismiss">×</button>`);
  p.dataset.slot = 'fresh'; p.setAttribute('role', 'alertdialog'); p.setAttribute('aria-label', 'A fresh start would likely help');
  const go = p.querySelector('.cta');
  go.onclick = async () => {
    go.disabled = true;
    try { await api('/api/fresh', {}); p.remove(); }
    catch (err) { const x = p.querySelector('.err'); x.textContent = err.message; x.hidden = false; go.disabled = false; }
  };
  p.querySelector('.ghost').onclick = p.querySelector('.x').onclick = () => p.remove();
  box.append(p);
};
H_.claude_result = e => {
  const cost = turnCost(e), fresh = e.fresh_tokens ?? e.input_tokens ?? 0, cached = e.cached_tokens || 0;
  metrics.in += fresh; metrics.cached += cached; metrics.out += e.output_tokens || 0; metrics.cost += cost;
  if (e.context_tokens) metrics.ctx = e.context_tokens;
  setMetrics();
  if (live && $('#tab-savings').classList.contains('on')) loadSavings();
  const handoff = /^\s*\**\s*HANDOFF:\s*(offload|check)/im.test(e.text || '');
  setNode('claude', handoff ? 'handed off' : 'idle', false);
  pill('pClaude', handoff ? 'handed off' : (e.is_error ? 'error' : 'idle'), e.is_error ? 'bad' : 'on');
  item('claude', `<span class="dot"></span><span class="lbl">${PN()} ${handoff ? 'handed off' : 'finished'} · <b>${e.turns}</b> steps · ${(e.duration_ms / 1000).toFixed(1)}s · ` +
    `in ${e.estimated ? '≈' : ''}${fmtN(fresh)}${cached ? ` (+${fmtN(cached)} cached)` : ''} · out ${e.estimated ? '≈' : ''}${fmtN(e.output_tokens)}${cost ? ' · $' + cost.toFixed(4) : ''}</span>`, e.t, null, 'small');
  if (e.is_error) item('bad', `<span class="dot"></span>${PN()} error`, e.t, `<pre>${esc(e.text || e.subtype)}</pre>`);
  if (e.denials && e.denials.length) {
    item('bad', `<span class="dot"></span>${e.denials.length} tool call(s) blocked by the allowlist`, e.t,
      e.denials.map(d => `<div class="deny">${esc(d.tool)} · ${esc(toolArg(d.tool, d.input))}</div>`).join(''));
  }
  if (!handoff && live) {
    step(`${WHO.planner()} → ${WHO.orch()} → ${WHO.you()}: ${e.is_error ? 'error' : 'the answer'}`, PLANNER.color);
    send('claude', 'orch', { label: 'reply', onArrive: () => send('orch', 'you', { label: 'reply', onArrive: () => { nodes.you.act = 1; spark('you', 12, PLANNER.color); } }) });
  }
  if (handoff && live) step(`${WHO.planner()} wrote PLAN.md and hands the coding to ${WHO.local()}`, PLANNER.color);
  if (!handoff && lastReply && lastReply.isConnected && !e.is_error) pinReply(lastReply);
  if (!handoff && live) shell()?.attention?.();
  if (!handoff && live) { if (e.is_error){ SFX.play('error'); progEnd('error', 'bad'); } else { SFX.play('done'); progEnd(`done · ${PLANNER.name} answered`); } }
  lastReply = null;
  for (const m of msgs.values()) {
    for (const b of Object.values(m.blocks)) if (b.kind === 'text' && b.el.classList.contains('streaming')) { b.el.classList.remove('streaming'); b.el.innerHTML = md(b.raw); }
    m.root = null;
  }
  keep(() => 0);
};
H_.claude_system = e => { if (e.subtype && e.subtype !== 'status') mini(`${PN()} · <b>${esc(e.subtype)}</b> ${esc(e.text || '')}`); };
H_.claude_stderr = e => mini(`${PN()} · ${esc(e.text)}`);
H_.handoff = e => {
  const it = item('orch', '', e.t, '');
  it.classList.add('handoff');
  it.querySelector('.meta').insertAdjacentHTML('afterbegin', '<span class="dot"></span>Handoff');
  keep(() => it.querySelector('.body').innerHTML = `<div class="big"><span class="a">${PN()}</span> → PLAN.md → <span class="b">Inkling</span> <span class="note">run ${e.run}</span></div>` +
    `<details ${live ? 'open' : ''}><summary class="note">plan</summary><div class="md">${md(e.plan)}</div></details>`);
  showPlan(e.plan);
  const pf = fileNode('PLAN.md');
  send('claude', pf, { label: 'writes PLAN.md', size: 4, color: tint(COL.claude, .4), onArrive: () => { pf.act = 1; pf.heat = 1; pulse(pf, COL.claude); } });
  send('claude', 'local', { label: 'PLAN.md', size: 6, dur: 1.6, color: tint(COL.claude, .6), onArrive: () => { pulse('local', COL.local, true); spark('local', 30); } });
  setNode('local', 'receiving plan', true); pill('pLocal', 'receiving', 'busy');
  if (live) {
    SFX.play('halfway'); prog(50, `halfway · plan ready, handing off to ${LOCALC.name}`);
    step(`Handoff ${e.run}: PLAN.md → ${WHO.local()} (${esc((e.plan || '').split('\n')[0].replace(/^#\s*(PLAN:\s*)?/, ''))})`, COL.local);
  }
};
H_.offload_start = e => {
  newLocalBox(e.run, e.t); setNode('local', 'booting', true); pill('pLocal', 'booting', 'busy');
  if (live) {
    SFX.play('coder'); prog(54, `${LOCALC.name} is starting`);
    step(`${WHO.orch()} runs offload.ps1 → ${WHO.local()}${e.model ? ` (${esc(String(e.model).split('/').pop())})` : ''}`, COL.local);
    send('orch', 'local', { label: 'offload.ps1', size: 4 });
  }
};
H_.offload_phase = e => {
  if (e.phase === 'agent') {
    consoleLine(`── ${e.label} ──`, 'phase'); setNode('local', e.label === 'execute' ? 'coding' : e.label, true); pill('pLocal', e.label, 'busy');
    if (live) { step(`${WHO.local()} ${e.label === 'execute' ? 'starts on the plan: reads Brain.md and PLAN.md' : 'tries again: ' + esc(e.label)}`, COL.local); prog(56, `${LOCALC.name} is coding`); }
  }
  else if (e.phase === 'agent_done') { consoleLine(`── finished: ${e.label} ──`, 'phase'); setNode('local', 'agent done', true); }
  else if (e.phase === 'check') {
    consoleLine(`── check: ${e.label} ──`, 'phase');
    setNode('check', 'running', true); setNode('local', 'awaiting check', true); pill('pCheck', 'running', 'busy');
    send('local', 'check', { label: 'run check' });
    if (live) { SFX.play('check'); prog(80, 'running the acceptance check'); step(`${WHO.check()} runs ${code(e.label)}`, COL.check); }
  }
};
const LOCAL_LINE = /^\|\s*(Read|Edit|Write|Patch|Bash|Grep|Glob|List)\s+(.*)$/;
H_.offload_line = e => {
  consoleLine(e.text, 'k-' + e.kind + (e.kind === 'diff' ? (/^\s*\+/.test(e.text) ? ' add' : ' del') : ''));
  if (live) {
    const t = (e.text || '').trim(), L = WHO.local();
    if (e.kind === 'think') say('local', t.replace(/^> thinks:\s*/, ''), 'think');
    else if (e.kind === 'say') say('local', t.replace(/^> says:\s*/, ''), 'say');
    else if (e.kind === 'fail') { step(`${L}: ${esc(t.replace(/^!\s*/, ''))}`, COL.bad); }
    else {
      const m = LOCAL_LINE.exec(t);
      if (m) {
        const verb = { Read: 'reads', Edit: 'edits', Write: 'writes', Patch: 'patches', Bash: 'runs', Grep: 'searches', Glob: 'looks for', List: 'lists' }[m[1]];
        const rest = m[2].replace(/\s+FAILED:.*/, ''), [target, ...more] = rest.split(/\s{2,}/);
        const html = `${L} ${verb} ${code(target)}${more.length ? ' <span class="dim">' + esc(more.join(' ')) + '</span>' : ''}${/FAILED/.test(m[2]) ? ' <span class="bad">failed</span>' : ''}`;
        step(html, /Edit|Write|Patch/.test(m[1]) ? COL.warn : COL.local);
        say('local', `${verb} ${rest}`, /Edit|Write|Patch/.test(m[1]) ? 'edit' : m[1] === 'Bash' ? 'run' : 'read');
        if (m[1] === 'Bash') SFX.play('tick');
        if (m[1] === 'Read') SFX.play('read');
        progCreep(78, 1.2, `${LOCALC.name} is coding`);
      }
    }
  }
  metrics.local += Math.ceil((e.text || '').length / 4); if (live) setMetrics();
  if (live && e.kind !== 'summary' && e.kind !== 'status') { nodes.local.act = Math.min(1, nodes.local.act + .15); spark('local', e.kind === 'edit' ? 8 : 3, e.kind === 'edit' ? COL.warn : COL.local); }
};
H_.offload_check = e => {
  consoleLine(e.text, e.ok ? 'pass' : 'fail');
  setNode('check', e.ok ? 'PASS' : 'FAIL', false); pill('pCheck', e.ok ? 'PASS' : 'FAIL', e.ok ? 'good' : 'bad');
  nodes.check.color = e.ok ? COL.check : COL.bad;
  floatText('check', e.ok ? 'PASS' : 'FAIL', e.ok ? COL.check : COL.bad);
  if (live) { SFX.play(e.ok ? 'pass' : 'fail'); prog(86, e.ok ? 'check passed' : 'check failed', e.ok ? '' : 'warn'); step(`${WHO.check()}: <b class="${e.ok ? 'ok' : 'bad'}">${e.ok ? 'PASS' : 'FAIL'}</b>`, e.ok ? COL.check : COL.bad); }
  send('check', 'local', { label: e.ok ? 'pass' : 'fail', color: e.ok ? COL.check : COL.bad });
};
/* the app runs the acceptance check itself after a small edit by the planner (HANDOFF: check): no local coder */
let checkBox = null;
H_.check_start = e => {
  checkBox = item('orch', `<span class="dot"></span>${esc(e.title || 'Build check')} <span class="flow">run by the app · no local coder</span>`, e.t, '', 'tail active');
  const con = el('div', 'console');
  const head = el('div', 'l phase'); head.textContent = `── ${e.cmd} ──`; con.appendChild(head);
  checkBox._console = con;
  keep(() => checkBox.querySelector('.body').appendChild(con));
  nodes.check.color = COL.check;
  setNode('check', 'building', true); pill('pCheck', 'running', 'busy');
  send('claude', 'check', { label: 'build check', color: tint(COL.claude, .4) });
  if (live) { SFX.play('check'); prog(70, 'building: running the acceptance check'); step(`${WHO.orch()} runs the check ${code(e.cmd)}`, COL.check); }
};
H_.check_line = e => {
  if (!checkBox) return;
  const con = checkBox._console, stick = con.scrollHeight - con.scrollTop - con.clientHeight < 40;
  const l = el('div', 'l k-info'); l.textContent = e.text;
  keep(() => { con.appendChild(l); while (con.childElementCount > 600) con.firstChild.remove(); });
  if (stick || !live) con.scrollTop = con.scrollHeight;
  if (live) { nodes.check.act = Math.min(1, nodes.check.act + .12); spark('check', 2); }
};
H_.check_done = e => {
  const ok = !!e.ok;
  if (checkBox) {
    checkBox.classList.remove('active');
    const f = el('div', 'foot ' + (ok ? 'ok' : 'bad'), `exit ${e.code} · ${ok ? 'PASS: it builds' : 'FAIL'} · ${e.secs}s`);
    keep(() => checkBox.querySelector('.body').appendChild(f));
    checkBox = null;
  }
  setNode('check', ok ? 'PASS' : 'FAIL', false); pill('pCheck', ok ? 'PASS' : 'FAIL', ok ? 'good' : 'bad');
  nodes.check.color = ok ? COL.check : COL.bad;
  floatText('check', ok ? 'PASS' : 'FAIL', ok ? COL.check : COL.bad);
  send('check', 'claude', { label: ok ? 'pass' : 'fail', color: ok ? COL.check : COL.bad });
  if (live) { SFX.play(ok ? 'pass' : 'fail'); prog(86, ok ? 'check passed' : 'check failed', ok ? '' : 'warn'); step(`${WHO.check()}: <b class="${ok ? 'ok' : 'bad'}">${ok ? 'PASS' : 'FAIL'}</b> in ${e.secs}s`, ok ? COL.check : COL.bad); }
};
/* the final build made the project's output: say which file, when, and open it in one click */
H_.output_ready = e => {
  const kb = n => n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
  const name = (e.rel || e.path).split(/[\\/]/).pop();
  const it = item(e.fresh ? 'check' : 'bad',
    `<span class="dot"></span><span class="lbl">${e.fresh ? 'Ready to open' : 'Output is OLD'} · <b>${esc(name)}</b></span>`, e.t,
    `<div class="outrdy"><code>${esc(e.path)}</code>` +
    `<div class="dim">${e.fresh ? 'built' : 'last written'} ${stamp(e.mtime)} · ${kb(e.size)}` +
    (e.fresh ? ' · from this request\'s final code' : ' · NOT rebuilt by this request: the build wrote somewhere else') + `</div>` +
    `<div class="dim">Already have it open in a browser tab? Reload that tab (Ctrl+F5) to see the new build.</div>` +
    `<button class="cta sm" data-open="${esc(e.path)}">Open ${esc(name)}</button></div>`, 'open pinned full');
  it.querySelector('[data-open]').onclick = async ev => {
    ev.stopPropagation();
    try { await api('/api/open_output', { path: ev.currentTarget.dataset.open }); }
    catch (err) { toast('Could not open it: ' + err.message); }
  };
  if (live) step(`<b class="${e.fresh ? 'ok' : 'bad'}">${esc(name)}</b> ${e.fresh ? 'is built and ready to open' : 'was NOT rebuilt'}`, e.fresh ? COL.check : COL.bad);
};
H_.local_live = onLocalLive;
H_.local_meter = onLocalMeter;
H_.offload_done = e => {
  setMetrics();
  if (localBox) {
    localBox.classList.remove('active');
    const ok = e.code === 0;
    const f = el('div', 'foot ' + (ok ? 'ok' : 'bad'), `exit ${e.code} · ${esc(e.meaning)}`);
    keep(() => localBox.querySelector('.body').appendChild(f));
  }
  setNode('local', e.code === 0 ? 'done' : `exit ${e.code}`, false);
  if (live) { step(`${WHO.local()} → ${WHO.orch()}: summary (exit ${e.code} · ${esc(e.meaning)})`, COL.local); prog(87, `${LOCALC.name} finished`); }
  pill('pLocal', e.code === 0 ? 'done' : `exit ${e.code}`, e.code === 0 ? 'on' : 'bad');
  loadPlan();
};
H_.brain_snapshot = e => {
  brainFiles.clear();
  for (const f of e.files || []) brainFiles.set(f.name, { lines: f.lines, kind: f.kind, hist: [f.lines] });
  renderBrainFiles(null);
  for (const f of e.files || []) fileNode(f.name);
  refreshBrainText();
};
H_.brain_update = e => {
  const b = brainFiles.get(e.file) || { lines: 0, kind: e.kind, hist: [] };
  const gained = e.lines - b.lines;
  b.lines = e.lines; b.hist.push(e.lines); brainFiles.set(e.file, b);
  renderBrainFiles(e.file);
  if (e.added && e.added.length) feed(e.file, e.added, e.t);
  const f = fileNode(e.file);
  const who = f.lastAgent || 'claude';
  if (e.added_count) {
    if (live) { SFX.play('brain'); step(`${code(e.file)} +${e.added_count} line${e.added_count > 1 ? 's' : ''} → ${WHO.brain()} (from ${who === 'local' ? LN() : who === 'ext' ? 'an outside session' : PN()})`, COL.brain); }
    item('brain', `<span class="dot"></span>Brain <span class="flow">from ${who === 'local' ? LN() : who === 'ext' ? 'an outside session' : PN()} · ${esc(e.file)} +${e.added_count}</span>`, e.t,
      `<div class="note">${e.added.slice(-3).map(esc).join('<br>')}</div>`);
    send(f, 'brain', { color: COL.brain, label: `+${e.added_count} knowledge`, size: 5, onArrive: () => { pulse('brain', COL.brain, true); floatText('brain', `+${Math.max(gained, e.added_count)} knowledge`, '#ffb5f0'); } });
    spark('brain', 24, COL.brain);
  }
  refreshBrainText();
};
H_.notice = e => item('sys', '<span class="dot"></span>Notice', e.t, `<span class="note">${esc(e.text)}</span>`, 'full');
H_.error = e => {
  if (live) { SFX.play('error'); step(`Error in ${esc(e.where || '?')}: ${esc((e.text || '').split('\n')[0])} <span class="dim">(whole error in the Stream)</span>`, COL.bad); }
  const it = item('bad', `<span class="dot"></span>Error <span class="flow">${esc(e.where || '')}</span>`, e.t, `<pre class="full">${esc(e.text)}</pre>`);
  it.classList.add('open', 'pinned', 'full');   // an error stays, open and whole, until you dismiss it
  if (e.where === 'claude' || e.where === 'planner') { setNode('claude', 'error', false); pill('pClaude', 'error', 'bad'); }
};
H_.planner = e => {
  applyPlanner(e);
  item('claude', `<span class="dot"></span><span class="lbl">Planner: <b>${PN()}</b> · ${esc(e.kind === 'cloud' ? `${e.preset_label} · ${e.model}` : e.kind === 'opencode' ? `OpenCode Zen · ${e.model}` : 'Claude Code' + (e.model ? ' · ' + e.model : ''))}</span>`, e.t, null, 'small');
  if (live) { pulse('claude', COL.claude, true); spark('claude', 24); setTimeout(() => prime(true), 700); }
};
H_.local = e => {
  applyLocal(e);
  item('local', `<span class="dot"></span><span class="lbl">Local coder: <b>${LN()}</b> · ${esc(e.model_id || '')} · ${esc(e.runner || '')}${e.restarted ? ' · restarting…' : ''}</span>`, e.t, null, 'small');
  if (live) { pulse('local', COL.local, true); spark('local', 24); }
};

/* free credits nearly used up, used up, or another model took over: a card in the stream and a popup that stays */
const CREDIT_WORD = { low: 'Credits nearly used up', out: 'Credits used up', switched: 'Backup took over', back: 'Back on your model' };
H_.credits = e => {
  item(e.level === 'out' ? 'bad' : 'sys', `<span class="dot"></span>${CREDIT_WORD[e.level] || 'Credits'} <span class="flow">${esc(e.role)}</span>`, e.t,
    `<b>${esc(e.title)}</b><br><span class="note">${esc(e.text)}</span>`, 'full');
  if (live) creditsPopup(e);
};
function creditsPopup(e) {
  const box = $('#credits');
  const slot = e.role + (e.level === 'low' ? '-low' : '');   // one per role for what happened, one for the warning
  if (e.level !== 'low') box.querySelector(`[data-slot="${slot}-low"]`)?.remove();   // that model is not in use any more
  box.querySelector(`[data-slot="${slot}"]`)?.remove();
  const p = el('div', `cpop ${e.level}`, `<b class="h">${esc(e.title)}</b><p>${esc(e.text)}</p><p class="err" hidden></p><div class="acts"></div><button class="x" title="Dismiss">×</button>`);
  p.dataset.slot = slot; p.setAttribute('role', 'alertdialog'); p.setAttribute('aria-label', e.title);
  const btn = (label, cls, fn) => { const b = el('button', cls, esc(label)); b.type = 'button'; b.onclick = () => fn(b); p.querySelector('.acts').append(b); };
  const fail = m => { const x = p.querySelector('.err'); x.textContent = m; x.hidden = false; };
  if (e.to && (e.level === 'low' || e.level === 'out')) {
    btn(e.level === 'out' ? `Switch to ${e.to} and continue` : `Switch to ${e.to} now`, 'cta', async b => {
      b.disabled = true;
      try {
        const r = await api('/api/backup', { action: 'switch', role: e.role, resume: e.level === 'out' });
        if (r.queued) { p.querySelector('p').textContent = `${r.to} takes over as soon as the step that is running now ends.`; b.remove(); } else p.remove();
        pollState();
      } catch (err) { fail(err.message); b.disabled = false; }
    });
  }
  if (e.handover) btn('Read the handover file', 'ghost', openHandover);
  btn('Backups', 'ghost', () => { p.remove(); openBackups(); });
  p.querySelector('.x').onclick = () => p.remove();
  box.append(p);
  if (e.level === 'low' || e.level === 'out') SFX.play('error');
}
async function openHandover() {
  try {
    const r = await api('/api/handover');
    if (!r.text) return toast('There is no handover file yet: it is written when a model runs low or another one takes over.');
    $('#readerTitle').textContent = 'Handover · ' + r.path;
    $('#readerBody').innerHTML = md(r.text);
    $('#reader').hidden = false;
  } catch (err) { toast(err.message); }
}

function handle(e) {
  const fn = H_[e.type];
  if (!fn) return;
  cardObs && onCardChanges(cardObs.takeRecords());   // changes from before this event keep their own time
  try { fn(e); } catch (err) { console.error(e.type, err); }
  if (cardObs) onCardChanges(cardObs.takeRecords(), e.t || Date.now() / 1000);
}

/* ================================================================ CONTROLS */
let busy = false;
function setBusy(b) {
  busy = b;
  $('#btnSend').disabled = b; $('#btnStop').hidden = !b;
  const g = $('#brainSetupGo'); if (g) g.disabled = b;
}
const promptEl = $('#prompt');
promptEl.addEventListener('keydown', ev => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); $('#composer').requestSubmit(); } });
promptEl.addEventListener('input', () => {
  promptEl.style.height = 'auto'; promptEl.style.height = Math.min(160, promptEl.scrollHeight) + 'px';
  nodes.you.act = Math.min(1, nodes.you.act + .2); nodes.you.state = promptEl.value ? 'composing…' : 'operator';
});
/* ---- attachments: files and pictures sent with the next message (server: uploads.py) */
const ATT = [];   // {key, name, size, kind, preview, id?, status: 'up' | 'ok' | 'err', err?, promise}
const MAX_ATT = 10, MAX_ATT_BYTES = 25 * 1024 * 1024;
const fmtSize = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
const extOf = n => (n.includes('.') ? n.split('.').pop() : 'file').slice(0, 4);
function renderAtt() {
  const row = $('#attachRow');
  row.hidden = !ATT.length;
  $('#btnAttach').classList.toggle('has', ATT.length > 0);
  row.innerHTML = ATT.map(a => `<div class="achip ${a.status}" data-k="${a.key}" title="${esc(a.err || a.name)}">` +
    `<span class="th" style="${a.preview ? `background-image:url('${a.preview}')` : ''}">${a.preview ? '' : esc(extOf(a.name))}</span>` +
    `<span class="tx"><span class="nm">${esc(a.name)}</span><span class="sz">${a.status === 'up' ? 'uploading…' : a.status === 'err' ? esc(a.err) : fmtSize(a.size)}</span></span>` +
    `<button type="button" class="rm" title="Remove">×</button></div>`).join('');
}
async function uploadFile(file) {
  const r = await fetch('/api/upload', { method: 'POST', body: file, headers: {
    'X-Token-Orchestrator': '1', 'X-Tab': TAB, 'X-Filename': encodeURIComponent(file.name || 'file'),
    'Content-Type': file.type || 'application/octet-stream' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
function addFiles(list) {
  for (const f of list) {
    if (ATT.length >= MAX_ATT) { toast(`Up to ${MAX_ATT} attachments per message.`); break; }
    if (f.size > MAX_ATT_BYTES) { toast(`${f.name}: too big (the limit is 25 MB).`); continue; }
    if (!f.size) { toast(`${f.name || 'file'}: empty file.`); continue; }
    const name = f.name && f.name !== 'image.png' ? f.name : `pasted-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`;
    const a = { key: Math.random().toString(36).slice(2), name, size: f.size, kind: /^image\/(png|jpeg|gif|webp)$/.test(f.type) ? 'image' : 'file',
      preview: /^image\/(png|jpeg|gif|webp)$/.test(f.type) ? URL.createObjectURL(f) : '', status: 'up' };
    const named = name === f.name ? f : new File([f], name, { type: f.type });
    a.promise = uploadFile(named).then(j => { a.id = j.id; a.status = 'ok'; }, err => { a.status = 'err'; a.err = err.message; })
      .finally(renderAtt);
    ATT.push(a);
    nodes.you.act = 1; spark('you', 4);
  }
  renderAtt();
}
function clearAtt() { for (const a of ATT) if (a.preview) URL.revokeObjectURL(a.preview); ATT.length = 0; renderAtt(); }
$('#btnAttach').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = ev => { addFiles([...ev.target.files]); ev.target.value = ''; };
$('#attachRow').addEventListener('click', ev => {
  const rm = ev.target.closest('.rm'); if (!rm) return;
  const i = ATT.findIndex(a => a.key === rm.closest('.achip').dataset.k);
  if (i >= 0) { if (ATT[i].preview) URL.revokeObjectURL(ATT[i].preview); ATT.splice(i, 1); renderAtt(); }
});
promptEl.addEventListener('paste', ev => {
  const fs = [...(ev.clipboardData?.files || [])];
  if (fs.length) { ev.preventDefault(); addFiles(fs); }
});
/* ---- dictation: hold Ctrl+Space (or click the mic) and talk; Groq's free Whisper turns it into text that lands
   in the prompt at the cursor, ready to edit before sending (server: /api/transcribe) */
const DICT = { state: 'idle', ready: null, hold: false, cancel: false, rec: null, stream: null, chunks: [],
  t0: 0, peak: 0, timer: 0, raf: 0, actx: null };
const micBtn = $('#btnMic');
const MIC_MAX_MS = 5 * 60 * 1000, MIC_SILENT = 0.05;   // auto-stop after 5 minutes; below this level = nothing said
const dictInfo = () => api('/api/dictation').then(d => (DICT.ready = d.ready, d)).catch(() => ({ ready: null }));
dictInfo();
function micState(s) {
  DICT.state = s;
  micBtn.classList.toggle('rec', s === 'rec'); micBtn.classList.toggle('busy', s === 'busy');
  micBtn.title = s === 'rec' ? 'Listening… release Ctrl+Space (or click) to finish, Esc to cancel'
    : s === 'busy' ? 'Turning your speech into text…' : 'Dictate: hold Ctrl+Space, or click to start and stop';
  nodes.you.state = s === 'rec' ? 'listening…' : s === 'busy' ? 'transcribing…' : promptEl.value ? 'composing…' : 'operator';
}
async function micStart(hold) {
  if (DICT.state !== 'idle') return;
  if (DICT.ready === false && !(await dictInfo()).ready) {
    return toast('Dictation needs a free Groq API key (console.groq.com/keys, no card needed). '
      + 'Set GROQ_API_KEY and restart, or save the key with Groq as the provider in Settings.');
  }
  Object.assign(DICT, { hold, cancel: false, chunks: [], peak: 0 });
  micState('rec');
  try {
    DICT.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    micState('idle');
    return toast(e.name === 'NotAllowedError'
      ? 'The microphone is blocked. Allow it in Windows Settings > Privacy & security > Microphone (also "Let desktop apps access your microphone").'
      : e.name === 'NotFoundError' ? 'No microphone found.' : `Microphone: ${e.message}`);
  }
  if (DICT.cancel) { micRelease(); return micState('idle'); }   // let go before the mic had opened
  const type = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm'].find(t => MediaRecorder.isTypeSupported(t));
  const rec = DICT.rec = new MediaRecorder(DICT.stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : {});
  rec.ondataavailable = ev => { if (ev.data.size) DICT.chunks.push(ev.data); };
  rec.onstop = () => micSend(rec.mimeType);
  rec.start();
  DICT.t0 = performance.now();
  DICT.timer = setTimeout(() => micStop(), MIC_MAX_MS);
  micMeter();
}
function micMeter() {   // voice level -> the mic's ring and the "you" node
  try {
    DICT.actx = new AudioContext();
    const an = DICT.actx.createAnalyser(); an.fftSize = 512;
    DICT.actx.createMediaStreamSource(DICT.stream).connect(an);
    const buf = new Uint8Array(an.fftSize);
    const tick = () => {
      an.getByteTimeDomainData(buf);
      let p = 0; for (const v of buf) p = Math.max(p, Math.abs(v - 128));
      const lvl = Math.min(1, p / 64);
      DICT.peak = Math.max(DICT.peak, lvl);
      micBtn.style.setProperty('--lvl', lvl.toFixed(2));
      nodes.you.act = Math.max(nodes.you.act, lvl);
      DICT.raf = requestAnimationFrame(tick);
    };
    tick();
  } catch (e) { DICT.peak = 1; }   // no meter: never treat the clip as silence
}
function micRelease() {
  clearTimeout(DICT.timer); cancelAnimationFrame(DICT.raf);
  if (DICT.actx) DICT.actx.close().catch(() => {});
  if (DICT.stream) DICT.stream.getTracks().forEach(t => t.stop());   // the Windows mic indicator goes off
  DICT.actx = DICT.stream = null;
  micBtn.style.removeProperty('--lvl');
}
function micStop(cancel = false) {
  if (DICT.state !== 'rec') return;
  if (cancel || !DICT.rec || performance.now() - DICT.t0 < 350) DICT.cancel = true;   // Esc, or a tap rather than speech
  if (DICT.rec) DICT.rec.stop();   // -> onstop -> micSend
}
async function micSend(type) {
  DICT.rec = null;
  micRelease();
  const blob = new Blob(DICT.chunks, { type: type || 'audio/webm' });
  DICT.chunks = [];
  if (DICT.cancel || !blob.size) return micState('idle');
  // Whisper invents words ("Thank you.") for silence, and each clip counts against Groq's free limit
  if (DICT.peak < MIC_SILENT) { micState('idle'); return toast('Dictation: no speech heard. Check the microphone or speak a little louder.'); }
  micState('busy');
  try {
    const r = await fetch('/api/transcribe', { method: 'POST', body: blob,
      headers: { 'X-Token-Orchestrator': '1', 'X-Tab': TAB, 'Content-Type': blob.type } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { if (r.status === 400 || r.status === 401) DICT.ready = false; throw new Error(j.error || r.statusText); }
    insertDictation(j.text || '');
  } catch (e) {
    toast(`Dictation: ${e.message}`);
  } finally {
    micState('idle');
  }
}
function insertDictation(text) {   // at the cursor (or over the selection), with spaces where they are needed
  text = text.trim();
  if (!text) return;
  const v = promptEl.value, a = promptEl.selectionStart ?? v.length, b = promptEl.selectionEnd ?? v.length;
  const pre = a > 0 && !/\s$/.test(v.slice(0, a)) ? ' ' : '', post = b < v.length && !/^\s/.test(v.slice(b)) ? ' ' : '';
  promptEl.value = v.slice(0, a) + pre + text + post + v.slice(b);
  promptEl.focus();
  promptEl.setSelectionRange(a + pre.length + text.length, a + pre.length + text.length);
  promptEl.dispatchEvent(new Event('input'));
}
micBtn.onclick = () => DICT.state === 'rec' ? micStop() : micStart(false);
document.addEventListener('keydown', ev => {
  if (ev.code === 'Space' && ev.ctrlKey && !ev.altKey && !ev.shiftKey && !ev.metaKey) {
    ev.preventDefault();
    if (!ev.repeat && !document.querySelector('.modal:not([hidden])')) micStart(true);
  } else if (ev.key === 'Escape' && DICT.state === 'rec') micStop(true);
});
document.addEventListener('keyup', ev => {
  if (DICT.hold && DICT.state === 'rec' && (ev.code === 'Space' || ev.key === 'Control')) micStop();
});
window.addEventListener('blur', () => { if (DICT.hold && DICT.state === 'rec') micStop(); });   // keyup lost to another window
{ // drop anywhere on the window
  let depth = 0;
  const hasFiles = ev => [...(ev.dataTransfer?.types || [])].includes('Files');
  addEventListener('dragenter', ev => { if (!hasFiles(ev)) return; ev.preventDefault(); depth++; $('#dropZone').hidden = false; });
  addEventListener('dragover', ev => { if (hasFiles(ev)) ev.preventDefault(); });
  addEventListener('dragleave', ev => { if (!hasFiles(ev)) return; if (--depth <= 0) { depth = 0; $('#dropZone').hidden = true; } });
  addEventListener('drop', ev => {
    if (!hasFiles(ev)) return;
    ev.preventDefault(); depth = 0; $('#dropZone').hidden = true;
    addFiles([...ev.dataTransfer.files]); promptEl.focus();
  });
}
$('#composer').addEventListener('submit', async ev => {
  ev.preventDefault();
  const text = promptEl.value.trim();
  if ((!text && !ATT.length) || busy) return;
  $('#btnSend').disabled = true;
  try {
    await Promise.all(ATT.map(a => a.promise));
    if (ATT.some(a => a.status === 'err')) throw new Error('An attachment failed to upload: remove it (×) or try again.');
    await api('/api/send', { text, files: ATT.map(a => a.id) });
    promptEl.value = ''; promptEl.style.height = 'auto'; nodes.you.state = 'operator'; clearAtt();
  } catch (err) { toast(err.message); }
  finally { $('#btnSend').disabled = busy; }
});
$('#btnStop').onclick = () => api('/api/stop', {}).catch(err => toast(err.message));
$('#btnNew').onclick = async () => {
  if (!confirm(`Start a new thread? ${PLANNER.name} forgets this conversation (the transcript is archived in state/archive).`)) return;
  api('/api/new_thread', {}).catch(err => toast(err.message));
};
function showTab(name, history = false) {
  for (const x of document.querySelectorAll('#panel nav [data-tab]')) x.classList.toggle('on', x.dataset.tab === name && !history);
  $('#btnHistory').classList.toggle('on', history);
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('on', t.id === 'tab-' + name);
  stream.classList.toggle('history', history);
  jump.hidden = true;
  if (history) { follow = true; stream.scrollTop = stream.scrollHeight; }
  if (name === 'brain') refreshBrainText();
  if (name === 'savings') loadSavings();
}
/* ---- Savings tab: what the turns really used, next to an estimate of the same turns done the old way */
let saveScope = 'thread', SAVE = null;
/* [switch, ledger part, name, what it does, when a change of the switch takes effect] */
const NEXT_MSG = 'from the next message', NEXT_CONV = 'from the next new conversation';
const SAVE_ROWS = {
  claude: [
    ['fresh', 'fresh', "Fresh start after an hour's break", 'Claude would have to load the whole old conversation again at full price. A new one with a short recap is cheaper at once.', NEXT_MSG],
    ['mid', null, 'Fresh start in the middle of your work', 'Costs extra first and pays back only in long threads. What it saves is counted in the row above.', NEXT_MSG],
    ['lean', 'lean', 'Claude Code without tools it cannot use', 'Leaves out the descriptions of extra tools, skills and plugins (estimate: about 11k tokens a step).', NEXT_CONV],
    ['plan', 'plan', 'Plan comes in the reply', 'The app saves it as PLAN.md. Claude does not need another step after writing the file, just to hand off.', NEXT_MSG],
    ['state', 'state', 'App updates the current task', 'The app sets and clears "Current task" in STATE.md, so Claude needs one step less after the coder is done.', NEXT_MSG],
    ['brief', 'brief', 'Briefing updates', 'Tells Claude what changed in Brain.md and STATE.md during a conversation. Costs a few tokens.', NEXT_MSG],
  ],
  other: [
    ['fresh', 'fresh', 'Fresh start after a finished task', 'Old, finished work is not sent again with every step once the conversation has grown big.', NEXT_MSG],
    ['brief', 'brief', 'Only the briefing lines that changed', "Keeps the conversation in the provider's cache. Off: the planner gets no updates during a conversation.", NEXT_MSG],
    ['plan', 'plan', 'Plan comes in the reply', 'The app saves it as PLAN.md, so the planner needs one step less. Weaker models can be less reliable with it.', NEXT_MSG],
    ['state', 'state', 'App updates the current task', 'The app sets and clears "Current task" in STATE.md, so the planner needs one step less after the coder is done.', NEXT_MSG],
    ['files', 'files', 'Old attachments left out', 'Cloud API planner only: a text file is sent for the request it came with, not for ever.', NEXT_MSG],
    ['writes', 'writes', 'Old file contents and app messages shortened', 'Cloud API planner only: what was already saved to a file is not sent again.', NEXT_MSG],
  ],
};
const PART_NAMES = { fresh: 'Fresh starts', lean: 'Claude Code without tools it cannot use', plan: 'Plan comes in the reply', state: 'App updates the current task', brief: 'Briefing updates', files: 'Old attachments left out', writes: 'Old file contents shortened' };
const usd = n => '$' + Math.abs(n).toFixed(Math.abs(n) < 10 ? 3 : 2);
const less = (old, now) => old > 0 ? Math.round((1 - now / old) * 100) : 0;
const lessText = p => p > 0 ? `${p}% less` : p < 0 ? `${-p}% more` : 'about the same';
function saveBars(title, hint, old, now, fmt) {
  const max = Math.max(old, now, 1e-9);
  const row = (k, name, v) => `<div class="sv-row ${k}" title="${name}: ${fmt(v)}"><span>${name}</span><div class="sv-track"><i style="width:${(v / max * 100).toFixed(1)}%"></i></div><b>${fmt(v)}</b></div>`;
  return `<div class="sv-block"><div class="sv-h" title="${esc(hint)}"><b>${title}</b><em>${lessText(less(old, now))}</em></div>${row('old', 'Old way ≈', old)}${row('now', 'Now', now)}</div>`;
}
/* every setting of the planner in use, with its switch and what it saved */
function saveRows(d, s, unit) {
  const val = p => { const v = s.turns ? (s.parts[p] || {})[unit] || 0 : 0; return Math.abs(v) < (unit === 'usd' ? .0005 : 1) ? ['zero', '0'] : [v > 0 ? 'plus' : 'minus', (v > 0 ? 'saved ' : 'cost ') + (unit === 'usd' ? usd(v) : fmtN(Math.abs(v)))]; };
  if (!d.settings) return `<div class="tasks-note">Restart the app to get the switches here.</div>`;
  const rows = SAVE_ROWS[d.group], shown = new Set(rows.map(r => r[1]));
  return rows.map(([id, part, name, why, when]) => {
    const [c, t] = part ? val(part) : ['zero', ''], on = !!d.settings[id];
    return `<div class="sv-part ${c}${on ? '' : ' off'}"><div><b>${name}</b><span>${t}</span><label class="sw"><input type="checkbox" data-saver="${id}" aria-label="${esc(name)}" ${on ? 'checked' : ''}><i></i></label></div><small>${why} <em>Changes count ${when}.</em></small></div>`;
  }).join('') + Object.keys(PART_NAMES).filter(p => !shown.has(p) && val(p)[0] !== 'zero').map(p =>   // from turns with another planner
    `<div class="sv-part ${val(p)[0]}"><div><b>${PART_NAMES[p]}</b><span>${val(p)[1]}</span></div><small>With another planner.</small></div>`).join('');
}
async function loadSavings() {
  try { SAVE = await api('/api/savings'); } catch (err) { $('#saveBody').innerHTML = `<div class="empty">${esc(err.message)}</div>`; return; }
  renderSavings();
}
function renderSavings() {
  const d = SAVE, s = d[saveScope], unit = s.priced ? 'usd' : 'tokens', box = $('#saveBody');
  const scope = `<div class="sv-scope">${[['thread', 'This thread'], ['all', 'All time']].map(([k, n]) => `<button type="button" data-scope="${k}" class="${k === saveScope ? 'on' : ''}" aria-pressed="${k === saveScope}">${n}</button>`).join('')}</div>`;
  const on = d.settings || {}, near = d.progress != null && !d.own_limits ? `${Math.min(100, Math.floor(d.progress * 100))}% of the way to a fresh start in the middle of your work. ` : '';
  const next = `<div class="tasks-note">${d.context ? `The conversation holds ${fmtN(d.context)} tokens now. ` : ''}${d.group === 'other' && on.fresh ? `After a finished task it starts fresh once it passes ${fmtN(d.limits.other)} tokens. ` : ''}${on.mid ? near : ''}${on.lean && d.open && !d.lean ? 'It still runs with all of Claude Code\'s tools; the next new conversation will not.' : ''}</div>`;
  const rows = `<div class="sect">Settings for ${d.group === 'claude' ? 'Claude Code' : 'this planner'}, and what each one did</div>` + saveRows(d, s, unit);
  if (!s.turns) { box.innerHTML = scope + next + `<div class="empty">Nothing measured yet${saveScope === 'thread' ? ' in this thread' : ''}. It fills in after the planner's next turn.</div>` + rows; return; }
  const diff = s.old[unit] - s.now[unit], pct = less(s.old[unit], s.now[unit]);
  const amount = unit === 'usd' ? usd(diff) : fmtN(Math.abs(diff)) + ' tokens';
  box.innerHTML = scope +
    `<div class="sv-hero"><b>${diff >= 0 ? '' : '+'}${Math.abs(pct)}%</b><span>${diff >= 0 ? 'less' : 'more'} ${unit === 'usd' ? 'cost' : 'sent'} than the old way: about ${amount} ${diff >= 0 ? 'saved' : 'extra so far'}, over ${s.turns} planner turn${s.turns > 1 ? 's' : ''} and ${s.resets} fresh start${s.resets === 1 ? '' : 's'}</span></div>` + next +
    (s.priced ? saveBars('Cost at API prices', 'Claude turns, and cloud models with a price in Settings. A Claude subscription is not charged this; it is the fairest measure of how much was used.', s.old.usd, s.now.usd, usd) : '') +
    saveBars('Tokens sent', 'Everything the planner was sent, the cheap cached part included', s.old.tokens, s.now.tokens, fmtN) +
    saveBars('Of those, read at full price', 'Tokens the provider did not have in its cache', s.old.full, s.now.full, fmtN) +
    rows +
    (saveScope === 'thread' && d.requests.length ? `<div class="sect">By request</div><table class="sv-req"><thead><tr><th>Request</th><th>Old ≈</th><th>Now</th></tr></thead><tbody>` + d.requests.map(q => {
      const u = q.priced ? 'usd' : 'tokens', f = u === 'usd' ? usd : fmtN;
      return `<tr title="${esc(q.ask)}"><td>${esc(q.ask) || '…'}${q.resets ? '<small>fresh start</small>' : ''}</td><td>${f(q.old[u])}</td><td>${f(q.now[u])}</td></tr>`; }).join('') + '</tbody></table>' : '') +
    `<div class="tasks-note sv-foot"><b>Now</b> is what the provider reported${s.estimated ? ' (some turns estimated: that model does not report usage)' : ''}. <b>Old way</b> is an estimate of the same turns with one never-ending conversation, counted as if it was summarised at 160k tokens. It cannot see everything: after a fresh start the planner may read a file again that it already knew, and that makes the estimate a little too kind.</div>`;
}
$('#saveBody').addEventListener('click', ev => { const b = ev.target.closest('[data-scope]'); if (b) { saveScope = b.dataset.scope; renderSavings(); } });
$('#saveBody').addEventListener('change', async ev => {
  const name = ev.target.dataset.saver; if (!name || !SAVE) return;
  const on = ev.target.checked;
  SAVE.settings = { ...SAVE.settings, [name]: on }; renderSavings();       // at once; the server's answer follows
  const again = $(`#saveBody [data-saver="${name}"]`); if (again) again.focus();
  try { SAVE.settings = (await api('/api/savings', { name, on, group: SAVE.group })).settings; } catch (err) { toast(err.message); await loadSavings(); return; }
  renderSavings();
});
for (const b of document.querySelectorAll('#panel nav [data-tab]')) {
  // clicking the open Brain / PLAN.md drawer again closes it back to the notifications
  b.onclick = () => showTab(b.classList.contains('on') && b.dataset.tab !== 'stream' ? 'stream' : b.dataset.tab);
}
$('#btnHistory').onclick = () => showTab('stream', !inHistory());
function toast(msg) { item('bad', '<span class="dot"></span>Error', null, `<pre class="full">${esc(msg)}</pre>`, 'open pinned full'); }
async function loadPlan() { try { const { text } = await api('/api/plan'); if (text) showPlan(text); } catch { } }

/* ---- boot overlay: shows every system coming online when the app opens */
let bootDismissed = false, bootFast = null;
const BOOT_IC = { pending: '○', working: '◌', ok: '✓', warn: '!', fail: '✗' };
function renderBoot(b) {
  if (!b) return;
  const box = $('#boot');
  $('#bootItems').innerHTML = b.items.map(i =>
    `<div class="brow ${i.status}"><span class="ic">${BOOT_IC[i.status] || '○'}</span><span class="lb">${esc(i.label)}</span>` +
    `<span class="dt">${esc(i.detail || (i.status === 'pending' ? 'waiting…' : ''))}</span></div>`).join('');
  const by = Object.fromEntries(b.items.map(i => [i.id, i]));
  if (!b.done) {
    if (by.planner && !nodes.claude.busy) nodes.claude.state = by.planner.status === 'ok' ? 'planner · ready' : 'booting…';
    if (by.atomic && !nodes.local.busy) nodes.local.state = by.atomic.status === 'ok' ? 'local coder · online' : (by.atomic.detail || 'booting…').slice(0, 34);
  }
  $('#bootSub').textContent = b.done ? (b.ok ? 'all systems online' : 'some systems need attention') : 'starting every system the orchestrator needs…';
  $('#bootAct').hidden = !b.done || b.ok;
  if (b.done && b.ok) {
    if (!box.hidden && !box.classList.contains('fade')) {
      for (const id of ['claude', 'local', 'orch', 'brain', 'check', 'you']) { pulse(id, nodes[id].color, true); spark(id, 14); }
      setTimeout(() => box.classList.add('fade'), 900);
      setTimeout(() => { box.hidden = true; }, 1600);
    }
  } else if (!bootDismissed) { box.hidden = false; box.classList.remove('fade'); }
  if (!b.done && !bootFast) bootFast = setInterval(pollState, 1000);
  if (b.done && bootFast) { clearInterval(bootFast); bootFast = null; }
}
$('#bootRetry').onclick = () => { bootDismissed = false; api('/api/boot', {}).then(pollState).catch(err => toast(err.message)); };
$('#bootHide').onclick = () => { bootDismissed = true; $('#boot').hidden = true; };
$('#bootSettings').onclick = () => openSettings();

async function pollState() {
  try {
    const s = await api('/api/state');
    applyPlanner(s.planner);
    renderBoot(s.boot);
    if (!project) project = s.project || '';
    applyLocal(s.local);
    const bootLocal = (s.boot?.items || []).find(i => i.id === 'atomic');
    const starting = bootLocal && bootLocal.status === 'working';
    if (!nodes.local.busy) pill('pLocal', s.atomic ? 'online' : starting ? 'starting' : 'offline', s.atomic ? 'on' : starting ? 'busy' : 'bad');
    if (!nodes.local.busy && nodes.local.state !== 'outside run') nodes.local.state = s.atomic ? 'local coder · online' : starting ? 'loading model…'
      : LOCALC.mode === 'atomic' ? 'offline (open Atomic Chat)' : LOCALC.mode === 'llama' ? 'offline (Retry in boot or Settings)' : 'offline (start your server)';
    if (PLANNER.kind === 'claude' && !s.claude_exe) pill('pClaude', 'claude.exe missing', 'bad');
    if (s.busy !== busy) setBusy(s.busy);
  } catch { pill('pOrch', 'server down', 'bad'); }
}

/* ================================================================ BOOT */
function connect() {
  const es = new EventSource('/api/events?tab=' + TAB);
  es.onmessage = m => { try { handle(JSON.parse(m.data)); } catch (err) { console.error(err); } };
  es.addEventListener('caught_up', () => {
    live = true; setMetrics(); stream.scrollTop = stream.scrollHeight;
    loadOutside(); checkBrain(); setTimeout(() => prime(false), 1200);
    for (const it of stream.children)   // a run still going on after a reload: show its live cards
      if (it.classList.contains('pending') || it.classList.contains('active') || it.querySelector('.streaming')) it.classList.remove('gone');
    for (const lc of document.querySelectorAll('.console')) lc.scrollTop = lc.scrollHeight;
  });
  es.onerror = () => { pill('pOrch', 'reconnecting', 'bad'); };
  es.onopen = () => { if (!busy) pill('pOrch', 'idle'); };
}
/* ================================================================ BRAIN SETUP */
/* A project without its brain files (Brain.md, STATE.md, and CLAUDE.md as an extra) gets asked once whether
   the active planner should look at the project and write them. "Not now" is remembered per project;
   the Brain drawer keeps a button for later. */
let brainStat = null, askCard = null;
const askKey = () => 'to.brainAsk.' + normP(project);
async function checkBrain() {
  try { brainStat = await api('/api/brain_status'); } catch { return; }
  if (askCard && !askCard.isConnected) askCard = null;   // a new thread cleared the stream
  const need = brainStat.missing.length > 0;
  const box = $('#brainSetup');
  box.hidden = !need;
  if (need) {
    box.innerHTML = `<b>No brain yet.</b> This project has no ${brainStat.missing.map(f => `<code>${esc(f)}</code>`).join(' / ')}. ` +
      `They are the short memory the planner and Inkling read first.<div class="acts"><button class="ghost sm go" id="brainSetupGo">Create with ${esc(PN())}</button></div>`;
    $('#brainSetupGo').onclick = () => askBrain(true);
    $('#brainSetupGo').disabled = busy;
  }
  if (!need) { if (askCard) { askCard.classList.remove('pending'); dismiss(askCard, 300); askCard = null; } return; }
  if (!askCard && !busy && localStorage.getItem(askKey()) !== 'no') askBrain(false);
}
function askBrain(fromButton) {
  if (!brainStat || !brainStat.missing.length) return;
  if (askCard && askCard.parentElement) { askCard.classList.add('open'); askCard._until = performance.now() + NOTE_MS; if (fromButton) showTab('stream'); return; }
  const files = [...brainStat.missing.map(f => [f, true]), ...brainStat.optional.map(f => [f, false])];
  const it = item('brain', `<span class="dot"></span>Brain <span class="flow">missing files</span>`, null,
    `<div class="q">This project has no ${brainStat.missing.map(f => `<code>${esc(f)}</code>`).join(' or ')} yet, so the planner and Inkling start every task without memory. ` +
    `Ask <b class="pn">${esc(PN())}</b> to look at the project and write them?</div>` +
    `<div class="fl">${files.map(([f, req]) => `<label><input type="checkbox" value="${esc(f)}" checked>${esc(f)}${req ? '' : ' <em>(optional)</em>'}</label>`).join('')}</div>` +
    `<div class="acts"><button class="ghost sm go" data-a="go">Create with ${esc(PN())}</button><button class="ghost sm" data-a="no">Not now</button></div>`,
    'ask pending open');
  askCard = it;
  pulse('brain', COL.brain, true);
  if (fromButton) showTab('stream');
  it.querySelector('.acts').addEventListener('click', async ev => {
    const a = ev.target.closest('button')?.dataset.a; if (!a) return;
    if (a === 'no') {
      localStorage.setItem(askKey(), 'no');
      it.classList.remove('pending', 'open'); it._dismissed = true; dismiss(it, 300); askCard = null; return;
    }
    const pick = [...it.querySelectorAll('.fl input:checked')].map(i => i.value);
    if (!pick.length) return toast('Pick at least one file.');
    for (const b of it.querySelectorAll('.acts button')) b.disabled = true;
    try {
      await api('/api/brain_init', { files: pick });
      it.querySelector('.acts').outerHTML = `<div class="foot ok">asked ${esc(PN())} to write ${esc(pick.join(', '))}</div>`;
      it.classList.remove('pending', 'open'); it._until = performance.now() + 4000; askCard = null;
    } catch (err) { toast(err.message); for (const b of it.querySelectorAll('.acts button')) b.disabled = false; }
  });
}
H_.brain_init = e => {
  if (!live) return;
  nodes.you.act = 1; spark('you', 8);
  send('you', 'orch', { label: 'set up brain', onArrive: () => send('orch', 'claude', { label: 'Brain.md', size: 4 }) });
};

/* ================================================================ OUTSIDE WORK */
/* Claude Code sessions and offload runs that were not started from this app (server: outside.py).
   Their events are live-only; /api/outside gives the current picture after a (re)connect. */
const OUT = { sessions: new Map(), offloads: new Map(), enabled: true, open: new Set(), cards: new Map() };
const normP = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const shortPath = p => { const parts = String(p || '').split(/[\\/]/).filter(Boolean); return parts.slice(-2).join('/') || p || ''; };
const ENTRY = { 'claude-desktop': 'Claude desktop', cli: 'CLI', 'sdk-cli': 'SDK', 'claude-vscode': 'VS Code', 'sdk-ts': 'SDK', 'sdk-py': 'SDK' };
function ago(t) { const s = Math.max(0, Date.now() / 1000 - t); return s < 60 ? Math.round(s) + 's' : s < 3600 ? Math.round(s / 60) + 'm' : Math.round(s / 3600) + 'h'; }
function satFor(sess) {
  let n = sats.get(sess.id);
  if (!n) { n = { sid: sess.id, r: 8, color: COL.ext, act: .8, spin: 0, x: null, y: null }; sats.set(sess.id, n); }
  Object.assign(n, { name: sess.name, label: sess.name.length > 20 ? sess.name.slice(0, 19) + '…' : sess.name, state: sess.state,
    tool: sess.tool, project: sess.project, entry: ENTRY[sess.entry] || sess.entry || 'Claude Code', last_t: sess.last_t,
    sub: sess.state === 'working' ? (sess.tool ? sess.tool.split(' ')[0].replace(/^mcp__\w+?__/, '').slice(0, 22) : 'working') : 'idle' });
  return n;
}
function upsertSession(e, quiet) {
  const old = OUT.sessions.get(e.id);
  const sess = { ...(old || { recent: [] }), ...e };
  if (e.recent) sess.recent = e.recent.slice();
  delete sess.type; delete sess.seq; delete sess.t;
  OUT.sessions.set(e.id, sess);
  satFor(sess); layoutSats();
  if (!quiet && live && old && old.state === 'working' && sess.state === 'idle') {   // a turn finished
    const last = [...sess.recent].reverse().find(a => a.kind === 'text' && !a.sub);
    item('ext', `<span class="dot"></span>${esc(sess.name)} <span class="tag">outside</span><span class="flow">finished</span>`, null,
      last ? md(last.text) : null);
    pulse(sats.get(e.id), COL.ext, true);
  }
  renderTasks();
}
function seedOutside(snap) {
  OUT.sessions.clear(); sats.clear(); OUT.offloads.clear();
  OUT.enabled = snap.enabled !== false; $('#outsideOn').checked = OUT.enabled;
  for (const s of snap.sessions || []) upsertSession(s, true);
  for (const o of snap.offloads || []) OUT.offloads.set(normP(o.project), { ...o, lines: o.lines || [] });
  syncLocalForOutside(); layoutSats(); renderTasks();
}
async function loadOutside() { try { seedOutside(await api('/api/outside')); } catch { } }
H_.ext_reset = () => loadOutside();
H_.ext_session = e => upsertSession(e, !!e.new);
H_.ext_gone = e => { OUT.sessions.delete(e.sid); sats.delete(e.sid); OUT.open.delete('s:' + e.sid); layoutSats(); renderTasks(); };
H_.ext_activity = e => {
  const sess = OUT.sessions.get(e.sid);
  if (!sess) return;
  const a = { kind: e.kind, name: e.name, text: e.text, err: e.err, sub: e.sub, at: e.at, path: e.path, op: e.op };
  sess.recent.push(a); if (sess.recent.length > 60) sess.recent.shift();
  const n = sats.get(e.sid);
  if (n && !n.hidden) {
    n.act = Math.min(1, n.act + (e.kind === 'tool' ? .6 : .35));
    spark(n, e.kind === 'tool' ? 5 : 2, COL.ext);
    if (e.kind === 'user' && !e.sub) pulse(n, COL.ext, true);
    // a file of the project shown here: light it up like the app's own agents do
    if (e.kind === 'tool' && e.path && normP(e.project) === normP(project)) {
      const r = relPath(e.path);
      if (r && !/^[a-z]:\//i.test(r) && !r.startsWith('/')) {
        const f = fileNode(r);
        f.by.outside = (f.by.outside || 0) + 1;
        if (e.op === 'write') f.writes++; else if (e.op === 'read') f.reads++; else f.searches++;
        f.lastAgent = 'ext'; f.lastNode = n; f.lastOp = `outside ${e.op} via ${e.name}`; touchTree(f, e.op);
        send(n, f, { color: COL.ext, label: (e.op === 'write' ? '✎ ' : e.op === 'read' ? '◉ ' : '⌕ ') + f.label, size: e.op === 'write' ? 4 : 3,
          onArrive: () => { f.act = 1; f.heat = 1; if (e.op === 'write') pulse(f, COL.ext); } });
      }
    }
  }
  if (e.kind === 'user' && !e.sub && live)
    item('ext', `<span class="dot"></span>${esc(sess.name)} <span class="tag">outside</span><span class="flow">${esc(shortPath(sess.project))}</span>`, null, esc(e.text));
  renderTasks();
};
function offloadCard(o) {
  const key = normP(o.project);
  let c = OUT.cards.get(key);
  if (!c) {
    const it = item('local', `<span class="dot"></span>Inkling <span class="tag">outside</span><span class="flow">offload run in ${esc(o.name)}</span>`, null,
      `<div class="note">started by ${esc(o.via || 'something outside the app')}</div>`, 'tail active');
    const con = el('div', 'console'); it.querySelector('.body').appendChild(con); it._console = con;
    c = { it, con }; OUT.cards.set(key, c);
  }
  return c;
}
function syncLocalForOutside() {
  const running = [...OUT.offloads.values()].filter(o => o.state === 'running');
  for (const n of sats.values()) n.offloading = running.some(o => o.sid === n.sid);
  if (busy && nodes.local.busy && !running.length) return;
  if (running.length) { setNode('local', 'outside run', true); pill('pLocal', 'outside run', 'busy'); }
  else if (nodes.local.state === 'outside run') { setNode('local', 'local coder · online', false); pill('pLocal', 'online', 'on'); }
}
H_.ext_offload = e => {
  const key = normP(e.project), had = OUT.offloads.get(key);
  OUT.offloads.set(key, { ...(had || { lines: [] }), ...e });
  if (live) {
    const c = offloadCard(e);
    if (e.state === 'running' && !had) { send(sats.get(e.sid) || 'you', 'local', { label: 'PLAN.md', color: COL.ext, size: 5 }); pulse('local', COL.local, true); }
    if (e.state === 'done') {
      c.it.classList.remove('active');
      c.it.querySelector('.body').appendChild(el('div', 'foot ' + (/FAIL/.test(e.phase || '') ? 'bad' : 'ok'), `finished · ${esc(e.phase || '')}`));
      OUT.cards.delete(key);
    }
  }
  syncLocalForOutside(); renderTasks();
};
const OUT_TOOL = /^\W{0,4}\s*(Read|Edit|Write|Patch)\b[\s:]+(\S+)/;
H_.ext_offload_line = e => {
  const o = OUT.offloads.get(normP(e.project));
  if (o) { o.lines.push(e.text); if (o.lines.length > 80) o.lines.shift(); o.phase = e.phase; }
  if (live) {
    const c = offloadCard(o || e), l = el('div', 'l ' + (e.text.startsWith('#') ? 'phase' : 'k-agent'));
    l.textContent = e.text; c.con.appendChild(l); c.con.scrollTop = c.con.scrollHeight;
    nodes.local.act = Math.min(1, nodes.local.act + .15); spark('local', 3);
    const m = OUT_TOOL.exec(e.text);
    if (m && normP(e.project) === normP(project)) {
      const f = fileNode(m[2].replace(/^\.\//, ''));
      f.lastAgent = 'local'; f.lastNode = null; if (m[1] !== 'Read') f.writes++; else f.reads++;
      send('local', f, { color: COL.local, label: (m[1] === 'Read' ? '◉ ' : '✎ ') + f.label, size: 3, onArrive: () => { f.act = 1; f.heat = 1; } });
    }
  }
  renderTasks();
};
H_.ext_offload_gone = e => { OUT.offloads.delete(normP(e.project)); syncLocalForOutside(); renderTasks(); };

let tasksTimer = 0;
function renderTasks(now) {
  if (!now) { if (!tasksTimer) tasksTimer = setTimeout(() => { tasksTimer = 0; renderTasks(true); }, 350); return; }
  const box = $('#tasksList');
  const sess = [...OUT.sessions.values()].sort((a, b) => (b.state === 'working') - (a.state === 'working') || b.last_t - a.last_t);
  const offs = [...OUT.offloads.values()];
  const working = sess.filter(s => s.state === 'working').length + offs.filter(o => o.state === 'running').length;
  $('#taskCount').textContent = working; $('#taskCount').classList.toggle('hot', working > 0);
  if (!OUT.enabled) { box.innerHTML = '<div class="empty">Watching is off. Turn on “watch” to see work started outside this app.</div>'; return; }
  if (!sess.length && !offs.length) { box.innerHTML = '<div class="empty">Nothing running outside right now.</div>'; return; }
  const ICON = { user: 'you', text: 'says', tool: 'tool', result: 'done' };
  const feedRow = a => `<div class="fa${a.err ? ' err' : ''}${a.sub ? ' sub' : ''}"><span class="k">${a.sub ? 'sub · ' : ''}${ICON[a.kind] || a.kind}</span>` +
    (a.kind === 'tool' ? `<b>${esc(a.name)}</b> ${esc(a.text)}` : a.kind === 'result' ? `${esc(a.name || '')} ${a.err ? 'failed' : 'ok'} · ${esc(a.text)}` : esc(a.text)) + '</div>';
  box.innerHTML = offs.map(o => {
    const id = 'o:' + normP(o.project);
    return `<div class="task kind-offload ${o.state === 'running' ? 'working' : ''} ${OUT.open.has(id) ? 'open' : ''}" data-id="${esc(id)}">` +
      `<div class="th"><span class="dot"></span><span class="nm">offload.ps1 · ${esc(o.name)}</span><span class="st">${o.state === 'running' ? 'running ' + ago(o.started) : 'done'}</span></div>` +
      `<div class="ts">${esc(shortPath(o.project))} · started by ${esc(o.via || '?')}</div>` +
      `<div class="now">› ${esc(o.phase || 'starting')}</div>` +
      `<div class="feed"><div class="console">${(o.lines || []).slice(-60).map(l => `<div class="l">${esc(l)}</div>`).join('')}</div></div></div>`;
  }).join('') + sess.map(s => {
    const id = 's:' + s.id;
    return `<div class="task ${s.state} ${OUT.open.has(id) ? 'open' : ''}" data-id="${esc(id)}">` +
      `<div class="th"><span class="dot"></span><span class="nm">${esc(s.name)}</span><span class="st">${s.state === 'working' ? 'working' : 'idle · ' + ago(s.last_t)}</span></div>` +
      `<div class="ts">${esc(shortPath(s.project))} · ${esc(ENTRY[s.entry] || s.entry || 'Claude Code')}${s.model ? ' · ' + esc(s.model) : ''}</div>` +
      (s.state === 'working' && s.tool ? `<div class="now">› ${esc(s.tool)}</div>` : '') +
      `<div class="feed">${[...(s.recent || [])].reverse().slice(0, 40).map(feedRow).join('')}</div></div>`;
  }).join('');
}
$('#tasksList').addEventListener('click', ev => {
  const th = ev.target.closest('.th'); if (!th) return;
  const t = th.parentElement, id = t.dataset.id;
  if (OUT.open.has(id)) OUT.open.delete(id); else OUT.open.add(id);
  t.classList.toggle('open');
});
$('#outsideOn').onchange = ev => api('/api/outside', { enabled: ev.target.checked }).catch(err => toast(err.message));
setInterval(() => { if (OUT.sessions.size || OUT.offloads.size) { renderTasks(); for (const s of OUT.sessions.values()) satFor(s); } }, 5000);

/* ================================================================ PLANETS: the planner and the coder each are a planet in the solar view
   (Earth is You). Settings picks the planet; the agent's colour everywhere in the app follows from it. */
const PLANET_LIST = [
  { id: 'mercury', name: 'Mercury', color: '#b9b3aa', about: 'small, grey, cratered' },
  { id: 'venus',   name: 'Venus',   color: '#ebc887', about: 'veiled in yellow cloud' },
  { id: 'mars',    name: 'Mars',    color: '#e2703f', about: 'the red planet' },
  { id: 'jupiter', name: 'Jupiter', color: '#e0a878', about: 'the banded giant' },
  { id: 'saturn',  name: 'Saturn',  color: '#e8cf8c', about: 'the ringed one' },
  { id: 'uranus',  name: 'Uranus',  color: '#8fe3e8', about: 'a pale cyan ice giant' },
  { id: 'neptune', name: 'Neptune', color: '#5b86ff', about: 'a deep blue ice giant' },
];
const planetOf = id => PLANET_LIST.find(p => p.id === id) || null;
const PICK = { set: 'saturn', loc: 'uranus' };
/* a row of planets to choose from; the one the other agent is already is greyed out */
function planetPicker(which) {
  const box = F(which === 'set' ? 'setPlanet' : 'locPlanet');
  const taken = which === 'set' ? (LOCALC.planet || 'uranus') : (PLANNER.planet || 'saturn');
  box.innerHTML = PLANET_LIST.map(p => `<button type="button" role="radio" class="pl pl-${p.id}${p.id === PICK[which] ? ' on' : ''}" data-p="${p.id}" style="--pc:${p.color}"
    aria-checked="${p.id === PICK[which]}" ${p.id === taken ? `disabled title="${p.name} is already the ${which === 'set' ? 'coder' : 'planner'}"` : `title="${p.name}: ${p.about}"`}><i></i><b>${p.name}</b></button>`).join('');
  for (const b of box.querySelectorAll('button')) b.onclick = () => { PICK[which] = b.dataset.p; planetPicker(which); which === 'set' ? swatch() : locSwatch(); };
}

/* ================================================================ PLANNER SETTINGS */
function applyPlanner(p) {
  if (!p) return;
  const was = PLANNER.planet;
  PLANNER = { ...PLANNER, ...p };
  if ((was || 'saturn') !== (PLANNER.planet || 'saturn')) restartSolar();   // another planet: the solar view builds it afresh
  COL.claude = AGENT_COL.claude = nodes.claude.color = CORE.claude.color = PLANNER.color;
  nodes.claude.label = PLANNER.name.toUpperCase();
  const sub = PLANNER.kind === 'cloud' ? 'cloud planner' : PLANNER.kind === 'opencode' ? 'OpenCode planner' : 'planner';
  if (!nodes.claude.busy && /planner|booting/.test(nodes.claude.state)) nodes.claude.state = nodes.claude.state.includes('ready') ? sub + ' · ready' : sub;
  CORE.claude.sub = sub;
  document.documentElement.style.setProperty('--claude', PLANNER.color);
  for (const e of document.querySelectorAll('.pn')) e.textContent = PLANNER.name;
  $('#prompt').placeholder = `Ask for a feature…  ${PLANNER.name} plans it, ${LOCALC.name} builds it`;
  $('#pClaude').title = `${PLANNER.name} · ${PLANNER.kind === 'cloud' ? `${PLANNER.preset_label} · ${PLANNER.model}` : PLANNER.kind === 'opencode' ? `OpenCode Zen · ${PLANNER.model} (free)` : 'Claude Code CLI'}  (click to change)`;
  $('#mCostBox').title = PLANNER.kind === 'opencode' ? 'OpenCode Zen\'s free models cost nothing.' : PLANNER.kind === 'cloud'
    ? (PLANNER.price_in || PLANNER.price_out ? 'Estimated from the $ per 1M token prices in Settings.' : 'Set $ per 1M tokens in Settings to see an estimate.')
    : 'What these Claude turns would cost on the API. A Claude subscription is not charged this; it uses your plan limits.';
}
let PRESETS = {}, SET_INFO = null, setKind = 'claude', forgetKey = false;
const F = id => $('#' + id);
/* The Settings tabs share one session: what is typed stays in its form while you move between tabs, and closing
   Settings (Done, Esc, a click outside) saves every changed tab once. It is not saved on each keystroke because
   saving stops a running request, and a new planner model starts a new thread. */
const SET_TABS = ['settings', 'localSet', 'backSet', 'viewSet'];
const CLEAN = { planner: null, build: null, local: null };   // each form as it was loaded; null = not loaded
let setSaving = false;
const plannerDirty = () => CLEAN.planner !== null && JSON.stringify(formBody()) !== CLEAN.planner;
const buildDirty = () => CLEAN.build !== null && F('setBuild').value.trim() !== CLEAN.build;
const localDirty = () => CLEAN.local !== null && JSON.stringify(locBody()) !== CLEAN.local;
function showSetTab(id) { for (const t of SET_TABS) F(t).hidden = t !== id; for (const c of Object.values(COMBO)) c.hide(); }
function discardSettings() {
  if (setSaving) return;
  CLEAN.planner = CLEAN.build = CLEAN.local = null; CAT.gen++;
  F('setKey').value = F('locKey').value = '';
  showSetTab('');
}
function plannerSwitches(b, i) {
  return b.kind !== i.kind || (b.kind === 'opencode' ? b.model !== i.model : b.kind === 'cloud'
    ? (b.preset !== i.preset || b.model !== i.model || (b.base_url || PRESETS[b.preset]?.base_url || '').replace(/\/$/, '') !== i.base_url)
    : (b.claude_model || '') !== (i.claude_model || ''));
}
async function closeSettings() {
  if (setSaving) return;
  const plan = plannerDirty(), build = buildDirty(), loc = localDirty();
  if (!plan && !build && !loc) return discardSettings();
  const ask = [];
  if (plan && plannerSwitches(formBody(), SET_INFO) && stream.childElementCount > 2)
    ask.push(`Switching the planner starts a new thread (${SET_INFO.name} cannot hand its conversation to ${F('setName').value.trim() || 'the new planner'}).`);
  if ((plan || loc) && busy) ask.push('A request is running. Saving your settings stops it first.');
  if (ask.length && !confirm(ask.join('\n') + '\n\nSave and continue? Cancel keeps Settings open.')) return;
  setSaving = true;
  for (const t of SET_TABS) F(t).inert = true;
  result('saving…'); locRes('saving…');
  const savePlanner = async () => {
    const r = await api('/api/planner', formBody());
    CLEAN.planner = JSON.stringify(formBody()); applyPlanner(r.planner);
  };
  const saveLocal = async () => {
    const r = await api('/api/local', locBody());
    CLEAN.local = JSON.stringify(locBody()); applyLocal(r.local);
  };
  let planErr = '', locErr = '';
  const run = async f => { try { await f(); return ''; } catch (err) { return err.message; } };
  if (build) planErr = await run(async () => {
    await api('/api/project_build', { project: SET_INFO.project, cmd: F('setBuild').value.trim() });
    CLEAN.build = F('setBuild').value.trim();
  });
  if (plan && !planErr) planErr = await run(savePlanner);
  if (loc) locErr = await run(saveLocal);
  // the planner may only have clashed with the coder that was just replaced
  if (plan && planErr && loc && !locErr && !buildDirty()) planErr = await run(savePlanner);
  setSaving = false;
  for (const t of SET_TABS) F(t).inert = false;
  pollState();
  result(planErr ? '✗ ' + planErr : '', planErr ? false : undefined);
  locRes(locErr ? '✗ ' + locErr : '', locErr ? false : undefined);
  if (!planErr && !locErr) return discardSettings();
  CAT.gen++;   // a model test still running must not write over the error
  showSetTab(planErr ? 'settings' : 'localSet');   // what could not be saved stays on screen to be fixed
}
async function openSettings() {
  if (plannerDirty() || buildDirty()) return showSetTab('settings');   // unsaved edits: keep them
  try { SET_INFO = await api('/api/planner'); } catch (err) { return toast(err.message); }
  PRESETS = SET_INFO.presets || {};
  F('setPreset').innerHTML = Object.entries(PRESETS).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('');
  CAT.gen++;
  fillSettings(SET_INFO);
  CLEAN.planner = JSON.stringify(formBody()); CLEAN.build = F('setBuild').value.trim();
  showSetTab('settings');
  F('setName').focus();
}
function setKindUI(k) {
  setKind = k; F('settings').dataset.kind = k;
  for (const b of document.querySelectorAll('#setKind button')) b.classList.toggle('on', b.dataset.kind === k);
  F('setModel').placeholder = k === 'cloud' ? 'model id, e.g. ' + (PRESETS[F('setPreset').value]?.model || '')
    : k === 'opencode' ? 'pick one of OpenCode Zen\'s free models' : 'empty = Claude Code default';
  if (k === 'opencode') {   // Zen's free models, no key: the list is fixed
    CAT.list = (SET_INFO?.opencode_models || []).map(m => ({ ...m, free: 'yes', tools: true }));
    CAT.loaded = true; renderCatalog();
    if (SET_INFO && !SET_INFO.opencode_ok) result('opencode is not installed: run  npm i -g opencode-ai  first.', false);
  }
}
function fillSettings(i) {
  forgetKey = false;
  setKindUI(i.kind);
  F('setPreset').value = i.preset in PRESETS ? i.preset : Object.keys(PRESETS)[0];   // only free providers are listed
  F('setName').value = i.name; F('setColor').value = i.color;
  PICK.set = planetOf(i.planet) ? i.planet : 'saturn'; planetPicker('set');
  F('setBase').value = i.kind === 'cloud' ? i.base_url : (PRESETS[F('setPreset').value]?.base_url || '');
  F('setModel').value = i.kind === 'cloud' || i.kind === 'opencode' ? i.model : (i.claude_model || '');
  F('setEnv').value = i.key_env || ''; F('setPin').value = i.price_in || ''; F('setPout').value = i.price_out || '';
  F('setKey').value = '';
  F('setBuild').value = i.build_after || '';
  F('setBuildProj').textContent = i.project ? `· ${i.project.split(/[\\/]/).pop()}` : '· pick a project first';
  F('setBuild').disabled = !i.project;
  keyHint(i.key_set && F('setPreset').value === i.preset, i.key_source);
  result('');
  if (i.kind === 'opencode') setKindUI('opencode'); else seedCatalog();
  swatch();
}
function keyHint(set, source) {
  F('setKey').placeholder = set ? `key found (${source}); type a new one to replace it` : 'paste your API key';
  F('setKeyHint').textContent = 'Kept only on this computer (state/secrets.json) and never shown again. ' +
    'Or leave it empty and set the environment variable below.';
  F('setForget').hidden = !(set && source === 'saved in Settings');
}
function applyPreset(k) {
  const p = PRESETS[k] || {};
  F('setName').value = p.name || 'Cloud AI'; F('setColor').value = p.color || '#f5c84c';
  F('setBase').value = p.base_url || ''; F('setModel').value = p.model || ''; F('setEnv').value = p.key_env || '';
  F('setModels').innerHTML = ''; CAT.list = []; CAT.note = ''; CAT.gen++; F('setFreeNote').textContent = '';
  seedCatalog();
  const same = SET_INFO && SET_INFO.kind === 'cloud' && SET_INFO.preset === k;
  keyHint(same ? SET_INFO.key_set : false, same ? SET_INFO.key_source : '');
  setKindUI(setKind); swatch();
}
function swatch() {
  const pl = planetOf(PICK.set); if (pl) F('setColor').value = pl.color;   // the colour follows the planet
  F('setSwatch').style.setProperty('--sw', F('setColor').value);
  F('setSwatch').querySelector('b').textContent = `${F('setName').value || '…'}${pl ? ' · ' + pl.name : ''}`;
}
function result(text, ok) { const r = F('setRes'); r.textContent = text; r.className = 'mres' + (ok === true ? ' ok' : ok === false ? ' bad' : ''); }
function formBody() {
  const b = { kind: setKind, name: F('setName').value.trim(), color: F('setColor').value, planet: PICK.set };
  if (setKind === 'cloud') Object.assign(b, {
    preset: F('setPreset').value, base_url: F('setBase').value.trim(), model: F('setModel').value.trim(),
    key_env: F('setEnv').value.trim(), api_key: F('setKey').value.trim(), price_in: F('setPin').value, price_out: F('setPout').value,
    clear_key: forgetKey && !F('setKey').value.trim(),
  });
  else if (setKind === 'opencode') b.model = F('setModel').value.trim();
  else b.claude_model = F('setModel').value.trim();
  return b;
}
for (const b of document.querySelectorAll('#setKind button')) b.onclick = () => {
  if (b.dataset.kind === setKind) return;
  setKindUI(b.dataset.kind);
  if (b.dataset.kind === SET_INFO.kind) return fillSettings(SET_INFO);   // back to what is saved
  if (b.dataset.kind === 'cloud') applyPreset(F('setPreset').value);
  else if (b.dataset.kind === 'opencode') {
    const ms = SET_INFO.opencode_models || [], pick = ms.find(m => m.role === 'planner') || ms[0];
    F('setName').value = 'OpenCode'; F('setColor').value = '#c084fc'; F('setModel').value = pick?.id || ''; swatch();
  } else { F('setName').value = 'Claude'; F('setColor').value = '#ff8a4c'; F('setModel').value = SET_INFO.claude_model || ''; swatch(); }
};
F('setPreset').onchange = () => applyPreset(F('setPreset').value);
F('setName').oninput = F('setColor').oninput = swatch;
F('setForget').onclick = () => { forgetKey = true; F('setKey').value = ''; F('setKey').placeholder = 'saved key will be forgotten when Settings closes'; F('setForget').hidden = true; };
F('setCancel').onclick = discardSettings;
F('settings').addEventListener('mousedown', ev => { if (ev.target === F('settings')) closeSettings(); });
document.addEventListener('keydown', ev => {
  if (ev.key !== 'Escape') return;
  if (!F('reader').hidden) F('reader').hidden = true;   // it can lie on top of Settings
  else if (SET_TABS.some(t => !F(t).hidden)) closeSettings();
});
/* model list: free models that take this app's requests (tools + streaming), each tested once with a tiny call */
const CAT = { list: [], gen: 0, note: '' };
F('setFreeOnly').checked = true; F('setFreeOnly').closest('label').hidden = true;   // the list is always the curated free models
// the provider's curated free models, before Load list asks the provider which of them it still serves
function seedCatalog() {
  CAT.list = (PRESETS[F('setPreset').value]?.free_models || []).map(m => ({ ...m, free: 'yes', tools: true, test: true }));
  CAT.loaded = false;
  renderCatalog();
}
const catOk = m => (m.free === 'yes' || m.free === 'plan') && m.tools !== false && !(m.check && m.check.ok === false);
function catBadge(m) {
  const price = (m.role ? m.role + ' · ' : '') + (m.free === 'yes' ? 'free' : m.free === 'plan' ? 'free plan' : m.free === 'no' ? 'paid' : 'price unknown');
  if (m.tools === false) return `${price} · no tool calls`;
  if (m.check?.ok) return `${price} · works ✓`;
  if (m.check && m.check.ok === false) return `${price} · ✗ ${m.check.error}`;
  if (m.busy) return `${price} · not tested (${/per.?day|daily|quota/i.test(m.busy) ? 'daily free limit used up' : 'rate limited'})`;
  if (m.testing) return `${price} · testing…`;
  return m.test ? `${price} · waiting to test` : price;
}
function renderCatalog() {
  const only = false;   // every curated model is shown, a failed test marked on it
  const shown = CAT.list;
  F('setModels').innerHTML = shown.map(m => `<option value="${esc(m.id)}">${esc(catBadge(m) + (m.note ? ' · ' + m.note : ''))}</option>`).join('');
  const left = CAT.list.filter(m => m.test && !m.check && !m.busy).length;
  const good = CAT.list.filter(m => catOk(m) && m.check?.ok).length;
  const hidden = CAT.list.length - shown.length;
  F('setFreeNote').textContent = CAT.note;
  result(!CAT.list.length ? '' : (CAT.daily ? `Not all tested: the provider's daily free limit is used up (${CAT.daily}). ` : '') + (only
    ? `${shown.length} free model${shown.length === 1 ? '' : 's'} listed (${good} tested and working${left ? `, testing ${left} more…` : ''}). `
      + `${hidden} hidden: paid, no tool calls, or failed the test.`
    : `${CAT.list.length} free model${CAT.list.length === 1 ? '' : 's'}${good ? ` · ${good} tested and working` : ''}${CAT.loaded ? (left ? ` · testing ${left} more…` : '') : ' · press Load list to check them with your key'}.`), !CAT.daily);
  COMBO.set.refresh();
}
async function testCatalog(gen) {
  const queue = CAT.list.filter(m => m.test && !m.check);
  const worker = async () => {
    while (queue.length && gen === CAT.gen) {
      const m = queue.shift(); m.testing = true; renderCatalog();
      try {
        const r = await api('/api/planner/probe', { ...formBody(), model: m.id });
        if (r.busy) {
          m.busy = r.error || 'rate limited';
          if (/per.?day|daily|quota/i.test(r.error || '')) {   // a daily cap: testing the rest only wastes time
            CAT.daily = r.error;
            for (const q of queue.splice(0)) q.busy = r.error;
          }
        } else m.check = r;
      } catch (err) { m.check = { ok: false, error: err.message }; }
      m.testing = false;
      if (gen === CAT.gen) renderCatalog();
    }
  };
  await Promise.all([worker(), worker()]);   // two at a time: kind to free rate limits
}
F('setFreeOnly').onchange = () => { localStorage.setItem('freeOnly', F('setFreeOnly').checked ? '1' : '0'); renderCatalog(); };
F('setLoad').onclick = async () => {
  result('asking the provider for its models…');
  const gen = ++CAT.gen;
  try {
    const r = await api('/api/planner/models', formBody());
    if (gen !== CAT.gen) return;
    CAT.list = r.catalog || (r.models || []).map(id => ({ id, free: '?', tools: null, test: false }));
    CAT.daily = ''; CAT.loaded = true;
    CAT.note = r.free_note || '';
    renderCatalog();
    if (CAT.list.length) { F('setModel').focus(); COMBO.set.show(true); }
    testCatalog(gen);
  } catch (err) { result(err.message, false); }
};
F('setTest').onclick = async () => {
  result(setKind !== 'claude' ? `sending a test message to ${F('setModel').value}…` : 'checking the Claude CLI sign-in…');
  F('setTest').disabled = true;
  try {
    const r = await api('/api/planner/test', formBody());
    result(setKind !== 'claude' ? `✓ ${F('setName').value} answered "${r.reply}" in ${(r.ms / 1000).toFixed(1)}s` : `✓ ${r.reply}`, true);
  } catch (err) { result('✗ ' + err.message, false); }
  F('setTest').disabled = false;
};
F('setForm').addEventListener('submit', ev => { ev.preventDefault(); closeSettings(); });
$('#btnSettings').onclick = openSettings;
$('#pClaude').onclick = openSettings;

/* ================================================================ LOCAL CODER SETTINGS */
function applyLocal(l) {
  if (!l) return;
  const was = LOCALC.planet;
  LOCALC = { ...LOCALC, ...l };
  if ((was || 'uranus') !== (LOCALC.planet || 'uranus')) restartSolar();
  COL.local = AGENT_COL.local = nodes.local.color = CORE.local.color = LOCALC.color || '#2ff3e0';
  nodes.local.label = (LOCALC.name || 'Local').toUpperCase();
  document.documentElement.style.setProperty('--local', COL.local);
  for (const e of document.querySelectorAll('.ln')) e.textContent = LOCALC.name;
  $('#pLocal').title = `${LOCALC.name} · ${LOCALC.model_id || ''} · ${LOCALC.runner || ''}  (click to change)`;
  $('#prompt').placeholder = `Ask for a feature…  ${PLANNER.name} plans it, ${LOCALC.name} builds it`;
}
let LOC_INFO = null, locMode = 'llama';
function locModeUI(m) {
  locMode = m; F('localSet').dataset.mode = m;
  for (const b of document.querySelectorAll('#locMode button')) b.classList.toggle('on', b.dataset.mode === m);
  if (m === 'atomic' && !F('locApi').value) F('locApi').value = 'http://127.0.0.1:1337/v1';
  if (m === 'server' && (!F('locApi').value || /:1337\/v1$/.test(F('locApi').value) || !/127\.0\.0\.1|localhost/.test(F('locApi').value)))
    F('locApi').value = 'http://127.0.0.1:11434/v1';
  if (m === 'cloud' && (!F('locApi').value || /127\.0\.0\.1|localhost/.test(F('locApi').value)))
    locPreset(F('locPreset').value && F('locPreset').value !== 'custom' ? F('locPreset').value : 'nvidia', true);
  if (m === 'cloud') locNotPlanner();
  if (m === 'cloud') locFreeList(F('locPreset').value);   // the curated free models
  else F('locModels').innerHTML = '';
}
// cloud coder: picking a provider fills its URL (and its default model when the field holds a local one)
function locPreset(id, fillModel) {
  const ps = LOC_INFO?.presets || {}, p = ps[id] || {};
  F('locPreset').value = id;
  if (id !== 'custom') F('locApi').value = p.base_url || '';
  // a model this provider does not offer for free is replaced by its default free one
  const known = Object.values(ps).some(x => x.model === F('locModel').value) || (ps[id] && !(p.free_models || []).some(m => m.id === F('locModel').value));
  if (fillModel || known || !F('locModel').value || /inkling|gguf|atomicchat/i.test(F('locModel').value)) F('locModel').value = id === 'custom' ? '' : (p.model || '');
  const saved = LOC_INFO && LOC_INFO.preset === id && LOC_INFO.key_set;
  const shared = (LOC_INFO?.planner_keys || []).includes(id);
  F('locKey').value = '';
  F('locKey').placeholder = saved || shared ? '•••••••• saved (leave empty to keep)' : (p.key_env ? `paste the key (or set ${p.key_env})` : 'paste the key');
  F('locKeyHint').textContent = id === 'custom' ? 'Kept for the coder only.' : 'One key per provider, shared with the planner.';
  F('locKey').disabled = !!p.no_key;   // OpenCode Zen's free models need no key
  if (p.no_key) { F('locKey').placeholder = 'no key needed'; F('locKeyHint').textContent = 'Runs through OpenCode itself: no account or key.'; }
  locFreeList(id);
}
// the provider's curated free models (coder-grade first), never the planner's own model
function locFreeList(id, ids) {
  const pl = LOC_INFO?.planner, base = (LOC_INFO?.presets?.[id]?.base_url || '').toLowerCase();
  const free = LOC_INFO?.presets?.[id]?.free_models || [];
  const list = [...free.filter(m => m.role === 'coder'), ...free.filter(m => m.role !== 'coder')]
    .filter(m => !ids || ids.includes(m.id))
    .filter(m => !((pl?.kind === 'cloud' || pl?.kind === 'opencode') && (pl.base_url || '').toLowerCase() === base && (pl.model || '').toLowerCase() === m.id.toLowerCase()));
  F('locModels').innerHTML = list.map(m => `<option value="${esc(m.id)}">${esc(`${m.role} · ${m.note}`)}</option>`).join('');
}
function locRes(text, ok) { const r = F('locRes'); r.textContent = text; r.className = 'mres' + (ok === true ? ' ok' : ok === false ? ' bad' : ''); }
function locSwatch() {
  const pl = planetOf(PICK.loc); if (pl) F('locColor').value = pl.color;   // the colour follows the planet
  F('locSwatch').style.setProperty('--sw', F('locColor').value);
  F('locSwatch').querySelector('b').textContent = `${F('locName').value || '…'}${pl ? ' · ' + pl.name : ''}`;
}
// the planner as it stands in its tab, saved or not: the coder must differ from that one
function locPlannerNote() {
  if (plannerDirty()) {
    const b = formBody(), preset = b.kind === 'opencode' ? 'zen' : b.preset || '';
    LOC_INFO.planner = { ...LOC_INFO.planner, kind: b.kind, preset, model: b.model || '', base_url: (b.base_url || LOC_INFO.presets?.[preset]?.base_url || '').replace(/\/+$/, '') };
  }
  const p = LOC_INFO.planner, pp = p?.kind === 'cloud' || p?.kind === 'opencode' ? p.preset : '';
  F('locPlanner').textContent = pp ? `The planner is ${LOC_INFO.presets?.[pp]?.label || pp} · ${p.model}. The coder must be a different cloud AI (another model, or another provider).` : '';
  return pp;
}
async function openLocal() {
  if (localDirty()) {   // unsaved edits: keep them
    const was = JSON.stringify(LOC_INFO.planner);
    locPlannerNote();
    if (locMode === 'cloud' && JSON.stringify(LOC_INFO.planner) !== was) locFreeList(F('locPreset').value);
    return showSetTab('localSet');
  }
  try { LOC_INFO = await api('/api/local'); } catch (err) { return toast(err.message); }
  const i = LOC_INFO, pp = locPlannerNote();
  F('locName').value = i.name || 'Inkling'; F('locColor').value = i.color || '#2ff3e0';
  PICK.loc = planetOf(i.planet) ? i.planet : 'uranus'; planetPicker('loc');
  F('locGguf').value = i.gguf || ''; F('locExe').value = i.llama_server || '';
  F('locPort').value = i.port || 1337; F('locCtx').value = i.context || '';
  F('locArgs').value = (i.args || []).join(' ') === (i.default_args || []).join(' ') ? '' : (i.args || []).join(' ');
  F('locArgs').placeholder = (i.default_args || []).join(' ');
  F('locApi').value = i.api || ''; F('locModel').value = i.model || '';
  F('locPreset').innerHTML = Object.entries(i.presets || {}).map(([k, p]) => `<option value="${esc(k)}">${esc(p.label || k)}</option>`).join('');
  // a coder that is not cloud yet starts on a provider that already has a key (NVIDIA first)
  // ...and never the planner's provider when another one has a key: the coder is a separate cloud AI
  const keyed = (i.planner_keys || []).filter(k => k !== pp);
  const free = Object.keys(i.presets || {}), kfree = keyed.filter(k => free.includes(k));
  F('locPreset').value = i.mode === 'cloud' && free.includes(i.preset) ? i.preset : (kfree.includes('nvidia') ? 'nvidia' : kfree[0] || (pp === 'nvidia' ? 'openrouter' : 'nvidia'));
  if (i.mode === 'cloud') { const m = F('locModel').value; locPreset(F('locPreset').value); F('locModel').value = m; F('locApi').value = i.api || F('locApi').value; }
  F('locGgufs').innerHTML = (i.detected_models || []).map(m => `<option value="${esc(m.path)}">${esc(m.id)}</option>`).join('');
  F('locExes').innerHTML = (i.detected_servers || []).map(p => `<option value="${esc(p)}">`).join('');
  locModeUI(i.mode || 'llama'); locSwatch(); locRes('');
  CLEAN.local = JSON.stringify(locBody());
  showSetTab('localSet');
}
function locBody() {
  return { mode: locMode, name: F('locName').value.trim(), color: F('locColor').value, planet: PICK.loc, gguf: F('locGguf').value.trim(),
    llama_server: F('locExe').value.trim(), port: F('locPort').value, context: F('locCtx').value, args: F('locArgs').value,
    api: F('locApi').value.trim(), model: F('locModel').value.trim(), preset: F('locPreset').value, api_key: F('locKey').value.trim() };
}
// same provider as the planner: the preset's default model may be the planner's own, so empty the field
function locNotPlanner() {
  const pl = LOC_INFO?.planner;
  if (pl?.kind !== 'cloud' && pl?.kind !== 'opencode') return;
  const same = (F('locApi').value || '').replace(/\/+$/, '').toLowerCase() === (pl.base_url || '').toLowerCase();
  if (same && F('locModel').value.trim().toLowerCase() === (pl.model || '').toLowerCase()) {
    F('locModel').value = '';
    locRes(`That model is the planner. Press Load list and pick another one.`);
  }
}
F('locPreset').onchange = () => { locPreset(F('locPreset').value); locNotPlanner(); };
for (const b of document.querySelectorAll('#locMode button')) b.onclick = () => locModeUI(b.dataset.mode);
F('locName').oninput = F('locColor').oninput = locSwatch;
F('locGguf').addEventListener('change', () => {   // picking a detected model fills in its name
  const m = (LOC_INFO?.detected_models || []).find(x => x.path === F('locGguf').value);
  if (m) F('locModel').value = m.id;
});
F('locCancel').onclick = discardSettings;
F('localSet').addEventListener('mousedown', ev => { if (ev.target === F('localSet')) closeSettings(); });
F('locLoad').onclick = F('locTest').onclick = async ev => {
  const testing = ev.currentTarget === F('locTest');
  locRes(testing ? `asking ${F('locModel').value || 'the model'} for a one-word reply…` : 'asking the server for its models…');
  try {
    const r = await api('/api/local/test', { ...locBody(), probe: testing });
    if (locMode === 'cloud') locFreeList(F('locPreset').value, r.models || []);
    else F('locModels').innerHTML = (r.models || []).map(m => `<option value="${esc(m)}">`).join('');
    if (!testing && (r.models || []).length) { F('locModel').focus(); COMBO.loc.show(true); }
    const cloudList = locMode === 'cloud' ? ' free model(s) from the curated list' : ' model(s)';
    locRes(testing ? `✓ answered "${r.reply}" in ${(r.ms / 1000).toFixed(1)}s` + (locMode === 'cloud' ? ' with tools: it can edit files' : ` · models: ${(r.models || []).join(', ')}`)
      : `${(r.models || []).length}${cloudList}` + (locMode === 'cloud' ? '' : `: ${(r.models || []).join(', ')}`), true);
  } catch (err) { locRes('✗ ' + err.message, false); }
};
F('locForm').addEventListener('submit', ev => { ev.preventDefault(); closeSettings(); });
/* ---- backups tab: every change is saved right away */
let BACK = null;
function renderBackups() {
  F('backAuto').checked = BACK.auto;
  F('backQuota').innerHTML = BACK.quotas.map(q => `<div class="bquota ${q.used >= 1 ? 'out' : q.used >= .8 ? 'low' : ''}">${esc(q.name)}: ${Math.round(q.used * 100)}% of the ${esc(q.label)} used · resets ${esc(q.resets)}<div class="bar"><i style="width:${Math.min(100, q.used * 100)}%"></i></div></div>`).join('')
    + '<div class="bquota hint">Only Claude and OpenRouter say how much is left. The others are noticed when they refuse.</div>';
  F('backLists').innerHTML = ['planner', 'coder'].map(role => {
    const r = BACK.roles[role];
    const sub = r.local ? 'The coder runs on your own server: it is never swapped for a cloud model by itself.'
      : `Now: ${r.current}` + (r.home ? ` · standing in for ${r.home}, back ${r.home_back}` : '') + (r.next ? ` · next: ${r.next}` : ' · no backup is ready');
    return `<div class="blist"><b>${role === 'planner' ? 'Planner' : 'Coder'}</b><span class="hint">${esc(sub)}</span>` + (r.local ? '' : r.list.map((c, i) =>
      `<div class="bitem${c.on ? '' : ' off'}" title="${esc(c.note)}"><input type="checkbox" aria-label="Use ${esc(c.label)}" data-role="${role}" data-id="${esc(c.id)}" ${c.on ? 'checked' : ''}>
        <span class="nm">${esc(c.label)}</span><span class="st ${c.current ? 'cur' : c.why ? '' : 'ok'}">${esc(c.current ? 'in use' : c.why || 'ready')}</span>
        <button type="button" data-up="${i}" data-role="${role}" title="Use earlier" aria-label="Move ${esc(c.label)} up" ${i ? '' : 'disabled'}>↑</button></div>`).join('')) + '</div>';
  }).join('');
}
async function saveBackups(b) {
  try { BACK = await api('/api/backup', b); F('backRes').textContent = ''; F('backRes').className = 'mres'; }
  catch (err) { F('backRes').textContent = '✗ ' + err.message; F('backRes').className = 'mres bad'; }
  renderBackups();
}
async function openBackups() {
  try { BACK = await api('/api/backup'); } catch (err) { return toast(err.message); }
  F('backRes').textContent = ''; renderBackups(); showSetTab('backSet');
}
F('backAuto').onchange = ev => saveBackups({ auto: ev.target.checked });
F('backLists').addEventListener('change', ev => {
  const { role, id } = ev.target.dataset; if (!id) return;
  saveBackups({ role, off: BACK.roles[role].list.filter(c => c.id === id ? !ev.target.checked : !c.on).map(c => c.id) });
});
F('backLists').addEventListener('click', ev => {
  const b = ev.target.closest('[data-up]'); if (!b) return;
  const ids = BACK.roles[b.dataset.role].list.map(c => c.id), i = +b.dataset.up;
  [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]];
  saveBackups({ role: b.dataset.role, order: ids });
});
F('backClear').onclick = () => saveBackups({ action: 'clear' });
F('backView').onclick = openHandover;
F('backDone').onclick = closeSettings;
F('backSet').addEventListener('mousedown', ev => { if (ev.target === F('backSet')) closeSettings(); });

for (const b of document.querySelectorAll('.mtabs [data-go]')) b.onclick = () => {
  ({ planner: openSettings, local: openLocal, backup: openBackups, view: openView })[b.dataset.go]();
};
$('#pLocal').onclick = openLocal;

/* mood of the classic graph: hall (warm dark) or plaster (light); the header button flips it */
const THEMES = ['hall', 'plaster'];
function setTheme(t) {
  document.documentElement.dataset.theme = THEMES.includes(t) ? t : 'hall';
  try { localStorage.setItem('to-theme', document.documentElement.dataset.theme); } catch { }
  readTheme(); viewUI();
}
$('#btnTheme').onclick = () => setTheme(document.documentElement.dataset.theme === 'plaster' ? 'hall' : 'plaster');
/* view (Settings > Appearance): the classic graph or the 3D solar system (static/solar.js), which brings its
   own black-and-white look for the whole app */
function setView(v) {
  document.documentElement.dataset.view = v === 'solar' ? 'solar' : 'graph';
  try { localStorage.setItem('to-view', document.documentElement.dataset.view); } catch { }
  syncStyle(); viewUI();
}
function viewUI() {
  const d = document.documentElement.dataset, solar = d.view === 'solar';
  for (const b of F('viewMode').children) b.classList.toggle('on', b.dataset.view === (solar ? 'solar' : 'graph'));
  for (const b of F('viewMood').children) { b.classList.toggle('on', b.dataset.theme === (d.theme || 'hall')); b.disabled = solar; }
  F('viewMood').classList.toggle('off', solar);
  F('viewMoodHint').textContent = solar ? 'the solar system has its own black-and-white look' : 'also the sun button in the header';
}
function openView() {
  viewUI(); flagUI(); showSetTab('viewSet');
}
/* the flag the astronauts plant: the picker lives in flags.js; the solar view repaints on its 'to-flag' event */
let FLAGS = null;
async function flagUI() {
  FLAGS ||= import('./flags.js').then(m => m.createPicker({
    seen: F('flagSeen'), button: F('flagBtn'), name: F('flagName'), panel: F('flagPanel'), find: F('flagFind'),
    regions: F('flagRegion'), letters: F('flagLetter'), grid: F('flagGrid'), count: F('flagCount'), note: F('flagNote'), file: F('flagFile') }));
  const picker = await FLAGS; picker.open(false); picker.refresh();
}
for (const b of F('viewMode').children) b.onclick = () => setView(b.dataset.view);
for (const b of F('viewMood').children) b.onclick = () => setTheme(b.dataset.theme);
F('viewDone').onclick = closeSettings;
F('viewSet').addEventListener('mousedown', ev => { if (ev.target === F('viewSet')) closeSettings(); });
/* ---- model pickers: a scrollable drop-down list in place of the browser's <datalist> popup
   (Electron's datalist popup is short and cannot be scrolled). The <datalist> stays the source of the options. */
function combo(input, listEl, emptyText) {
  input.removeAttribute('list');
  input.setAttribute('autocomplete', 'off');
  const box = el('div', 'combo'); box.hidden = true; box.setAttribute('role', 'listbox');
  document.body.appendChild(box);
  let items = [], sel = -1;
  const opts = () => [...listEl.options].map(o => ({ v: o.value, t: (o.textContent || '').trim() }));
  function place() {
    const r = input.getBoundingClientRect(), below = innerHeight - r.bottom - 14, above = r.top - 14;
    const up = below < 160 && above > below, max = Math.max(120, Math.min(320, up ? above : below));
    Object.assign(box.style, { left: r.left + 'px', width: Math.max(220, r.width) + 'px', maxHeight: max + 'px',
      top: up ? '' : (r.bottom + 4) + 'px', bottom: up ? (innerHeight - r.top + 4) + 'px' : '' });
  }
  function render(all) {
    const src = opts(), q = input.value.trim().toLowerCase();
    const exact = src.some(o => o.v.toLowerCase() === q);
    items = all || !q || exact ? src : src.filter(o => (o.v + ' ' + o.t).toLowerCase().includes(q));
    sel = exact ? items.findIndex(o => o.v.toLowerCase() === q) : -1;
    const head = !src.length ? '' : items.length === src.length ? `${src.length} model${src.length === 1 ? '' : 's'} · scroll or type to filter`
      : `${items.length} of ${src.length} match “${esc(input.value.trim())}”`;
    box.innerHTML = (head ? `<div class="chead">${head}</div>` : '') + (items.length
      ? items.map((o, i) => `<div class="copt${i === sel ? ' on' : ''}" role="option" data-i="${i}"><span>${esc(o.v)}</span>${o.t && o.t !== o.v ? `<small>${esc(o.t)}</small>` : ''}</div>`).join('')
      : `<div class="cnone">${esc(src.length ? 'No model matches. Clear the box to see them all.' : (typeof emptyText === 'function' ? emptyText() : emptyText))}</div>`);
    if (sel >= 0) box.children[sel + (head ? 1 : 0)]?.scrollIntoView({ block: 'nearest' });
  }
  let showAll = false;   // opened as the whole list (focus, Load list) rather than filtered by typing
  function show(all) { showAll = !!all; render(all); place(); box.hidden = false; }
  function hide() { box.hidden = true; }
  function refresh() { if (!box.hidden) { const top = box.scrollTop; render(showAll); box.scrollTop = top; } }
  function pick(i) {
    const o = items[i]; if (!o) return;
    input.value = o.v; hide();
    input.dispatchEvent(new Event('input', { bubbles: true })); hide();
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function move(d) {
    if (!items.length) return;
    sel = (sel + d + items.length) % items.length;
    box.querySelectorAll('.copt').forEach((n, i) => n.classList.toggle('on', i === sel));
    box.querySelectorAll('.copt')[sel]?.scrollIntoView({ block: 'nearest' });
  }
  input.addEventListener('focus', () => show(true));
  input.addEventListener('mousedown', () => { if (box.hidden) setTimeout(() => show(true)); });
  input.addEventListener('input', () => { if (document.activeElement === input) show(false); });
  input.addEventListener('blur', () => setTimeout(hide, 120));
  input.addEventListener('keydown', ev => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); if (box.hidden) show(true); else move(ev.key === 'ArrowDown' ? 1 : -1); }
    else if (ev.key === 'PageDown' || ev.key === 'PageUp') { if (!box.hidden) { ev.preventDefault(); move(ev.key === 'PageDown' ? 8 : -8); } }
    else if (ev.key === 'Enter' && !box.hidden && sel >= 0) { ev.preventDefault(); pick(sel); }
    else if (ev.key === 'Escape' && !box.hidden) { ev.stopPropagation(); hide(); }
    else if (ev.key === 'Tab') hide();
  });
  box.addEventListener('mousedown', ev => {   // keep focus in the input; pick on press
    ev.preventDefault();
    const o = ev.target.closest('.copt'); if (o) pick(+o.dataset.i);
  });
  addEventListener('resize', () => { if (!box.hidden) place(); });
  document.addEventListener('scroll', () => { if (!box.hidden) place(); }, true);
  return { show, hide, refresh };
}
const COMBO = {
  set: combo(F('setModel'), F('setModels'), () => !CAT.list.length ? 'No list yet: press Load list to ask the provider for its models.'
    : `No free model of this provider is listed. ${CAT.note}`),
  loc: combo(F('locModel'), F('locModels'), 'No list yet: press Load list to ask the server for its models.'),
  gguf: combo(F('locGguf'), F('locGgufs'), 'No .gguf model files found. Type the full path of one.'),
};

// appearance and sound are shared by all project tabs: follow a change made in another one
addEventListener('storage', ev => {
  if (ev.key === 'to-theme' && ev.newValue) setTheme(ev.newValue);
  if (ev.key === 'to-view' && ev.newValue) setView(ev.newValue);
});

// desktop window: no Windows title bar, so the top bar drags the window and has its own X (and minimise)
if (window.desktop) {
  document.documentElement.classList.add('frameless');
  F('winctl').hidden = false;
  F('winClose').onclick = () => window.desktop.close();
  F('winMin').onclick = () => window.desktop.minimize();
}

// the server put the chosen planner and local coder into the page: use them before the first frame
if (window.__BOOT__) { applyPlanner(window.__BOOT__.planner); applyLocal(window.__BOOT__.local); }
readTheme();
layout();
syncStyle();
paced(frame);
pollState().then(connect).then(() => askKeys(false));

/* ================================================================ API KEYS (asked when the app opens)
   The providers the planner and coder run on. Shown at start until the keys are confirmed once, and again
   whenever a key is missing or the provider rejects it. A typed key is checked with the provider before saving. */
async function askKeys(force) {
  let r;
  try { r = await api('/api/keys'); } catch { return; }
  const keys = r.keys || [];
  const need = keys.filter(k => k.status === 'missing' || k.status === 'rejected');
  if (!keys.length || (!force && r.confirmed && !need.length)) return;
  const st = k => k.status === 'ok' ? `saved ✓ works (${k.source}): leave empty to keep it`
    : k.status === 'rejected' ? `saved key REJECTED: ${k.error}` : k.status === 'unchecked' ? `saved (${k.source}); could not check it now`
    : 'no key yet: paste it here';
  F('keysList').innerHTML = keys.map(k => `<label class="f wide">${esc(k.label)} · for the ${esc(k.roles.join(' and '))}
      <input type="password" data-preset="${esc(k.preset)}" spellcheck="false" autocomplete="new-password" placeholder="${esc(st(k))}"${k.status === 'ok' ? '' : ' required'}>
      <span class="hint">${esc(k.hint)} ${k.url ? `Get one at <a href="${esc(k.url)}" target="_blank" rel="noopener">${esc(k.url.replace(/^https:\/\//, ''))}</a>.` : ''}${k.key_env ? ` Or set ${esc(k.key_env)}.` : ''}</span></label>`).join('');
  F('keysRes').textContent = ''; F('keysRes').className = 'mres';
  F('keysSet').hidden = false;
  F('keysList').querySelector('input[required]')?.focus();
}
F('keysLater').onclick = () => { F('keysSet').hidden = true; };
F('keysForm').addEventListener('submit', async ev => {
  ev.preventDefault();
  const keys = {};
  for (const i of F('keysList').querySelectorAll('input')) if (i.value.trim()) keys[i.dataset.preset] = i.value.trim();
  F('keysSave').disabled = true;
  F('keysRes').textContent = 'checking the keys with each provider…'; F('keysRes').className = 'mres';
  try {
    await api('/api/keys', { keys });
    F('keysSet').hidden = true; toast('API keys saved and accepted.'); pollState();
  } catch (err) { F('keysRes').textContent = '✗ ' + err.message; F('keysRes').className = 'mres bad'; }
  F('keysSave').disabled = false;
});
setInterval(pollState, 8000);
