import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('findbar', {
  query: (text: string, forward: boolean) => ipcRenderer.send('find:query', text, forward),
  close: () => ipcRenderer.send('find:close'),
  onOpen: (cb: (last: string) => void) => { ipcRenderer.on('find:open', (_e, last: string) => cb(last)); },
  onResult: (cb: (active: number, total: number) => void) => { ipcRenderer.on('find:result', (_e, a: number, t: number) => cb(a, t)); },
});
