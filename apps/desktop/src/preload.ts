import { contextBridge, ipcRenderer } from 'electron';
import { isZoom, type Zoom } from './protocol.ts';

/** Everything the page can use. `fitWindow` is the only thing it can send to the main process. */
const bridge = {
  platform: process.platform,
  onZoom(listener: (zoom: Zoom) => void): void {
    ipcRenderer.on('zoom', (_event, zoom: unknown) => { if (isZoom(zoom)) listener(zoom); });
  },
  fitWindow(width: number, height: number): void {
    ipcRenderer.send('fit', width, height);
  },
};
export type Bridge = typeof bridge;
contextBridge.exposeInMainWorld('ispf', bridge);

// Ports cannot cross the context bridge, so the editor's port is handed over as a window message.
ipcRenderer.on('port', (event) => {
  const port = event.ports[0];
  if (port) window.postMessage('ispf-port', window.location.origin, [port]);
});
