/* The flag the astronauts plant (Settings → Appearance), remembered in this browser.
   '' = the mission flag, 'su' = Soviet Union (flag-su.png), 'custom' = the user's own image, else a country code:
   those pictures come from flagcdn.com, which only ever sees the code. */
export const FLAG_W = 240, FLAG_H = 152;

const CODES = ('ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bl bm bn bo bq br bs bt bv bw by bz ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz ' +
  'de dj dk dm do dz ec ee eg eh er es et fi fj fk fm fo fr ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ' +
  'ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mf mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz na nc ne nf ng ni nl no np nr nu nz om ' +
  'pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw sa sb sc sd se sg sh si sj sk sl sm sn so sr ss st sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ' +
  'ua ug um us uy uz va vc ve vg vi vn vu wf ws xk ye yt za zm zw').split(' ');
const EXTRA = [['eu', 'European Union'], ['un', 'United Nations'], ['gb-eng', 'England'], ['gb-sct', 'Scotland'], ['gb-wls', 'Wales'], ['gb-nir', 'Northern Ireland']];

export function countries() {   // [code, name], by name
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  return [...CODES.map(c => [c, names.of(c.toUpperCase()) || c.toUpperCase()]), ...EXTRA].sort((a, b) => a[1].localeCompare(b[1]));
}

export const flagChoice = () => { try { return localStorage.getItem('to-flag') || ''; } catch { return ''; } };

function mission(g, w, h) {   // white, orange bands and an envelope: your message was here
  g.fillStyle = '#f6f4ee'; g.fillRect(0, 0, w, h);
  g.save(); g.scale(w / 96, h / 60);
  g.fillStyle = '#e8672c'; g.fillRect(0, 0, 96, 7); g.fillRect(0, 53, 96, 7);
  g.strokeStyle = '#e8672c'; g.lineWidth = 4; g.lineJoin = 'round'; g.strokeRect(30, 19, 36, 24);
  g.beginPath(); g.moveTo(30, 19); g.lineTo(48, 33); g.lineTo(66, 19); g.stroke();
  g.restore();
}

// a picture of any shape, whole, against the pole side; what it does not cover stays see-through
function fit(g, img, w, h) {
  const k = Math.min(w / img.width, h / img.height);
  g.clearRect(0, 0, w, h); g.drawImage(img, 0, (h - img.height * k) / 2, img.width * k, img.height * k);
}

const load = src => new Promise((ok, no) => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => ok(i); i.onerror = no; i.src = src; });

/* paint the chosen flag into a canvas; `done` runs each time the picture changes. Falls back to the mission flag. */
export async function paintFlag(canvas, done = () => {}) {
  const g = canvas.getContext('2d'), { width: w, height: h } = canvas, want = flagChoice();
  canvas.dataset.want = want;
  if (!want) { mission(g, w, h); done(); return true; }
  try {
    const img = await load(want === 'su' ? 'flag-su.png' : want === 'custom' ? localStorage.getItem('to-flag-img') : `https://flagcdn.com/w320/${want}.png`);
    if (canvas.dataset.want !== want) return true;   // changed again while loading
    fit(g, img, w, h); done(); return true;
  } catch {
    if (canvas.dataset.want === want) { mission(g, w, h); done(); }
    return false;
  }
}

export async function saveOwnFlag(file) {   // the user's image, shrunk to flag size and kept in this browser
  const url = URL.createObjectURL(file);
  try {
    const img = await load(url), k = Math.min(1, FLAG_W / img.width, FLAG_H / img.height), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    localStorage.setItem('to-flag-img', c.toDataURL('image/png')); localStorage.setItem('to-flag', 'custom');
  } finally { URL.revokeObjectURL(url); }
}

/* ------------------------------------------------------------------ the picker in Settings: every flag as a picture,
   with a search box and filters by region and first letter */
const REGIONS = {
  Africa: 'dz ao bj bw bf bi cv cm cf td km cg cd ci dj eg gq er sz et ga gm gh gn gw io ke ls lr ly mg mw ml mr mu yt ma mz na ne ng re rw sh st sn sc sl so za ss sd tz tg tn ug eh zm zw',
  Americas: 'ai ag ar aw bs bb bz bm bo bq br ca ky cl co cr cu cw dm do ec sv fk gf gl gd gp gt gy ht hn jm mq mx ms ni pa py pe pr bl kn lc mf pm vc sx sr tt tc us uy ve vg vi',
  Asia: 'af am az bh bd bt bn kh cn cy ge hk in id ir iq il jp jo kz kw kg la lb mo my mv mn mm np kp om pk ps ph qa sa sg kr lk sy tw tj th tl tr tm ae uz vn ye',
  Europe: 'su eu ax al ad at by be ba bg hr cz dk ee fo fi fr de gi gr gg va hu is ie im it je xk lv li lt lu mt md mc me nl mk no pl pt ro ru sm rs sk si es sj se ch ua gb gb-eng gb-sct gb-wls gb-nir',
  Oceania: 'as au cc cx ck fj pf gu ki mh fm nr nc nz nu nf mp pw pg pn ws sb tk to tv um vu wf',
};
const regionOf = code => Object.keys(REGIONS).find(r => REGIONS[r].split(' ').includes(code)) || 'Other';
const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();   // Åland is found under A

export function createPicker(el) {   // el: { seen, button, name, panel, find, regions, letters, grid, count, note, file }
  const all = [['', 'Mission flag'], ['su', 'Soviet Union'], ...countries()];
  let region = '', letter = '';

  const tiles = all.map(([code, name]) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'ftile'; b.title = name; b.dataset.code = code;
    let pic;
    if (code === '') { pic = document.createElement('canvas'); pic.width = FLAG_W; pic.height = FLAG_H; mission(pic.getContext('2d'), FLAG_W, FLAG_H); }
    else { pic = new Image(); pic.loading = 'lazy'; pic.alt = ''; pic.src = code === 'su' ? 'flag-su.png' : `https://flagcdn.com/w80/${code}.png`; }
    const label = document.createElement('span'); label.textContent = name; b.append(pic, label);
    b.onclick = () => choose(code);
    return { b, code, name, key: plain(name), region: code ? regionOf(code) : 'Other' };
  });
  const own = document.createElement('button'); own.type = 'button'; own.className = 'ftile own';
  own.innerHTML = '<i>+</i><span>Upload your own</span>'; own.onclick = () => el.file.click();
  el.grid.append(own, ...tiles.map(t => t.b));

  const chips = (box, list, get, set) => {
    for (const [value, text] of list) {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = text; b.dataset.v = value;
      b.onclick = () => { set(get() === value ? '' : value); filter(); };
      box.append(b);
    }
  };
  chips(el.regions, [['', 'All'], ...[...Object.keys(REGIONS), 'Other'].map(r => [r, r])], () => region, v => { region = v; });
  chips(el.letters, [['', 'A–Z'], ...[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].filter(c => tiles.some(t => t.key[0] === c.toLowerCase())).map(c => [c.toLowerCase(), c])], () => letter, v => { letter = v; });

  function filter() {
    const q = plain(el.find.value.trim());
    let n = 0;
    for (const t of tiles) {
      const show = (!region || t.region === region) && (!letter || t.key[0] === letter) && (!q || t.key.includes(q) || t.code === q);
      t.b.hidden = !show; if (show) n++;
    }
    own.hidden = !!(q || region || letter);
    for (const [box, v] of [[el.regions, region], [el.letters, letter]]) for (const b of box.children) b.classList.toggle('on', b.dataset.v === v);
    el.count.textContent = n ? `${n} flag${n > 1 ? 's' : ''}` : 'No flag matches. Try another name or clear the filters.';
    el.grid.scrollTop = 0;
  }

  async function refresh(note = '') {
    const now = flagChoice(), t = tiles.find(x => x.code === now);
    el.name.textContent = now === 'custom' ? 'Your own image' : t ? t.name : now;
    for (const x of tiles) x.b.classList.toggle('on', x.code === now);
    own.classList.toggle('on', now === 'custom');
    const ok = await paintFlag(el.seen);
    el.note.textContent = note || (ok ? '' : 'Could not load that flag (country flags come from flagcdn.com, so they need a connection). Showing the mission flag.');
  }
  function choose(code) {
    try { localStorage.setItem('to-flag', code); } catch { }
    dispatchEvent(new Event('to-flag')); refresh();
  }
  function open(yes) {
    el.panel.hidden = !yes; el.button.setAttribute('aria-expanded', yes);
    if (yes) { el.find.focus(); el.grid.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }
  }
  el.button.onclick = () => open(el.panel.hidden);
  el.find.oninput = filter;
  el.find.onkeydown = ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); tiles.find(t => !t.b.hidden)?.b.click(); }   // Enter takes the first match
    if (ev.key === 'Escape' && el.find.value) { ev.stopPropagation(); el.find.value = ''; filter(); }
  };
  el.file.onchange = async () => {
    const file = el.file.files[0]; el.file.value = ''; if (!file) return;
    try { await saveOwnFlag(file); } catch { return refresh('That file could not be used as a picture.'); }
    dispatchEvent(new Event('to-flag')); refresh();
  };
  filter();
  return { refresh, open };
}
