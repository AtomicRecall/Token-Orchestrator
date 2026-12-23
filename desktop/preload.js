/* the page's only link to the window: close / minimise / maximise buttons in the app's own top bar
   (the window has no Windows title bar). */
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('desktop', {
  close: () => ipcRenderer.send('win', 'close'),
  minimize: () => ipcRenderer.send('win', 'minimize'),
  toggleMaximize: () => ipcRenderer.send('win', 'maximize'),
  // highlight the taskbar icon (no popup) when a run is done and the window isn't the one in front
  attention: () => ipcRenderer.send('win', 'attention'),
  // Windows' own folder picker (Electron has no window.prompt); resolves to the folder, or '' when cancelled
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
});
