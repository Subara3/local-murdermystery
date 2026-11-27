const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const engine = require('./engine');

let win;
const wrap = (fn) => async (_e, ...a) => {
  try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, error: String(e.message || e) }; }
};

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 1280, height: 820, backgroundColor: '#f6f7f8',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.on('did-finish-load', () => {
    if (process.env.DEMO) win.webContents.send('demo', process.env.DEMO);
  });
});

ipcMain.handle('info', wrap(() => ({ local: engine.LOCAL_MODEL, cloud: engine.CLOUD_MODEL, budget: engine.BUDGET_USD, hasKey: engine.HAS_KEY, spent: engine.spentUsd(), cases: engine.listCases() })));
ipcMain.handle('new-case', wrap((hint) => engine.newCase(hint)));
ipcMain.handle('load-case', wrap((id) => engine.loadCase(id)));
ipcMain.handle('search', wrap((id) => ({ ...engine.search(id), view: engine.publicView() })));
ipcMain.handle('ask', wrap((sid, q, ev) => engine.ask(sid, q, ev)));
ipcMain.handle('accuse', wrap((sid, how, why) => engine.accuse(sid, how, why)));
ipcMain.handle('shot', async (_e, name) => {
  const img = await win.webContents.capturePage();
  const out = path.join(engine.DATA, `${name}.png`);
  fs.writeFileSync(out, img.toPNG());
  return out;
});
ipcMain.handle('quit', () => app.quit());

app.on('window-all-closed', () => app.quit());
