import { contextBridge, ipcRenderer } from 'electron';

// The game overlay's grid of apps (renderer/overlay.html).
contextBridge.exposeInMainWorld('overlay', {
  open: (id: string) => ipcRenderer.send('ov:open', id),
  close: () => ipcRenderer.send('ov:close'),
  onApps: (cb: (data: unknown) => void) => { ipcRenderer.on('ov:apps', (_e, data) => cb(data)); },
});
