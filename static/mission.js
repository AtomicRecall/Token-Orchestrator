/* The Check is Mission Control: NASA's Building 30 (the Christopher C. Kraft Jr. Mission Control Center) at the Johnson
   Space Center in Houston, standing on the Earth. Nothing flies there: it talks to the agents by radio. */
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

const rad = d => d * Math.PI / 180;
// a longitude and latitude as a direction in the Earth's own frame (as in planets.js)
const onEarth = (lon, lat) => new THREE.Vector3(Math.cos(rad(lat)) * Math.cos(rad(lon)), Math.sin(rad(lat)), -Math.cos(rad(lat)) * Math.sin(rad(lon)));
export const HOUSTON = onEarth(-95.09, 29.56);

/* The building, modelled on photographs: the tall windowless block of 30 South with its penthouse and flag, the long low
   operations wing, the corner entrance with the name over it, the office wing with its rows of windows, all in pale panels
   split by dark vertical slits. The white radome stands next door; the steerable dish on the roof is ours, for the radio.
   It stands on y = 0, front to +z, about half a unit across. */
export function buildMissionControl(keep) {
  const root = new THREE.Group();
  const tex = (w, h, draw) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'), w, h);
    const t = keep(new THREE.CanvasTexture(c)); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
  };
  const mat = (color, o = {}) => keep(new THREE.MeshStandardMaterial({ color, roughness: .75, emissive: color, emissiveIntensity: .08, ...o }));
  const mapped = (map, glow = .17) => keep(new THREE.MeshStandardMaterial({ map, roughness: .8, emissive: '#ffffff', emissiveMap: map, emissiveIntensity: glow }));
  const add = (geo, m, x = 0, y = 0, z = 0, parent = root) => { const o = new THREE.Mesh(keep(geo), m); o.position.set(x, y, z); parent.add(o); return o; };
  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d), rod = (a, b, h, n = 16) => new THREE.CylinderGeometry(a, b, h, n);

  const facade = (w, h) => mapped(tex(Math.round(w * 4000), Math.round(h * 4000), (g, W, H) => {
    g.fillStyle = '#ddd7c9'; g.fillRect(0, 0, W, H);
    for (let i = 0; i < 60; i++) { g.fillStyle = `rgba(110,100,80,${Math.random() * .06})`; g.fillRect(Math.random() * W, 0, 2 + Math.random() * 12, H); }
    const n = Math.max(2, Math.round(w / .0125)), s = W / n;
    for (let i = 0; i <= n; i++) { g.fillStyle = '#39362f'; g.fillRect(i * s - 3, H * .08, 6, H * .92); }
    g.fillStyle = '#b8b09e'; g.fillRect(0, 0, W, H * .06); g.fillStyle = 'rgba(60,55,45,.5)'; g.fillRect(0, H * .06, W, 3);
  }));
  const offices = (w, h) => mapped(tex(Math.round(w * 4000), Math.round(h * 4000), (g, W, H) => {
    g.fillStyle = '#ddd7c9'; g.fillRect(0, 0, W, H);
    for (let r = 0; r < 3; r++) for (let x = 6; x < W - 20; x += 30) { g.fillStyle = (x * 7 + r * 13) % 5 ? '#26323c' : '#e8c987'; g.fillRect(x, H * (.12 + r * .3), 22, H * .17); }
  }), .14);
  const roof = mat('#a9a59b'), grey = mat('#7f8286', { metalness: .4, roughness: .5 }), white = mat('#eeeeea', { roughness: .45 }), dark = mat('#26282b');
  const block = (w, h, d, x, z, skin = facade) => { const a = skin(w, h), b = skin(d, h); return add(box(w, h, d), [b, b, roof, roof, a, a], x, h / 2, z); };

  // the grounds: a lawn that is level under the buildings and bends down to meet the round world, car park, drive, trees
  const fall = r => { const k = Math.max(0, Math.min(1, (r - .19) / .15)); return -(r * r / 2.3 + .034) * k * k * (3 - 2 * k); };
  add(new THREE.LatheGeometry(Array.from({ length: 25 }, (_, i) => new THREE.Vector2(.36 * (1 - i / 24), fall(.36 * (1 - i / 24)))), 72), mat('#4a6f33', { roughness: 1 }));
  add(box(.15, .002, .07), mat('#3d3f42'), -.12, .001, .145);
  add(box(.38, .002, .014), mat('#4a4c4f'), 0, .001, .1);
  const paint = ['#c9ccd0', '#8f1f1f', '#23406e', '#e9e9e6', '#2a2b2d'].map(c => mat(c, { roughness: .35 }));
  for (let r = 0; r < 3; r++) for (let i = 0; i < 13; i++) if ((i * 5 + r * 3) % 7) add(box(.0045, .0035, .009), paint[(i * 3 + r) % 5], -.186 + i * .011, .0035, .12 + r * .023);
  const leaf = [mat('#2c4f22', { roughness: 1 }), mat('#3b6129', { roughness: 1 })], trunk = mat('#4b3a28');
  for (let i = 0; i < 34; i++) {
    const a = i * 2.4, r = .195 + (i % 5) * .014, x = Math.cos(a) * r, z = Math.sin(a) * r, s = .008 + (i % 4) * .0018;
    if (z > .08 && x < -.02) continue;   // not in the car park
    const y = fall(r); add(rod(.0012, .0016, .012, 6), trunk, x, y + .006, z); add(new THREE.IcosahedronGeometry(s, 1), leaf[i % 2], x, y + .012 + s * .6, z);
  }

  // Building 30: the tall south block, the low operations wing, the entrance between them, the offices behind
  block(.135, .098, .1, -.085, .03);
  add(box(.042, .016, .03), mat('#bdb5a4'), -.095, .106, .02);
  block(.19, .056, .12, .085, 0);
  block(.04, .062, .022, -.002, .068);
  block(.17, .042, .06, .07, -.105, offices);
  block(.05, .05, .07, -.17, .0);
  add(box(.022, .012, .002), dark, .0, .006, .08); add(box(.03, .002, .014), grey, 0, .0135, .084);   // the doors and their canopy
  for (let i = 0; i < 9; i++) add(box(.012, .007, .009), i % 3 ? grey : white, .015 + (i % 5) * .034, .0595, i < 5 ? -.03 : .012);   // plant on the roof
  const sign = tex(1024, 256, (g, W, H) => {
    g.fillStyle = '#f1efe8'; g.fillRect(0, 0, W, H); g.fillStyle = '#23241f'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = '600 88px Georgia, serif'; g.fillText('Christopher C. Kraft, Jr.', W / 2, H * .3, W * .94); g.fillText('Mission Control Center', W / 2, H * .72, W * .94);
  });
  add(new THREE.PlaneGeometry(.038, .0095), mapped(sign, .25), -.002, .05, .0795);
  const lawnSign = tex(1024, 320, (g, W, H) => {
    g.fillStyle = '#e9e7e0'; g.fillRect(0, 0, W, H); g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillStyle = '#d8231f'; g.font = '800 170px Arial, sans-serif'; g.fillText('NASA', W / 2, H * .36); g.fillStyle = '#23241f'; g.font = '600 74px Arial, sans-serif'; g.fillText('Johnson Space Center', W / 2, H * .8);
  });
  const plain = mat('#dcd9d0');
  add(box(.07, .022, .006), [plain, plain, plain, plain, mapped(lawnSign, .3), plain], .09, .012, .165);
  // the flag on the penthouse
  const flag = tex(380, 200, (g, W, H) => {
    for (let i = 0; i < 13; i++) { g.fillStyle = i % 2 ? '#f4f2ec' : '#b22234'; g.fillRect(0, i * H / 13, W, H / 13 + 1); }
    g.fillStyle = '#3c3b6e'; g.fillRect(0, 0, W * .4, H * 7 / 13); g.fillStyle = '#fff';
    for (let r = 0; r < 9; r++) for (let c = 0; c < (r % 2 ? 5 : 6); c++) { g.beginPath(); g.arc(W * .4 * (c * 2 + (r % 2 ? 2 : 1)) / 12, H * 7 / 13 * (r + 1) / 10, 3.4, 0, 7); g.fill(); }
  });
  add(rod(.0007, .0009, .05, 6), white, -.095, .139, .02);
  const flagM = mapped(flag, .2); flagM.side = THREE.DoubleSide;
  const cloth = new THREE.Group(); cloth.position.set(-.095, .156, .02); root.add(cloth);
  add(new THREE.PlaneGeometry(.026, .0137).translate(.0135, 0, 0), flagM, 0, 0, 0, cloth);
  // the radome next door
  block(.045, .062, .045, .2, -.05, (w, h) => mat('#aab4b8', { metalness: .3 }));
  add(new THREE.SphereGeometry(.018, 24, 16), white, .2, .078, -.05);

  // the dish on the tall block: `dish` turns to face whoever is on the air (+z is its beam)
  add(rod(.004, .008, .022, 12), grey, -.05, .108, .04);
  const dish = new THREE.Group(); dish.position.set(-.05, .128, .04); root.add(dish);
  const bowl = Array.from({ length: 13 }, (_, i) => new THREE.Vector2(i / 12 * .034, (i / 12) ** 2 * .013));
  const dishM = mat('#f2f2ee', { side: THREE.DoubleSide, roughness: .4 });
  add(new THREE.LatheGeometry(bowl, 40).rotateX(Math.PI / 2), dishM, 0, 0, 0, dish);
  add(rod(.006, .004, .01, 12).rotateX(Math.PI / 2), grey, 0, 0, -.004, dish);
  for (let i = 0; i < 3; i++) {   // the struts that hold the feed at the focus
    const a = i * Math.PI * 2 / 3, from = new THREE.Vector3(Math.cos(a) * .03, Math.sin(a) * .03, .0105), to = new THREE.Vector3(0, 0, .03), d = to.clone().sub(from);
    const s = add(rod(.0006, .0006, d.length(), 5), grey, 0, 0, 0, dish); s.position.copy(from).addScaledVector(d, .5); s.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize());
  }
  const feedM = mat('#ffb070', { emissiveIntensity: .3 }); add(new THREE.SphereGeometry(.0032, 12, 8), feedM, 0, 0, .03, dish);
  const lampM = mat('#ff3b30', { emissiveIntensity: 1.2 }); add(new THREE.SphereGeometry(.0016, 8, 6), lampM, -.095, .165, .02);   // aircraft warning light

  return {
    root, dish, height: .165,
    update(t, onAir) {
      cloth.rotation.y = Math.sin(t * 1.9) * .22;
      lampM.emissiveIntensity = Math.sin(t * 3) > .4 ? 2.4 : .25;
      feedM.emissiveIntensity = onAir * (2 + Math.sin(t * 22)) + .2;
    },
  };
}

/* The radio link: a travelling sine wave along the line from the dish to whoever is on the air, with wavefronts (caps of
   expanding spheres) running along it. `dishAt(out)` is where the dish is; the far end is passed with each signal. */
export function createRadio({ scene, camera, keep, dishAt, sunR }) {
  const N = 1100, WAVES = 40;
  const geo = keep(new THREE.BufferGeometry()), pos = new Float32Array(N * 3), col = new Float32Array(N * 3);
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const line = new THREE.Line(geo, keep(new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })));
  line.frustumCulled = false; line.visible = false; scene.add(line);
  const capGeo = keep(new THREE.SphereGeometry(1, 48, 12, 0, Math.PI * 2, 0, .75).translate(0, -1, 0));
  const waves = Array.from({ length: WAVES }, () => {
    const m = keep(new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
      uniforms: { c: { value: new THREE.Color() }, a: { value: 0 } },
      vertexShader: 'varying vec3 n, v; varying float r; void main(){ vec4 p = modelViewMatrix*vec4(position,1.); n = normalize(normalMatrix*normal); v = normalize(-p.xyz); r = -position.y/.268; gl_Position = projectionMatrix*p; }',
      fragmentShader: 'uniform vec3 c; uniform float a; varying vec3 n, v; varying float r; void main(){ float f = pow(1.-abs(dot(normalize(n),normalize(v))), 3.); gl_FragColor = vec4(c, a*(f*1.5 + smoothstep(.86,1.,r)*.8 + .04)); }',
    }));
    const mesh = new THREE.Mesh(capGeo, m); mesh.visible = false; mesh.frustumCulled = false; scene.add(mesh);
    return { mesh, m, t: 1, dur: 0, out: true };
  });
  const curve = new THREE.QuadraticBezierCurve3(new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3());
  const signals = [], color = new THREE.Color('#a3cc8c'), want = new THREE.Color('#a3cc8c');
  const p = new THREE.Vector3(), tan = new THREE.Vector3(), side = new THREE.Vector3(), UP = new THREE.Vector3(0, 1, 0), seg = new THREE.Line3(), O = new THREE.Vector3(), near = new THREE.Vector3();
  let far = null, level = 0, hold = 0, next = 0, idle = 0, flip = false;

  // both are drawn finer near the dish, so the wave reads as a wave from the lawn as well as from across the system
  const TIGHT = .07, OPEN = .16, LONG = 1.6, dLong = (LONG - TIGHT) / OPEN;   // wavelength: tight at the dish, opening out to LONG
  const phase = d => d < dLong ? Math.log(1 + d * OPEN / TIGHT) / OPEN : Math.log(LONG / TIGHT) / OPEN + (d - dLong) / LONG;
  const along = (out, k) => Math.pow(out ? k : 1 - k, 2.2);   // where a wavefront is after a share k of its trip: slow by the dish
  function wave(out, c, dur) {
    const w = waves[next]; next = (next + 1) % WAVES;
    w.t = 0; w.dur = dur; w.out = out; w.m.uniforms.c.value.copy(c);
  }
  function shape() {
    dishAt(curve.v0); far(curve.v2);
    // straight, unless the Sun is in the way: then it bows over the top
    seg.set(curve.v0, curve.v2); const gap = seg.closestPointToPoint(O, true, near).length();
    curve.v1.addVectors(curve.v0, curve.v2).multiplyScalar(.5);
    const k = Math.max(0, 1 - gap / (sunR * 2.6)); curve.v1.y += k * k * (3 - 2 * k) * sunR * 5;
  }
  function drop(s) { if (s.tag) { s.tag.removeFromParent(); s.tag.element.remove(); } }
  return {
    get level() { return level; },
    get far() { return far; },
    tune(end) { far = end; },
    // one message: out = from Mission Control
    send(end, out, { color: c, dur = 1.8, label, done } = {}) {
      far = end; hold = dur + 2.5; want.set(c || '#a3cc8c');
      let tag = null;
      if (label) { const el = document.createElement('div'); el.className = 'spkt'; el.textContent = String(label).slice(0, 40); tag = new CSS2DObject(el); tag.center.set(.5, 1.8); scene.add(tag); }
      signals.push({ t: 0, dur, out, c: new THREE.Color(want), sent: 0, tag, done });
    },
    update(dt, t, busy) {
      hold = Math.max(busy ? 1 : 0, hold - dt);
      level += ((far && hold > 0 ? 1 : 0) - level) * Math.min(1, dt * 2.2);
      if (!far || level < .01) { line.visible = false; for (const w of waves) w.mesh.visible = false; if (!signals.length) return; }
      shape(); color.lerp(want, Math.min(1, dt * 4)); line.visible = true;
      const L = curve.v0.distanceTo(curve.v2);
      for (let i = 0; i < N; i++) {
        const s = Math.pow(i / (N - 1), 2.2), d = s * L; curve.getPoint(s, p); tan.subVectors(curve.v2, curve.v0);
        side.subVectors(camera.position, p).cross(tan).normalize();   // the wave always lies flat to the eye
        const amp = Math.min(.42, d * .1) * Math.min(1, (L - d) * .4), carrier = Math.sin((phase(d) - t * 1.6) * Math.PI * 2);
        p.addScaledVector(side, amp * carrier * (.6 + .4 * Math.sin(s * 23 - t * 5)));
        p.toArray(pos, i * 3);
        const v = level * (.62 + .3 * Math.sin(s * 23 - t * 5)); col[i * 3] = color.r * v; col[i * 3 + 1] = color.g * v; col[i * 3 + 2] = color.b * v;
      }
      geo.attributes.position.needsUpdate = geo.attributes.color.needsUpdate = true;
      for (let i = signals.length - 1; i >= 0; i--) {
        const s = signals[i]; s.t += dt;
        while (s.sent < 5 && s.t >= s.sent * .16) { wave(s.out, s.c, s.dur); s.sent++; }   // a message is a packet of five wavefronts
        const k = Math.min(1, s.t / s.dur);
        if (s.tag) curve.getPoint(along(s.out, k), s.tag.position);
        if (s.t >= s.dur) { signals.splice(i, 1); drop(s); try { s.done && s.done(); } catch (err) { console.error('radio', err); } }
      }
      if (busy && !signals.length && (idle -= dt) <= 0) { idle = .4; flip = !flip; wave(flip, color, 3); }   // telemetry, both ways, while the check runs
      for (const w of waves) {
        if (w.t >= 1) { w.mesh.visible = false; continue; }
        w.t += dt / w.dur; const s = along(w.out, Math.min(1, w.t)); if (w.t >= 1) { w.mesh.visible = false; continue; }
        curve.getPoint(s, w.mesh.position); curve.getTangent(s, tan); if (!w.out) tan.negate();
        w.mesh.quaternion.setFromUnitVectors(UP, tan.normalize());
        w.mesh.scale.setScalar(.02 + Math.min(1.7, s * L * .2));
        w.m.uniforms.a.value = Math.min(1, level + .3) * Math.min(1, w.t * 14) * Math.min(1, (1 - w.t) * 8); w.mesh.visible = true;
      }
    },
    destroy() { for (const s of signals.splice(0)) { drop(s); try { s.done && s.done(); } catch { } } },
  };
}
