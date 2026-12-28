import { contextBridge, ipcRenderer } from 'electron';

// The game overlay's tab strip inside an app window (renderer/overlaybar.html).
contextBridge.exposeInMainWorld('obar', {
  switchTo: (id: string) => ipcRenderer.send('obar:switch', id),
  grid: () => ipcRenderer.send('obar:grid'),
  close: () => ipcRenderer.send('obar:close'),
  onTabs: (cb: (data: unknown) => void) => { ipcRenderer.on('obar:tabs', (_e, data) => cb(data)); },
});
