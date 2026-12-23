/* Token Orchestrator desktop window (Electron = its own Chromium).
   Starts server.py (no console window, no browser), waits for its address, and shows the app.
   If a server is already running it just connects to it. Closing the window stops the server
   this window started (it asks first while a run is going). */
const { app, BrowserWindow, Menu, shell, dialog, session, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const STATE = path.join(ROOT, 'state');
fs.mkdirSync(STATE, { recursive: true });
// keep Electron's own data (cache, window size) inside the app folder
app.setPath('userData', path.join(STATE, 'electron'));
app.setAppUserModelId('TokenOrchestrator');
app.commandLine.appendSwitch('force_high_performance_gpu');

let win = null, server = null, origin = null, ownServer = false, closing = false;
const LOG = path.join(STATE, 'server.log');
const log = s => { try { fs.appendFileSync(LOG, s); } catch { } };

if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });

/* ---------------------------------------------------------------- server */
function findPython() {
  const cands = process.env.TOKEN_ORCHESTRATOR_PYTHON ? [[process.env.TOKEN_ORCHESTRATOR_PYTHON]]
    : [['python'], ['py', '-3'], ['python3']];
  for (const c of cands) {
    try {
      const r = spawnSync(c[0], [...c.slice(1), '-c', 'import sys; print(sys.version_info[0]*100+sys.version_info[1])'],
        { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      if (r.status === 0 && parseInt(r.stdout, 10) >= 310) return c;
    } catch { }
  }
  return null;
}

function startServer() {
  return new Promise((resolve, reject) => {
    const py = findPython();
    if (!py) return reject(new Error('Token Orchestrator needs Python 3.10 or newer.\n\nInstall it from https://www.python.org/downloads/ (tick "Add python.exe to PATH"), then open Token Orchestrator again.'));
    log(`\n==== ${new Date().toISOString()} start: ${py.join(' ')} server.py\n`);
    const env = { ...process.env, TOKEN_ORCHESTRATOR_NO_BROWSER: '1', PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' };
    delete env.ELECTRON_RUN_AS_NODE;
    server = spawn(py[0], [...py.slice(1), path.join(ROOT, 'server.py')], { cwd: ROOT, env, windowsHide: true });
    let done = false, tail = '';
    const onData = buf => {
      const s = buf.toString('utf8'); log(s); tail = (tail + s).slice(-3000);
      if (done) return;
      let m = s.match(/Token Orchestrator on (http:\/\/127\.0\.0\.1:\d+)\//);
      if (m) { done = true; ownServer = true; return resolve(m[1]); }
      m = s.match(/already running at (http:\/\/127\.0\.0\.1:\d+)\//);
      if (m) { done = true; ownServer = false; return resolve(m[1]); }
    };
    server.stdout.on('data', onData);
    server.stderr.on('data', onData);
    server.on('error', e => { if (!done) { done = true; reject(e); } });
    server.on('exit', code => {
      log(`==== server exited (${code})\n`);
      if (!done) { done = true; reject(new Error(`The server stopped before it was ready (exit ${code}).\n\n${tail.trim().split('\n').slice(-12).join('\n')}`)); }
      else if (ownServer && !closing && win) {
        dialog.showMessageBox(win, { type: 'warning', title: 'Token Orchestrator', message: 'The Token Orchestrator server stopped.',
          detail: `See state\\server.log for details.\n\n${tail.trim().split('\n').slice(-8).join('\n')}`, buttons: ['Restart', 'Close'] })
          .then(r => { if (r.response === 0) { app.relaunch(); } app.exit(0); });
      }
    });
    setTimeout(() => { if (!done) { done = true; reject(new Error('The server did not start within 60 seconds. See state\\server.log.')); } }, 60000);
  });
}

function request(method, p, body) {
  return new Promise(resolve => {
    const u = new URL(p, origin);
    const req = http.request(u, { method, timeout: 3000, headers: { 'X-Token-Orchestrator': '1', 'Content-Type': 'application/json' } }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); });
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function stopServer() {
  if (!server || !ownServer || server.exitCode !== null) return;
  try {   // the whole tree: python plus any planner / offload process it started
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { windowsHide: true });
    else server.kill('SIGTERM');
  } catch { }
}

/* ---------------------------------------------------------------- window */
const BOUNDS = path.join(STATE, 'electron', 'window.json');
function loadBounds() { try { return JSON.parse(fs.readFileSync(BOUNDS, 'utf8')); } catch { return null; } }
function saveBounds() {
  if (!win) return;
  try { fs.writeFileSync(BOUNDS, JSON.stringify({ ...win.getNormalBounds(), max: win.isMaximized() })); } catch { }
}

const SPLASH = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html><head><title>Token Orchestrator</title>
<style>html,body{height:100%;margin:0;background:#14110f;color:#e9e1d6;font:300 15px/1.5 "Segoe UI",sans-serif;display:grid;place-items:center;-webkit-app-region:drag}
b{display:block;font-weight:400;font-size:22px;letter-spacing:-.02em;margin-bottom:6px;text-align:center}
i{display:block;width:180px;height:2px;margin:18px auto 0;background:linear-gradient(90deg,transparent,#ff8a4c,#4fd1c5,transparent);background-size:200% 100%;animation:a 1.4s linear infinite}
@keyframes a{to{background-position:-200% 0}}</style></head>
<body><div><b>Token Orchestrator</b>starting the server…<i></i></div></body></html>`);

function createWindow() {
  const b = loadBounds() || {};
  win = new BrowserWindow({
    width: b.width || 1600, height: b.height || 960, x: b.x, y: b.y, minWidth: 980, minHeight: 620,
    title: 'Token Orchestrator', icon: path.join(ROOT, 'assets', 'icon.ico'), backgroundColor: '#14110f',
    autoHideMenuBar: true, show: false,
    frame: false,   // no Windows title bar: the app's top bar is the drag handle and has its own X
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true,
      preload: path.join(__dirname, 'preload.js'),
      autoplayPolicy: 'no-user-gesture-required' },  // sounds play without a click first
  });
  if (b.max) win.maximize();
  win.on('focus', () => win.flashFrame(false));
  win.once('ready-to-show', () => win.show());
  win.loadURL(SPLASH);

  const wc = win.webContents;
  // only the app itself loads inside the window; other links open in the normal browser
  wc.on('will-navigate', (ev, url) => {
    if (origin && url.startsWith(origin + '/')) return;
    ev.preventDefault();
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (origin && url.startsWith(origin + '/api/upload/'))   // attachment previews
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, backgroundColor: '#14110f',
        icon: path.join(ROOT, 'assets', 'icon.ico'), webPreferences: { sandbox: true, contextIsolation: true } } };
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // right-click: spelling suggestions and the usual edit commands (Electron has no menu of its own)
  wc.on('context-menu', (ev, p) => {
    const items = [];
    if (p.misspelledWord) {
      for (const s of p.dictionarySuggestions) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
      if (!p.dictionarySuggestions.length) items.push({ label: 'No suggestions', enabled: false });
      items.push({ label: 'Add to dictionary', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) },
        { type: 'separator' });
    }
    if (p.isEditable) items.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut', enabled: p.editFlags.canCut }, { role: 'copy', enabled: p.editFlags.canCopy },
      { role: 'paste', enabled: p.editFlags.canPaste }, { role: 'selectAll' });
    else if (p.selectionText.trim()) items.push({ role: 'copy' });
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });
  // keyboard: reload, devtools, full screen, zoom (there is no menu bar)
  wc.on('before-input-event', (ev, i) => {
    if (i.type !== 'keyDown') return;
    const k = i.key.toLowerCase(), ctrl = i.control || i.meta;
    if (k === 'f5' || (ctrl && k === 'r')) { wc.reload(); ev.preventDefault(); }
    else if (k === 'f12' || (ctrl && i.shift && k === 'i')) { wc.toggleDevTools(); ev.preventDefault(); }
    else if (k === 'f11') { win.setFullScreen(!win.isFullScreen()); ev.preventDefault(); }
    else if (ctrl && (k === '=' || k === '+')) { wc.setZoomLevel(wc.getZoomLevel() + .5); ev.preventDefault(); }
    else if (ctrl && k === '-') { wc.setZoomLevel(wc.getZoomLevel() - .5); ev.preventDefault(); }
    else if (ctrl && k === '0') { wc.setZoomLevel(0); ev.preventDefault(); }
  });

  win.on('close', async ev => {
    if (closing) return;
    ev.preventDefault();
    saveBounds();
    if (ownServer && origin) {
      const st = await request('GET', '/api/state');
      if (st && (st.any_busy || st.busy)) {
        const r = await dialog.showMessageBox(win, { type: 'question', title: 'Token Orchestrator', buttons: ['Stop and close', 'Keep running'],
          defaultId: 1, cancelId: 1, message: 'A run is still going.', detail: 'Closing stops the planner and any offload run it started.' });
        if (r.response !== 0) return;
        await request('POST', '/api/stop', { all: true });
      }
    }
    closing = true;
    stopServer();
    win.destroy();
  });
  win.on('closed', () => { win = null; });
}

// the X / minimise / maximise buttons in the page (frameless window); only the app's own page may use them
ipcMain.on('win', (ev, action) => {
  if (!win || ev.sender !== win.webContents) return;
  const url = ev.senderFrame ? ev.senderFrame.url : '';
  if (!(origin && url.startsWith(origin + '/')) && !url.startsWith('data:')) return;
  if (action === 'close') win.close();            // the close handler asks first while a run is going
  else if (action === 'minimize') win.minimize();
  else if (action === 'maximize') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
  else if (action === 'attention') { if (!win.isFocused()) win.flashFrame(true); }   // cleared on focus
});

// the + next to the project list: Windows' folder picker
ipcMain.handle('pick-folder', async ev => {
  if (!win || ev.sender !== win.webContents) return '';
  const url = ev.senderFrame ? ev.senderFrame.url : '';
  if (!(origin && url.startsWith(origin + '/'))) return '';
  const r = await dialog.showOpenDialog(win, { title: 'Add a project folder', buttonLabel: 'Add project',
    properties: ['openDirectory', 'dontAddToRecent'] });
  return r.canceled || !r.filePaths.length ? '' : r.filePaths[0];
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  // the app needs no camera, location or notifications; the microphone only for dictation (audio, never video)
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb, details) => cb(perm === 'clipboard-sanitized-write'
    || (perm === 'media' && (details.mediaTypes || []).length > 0 && details.mediaTypes.every(t => t === 'audio'))));
  createWindow();
  try {
    origin = await startServer();
    await win.loadURL(origin + '/');
  } catch (e) {
    log(`==== ${e.message}\n`);
    await dialog.showMessageBox(win, { type: 'error', title: 'Token Orchestrator', message: 'Token Orchestrator could not start.', detail: e.message });
    closing = true; stopServer(); app.exit(1);
  }
});

app.on('window-all-closed', () => { closing = true; stopServer(); app.quit(); });
app.on('before-quit', () => { closing = true; saveBounds(); stopServer(); });
