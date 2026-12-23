/* The planets with real shape: rocky ones have terrain (craters, volcanoes, mountains) built vertex by vertex, gas giants are
   clouds drawn point by point. Everything is made in code at radius 1; solar.js scales and places it. The same builders are in
   design/planets.html. */
import * as THREE from 'three';

const CONTINENTS = [
  // North America
  [[-168, 66], [-162, 70], [-156, 71], [-140, 70], [-128, 70], [-115, 68], [-95, 72], [-85, 70], [-80, 63], [-90, 58], [-82, 52], [-78, 57], [-70, 60], [-64, 60], [-56, 52], [-66, 45], [-70, 42], [-76, 38], [-76, 35], [-81, 31], [-80, 25], [-82, 28], [-84, 30], [-90, 29], [-97, 27], [-97, 22], [-94, 18], [-90, 21], [-87, 21], [-88, 16], [-83, 15], [-83, 10], [-79, 9], [-80, 7], [-85, 10], [-88, 13], [-92, 15], [-97, 16], [-105, 20], [-106, 23], [-110, 24], [-112, 29], [-114, 31], [-117, 32], [-121, 35], [-124, 40], [-124, 46], [-123, 49], [-130, 54], [-135, 58], [-142, 60], [-150, 61], [-155, 58], [-162, 55], [-165, 60], [-163, 64]],
  // Greenland
  [[-73, 78], [-60, 82], [-30, 83], [-20, 80], [-20, 73], [-25, 70], [-40, 65], [-44, 60], [-50, 62], [-54, 67], [-58, 75], [-68, 77]],
  // South America
  [[-80, 9], [-75, 11], [-72, 12], [-62, 11], [-55, 6], [-50, 2], [-50, -1], [-44, -2], [-35, -6], [-35, -9], [-39, -14], [-39, -20], [-42, -23], [-48, -26], [-49, -29], [-53, -34], [-58, -35], [-57, -38], [-62, -39], [-65, -42], [-64, -46], [-68, -50], [-69, -53], [-72, -54], [-75, -50], [-74, -44], [-73, -37], [-71, -30], [-70, -18], [-75, -15], [-77, -12], [-81, -6], [-80, -2], [-77, 3], [-77, 7]],
  // Eurasia, with Arabia, India and South-East Asia
  [[-9, 43], [-9, 37], [-6, 36], [-2, 37], [0, 39], [3, 42], [6, 43], [9, 44], [12, 42], [16, 38], [16, 40], [18, 40], [13, 45], [19, 42], [20, 40], [23, 37], [26, 40], [29, 41], [36, 36], [35, 33], [34, 28], [39, 21], [43, 13], [45, 13], [52, 16], [57, 19], [59, 22], [56, 26], [52, 24], [50, 27], [48, 30], [52, 28], [57, 25], [62, 25], [67, 24], [70, 21], [73, 17], [75, 12], [77, 8], [80, 10], [80, 15], [85, 20], [90, 22], [92, 21], [94, 17], [98, 16], [98, 9], [100, 6], [103, 1], [104, 2], [101, 7], [100, 13], [105, 9], [109, 12], [108, 16], [106, 20], [110, 21], [117, 24], [120, 27], [122, 31], [120, 35], [122, 37], [118, 38], [121, 40], [125, 40], [129, 35], [129, 41], [131, 43], [135, 44], [140, 48], [141, 53], [137, 54], [143, 59], [150, 59], [156, 58], [156, 51], [160, 54], [163, 58], [162, 61], [170, 60], [178, 64], [180, 66], [180, 69], [170, 70], [160, 70], [150, 72], [140, 73], [130, 71], [120, 73], [113, 74], [105, 78], [95, 76], [87, 75], [80, 73], [73, 72], [68, 69], [60, 69], [55, 68], [45, 68], [41, 67], [36, 65], [33, 70], [25, 71], [18, 70], [13, 67], [5, 62], [6, 58], [11, 59], [12, 56], [10, 54], [8, 55], [5, 53], [2, 51], [-2, 48], [-4, 48], [-1, 46], [-2, 44]],
  // Chukotka across the date line
  [[-180, 65], [-172, 64], [-170, 66], [-175, 68], [-180, 69]],
  // Africa and Madagascar
  [[-17, 21], [-16, 28], [-10, 30], [-9, 33], [-6, 36], [0, 36], [10, 37], [11, 33], [20, 31], [25, 32], [32, 31], [34, 28], [39, 18], [43, 12], [51, 12], [51, 10], [48, 5], [42, -1], [40, -5], [39, -10], [40, -15], [35, -23], [33, -27], [28, -33], [20, -35], [18, -32], [15, -27], [12, -18], [13, -12], [12, -5], [9, -1], [9, 4], [5, 4], [-2, 5], [-8, 4], [-12, 7], [-15, 11], [-17, 15]],
  [[44, -25], [47, -25], [50, -15], [49, -12], [44, -17]],
  // Australia, New Zealand, the islands
  [[114, -22], [114, -26], [115, -34], [118, -35], [123, -34], [130, -31], [135, -35], [138, -35], [140, -38], [145, -39], [150, -37], [153, -31], [153, -25], [146, -19], [145, -15], [142, -11], [140, -17], [136, -15], [136, -12], [131, -11], [127, -14], [122, -18]],
  [[172, -34], [175, -37], [178, -38], [175, -41], [173, -41]], [[173, -41], [174, -42], [171, -46], [167, -46], [170, -43]],
  [[95, 5], [98, 4], [106, -6], [103, -5], [96, 2]], [[109, 1], [111, 2], [117, 7], [119, 5], [118, 1], [116, -4], [110, -3]],
  [[105, -6], [114, -7], [114, -8], [106, -7]], [[131, -1], [138, -2], [146, -6], [150, -10], [143, -9], [138, -8]],
  [[120, 18], [122, 18], [124, 13], [126, 7], [122, 7], [120, 14]],
  [[130, 31], [132, 34], [135, 34], [140, 35], [141, 38], [142, 41], [140, 41], [139, 38], [136, 36], [133, 35], [130, 33]], [[140, 42], [145, 43], [143, 45], [141, 45]],
  [[-5, 50], [1, 51], [2, 53], [-1, 55], [-2, 57], [-5, 58], [-6, 56], [-5, 54], [-3, 54], [-5, 52]], [[-10, 52], [-6, 52], [-6, 55], [-8, 55], [-10, 54]],
  [[-24, 64], [-22, 66], [-15, 66], [-13, 65], [-18, 63]], [[-85, 22], [-80, 23], [-74, 20], [-78, 20]], [[80, 6], [82, 7], [81, 9], [80, 9]],
  // Arctic islands
  [[-120, 72], [-100, 74], [-80, 74], [-75, 80], [-90, 82], [-110, 78]], [[10, 79], [25, 80], [20, 77], [14, 77]], [[52, 71], [58, 75], [68, 77], [62, 73], [55, 70]],
];
const WATERS = [   // seas inside the outlines
  [[-95, 59], [-94, 63], [-87, 66], [-80, 63], [-78, 58], [-80, 52], [-87, 55], [-92, 57]],   // Hudson Bay
  [[28, 41], [28, 46], [33, 46], [37, 47], [41, 42], [36, 41]],                               // Black Sea
  [[47, 37], [50, 37], [54, 40], [53, 45], [49, 47], [47, 44]],                               // Caspian Sea
  [[32.5, 30], [35, 28], [43.5, 13], [42.5, 12.5], [37, 20]],                                 // Red Sea
  [[48, 30], [51, 25], [56, 25], [56, 27], [51, 28]],                                         // Persian Gulf
  [[18, 54], [22, 55], [24, 60], [22, 65], [25, 66], [30, 60], [26, 57], [20, 54]],           // Baltic
];
const DESERTS = [   // lon, lat, half-width, half-height (degrees)
  [10, 23, 30, 8], [47, 23, 11, 7], [60, 30, 12, 5], [92, 41, 22, 5], [132, -25, 14, 7], [20, -24, 6, 5], [-70, -24, 3, 9], [-68, -45, 4, 6], [-111, 33, 8, 6], [70, 44, 10, 4],
];
const RAINFOREST = [[-62, -4, 16, 9], [20, 0, 10, 6], [110, 0, 22, 8]];
const blob = (list, lon, lat) => { let v = 0; for (const [x, y, rx, ry] of list) { let dl = Math.abs(lon - x); if (dl > 180) dl = 360 - dl; v = Math.max(v, Math.exp(-((dl / rx) ** 2 + ((lat - y) / ry) ** 2))); } return v; };
function noise3(seed) {   // smooth value noise on 3D points: fbm(x, y, z, octaves)
  const hash = (x, y, z) => {
    let n = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1274126177) ^ Math.imul(seed, 1442695041);
    n = Math.imul(n ^ (n >>> 13), 1274126177); return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  };
  const sm = t => t * t * (3 - 2 * t);
  const vn = (x, y, z) => {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z), u = sm(x - xi), v = sm(y - yi), w = sm(z - zi);
    const l = (a, b, t) => a + (b - a) * t;
    return l(l(l(hash(xi, yi, zi), hash(xi + 1, yi, zi), u), l(hash(xi, yi + 1, zi), hash(xi + 1, yi + 1, zi), u), v),
             l(l(hash(xi, yi, zi + 1), hash(xi + 1, yi, zi + 1), u), l(hash(xi, yi + 1, zi + 1), hash(xi + 1, yi + 1, zi + 1), u), v), w);
  };
  return (x, y, z, oct = 4) => { let s = 0, a = .5, f = 1, n = 0; for (let i = 0; i < oct; i++) { s += a * vn(x * f, y * f, z * f); n += a; a *= .5; f *= 2.03; } return s / n; };
}

/* ---------------------------------------------------------------- tools */
let seedR = 1; const rnd = () => (seedR = (seedR * 16807) % 2147483647) / 2147483647;
const randDir = () => { const z = rnd() * 2 - 1, a = rnd() * 6.2832, r = Math.sqrt(1 - z * z); return [r * Math.cos(a), z, r * Math.sin(a)]; };
const ll = (lon, lat) => { const a = lon * Math.PI / 180, b = lat * Math.PI / 180; return [Math.cos(b) * Math.cos(a), Math.sin(b), -Math.cos(b) * Math.sin(a)]; };
const lerp = (a, b, t) => a + (b - a) * t;
const step = (a, b, v) => { const t = Math.max(0, Math.min(1, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
const col = h => new THREE.Color(h);
const mix = (out, c, t) => out.lerp(c, Math.max(0, Math.min(1, t)));

// craters: many small, few large; a bowl with a raised rim, the big ones with a central peak
function craters(n, minR, maxR, depth = .22) {
  const list = [];
  for (let i = 0; i < n; i++) { const r = minR * Math.pow(maxR / minR, Math.pow(rnd(), 4)); list.push({ d: randDir(), r, c: Math.cos(r * 1.7), depth: r * depth * (.5 + rnd() * .7), fresh: rnd() }); }
  return list;
}
function craterAt(list, x, y, z, wob) {
  let h = 0, bright = 0;
  for (const k of list) {
    const dot = x * k.d[0] + y * k.d[1] + z * k.d[2];
    if (dot < k.c) continue;
    const d = Math.acos(Math.min(1, dot)) / k.r * (1 + wob);
    if (d < 1) h += (d * d - 1) * k.depth * .9 + (k.r > .12 ? Math.exp(-d * d * 30) * k.depth * .45 : 0);
    h += Math.exp(-(((d - 1) / .22) ** 2)) * k.depth * .42;
    if (k.fresh > .93 && d < 1.7) bright = Math.max(bright, (1.7 - d) * .6);
  }
  return [h, bright];
}

// a globe with real relief: every vertex is pushed out or in, and coloured by what is there
const CACHE = new Map();   // the terrain takes a moment to shape, so it is kept across restarts of the view
function relief(key, fn, { w = 384, h = 192, rough = .95, floor = -1 } = {}) {
  let geo = CACHE.get(key);
  if (!geo) {
    geo = new THREE.SphereGeometry(1, w, h);
    const pos = geo.attributes.position, colors = new Float32Array(pos.count * 3), extra = new Float32Array(pos.count), c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i), [hgt, city] = fn(x, y, z, c);
      pos.setXYZ(i, x * (1 + hgt), y * (1 + hgt), z * (1 + hgt));
      colors.set([c.r, c.g, c.b], i * 3); extra[i] = city || 0;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3)); geo.setAttribute('city', new THREE.BufferAttribute(extra, 1));
    geo.computeVertexNormals(); CACHE.set(key, geo);
  }
  const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: rough, metalness: 0 })), tmp = new THREE.Color();
  m.userData.height = d => Math.max(floor, fn(d.x, d.y, d.z, tmp)[0]);
  return m;
}
function atmosphere(sunDir, color, size = 1.06, power = 2.6, strength = 1) {
  return new THREE.Mesh(new THREE.SphereGeometry(size, 96, 64), new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.BackSide,
    uniforms: { c: { value: col(color) }, sun: { value: sunDir }, p: { value: power }, s: { value: strength }, edge: { value: Math.sqrt(1 - 1 / (size * size)) } },
    vertexShader: 'varying vec3 n; varying vec3 wn; varying vec3 v; void main(){ vec4 m = modelViewMatrix*vec4(position,1.); n = normalize(normalMatrix*normal); wn = normalize(mat3(modelMatrix)*normal); v = normalize(-m.xyz); gl_Position = projectionMatrix*m; }',
    fragmentShader: 'uniform vec3 c, sun; uniform float p, s, edge; varying vec3 n; varying vec3 wn; varying vec3 v; void main(){ float f = clamp(-dot(n,v)/edge, 0., 1.); float day = smoothstep(-.35, .5, dot(wn, sun)); gl_FragColor = vec4(c, pow(f, p)*day*s); }',
  }));
}

/* ---------------------------------------------------------------- the rocky planets */
function mercury() {
  seedR = 11; const n = noise3(3), big = craters(70, .06, .42, .16), small = craters(1100, .012, .07, .26);
  const a = col('#6b6660'), b = col('#a39c92'), white = col('#d8d3c8');
  return relief('mercury', (x, y, z, c) => {
    const wob = (n(x * 14, y * 14, z * 14, 3) - .5) * .25, [h1, r1] = craterAt(big, x, y, z, wob), [h2, r2] = craterAt(small, x, y, z, wob);
    const t = n(x * 2.2, y * 2.2, z * 2.2, 5), f = n(x * 30, y * 30, z * 30, 3);
    c.copy(a); mix(c, b, step(.35, .68, t)); mix(c, white, Math.max(r1, r2) * (.5 + f));
    c.multiplyScalar(.82 + f * .36 + (h1 + h2) * 3);
    return [h1 + h2 + (t - .5) * .025 + (f - .5) * .006];
  });
}
function moon() {
  seedR = 29; const n = noise3(5), big = craters(55, .07, .4, .14), small = craters(800, .012, .08, .25);
  return relief('luna', (x, y, z, c) => {
    const [h1, r1] = craterAt(big, x, y, z, 0), [h2, r2] = craterAt(small, x, y, z, 0), mare = step(.52, .6, n(x * 1.6 + 4, y * 1.6, z * 1.6, 4)), f = n(x * 25, y * 25, z * 25, 3);
    c.set('#a9a7a0'); mix(c, col('#4f5054'), mare * .85); mix(c, col('#e4e2da'), Math.max(r1, r2)); c.multiplyScalar(.82 + f * .35 + (h1 + h2) * 2.5);
    return [h1 * (1 - mare * .7) + h2 - mare * .008];
  }, { w: 192, h: 96 });
}
function mars() {
  seedR = 47; const n = noise3(13), n2 = noise3(31), pits = [...craters(45, .05, .3, .11), ...craters(600, .012, .06, .2)];
  const mons = [[ll(-134, 18), .2, .085], [ll(-104, 11), .1, .045], [ll(-113, 1), .1, .045], [ll(-121, -9), .1, .045]].map(([d, r, hh]) => ({ d, r, hh }));
  const canyon = [ll(-100, -6), ll(-90, -9), ll(-78, -8), ll(-68, -12), ll(-55, -13), ll(-45, -10), ll(-35, -4)];
  const toCanyon = (x, y, z) => { let best = 9; for (let i = 0; i < canyon.length - 1; i++) { const p = canyon[i], q = canyon[i + 1], dx = q[0] - p[0], dy = q[1] - p[1], dz = q[2] - p[2];
    const t = Math.max(0, Math.min(1, ((x - p[0]) * dx + (y - p[1]) * dy + (z - p[2]) * dz) / (dx * dx + dy * dy + dz * dz))); best = Math.min(best, Math.hypot(x - p[0] - dx * t, y - p[1] - dy * t, z - p[2] - dz * t)); } return best; };
  return relief('mars', (x, y, z, c) => {
    const t = n(x * 2, y * 2, z * 2, 6), f = n2(x * 22, y * 22, z * 22, 4), dark = step(.5, .62, n2(x * 2.4, y * 3.2, z * 2.4, 5));
    const low = step(.15, .55, y + (t - .5) * .7);   // the smooth northern plains
    const [hc, br] = craterAt(pits, x, y, z, (f - .5) * .3);
    let h = (t - .5) * .045 - low * .012 + hc * (1 - low * .8) + (f - .5) * .007;
    c.set('#b5592c'); mix(c, col('#d08a52'), step(.45, .7, t)); mix(c, col('#6e3a26'), dark * .85); mix(c, col('#e0a878'), br * .4);
    const wig = (n(x * 11, y * 11, z * 11, 4) - .5) * .09, cd = toCanyon(x + wig, y + wig, z + wig), cut = 1 - step(.012, .055, cd);
    h -= cut * .042; mix(c, col('#5a2a1a'), cut * .75);
    for (const m of mons) { const d = Math.acos(Math.min(1, x * m.d[0] + y * m.d[1] + z * m.d[2])) / m.r; if (d < 1.4) { h += m.hh * Math.pow(Math.max(0, 1 - d / 1.4), 1.3) - (d < .16 ? m.hh * .3 * (1 - d / .16) ** .5 : 0); mix(c, col('#8d4a30'), (1.2 - d) * .7); } }
    const cap = step(.9, .945, Math.abs(y) + (f - .5) * .09 + (y < 0 ? -.015 : 0)); mix(c, col('#f3eee8'), cap); h += cap * .01;
    c.multiplyScalar(.85 + f * .3);
    return [h];
  });
}

// Earth: the real coastlines, mountains raised along the real ranges, a glossy sea, weather, and city lights at night
function landMask() {
  const W = 2048, H = 1024, m = document.createElement('canvas'); m.width = W; m.height = H; const g = m.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
  const xy = ([lon, lat]) => [(lon + 180) / 360 * W, (90 - lat) / 180 * H];
  const poly = (pts, f) => { g.fillStyle = f; g.beginPath(); pts.forEach((p, i) => { const [x, y] = xy(p); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.closePath(); g.fill(); };
  for (const c of CONTINENTS) poly(c, '#fff');
  g.fillStyle = '#fff'; g.fillRect(0, H * (90 + 71) / 180, W, H);
  for (const w of WATERS) poly(w, '#000');
  const b = document.createElement('canvas'); b.width = W; b.height = H; const bg = b.getContext('2d'); bg.filter = 'blur(2px)'; bg.drawImage(m, 0, 0);
  const data = bg.getImageData(0, 0, W, H).data;
  return (lon, lat) => { const x = ((Math.floor((lon + 180) / 360 * W) % W) + W) % W, y = Math.max(0, Math.min(H - 1, Math.floor((90 - lat) / 180 * H))); return data[(y * W + x) * 4] / 255; };
}
const RANGES = [   // [points lon,lat], height, width (degrees)
  [[[72, 36], [80, 31], [88, 28], [96, 28]], .03, 5], [[[78, 35], [92, 33], [100, 32]], .02, 9], [[[-72, 10], [-78, -2], [-76, -12], [-68, -20], [-70, -33], [-73, -50]], .028, 3],
  [[[-150, 62], [-130, 55], [-115, 47], [-108, 38], [-103, 24]], .022, 4], [[[6, 45], [14, 47]], .018, 2.5], [[[40, 43], [48, 41]], .018, 2], [[[45, 37], [56, 28]], .015, 3],
  [[[58, 65], [60, 52]], .01, 2.5], [[[35, 9], [39, -3], [34, -15]], .014, 4], [[[-9, 31], [8, 36]], .012, 3], [[[146, -16], [150, -36]], .009, 3], [[[-84, 34], [-70, 46]], .009, 3], [[[86, 49], [105, 46]], .016, 5]];
const CITIES = [[-74, 41, 4], [-87, 42, 3], [-118, 34, 3], [-99, 19, 3], [-46, -23, 4], [-58, -34, 3], [0, 51, 4], [2, 49, 3], [13, 52, 2], [12, 42, 2], [-4, 40, 2], [37, 56, 3], [31, 30, 3], [3, 7, 3], [28, -26, 2], [55, 25, 2], [72, 19, 4], [77, 29, 5], [88, 23, 4], [90, 24, 3], [100, 14, 3], [107, -6, 4], [114, 22, 5], [121, 31, 5], [116, 40, 5], [127, 37, 4], [139, 35, 5], [135, 35, 3], [121, 14, 3], [151, -34, 2], [145, -38, 2], [-123, 47, 2], [-80, 26, 2], [-95, 30, 3], [105, 30, 4], [80, 13, 3]];
function earth(sunDir) {
  const land = landMask(), n = noise3(7), n2 = noise3(19), n3 = noise3(41);
  const segd = (lon, lat, pts) => { let b = 1e9; for (let i = 0; i < pts.length - 1; i++) { const [ax, ay] = pts[i], [bx, by] = pts[i + 1], k = Math.cos(lat * Math.PI / 180), dx = (bx - ax) * k, dy = by - ay, px = (lon - ax) * k, py = lat - ay, t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy))); b = Math.min(b, Math.hypot(px - dx * t, py - dy * t)); } return b; };
  const ground = relief('earth', (x, y, z, c) => {
    const lat = Math.asin(Math.max(-1, Math.min(1, y))) * 180 / Math.PI, lon = Math.atan2(-z, x) * 180 / Math.PI;
    const jx = (n(x * 24, y * 24, z * 24, 4) - .5) * 4, jy = (n2(x * 24, y * 24, z * 24, 4) - .5) * 4;
    const l = land(lon + jx, lat + jy);
    if (l < .5) { c.set('#0a2f63'); mix(c, col('#1d6d8c'), l * 1.6); return [-.02 * (1 - l * 2)]; }
    const t = n(x * 7, y * 7, z * 7, 5), ridge = 1 - Math.abs(n3(x * 26, y * 26, z * 26, 4) * 2 - 1);
    let h = .003 + t * .008;
    for (const [pts, hh, wd] of RANGES) { const d = segd(lon, lat, pts) / wd; if (d < 2.2) h += hh * Math.exp(-d * d) * (.35 + ridge * ridge * 1.1); }
    const al = Math.abs(lat), dry = blob(DESERTS, lon, lat) + (t - .5) * .5, jungle = blob(RAINFOREST, lon, lat);
    c.set('#3f6b2c'); mix(c, col('#22501f'), jungle * 1.3); mix(c, col('#c7a566'), step(.25, .6, dry));
    mix(c, col('#2e4a33'), step(45, 56, al)); mix(c, col('#8d8a70'), step(60, 68, al));
    mix(c, col('#7a6450'), step(.022, .034, h)); mix(c, col('#f4f6f8'), Math.max(step(.036, .046, h), step(68, 75, al + (t - .5) * 18)));
    c.multiplyScalar(.8 + ridge * .35);
    let city = 0; for (const [a, b, s] of CITIES) { const d = Math.hypot((lon - a) * Math.cos(lat * Math.PI / 180), lat - b) / (s * 1.6); if (d < 2) city = Math.max(city, Math.exp(-d * d)); }
    city = Math.max(city, l > .5 && l < .92 ? .25 : 0) * step(.56, .72, n2(x * 90, y * 90, z * 90, 2)) * (al < 62 ? 1 : 0) * (1 - step(.3, .6, dry));
    return [h, city];
  }, { w: 512, h: 256, floor: 0 });
  ground.material.onBeforeCompile = s => {   // city lights only where it is night
    s.uniforms.sunW = { value: sunDir };
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute float city; varying float vCity; varying vec3 vW;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvCity = city; vW = normalize(mat3(modelMatrix) * position);');
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nuniform vec3 sunW; varying float vCity; varying vec3 vW;').replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1.6, 1.05, .45) * vCity * smoothstep(.1, -.15, dot(vW, sunW));');
  };
  const sea = new THREE.Mesh(new THREE.SphereGeometry(1, 192, 128), new THREE.MeshStandardMaterial({ color: '#0b3a78', roughness: .28, metalness: .1, transparent: true, opacity: .55, depthWrite: false }));
  const cw = 1024, ch = 512, cv = document.createElement('canvas'); cv.width = cw; cv.height = ch; const cg = cv.getContext('2d'), img = cg.createImageData(cw, ch);
  for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) {
    const lat = (.5 - j / ch) * Math.PI, lon = i / cw * Math.PI * 2, x = Math.cos(lat) * Math.cos(lon), y = Math.sin(lat), z = Math.cos(lat) * Math.sin(lon);
    const wx = n(x * 3, y * 3, z * 3, 3) - .5, v = n3(x * 4 + wx * 3, y * 9 + wx * 2, z * 4 - wx * 3, 6), band = .75 + .45 * Math.cos(lat * 5) ** 2;
    img.data.set([255, 255, 255, Math.max(0, Math.min(1, (v * band - .47) * 3.4)) * 235], (j * cw + i) * 4);
  }
  cg.putImageData(img, 0, 0); const ct = new THREE.CanvasTexture(cv); ct.colorSpace = THREE.SRGBColorSpace;
  const clouds = new THREE.Mesh(new THREE.SphereGeometry(1.062, 128, 96), new THREE.MeshStandardMaterial({ map: ct, transparent: true, depthWrite: false, roughness: 1 }));
  ground.add(sea);
  return { surface: ground, clouds, air: atmosphere(sunDir, '#4d9dff', 1.1, 2.2, 1.2) };
}

/* ---------------------------------------------------------------- cloud worlds: Venus and the giants, drawn point by point on the GPU */
const NOISE = `float H(vec3 p){ p = fract(p*.3183099+.1); p *= 17.; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
float N(vec3 x){ vec3 i = floor(x), f = fract(x); f = f*f*(3.-2.*f); return mix(mix(mix(H(i),H(i+vec3(1,0,0)),f.x),mix(H(i+vec3(0,1,0)),H(i+vec3(1,1,0)),f.x),f.y),mix(mix(H(i+vec3(0,0,1)),H(i+vec3(1,0,1)),f.x),mix(H(i+vec3(0,1,1)),H(i+vec3(1,1,1)),f.x),f.y),f.z); }
float F(vec3 p){ float s=0., a=.5; for(int i=0;i<6;i++){ s+=a*N(p); p*=2.03; a*=.5; } return s; }`;
function ringTexture(stops, seed) {
  seedR = seed; const c = document.createElement('canvas'); c.width = 2048; c.height = 1; const g = c.getContext('2d');
  let fine = .7;
  for (let x = 0; x < 2048; x++) {
    const u = x / 2048; fine = Math.max(.25, Math.min(1, fine + (rnd() - .5) * .35));
    let a = 0, cl = '#000'; for (const [from, to, color, alpha] of stops) if (u >= from && u < to) { a = alpha; cl = color; }
    g.fillStyle = cl; g.globalAlpha = a * fine; g.fillRect(x, 0, 1, 1);
  }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
}
function giant(sunDir, { bands, turb, bandSharp = 1, spot, streaks = 0, flat = 1, haze, ring, tilt = .05, spin = .08, venus = false }) {
  const group = new THREE.Group(), tiltG = new THREE.Group(), body = new THREE.Group(); tiltG.rotation.z = tilt; group.add(tiltG); tiltG.add(body);
  const palette = document.createElement('canvas'); palette.width = 4; palette.height = 512; const g = palette.getContext('2d'), gr = g.createLinearGradient(0, 0, 0, 512);
  bands.forEach(([at, c]) => gr.addColorStop(at, c)); g.fillStyle = gr; g.fillRect(0, 0, 4, 512);
  const pal = new THREE.CanvasTexture(palette); pal.colorSpace = THREE.SRGBColorSpace; pal.flipY = false;
  const sunLocal = new THREE.Vector3();
  const rin = ring ? ring.from : 0, rout = ring ? ring.to : 0, rt = ring ? ringTexture(ring.stops, ring.seed) : null;
  const sp = spot || { lon: 0, lat: 0, w: .001, h: .001, c: '#000', swirl: 0, k: 0 };
  const U = { pal: { value: pal }, sun: { value: sunLocal }, time: { value: 0 }, turb: { value: turb }, sharp: { value: bandSharp }, streaks: { value: streaks }, venus: { value: venus ? 1 : 0 },
    spotDir: { value: new THREE.Vector3(...ll(sp.lon, sp.lat)) }, spotSize: { value: new THREE.Vector2(sp.w, sp.h) }, spotCol: { value: col(sp.c) }, spotK: { value: sp.k }, swirl: { value: sp.swirl },
    haze: { value: col(haze) }, alpha: { value: 1 }, ringMap: { value: rt }, rin: { value: rin }, rout: { value: rout }, flatY: { value: flat } };
  const planet = new THREE.Mesh(new THREE.SphereGeometry(1, 192, 128), new THREE.ShaderMaterial({ uniforms: U,
    vertexShader: 'varying vec3 p; varying vec3 n; varying vec3 v; void main(){ p = position; vec4 m = modelViewMatrix*vec4(position,1.); n = normalize(normalMatrix*normal); v = normalize(-m.xyz); gl_Position = projectionMatrix*m; }',
    fragmentShader: `uniform sampler2D pal, ringMap; uniform vec3 sun, spotDir, spotCol, haze; uniform vec2 spotSize; uniform float alpha, time, turb, sharp, streaks, spotK, swirl, rin, rout, flatY, venus; varying vec3 p; varying vec3 n; varying vec3 v;
${NOISE}
void main(){
  vec3 q = normalize(p);
  vec3 e = normalize(cross(vec3(0,1,0), spotDir)), u = cross(spotDir, e);
  vec2 s = vec2(dot(q,e), dot(q,u)) / spotSize; float d = length(s) + (dot(q,spotDir) < 0. ? 9. : 0.);
  if (d < 2.) { float a = swirl * exp(-d*d*.9), ca = cos(a), sa = sin(a); vec2 r = mat2(ca,-sa,sa,ca) * s; q = normalize(spotDir + e*r.x*spotSize.x + u*r.y*spotSize.y); }
  float w1 = F(q*vec3(3.,9.,3.) + vec3(time*.02,0,0)), w2 = F(q*vec3(6.,18.,6.) - vec3(0,0,time*.03) + w1*2.), w3 = F(q*vec3(14.,34.,14.) + w2*2.5);
  float lat = q.y + (w2-.5)*turb + (w3-.5)*turb*.45 + (venus > .5 ? abs(q.x)*.25*(w1-.3) : 0.);
  vec3 c = texture2D(pal, vec2(.5, clamp(.5 - lat*.5*sharp, 0., 1.))).rgb;
  c *= .86 + w3*.28 + (w2-.5)*.18;
  c = mix(c, vec3(1.), streaks * smoothstep(.62,.8, F(q*vec3(4.,26.,4.)+w1*1.5)));
  if (d < 1.6) { float k = smoothstep(1.25,.55,d) * spotK; c = mix(c, spotCol*(.8 + w3*.45 + .15*sin(d*16.+w2*6.)), k); c = mix(c, vec3(.95,.9,.82), spotK*(spotCol.r > .2 ? .45 : .09)*exp(-pow((d-1.25)/.16,2.))); }
  vec3 nl = normalize(vec3(q.x, q.y/flatY, q.z)), pl = vec3(p.x, p.y*flatY, p.z);
  float light = smoothstep(-.12, .75, dot(nl, sun));
  if (rout > 0. && abs(sun.y) > .001) { float t = -pl.y / sun.y; if (t > 0.) { float r = length((pl + sun*t).xz); if (r > rin && r < rout) light *= 1. - texture2D(ringMap, vec2((r-rin)/(rout-rin), .5)).a * .8; } }
  float rim = 1. - max(0., dot(normalize(n), v));
  vec3 o = c * (light*1.25 + .012);
  o = mix(o, haze * light * 1.3, pow(rim, 3.) * .85);
  o *= 1.15;
  gl_FragColor = vec4(o, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}` }));
  planet.scale.y = flat; body.add(planet);
  const atm = atmosphere(sunDir, haze, 1.05, 2.4, .7); atm.scale.y = flat; tiltG.add(atm);
  if (ring) {
    const rm = new THREE.Mesh(new THREE.RingGeometry(rin, rout, 256, 1).rotateX(-Math.PI / 2), new THREE.ShaderMaterial({ transparent: true, side: THREE.DoubleSide, depthWrite: false, uniforms: { map: { value: rt }, sun: U.sun, rin: U.rin, rout: U.rout },
      vertexShader: 'varying vec3 p; void main(){ p = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }',
      fragmentShader: `uniform sampler2D map; uniform vec3 sun; uniform float rin, rout; varying vec3 p;
void main(){ float r = length(p.xz); vec4 t = texture2D(map, vec2((r-rin)/(rout-rin), .5)); float b = dot(p, sun); float inShadow = (b < 0. && dot(p,p) - b*b < 1.) ? .08 : 1.; gl_FragColor = vec4(t.rgb * (.55 + .8*abs(sun.y)) * inShadow * 1.2, t.a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}` }));
    tiltG.add(rm);
  }
  const iq = new THREE.Quaternion();
  const update = t => { U.time.value = t; body.getWorldQuaternion(iq); sunLocal.copy(sunDir).applyQuaternion(iq.invert()); };
  // the rings do not spin with the clouds: they use the same light, turned into the tilted frame
  if (ring) { const rs = new THREE.Vector3(), tq = new THREE.Quaternion(); const rm = tiltG.children[tiltG.children.length - 1]; rm.material.uniforms.sun = { value: rs }; rm.onBeforeRender = () => { tiltG.getWorldQuaternion(tq); rs.copy(sunDir).applyQuaternion(tq.invert()); }; }
  return { root: tiltG, surface: body, material: planet.material, update };
}
function venus(sunDir) {
  seedR = 61; const n = noise3(23), n2 = noise3(67), pits = craters(60, .02, .12, .12), volc = [...Array(26)].map(() => ({ d: randDir(), r: .06 + rnd() * .14, hh: .012 + rnd() * .035 }));
  const ground = relief('venus', (x, y, z, c) => {
      const t = n(x * 2.3, y * 2.3, z * 2.3, 6), f = n2(x * 20, y * 20, z * 20, 4), crack = 1 - Math.abs(n2(x * 6, y * 6, z * 6, 4) * 2 - 1), [hc] = craterAt(pits, x, y, z, 0);
      let h = (t - .5) * .06 + hc + (f - .5) * .006 - step(.93, .99, crack) * .012; c.set('#8a5326'); mix(c, col('#c98b45'), step(.45, .68, t)); mix(c, col('#4a2b18'), step(.9, .99, crack));
      for (const v of volc) { const d = Math.acos(Math.min(1, x * v.d[0] + y * v.d[1] + z * v.d[2])) / v.r; if (d < 1) { h += v.hh * (1 - d) ** 1.6 - (d < .14 ? v.hh * .25 : 0); mix(c, col('#e0662a'), d < .14 ? .9 : (1 - d) * .35); } }
      c.multiplyScalar(.82 + f * .36); return [h];
    });
  const sky = giant(sunDir, { venus: true, bands: [[0, '#c9a770'], [.2, '#e8cf98'], [.36, '#d9b778'], [.5, '#f1dfae'], [.62, '#d7b476'], [.8, '#ead3a0'], [1, '#bd9a66']], turb: .42, haze: '#f0d9a0', spin: -.05 });
  sky.root.scale.setScalar(1.07); sky.material.transparent = true;
  // the clouds part as you come close, and the ground shows
  const fade = k => { sky.material.uniforms.alpha.value = k; sky.root.visible = k > .02; };
  return { surface: ground, extra: sky.root, update: sky.update, fade };
}


const GIANTS = {
  jupiter: { bands: [[0, '#6d5a4c'], [.1, '#8b7361'], [.2, '#b9a084'], [.27, '#8a6044'], [.33, '#e8dcc4'], [.39, '#a9673f'], [.45, '#f0e6d0'], [.5, '#d9c3a0'], [.55, '#f2e9d6'], [.6, '#a5623b'], [.66, '#e6d8bc'], [.73, '#96704f'], [.8, '#b7a188'], [.9, '#86705f'], [1, '#655446']],
    turb: .14, flat: .935, haze: '#d8c6a8', spot: { lon: -40, lat: -22, w: .24, h: .13, c: '#b4512f', swirl: 3.4, k: .95 }, spin: .09 },
  saturn: { bands: [[0, '#8a7a5e'], [.14, '#b59f74'], [.24, '#cdb684'], [.32, '#e3cd98'], [.4, '#cfb47e'], [.47, '#f0dfae'], [.55, '#f4e6bb'], [.63, '#d8bd85'], [.72, '#e6d19c'], [.82, '#b9a277'], [1, '#857559']],
    turb: .05, flat: .9, haze: '#efdcaa', tilt: .42, ring: { from: 1.24, to: 2.3, seed: 5, stops: [[0, .2, '#6e6252', .3], [.2, .52, '#d9c6a0', .92], [.52, .56, '#8a7a60', .5], [.56, .63, '#000000', .02], [.63, .86, '#c9b48c', .8], [.86, .875, '#000000', .03], [.875, .95, '#b8a580', .6], [.975, .985, '#ddd0b0', .5]] } },
  uranus: { bands: [[0, '#8fc7cc'], [.18, '#b6e4e6'], [.3, '#97d3da'], [.5, '#9fd8dd'], [.75, '#8ccad3'], [1, '#74b4c2']], turb: .025, streaks: .06, flat: .975, haze: '#bdf2f4', tilt: 1.62, spin: .05,
    ring: { from: 1.55, to: 2.02, seed: 9, stops: [[.05, .065, '#8a9094', .7], [.3, .312, '#8a9094', .6], [.55, .562, '#9aa0a4', .6], [.93, .975, '#c2c8cc', .9]] } },
  neptune: { bands: [[0, '#20386f'], [.18, '#2c55a8'], [.3, '#4a7fd0'], [.4, '#2f5fbe'], [.55, '#3b6fcc'], [.68, '#2a52a8'], [.82, '#5c8ed8'], [1, '#1e346a']], turb: .06, streaks: .55, flat: .975, haze: '#7fb4ff', tilt: .45,
    spot: { lon: -60, lat: -20, w: .2, h: .11, c: '#14265a', swirl: 2.2, k: .9 } },
};
/* the giants have no ground: the rocket lands on one of their moons instead */
const COMPANIONS = {
  luna:    null,
  europa:  { seed: 71, base: '#cfc4ae', alt: '#e9e4d8', cracks: '#8a5a3c', pits: 40 },
  titan:   { seed: 73, base: '#c98a34', alt: '#e3ad55', cracks: '#8c5a22', pits: 60 },
  titania: { seed: 79, base: '#8d8984', alt: '#b9b4ad', cracks: '#6a6662', pits: 420 },
  triton:  { seed: 83, base: '#c8a9a0', alt: '#e6d6d0', cracks: '#93766f', pits: 160 },
};
export const MOON_OF = { jupiter: 'europa', saturn: 'titan', uranus: 'titania', neptune: 'triton' };
export function buildMoon(name) {
  const k = COMPANIONS[name]; if (!k) return moon();
  seedR = k.seed; const n = noise3(k.seed), n2 = noise3(k.seed + 5), pits = craters(k.pits, .02, .16, .2);
  return relief(name, (x, y, z, c) => {
    const t = n(x * 2.4, y * 2.4, z * 2.4, 5), f = n2(x * 22, y * 22, z * 22, 3), crack = step(.9, .985, 1 - Math.abs(n2(x * 4, y * 4, z * 4, 4) * 2 - 1)), [hc, br] = craterAt(pits, x, y, z, 0);
    c.set(k.base); mix(c, col(k.alt), step(.42, .66, t)); mix(c, col(k.cracks), crack * .8); mix(c, col('#f4efe6'), br * .5);
    c.multiplyScalar(.85 + f * .3 + hc * 2);
    return [(t - .5) * .03 + hc - crack * .006 + (f - .5) * .008];
  }, { w: 192, h: 96 });
}
// sun: a world direction towards the Sun, which the caller keeps up to date
export function buildWorld(name, sun) {
  if (name === 'earth') return earth(sun);
  if (name === 'venus') return venus(sun);
  if (GIANTS[name]) return giant(sun, GIANTS[name]);
  const surface = name === 'mars' ? mars() : name === 'mercury' ? mercury() : moon();
  return name === 'mars' ? { surface, air: atmosphere(sun, '#e8906a', 1.09, 2.6, .5) } : { surface };
}
