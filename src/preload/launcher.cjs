const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (fn) => {
  const listener = (_e, payload) => fn(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('alink', {
  adbStatus: () => ipcRenderer.invoke('adb:status'),
  downloadAdb: () => ipcRenderer.invoke('adb:download'),
  listDevices: () => ipcRenderer.invoke('devices:list'),
  connect: (address) => ipcRenderer.invoke('device:connect', address),
  disconnect: (address) => ipcRenderer.invoke('device:disconnect', address),
  pairWithCode: (address, code) => ipcRenderer.invoke('pair:code', { address, code }),
  startQrPairing: () => ipcRenderer.invoke('pair:qr-start'),
  cancelQrPairing: () => ipcRenderer.invoke('pair:qr-cancel'),
  openMirror: (serial, label) => ipcRenderer.invoke('mirror:open', { serial, label }),
  emulatorStatus: () => ipcRenderer.invoke('emu:status'),
  createEmulator: () => ipcRenderer.invoke('emu:create'),
  startEmulator: (name, ownWindow) => ipcRenderer.invoke('emu:start', { name, ownWindow }),
  stopEmulator: (name) => ipcRenderer.invoke('emu:stop', name),
  onEmulatorProgress: on('emu:progress'),
  onPairStatus: on('pair:status'),
  onDevicesChanged: on('devices:changed'),
});
