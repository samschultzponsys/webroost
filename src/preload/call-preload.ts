import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('callpopup', {
  act: (action: 'answer' | 'decline' | 'open') => ipcRenderer.send('call:act', action),
  onInfo: (cb: (info: { app: string; title: string; body: string; icon: string }) => void) => {
    ipcRenderer.on('call:info', (_e, info) => cb(info));
  },
});
