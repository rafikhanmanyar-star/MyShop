// WP-03 / WP-04: preload for the start-up / mode choice / diagnostics window only (never the shop window).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('myshopBoot', {
  onStatus: (cb) => ipcRenderer.on('boot-status', (_e, text) => cb(text)),
  onProblem: (cb) => ipcRenderer.on('boot-problem', (_e, p) => cb(p)),
  onChooseMode: (cb) => ipcRenderer.on('boot-choose-mode', (_e, opts) => cb(opts)),
  chooseMode: (choice) => ipcRenderer.invoke('boot-choose-mode', choice),
  changeMain: () => ipcRenderer.invoke('boot-change-main'),
  pairAgain: () => ipcRenderer.invoke('boot-pair-again'),
  onPairing: (cb) => ipcRenderer.on('boot-pairing', (_e, p) => cb(p)),
  onDiscovered: (cb) => ipcRenderer.on('boot-discovered', (_e, list) => cb(list)),
  retry: () => ipcRenderer.invoke('boot-retry'),
  repair: () => ipcRenderer.invoke('boot-repair'),
  openLogs: () => ipcRenderer.invoke('boot-open-logs'),
  quit: () => ipcRenderer.invoke('boot-quit'),
});
