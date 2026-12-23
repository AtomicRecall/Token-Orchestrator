/* What the astronauts wear, to go with the flag they plant. A suit is built onto the astronaut's parts (body and the
   four limb pivots that solar.js swings), in the same small units: they stand about .1 tall, facing +z.
   'mission' = the plain white suit. 'su' = the Soviet SK-1 of 1961, Gagarin's: orange coverall over the pressure
   suit, white helmet lettered СССР. 'us' = the Apollo moonwalking suit. 'ru' = the Sokol worn in Soyuz. 'cn' = the
   Feitian spacewalk suit. 'in' = the orange Gaganyaan flight suit. A flag with no suit of its own gets the mission one. */
import * as THREE from 'three';

const SUIT_OF = { su: 'su', us: 'us', ru: 'ru', cn: 'cn', in: 'in' };
export const suitFor = flag => SUIT_OF[flag] || 'mission';

export function createWardrobe(keep = x => x) {
  const geos = new Map(), mats = new Map();
  const geo = (key, make) => geos.get(key) || geos.set(key, keep(make())).get(key);
  const canvas = (w, h, draw) => { const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'), w, h); return c; };
  // woven cloth with soft creases: used both as a faint shading and as relief
  let weaveTex = null;
  const weave = () => weaveTex || (weaveTex = keep(new THREE.CanvasTexture(canvas(256, 256, (g, w, h) => {
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    g.fillStyle = '#e4e4e4'; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 70; i++) {
      const x = rnd() * w, y = rnd() * h, len = 20 + rnd() * 70, a = (rnd() - .5) * .9;
      for (const [dy, col] of [[0, 'rgba(60,60,60,.16)'], [4, 'rgba(255,255,255,.55)']]) {
        g.strokeStyle = col; g.lineWidth = 3 + rnd() * 4; g.lineCap = 'round'; g.beginPath(); g.moveTo(x, y + dy);
        g.quadraticCurveTo(x + Math.cos(a) * len / 2, y + dy + Math.sin(a) * len / 2 + (rnd() - .5) * 14, x + Math.cos(a) * len, y + dy + Math.sin(a) * len); g.stroke();
      }
    }
    for (let x = 0; x < w; x += 4) { g.fillStyle = 'rgba(90,90,90,.07)'; g.fillRect(x, 0, 1, h); g.fillRect(0, x, w, 1); }
  }))));
  // what shiny things mirror: black sky, a hard sun, and the bright ground below
  let skyTex = null;
  const sky = () => {
    if (skyTex) return skyTex;
    skyTex = keep(new THREE.CanvasTexture(canvas(256, 128, (g, w, h) => {
      const v = g.createLinearGradient(0, 0, 0, h); v.addColorStop(0, '#05070d'); v.addColorStop(.48, '#2a3450'); v.addColorStop(.52, '#c9ae86'); v.addColorStop(1, '#5a4632');
      g.fillStyle = v; g.fillRect(0, 0, w, h);
      const sun = g.createRadialGradient(178, 34, 0, 178, 34, 22); sun.addColorStop(0, '#fff'); sun.addColorStop(.35, '#fff4d0'); sun.addColorStop(1, 'rgba(255,240,200,0)');
      g.fillStyle = sun; g.fillRect(150, 8, 56, 52);
      g.fillStyle = '#dfe8ff'; g.fillRect(52, 30, 5, 26); g.fillRect(62, 30, 14, 12);
    })));
    skyTex.mapping = THREE.EquirectangularReflectionMapping; skyTex.colorSpace = THREE.SRGBColorSpace;
    return skyTex;
  };
  // a little self-light in its own colour, so the shaded side of a suit is still readable
  const mat = (key, color, o = {}) => {
    if (mats.has(key)) return mats.get(key);
    const v = { color, roughness: .65, emissive: color, emissiveIntensity: .1, ...o };
    if (v.metalness > .5 || v.roughness < .4) Object.assign(v, { envMap: sky(), envMapIntensity: 1.15 });
    else if (v.roughness >= .65) Object.assign(v, { map: weave(), bumpMap: weave(), bumpScale: .9, emissiveMap: weave() });
    const m = keep(new THREE.MeshStandardMaterial(v)); mats.set(key, m); return m;
  };
  const add = (parent, g, m, x = 0, y = 0, z = 0) => { const o = new THREE.Mesh(g, m); o.position.set(x, y, z); parent.add(o); return o; };
  const ball = (r, w = 20, h = 16) => geo(`ball ${r} ${w}`, () => new THREE.SphereGeometry(r, w, h));
  const box = (w, h, d) => geo(`box ${w} ${h} ${d}`, () => new THREE.BoxGeometry(w, h, d));
  const rod = (a, b, len, n = 14) => geo(`rod ${a} ${b} ${len}`, () => new THREE.CylinderGeometry(a, b, len, n));
  const pill = (r, len) => geo(`pill ${r} ${len}`, () => {
    const limb = r < .01, pts = [], add = (x, y) => pts.push(new THREE.Vector2(x, y));
    const fat = f => limb ? (.86 + .22 * f) * (1 + .09 * Math.sin((f - .5) * 34) * Math.exp(-((f - .45) ** 2) * 30)) : 1;   // f: 0 bottom, 1 top
    for (let i = 0; i <= 6; i++) { const a = -Math.PI / 2 + i / 6 * Math.PI / 2; add(Math.cos(a) * r * fat(0), -len / 2 + Math.sin(a) * r * fat(0)); }
    for (let i = 1; i < 18; i++) add(r * fat(i / 18), -len / 2 + len * i / 18);
    for (let i = 0; i <= 6; i++) { const a = i / 6 * Math.PI / 2; add(Math.cos(a) * r * fat(1), len / 2 + Math.sin(a) * r * fat(1)); }
    const g = new THREE.LatheGeometry(pts, 20); g.userData.soft = true; return g;
  });
  const ring = (r, tube) => geo(`ring ${r} ${tube}`, () => new THREE.TorusGeometry(r, tube, 8, 28));
  const hose = (key, pts, r) => geo(key, () => new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts.map(p => new THREE.Vector3(...p))), 20, r, 6));

  function mission({ body, legL, legR, armL, armR }) {
    const white = mat('white', '#e6e6e1'), visor = goldVisor();
    add(body, pill(.017, .018), white, 0, .046, 0); add(body, ball(.0155), white, 0, .079, 0);
    add(body, ball(.0115), visor, 0, .08, .0085).scale.set(1, .85, .62);
    add(body, box(.026, .03, .013), mat('pack', '#bdbdb8'), 0, .05, -.018);
    for (const limb of [legL, legR, armL, armR]) add(limb, pill(.0058, .014), white, 0, -.012, 0);
  }

  let letters = null;
  function cccp() {   // red capitals on the helmet's white
    if (letters) return letters;
    const c = document.createElement('canvas'); c.width = 256; c.height = 72;
    const g = c.getContext('2d'); g.fillStyle = '#eceae3'; g.fillRect(0, 0, 256, 72);
    g.fillStyle = '#c4161c'; g.font = 'bold 56px Georgia, "Times New Roman", serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    [...'СССР'].forEach((ch, i) => g.fillText(ch, 62 + i * 44, 39));
    const t = keep(new THREE.CanvasTexture(c)); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
    return (letters = keep(new THREE.MeshStandardMaterial({ map: t, emissiveMap: t, emissive: '#ffffff', emissiveIntensity: .12, roughness: .35 })));
  }

  function soviet({ body, legL, legR, armL, armR }) {
    const orange = mat('su orange', '#e4621a', { roughness: .75 }), seam = mat('su seam', '#b9480f', { roughness: .8 });
    const helmet = mat('su helmet', '#eceae3', { roughness: .35 }), metal = mat('su metal', '#c3c0b6', { metalness: .75, roughness: .35 });
    const rubber = mat('su rubber', '#24211e', { roughness: .55 }), leather = mat('su leather', '#5a3a22'), cloth = mat('su hood', '#d9d2c2', { roughness: .9 });

    // the coverall: narrow at the hips, full across the chest, rounded into the shoulders
    const trunk = geo('su trunk', () => new THREE.LatheGeometry([[0, .024], [.0125, .026], [.0140, .034], [.0136, .042], [.0170, .053], [.0188, .060], [.0150, .0655], [.0085, .068]].map(([x, y]) => new THREE.Vector2(x, y)), 24));
    const FLAT = .8;   // chest to back is less than side to side
    add(body, trunk, orange).scale.z = FLAT;
    // long zip up the front, with its pull and the strap over the collar
    add(body, box(.0016, .031, .001), metal, 0, .046, .0142).rotation.x = .12;
    add(body, box(.009, .0028, .0012), seam, 0, .0635, .0138); add(body, ball(.0012, 8, 8), metal, .003, .0635, .0148);
    for (const s of [-1, 1]) {
      add(body, box(.0058, .0026, .0012), rubber, s * .0068, .0535, .0134).rotation.y = s * .42;    // the two chest openings
      add(body, box(.0072, .0068, .0016), seam, s * .0072, .0345, .0106).rotation.y = s * .55;       // hip pockets
      add(body, box(.0078, .0018, .0018), orange, s * .0072, .0385, .0110).rotation.y = s * .55;     // and their flaps
    }
    add(body, ring(.0137, .0013), seam, 0, .041, 0).rotation.x = Math.PI / 2;                        // waist gathering
    body.children.at(-1).scale.y = FLAT;
    // breathing hose up the right side of the chest, the valve at the throat, and the thin cable on the left
    add(body, hose('su hose', [[-.0120, .049, .0105], [-.0105, .059, .0150], [-.0065, .066, .0125], [-.004, .069, .0095]], .0019), rubber);
    add(body, rod(.0036, .0036, .0028), metal, -.0028, .0662, .0138).rotation.x = Math.PI / 2 - .25;
    add(body, ball(.0014, 8, 8), mat('su red', '#a3231c'), -.0022, .0605, .0155);
    add(body, hose('su cable', [[.0115, .0635, .0095], [.0100, .055, .0140], [.0075, .046, .0130]], .0006), cloth);

    // neck ring, then the helmet: a white shell with a wide round face window
    const HY = .083, R = .0168;
    add(body, rod(.0105, .0118, .006, 24), metal, 0, .0685, 0);
    add(body, ring(.0112, .0012), metal, 0, .0708, 0).rotation.x = Math.PI / 2;
    add(body, ball(R, 32, 24), helmet, 0, HY, 0);
    add(body, geo('su letters', () => new THREE.SphereGeometry(R * 1.008, 24, 8, Math.PI / 2 - .95, 1.9, .46, .56)), cccp(), 0, HY, 0);
    const FY = HY - .0046, FZ = .0159;
    add(body, geo('su opening', () => new THREE.CircleGeometry(.0104, 32)), mat('su inside', '#20232c', { roughness: .9 }), 0, FY, FZ);
    add(body, ring(.0074, .0022), cloth, 0, FY, FZ + .0002).scale.set(1, 1.08, .5);                 // the leather headset hood
    add(body, ball(.0062, 16, 12), mat('su skin', '#c89474'), 0, FY - .0006, FZ - .0016).scale.set(.95, 1.1, .7);
    for (const s of [-1, 1]) {
      add(body, ball(.0007, 6, 6), rubber, s * .0022, FY + .001, FZ + .0028);                       // eyes
      add(body, rod(.0014, .0014, .002, 10), leather, s * .0055, FY - .0058, FZ + .0012).rotation.x = Math.PI / 2;   // throat microphones
      add(body, rod(.0034, .0034, .0024, 16), metal, s * R, HY - .004, 0).rotation.z = Math.PI / 2;  // ear pivots of the visor
    }
    add(body, ring(.0108, .00135), metal, 0, FY, FZ + .0006);
    add(body, geo('su glass', () => new THREE.SphereGeometry(.0128, 24, 10, 0, Math.PI * 2, 0, .95).rotateX(Math.PI / 2)),
      glass(),
      0, FY, FZ - .0068);

    for (const [limb, side] of [[armL, -1], [armR, 1]]) {
      add(limb, ball(.0072), orange, -side * .0022, 0, 0);
      add(limb, pill(.0062, .0135), orange, 0, -.0105, 0);
      add(limb, ring(.0050, .0011), seam, 0, -.0195, 0).rotation.x = Math.PI / 2;                     // cuff
      add(limb, ball(.0052, 12, 10), leather, 0, -.0245, .0006).scale.set(.9, 1.15, 1);               // glove
      if (side < 0) add(limb, ring(.0060, .0009), mat('su blue', '#2f5f9e'), 0, -.0155, 0).rotation.x = Math.PI / 2;
    }
    for (const limb of [legL, legR]) {
      add(limb, pill(.0068, .010), orange, 0, -.0085, 0);
      add(limb, rod(.0062, .0058, .0095), rubber, 0, -.0202, 0);                                       // tall black boots
      add(limb, pill(.0047, .0055), rubber, 0, -.0243, .0032).rotation.x = Math.PI / 2;
    }
  }

  // a little national flag, for the shoulder
  const paintings = {
    us: g => { for (let i = 0; i < 13; i++) { g.fillStyle = i % 2 ? '#fff' : '#b22234'; g.fillRect(0, i * 64 / 13, 96, 64 / 13 + .5); } g.fillStyle = '#3c3b6e'; g.fillRect(0, 0, 42, 35); g.fillStyle = '#fff'; for (let y = 0; y < 4; y++) for (let x = 0; x < 6; x++) g.fillRect(4 + x * 6.4, 4 + y * 8, 2.5, 2.5); },
    ru: g => { ['#fff', '#0039a6', '#d52b1e'].forEach((c, i) => { g.fillStyle = c; g.fillRect(0, i * 64 / 3, 96, 64 / 3 + .5); }); },
    cn: g => { g.fillStyle = '#ee1c25'; g.fillRect(0, 0, 96, 64); g.fillStyle = '#ffde00'; const star = (x, y, r) => { g.beginPath(); for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, q = i % 2 ? r * .4 : r; g[i ? 'lineTo' : 'moveTo'](x + Math.cos(a) * q, y + Math.sin(a) * q); } g.fill(); }; star(17, 18, 11); for (const [x, y] of [[33, 7], [39, 15], [39, 26], [33, 34]]) star(x, y, 4); },
    in: g => { ['#ff9933', '#fff', '#138808'].forEach((c, i) => { g.fillStyle = c; g.fillRect(0, i * 64 / 3, 96, 64 / 3 + .5); }); g.strokeStyle = '#000080'; g.lineWidth = 2; g.beginPath(); g.arc(48, 32, 8, 0, Math.PI * 2); g.stroke(); },
  };
  function patch(code, parent, x, y, z, turn = 0) {
    let m = mats.get('patch ' + code);
    if (!m) {
      const c = document.createElement('canvas'); c.width = 96; c.height = 64; paintings[code](c.getContext('2d'));
      const t = keep(new THREE.CanvasTexture(c)); t.colorSpace = THREE.SRGBColorSpace;
      mats.set('patch ' + code, m = keep(new THREE.MeshStandardMaterial({ map: t, emissiveMap: t, emissive: '#ffffff', emissiveIntensity: .12, roughness: .7 })));
    }
    add(parent, geo('patch', () => new THREE.PlaneGeometry(.0084, .0056)), m, x, y, z).rotation.y = turn;
  }
  const flat = (o, x = Math.PI / 2) => { o.rotation.x = x; return o; };
  const glass = () => mat('su glass', '#cfe4ff', { metalness: .7, roughness: .06, transparent: true, opacity: .26, depthWrite: false, emissiveIntensity: 0 });
  const goldVisor = () => mat('gold', '#e0a944', { metalness: .95, roughness: .1, emissiveIntensity: .1 });
  // a face behind a window, for the helmets that have a clear front
  function face(body, y, z, r) {
    add(body, geo('opening ' + r, () => new THREE.CircleGeometry(r, 32)), mat('su inside', '#20232c', { roughness: .9 }), 0, y, z);
    add(body, ball(r * .6, 16, 12), mat('su skin', '#c89474'), 0, y - .0006, z - .0014).scale.set(.95, 1.1, .7);
    for (const s of [-1, 1]) add(body, ball(.0007, 6, 6), mat('su rubber', '#24211e'), s * .0022, y + .001, z + .0028);
    add(body, geo('su glass', () => new THREE.SphereGeometry(.0128, 24, 10, 0, Math.PI * 2, 0, .95).rotateX(Math.PI / 2)), glass(), 0, y, z - .0068);
  }

  // the big white moonwalking suits (American, Chinese) share their build
  function walker({ body, legL, legR, armL, armR }, c) {
    const white = mat('white', '#e6e6e1'), grey = mat('eva grey', '#a9aaa6'), trim = mat('trim ' + c.trim, c.trim), dark = mat('su rubber', '#24211e');
    add(body, pill(.0168, .017), white, 0, .046, 0).scale.z = .86;
    add(body, ball(.0182, 32, 24), white, 0, .0815, -.001);
    add(body, geo('eva visor', () => new THREE.SphereGeometry(.0186, 32, 18, 0, Math.PI * 2, 0, 1.02).rotateX(Math.PI / 2)), goldVisor(), 0, .0808, -.0004).scale.y = .86;
    flat(add(body, ring(.0158, .0012), grey, 0, .081, .0094), 0).scale.y = .86;
    flat(add(body, ring(.0112, .0017), c.ringMat || grey, 0, .0665, 0));
    add(body, box(.031, .040, .0145), white, 0, .0535, -.0205);                                       // life-support pack
    add(body, box(.027, .006, .012), grey, 0, .0758, -.0212);
    add(body, box(.016, .0105, .006), grey, 0, .0485, .0148);                                          // chest controls
    for (const [x, col] of [[-.0045, '#c23a2b'], [0, '#2f5f9e'], [.0045, '#c9c9c4']]) flat(add(body, rod(.0014, .0014, .0016, 10), mat('knob ' + col, col), x, .0505, .0181));
    for (const s of [-1, 1]) add(body, hose('eva hose ' + s, [[s * .007, .046, .0165], [s * .017, .040, .012], [s * .0155, .046, -.012]], .0016), mat('hose ' + c.hose, c.hose));
    flat(add(body, ring(.0145, .0014), c.stripes ? trim : grey, 0, .037, 0)).scale.y = .86;
    for (const [limb, side] of [[armL, -1], [armR, 1]]) {
      add(limb, ball(.0078), white, -side * .002, 0, 0);
      add(limb, pill(.0068, .0135), white, 0, -.0105, 0);
      if (c.stripes) flat(add(limb, ring(.0069, .0012), trim, 0, -.0062, 0));
      flat(add(limb, ring(.0060, .0014), grey, 0, -.0196, 0));
      add(limb, ball(.0056, 12, 10), mat('glove ' + c.glove, c.glove), 0, -.0248, .0006).scale.set(.9, 1.15, 1);
      if (side < 0) patch(c.flag, limb, -.0075, -.0022, 0, -Math.PI / 2);
    }
    patch(c.flag, body, .0085, .0605, .0149);
    for (const limb of [legL, legR]) {
      add(limb, pill(.0072, .010), white, 0, -.0085, 0);
      if (c.stripes) flat(add(limb, ring(.0073, .0012), trim, 0, -.0115, 0));
      add(limb, rod(.0064, .0066, .0085), white, 0, -.0198, 0);
      add(limb, pill(.0052, .0062), grey, 0, -.024, .0034).rotation.x = Math.PI / 2;
      add(limb, box(.0108, .0022, .0156), dark, 0, -.0282, .0032);
    }
  }
  const american = a => walker(a, { flag: 'us', trim: '#b22234', stripes: true, glove: '#8f9296', hose: '#2f5f9e' });
  const chinese = a => walker(a, { flag: 'cn', trim: '#c8161d', stripes: true, glove: '#c8161d', hose: '#d9d9d4', ringMat: mat('trim #c8161d', '#c8161d') });

  // the soft flight suits (Russian Sokol, Indian Gaganyaan): slim, a hooded helmet with a hinged window, no pack
  function flyer({ body, legL, legR, armL, armR }, c) {
    const suit = mat('flight ' + c.suit, c.suit, { roughness: .75 }), trim = mat('trim ' + c.trim, c.trim), shell = mat('su helmet', '#eceae3', { roughness: .35 });
    const metal = mat('su metal', '#c3c0b6', { metalness: .75, roughness: .35 }), glove = mat('glove ' + c.glove, c.glove), boot = mat('glove ' + c.boot, c.boot);
    add(body, geo('flight trunk', () => new THREE.LatheGeometry([[0, .024], [.0118, .026], [.0132, .034], [.0128, .042], [.0158, .053], [.0172, .060], [.0140, .0655], [.0085, .068]].map(([x, y]) => new THREE.Vector2(x, y)), 24)), suit).scale.z = .8;
    flat(add(body, ring(.0103, .0015), c.collar === 'trim' ? trim : metal, 0, .068, 0));
    add(body, ball(.0157, 32, 24), c.hood ? suit : shell, 0, .083, -.001);
    face(body, .0816, .0148, .0094);
    add(body, ring(.0100, .0016), c.windowRing === 'trim' ? trim : metal, 0, .0816, .0154);
    // the two seams that run from the shoulders down to the waist in a V, and the belt
    for (const s of [-1, 1]) add(body, hose(`flight v ${s}`, [[s * .0118, .0628, .0103], [s * .0062, .050, .0142], [s * .0012, .0405, .0114]], .0009), trim);
    flat(add(body, ring(.0131, .0012), trim, 0, .040, 0)).scale.y = .8;
    add(body, hose('flight air', [[-.009, .040, .0110], [-.017, .042, .008], [-.0165, .052, .002]], .0017), mat('hose ' + c.hose, c.hose));
    flat(add(body, rod(.0028, .0028, .0026, 14), mat('knob #2f5f9e', '#2f5f9e'), .0055, .046, .0133));
    patch(c.flag, body, .0068, .0568, .0145);
    for (const [limb, side] of [[armL, -1], [armR, 1]]) {
      add(limb, ball(.0068), suit, -side * .0022, 0, 0);
      add(limb, pill(.0058, .0138), suit, 0, -.0105, 0);
      flat(add(limb, ring(.0054, .0012), trim, 0, -.019, 0));
      add(limb, ball(.0050, 12, 10), glove, 0, -.0242, .0006).scale.set(.9, 1.15, 1);
      patch(c.flag, limb, side * .0064, -.0055, 0, side * Math.PI / 2);
    }
    for (const limb of [legL, legR]) {
      add(limb, pill(.0064, .012), suit, 0, -.0095, 0);
      flat(add(limb, ring(.0064, .0009), trim, 0, -.0125, 0));
      add(limb, rod(.0059, .0056, .0085), boot, 0, -.0208, 0);
      add(limb, pill(.0046, .0054), boot, 0, -.0245, .003).rotation.x = Math.PI / 2;
    }
  }
  const russian = a => flyer(a, { flag: 'ru', suit: '#e9e8e2', trim: '#1d4f9c', glove: '#3a3d44', boot: '#8d8f91', hose: '#1d4f9c', hood: true, windowRing: 'trim' });
  const indian = a => flyer(a, { flag: 'in', suit: '#ee7a1c', trim: '#2a2d33', glove: '#2a2d33', boot: '#2a2d33', hose: '#1f3f7a', collar: 'trim' });

  const HIP = .0395, UP = HIP - .027, NECK = .068, X = new THREE.Vector3(1, 0, 0);
  // bend a limb at `joint` (elbow or knee): soft tubes are deformed, hard things like gloves and boots swing with it
  function bend(limb, joint, angle, long) {
    for (const o of limb.children) {
      o.position.y *= long;
      if (o.geometry.userData.soft) {
        o.scale.y *= long;
        const src = o.geometry, key = `bent ${src.uuid} ${o.position.y.toFixed(5)} ${o.scale.y.toFixed(3)} ${joint} ${angle}`;
        o.geometry = geo(key, () => {
          const g = src.clone(), at = g.attributes.position;
          for (let i = 0; i < at.count; i++) {
            const y = o.position.y + at.getY(i) * o.scale.y - joint, z = at.getZ(i), w = Math.max(0, Math.min(1, (.004 - y) / .008)), a = angle * w;
            const ny = y * Math.cos(a) - z * Math.sin(a), nz = y * Math.sin(a) + z * Math.cos(a);
            at.setXYZ(i, at.getX(i), (ny + joint - o.position.y) / o.scale.y, nz);
          }
          g.computeVertexNormals(); g.userData.soft = false; return g;
        });
      } else if (o.position.y < joint) {
        const y = o.position.y - joint, z = o.position.z;
        o.position.y = joint + y * Math.cos(angle) - z * Math.sin(angle); o.position.z = y * Math.sin(angle) + z * Math.cos(angle);
        o.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(X, angle));
      }
    }
  }
  function shape({ body, legL, legR, armL, armR }) {
    // the helmet and everything on it, a good deal smaller about the neck
    const head = new THREE.Group(); head.position.y = NECK; head.scale.setScalar(.72);
    for (const o of [...body.children]) if (o.position.y >= .0668 && o.position.z > -.015) { o.position.y -= NECK; head.add(o); }
    body.add(head); body.position.y = UP;
    for (const leg of [legL, legR]) { bend(leg, -.019, .16, 1.36); leg.position.y = HIP; }
    for (const arm of [armL, armR]) { bend(arm, -.0125, -.38, 1.12); arm.position.y = .058 + UP; arm.rotation.z = arm.position.x * 6; }   // held a little out from the body
  }

  const SUITS = { mission, su: soviet, us: american, ru: russian, cn: chinese, in: indian };
  return {
    dress(astro, name) {
      if (astro.suit === name) return;
      for (const part of [astro.body, astro.legL, astro.legR, astro.armL, astro.armR]) part.clear();   // shapes and paints are shared, so nothing to free
      SUITS[name](astro); shape(astro); astro.suit = name;
    },
  };
}
