/* Life on the worlds the message visits. Every landing adds a building (and so does a long stay), and what has been
   built stays, remembered in this browser. The crew, meanwhile, talk. */
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

export const MAX_BUILDINGS = 30;
const KEY = 'to-colony';
const read = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };

export function createColonies(keep = x => x) {
  const data = read(), built = {};   // data: id -> { n, at: [x, y, z] in the ground's own frame }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(data)); } catch { } };
  const geos = new Map(), mats = new Map();
  const geo = (k, make) => geos.get(k) || geos.set(k, keep(make())).get(k);
  const mat = (k, color, o = {}) => mats.get(k) || mats.set(k, keep(new THREE.MeshStandardMaterial({ color, roughness: .6, emissive: color, emissiveIntensity: .09, ...o }))).get(k);
  const add = (g, shape, m, x = 0, y = 0, z = 0) => { const o = new THREE.Mesh(shape, m); o.position.set(x, y, z); g.add(o); return o; };
  const box = (w, h, d) => geo(`b${w},${h},${d}`, () => new THREE.BoxGeometry(w, h, d));
  const rod = (a, b, h, n = 16) => geo(`r${a},${b},${h},${n}`, () => new THREE.CylinderGeometry(a, b, h, n));
  const dome = r => geo('d' + r, () => new THREE.SphereGeometry(r, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2));
  const ball = r => geo('s' + r, () => new THREE.SphereGeometry(r, 16, 12));
  const white = () => mat('white', '#dcdbd5'), grey = () => mat('grey', '#83878c', { metalness: .4 }), dark = () => mat('dark', '#2b2e33');
  const panel = () => mat('panel', '#1d3f86', { metalness: .6, roughness: .25, emissiveIntensity: .25 });
  const lamp = () => mat('lamp', '#ffd27a', { emissiveIntensity: 1.4 }), red = () => mat('red', '#e23b2e', { emissiveIntensity: 1.2 });
  const glass = () => mat('glass', '#8fe0c0', { transparent: true, opacity: .42, depthWrite: false, roughness: .1 });

  // each stands on y = 0, a few hundredths across: astronauts are about .11 tall
  const KINDS = {
    hab: g => { add(g, dome(.07), white()); add(g, box(.035, .04, .04), grey(), 0, .02, .072); add(g, box(.018, .028, .002), lamp(), 0, .016, .093); },
    solar: g => { for (const x of [-.05, .05]) { add(g, rod(.004, .004, .05, 6), grey(), x, .025, 0); add(g, box(.085, .003, .055), panel(), x, .054, 0).rotation.x = -.6; } },
    lamp: g => { add(g, rod(.003, .005, .12, 6), grey(), 0, .06, 0); add(g, ball(.011), lamp(), 0, .123, 0); },
    module: g => { add(g, rod(.036, .036, .13), white(), 0, .042, 0).rotation.z = Math.PI / 2; for (const x of [-.045, .045]) add(g, box(.012, .016, .08), dark(), x, .008, 0); for (const x of [-.03, 0, .03]) add(g, box(.014, .012, .002), lamp(), x, .047, .036); },
    dish: g => { add(g, rod(.006, .012, .07, 8), grey(), 0, .035, 0); const d = add(g, geo('dish', () => new THREE.SphereGeometry(.05, 24, 8, 0, Math.PI * 2, 0, .9).rotateX(Math.PI)), white(), 0, .112, 0); d.rotation.x = .7; add(g, rod(.0015, .0015, .045, 6), dark(), 0, .09, .018).rotation.x = .7; },
    greenhouse: g => { add(g, rod(.066, .07, .012, 24), grey(), 0, .006, 0); add(g, dome(.062), glass(), 0, .012, 0); for (let i = 0; i < 6; i++) add(g, ball(.012), mat('leaf', '#3f9a45'), Math.cos(i * 1.05) * .03, .022, Math.sin(i * 1.05) * .03); },
    tank: g => { for (const x of [-.028, .028]) { add(g, rod(.022, .022, .085), white(), x, .048, 0); add(g, dome(.022), grey(), x, .09, 0); add(g, box(.008, .012, .008), dark(), x, .006, 0); } add(g, box(.056, .008, .008), red(), 0, .06, 0); },
    rover: g => { add(g, box(.08, .022, .046), white(), 0, .033, 0); add(g, box(.034, .022, .042), dark(), .014, .054, 0); for (const x of [-.03, 0, .03]) for (const z of [-.027, .027]) add(g, rod(.014, .014, .01, 12), dark(), x, .014, z).rotation.x = Math.PI / 2; add(g, rod(.0015, .0015, .06, 6), grey(), -.032, .074, 0); },
    tower: g => { for (let i = 0; i < 4; i++) add(g, box(.04 - i * .007, .004, .04 - i * .007), grey(), 0, .03 + i * .045, 0); for (const [x, z] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) add(g, rod(.002, .003, .19, 5), grey(), x * .012, .095, z * .012); add(g, ball(.008), red(), 0, .2, 0); },
    pad: g => { add(g, rod(.085, .09, .008, 32), dark(), 0, .004, 0); add(g, geo('ring', () => new THREE.TorusGeometry(.055, .004, 6, 32).rotateX(Math.PI / 2)), lamp(), 0, .009, 0); },
  };
  const ORDER = ['hab', 'solar', 'lamp', 'module', 'dish', 'lamp', 'hab', 'rover', 'greenhouse', 'tank', 'solar', 'module', 'tower', 'lamp', 'hab', 'solar', 'pad', 'greenhouse', 'module', 'rover', 'tank', 'hab', 'dish', 'solar', 'lamp', 'module', 'tower', 'greenhouse', 'hab', 'pad'];

  const UP = new THREE.Vector3(0, 1, 0), axis = new THREE.Vector3(), dir = new THREE.Vector3(), turn = new THREE.Quaternion();
  // building i of a colony: spiralling outwards from the landing site, clear of the rocket
  function put(id, i, ground, R, height, born) {
    const at = new THREE.Vector3().fromArray(data[id].at), far = (.27 + .34 * Math.sqrt(i / MAX_BUILDINGS)) / R;
    axis.set(0, 1, 0); if (Math.abs(at.y) > .9) axis.set(1, 0, 0);
    axis.cross(at).normalize().applyAxisAngle(at, i * 2.39996);
    dir.copy(at).applyAxisAngle(axis, far);
    const g = new THREE.Group(); KINDS[ORDER[i]](g);
    g.position.copy(dir).multiplyScalar(1 + (height ? height(dir) : 0) - .006 / R);   // the ground is a unit ball, scaled to R
    g.quaternion.setFromUnitVectors(UP, dir).multiply(turn.setFromAxisAngle(UP, i * 1.9));
    g.userData = { born, size: 1 / R };
    g.scale.setScalar(born ? .001 : 1 / R);
    ground.add(g); (built[id] ||= []).push(g);
  }

  return {
    anchor: id => data[id]?.at ? new THREE.Vector3().fromArray(data[id].at) : null,
    count: id => data[id]?.n || 0,
    // put up what was already built (on opening the view)
    restore(id, ground, R, height) { const d = data[id]; if (!d?.at || built[id]) return; for (let i = 0; i < Math.min(d.n, MAX_BUILDINGS); i++) put(id, i, ground, R, height, 0); },
    // one more building; the first one also fixes where this colony is
    grow(id, ground, R, height, site, now) {
      const d = data[id] ||= { n: 0, at: null };
      if (!d.at) d.at = site.toArray();
      if (d.n >= MAX_BUILDINGS) return;
      put(id, d.n, ground, R, height, now || 1e-3); d.n++; save();
    },
    update(now) {   // new ones rise out of the ground
      for (const list of Object.values(built)) for (const g of list) if (g.userData.born) {
        const k = Math.min(1, (now - g.userData.born) / 2500);
        g.scale.setScalar(Math.max(.001, k * k * (3 - 2 * k)) * g.userData.size);
        if (k >= 1) g.userData.born = 0;
      }
    },
  };
}

/* ------------------------------------------------------------------ the crew's conversations */
const TALK = {
  new: [
    ['Ugh, I hate this fucking place.', 'You hated the last one too, you miserable shit.'],
    ['There is jack shit out here.', 'That is why they sent us, genius.'],
    ['Who parked on this goddamn rock?', 'You did, dumbass.'],
    ['My ass is frozen solid.', 'Nobody wants a report on your ass, Steve.'],
    ['Smells like burnt shit in this suit.', "That ain't the suit."],
  ],
  cozy: [
    ['This place feels kinda cozy, not gonna lie.', 'Fuck me, you are right. It does.'],
    ['Look at all this shit we built.', '"We"? You planted one fucking lamp.'],
    ['I could retire here.', 'You could retire anywhere, you lazy bastard.'],
    ['Honestly? Best damn rock in the system.', "Don't jinx it, asshole."],
    ['Who left the greenhouse open again?', 'Oh shit.', 'Those were MY fucking tomatoes!'],
  ],
  waiting: [
    ['Fuck, when are we leaving this place?', 'When the AI finishes thinking, so… never.'],
    ['Still waiting? Are you shitting me?', 'It said "almost done" an hour ago, the liar.'],
    ['How many goddamn tokens does it need?', 'All of them. Every last fucking one.'],
    ['I swear if it says "Great question!" one more time…', 'I will walk into the fucking void.'],
    ['My kids are gonna be grown by the time we leave.', 'You do not have kids.', 'At this rate I fucking will.'],
  ],
  any: [
    ['Did you just fart in the suit?', 'Fuck off.', "That's a yes."],
    ['I dropped the goddamn wrench again.', 'Low gravity, moron. It will be back Tuesday.'],
    ['That flag is crooked as hell.', 'Then YOU plant the bastard.'],
    ['I miss pizza so fucking much.', 'Shut up. Shut the fuck up. I was coping.'],
    ['Is that thing supposed to be beeping?', 'Is WHAT supposed to be— oh, shit.'],
    ['Houston, this place sucks balls.', 'Houston hung up on you ages ago.'],
  ],
  leaving: [['Finally! Get me off this fucking rock!'], ['Move your ass, we are leaving!'], ['Wait for me, you bastards!'], ['So long, shithole.']],
};
const pick = list => list[Math.floor(Math.random() * list.length)];
const SAY_MS = 3400, GAP_MS = 2100;

export function createBanter(crew) {
  for (const a of crew) {
    const el = document.createElement('div'); el.className = 'sbub';
    a.bubble = new CSS2DObject(el); a.bubble.position.set(0, .135, 0); a.bubble.visible = false; a.g.add(a.bubble); a.until = 0;
  }
  let queue = [], next = 0, landed = 0, last = null, leaving = false;
  const say = (a, text, now) => { a.bubble.element.textContent = text; a.until = now + SAY_MS; };
  const out = () => crew.filter(a => a.g.visible && a.state !== 'off');
  return {
    // every frame: `near` is whether the camera is close enough to make anyone out
    update(now, { onPlanet, buildings, near }) {
      const here = out();
      if (!onPlanet || !here.length) { queue = []; landed = 0; leaving = false; }
      else {
        landed ||= now; next ||= now + 2500;
        if (here.some(a => a.state === 'board')) {
          if (!leaving) { leaving = true; queue = []; say(pick(here), pick(TALK.leaving)[0], now); }
        } else {
          leaving = false;
          if (!queue.length && now >= next && here.length > 1) {
            const mood = now - landed > 25000 && Math.random() < .6 ? TALK.waiting : Math.random() < .35 ? TALK.any : buildings >= 6 ? TALK.cozy : TALK.new;
            let lines = pick(mood); if (lines === last) lines = pick(TALK.any); last = lines;
            const first = pick(here), second = pick(here.filter(a => a !== first));
            queue = lines.map((text, i) => ({ text, who: i % 2 ? second : first, at: now + i * GAP_MS }));
            next = now + lines.length * GAP_MS + 3500 + Math.random() * 4000;
          }
          while (queue.length && now >= queue[0].at) { const q = queue.shift(); if (here.includes(q.who)) say(q.who, q.text, now); }
        }
      }
      for (const a of crew) a.bubble.visible = near && now < a.until;
    },
  };
}
