/* the page's only link to the window: close / minimise / maximise buttons in the app's own top bar
   (the window has no Windows title bar). */
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('desktop', {
  close: () => ipcRenderer.send('win', 'close'),
  minimize: () => ipcRenderer.send('win', 'minimize'),
  toggleMaximize: () => ipcRenderer.send('win', 'maximize'),
});
