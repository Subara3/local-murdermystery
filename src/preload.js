const { contextBridge, ipcRenderer } = require('electron');

const call = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
contextBridge.exposeInMainWorld('game', {
  info: call('info'),
  newCase: call('new-case'),
  loadCase: call('load-case'),
  search: call('search'),
  ask: call('ask'),
  accuse: call('accuse'),
  shot: call('shot'),
  quit: call('quit'),
  on: (ch, fn) => ipcRenderer.on(ch, (_e, d) => fn(d)),
});
