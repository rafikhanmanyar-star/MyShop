const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  openLogsFolder: () => ipcRenderer.invoke('open-logs-folder'),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  // 'cloud' = the Cloud release feed; 'manual' = Simple/Network (no automatic checks until the standalone channel, WP-13).
  getUpdateChannel: () => ipcRenderer.invoke('get-update-channel'),
  // WP-04: { deviceId, deviceName, mode } of this PC (Simple / Network), null in Cloud.
  getDeviceInfo: () => ipcRenderer.invoke('get-device-info'),
  onUpdateStatus: (callback) => {
    const handler = (_event, ...args) => callback(...args);
    ipcRenderer.on('update-status', handler);
    return () => ipcRenderer.removeListener('update-status', handler);
  },
  startUpdateDownload: () => ipcRenderer.invoke('start-update-download'),
  quitAndInstall: () => ipcRenderer.invoke('quit-and-install'),
  printReceiptSilent: (html, printerName) =>
    ipcRenderer.invoke('print-receipt-silent', { html, printerName: printerName || undefined }),
  // WP-21: { ok, reason, printer } — never reports a file printer, a missing printer or a timeout as printed.
  printDocumentGuarded: (html, printerName, timeoutMs) =>
    ipcRenderer.invoke('print-document-guarded', { html, printerName: printerName || undefined, timeoutMs }),
  // WP-11: installed printers ({ name, isDefault, isFile }) and this PC's printer settings.
  listPrinters: () => ipcRenderer.invoke('list-printers'),
  getDeviceSettings: () => ipcRenderer.invoke('get-device-settings'),
  setDeviceSettings: (patch) => ipcRenderer.invoke('set-device-settings', patch),
});
