const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (fn) => {
  const listener = (_e, payload) => fn(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('alink', {
  onName: on('dev:name'),
  onCodec: on('dev:codec'),
  onSession: on('dev:session'),
  onPacket: on('dev:packet'),
  onClipboard: on('dev:clipboard'),
  onAudioCodec: on('dev:audio-codec'),
  onAudio: on('dev:audio'),
  onAudioDisabled: on('dev:audio-disabled'),
  onClosed: on('dev:closed'),
  /** @param {Uint8Array} bytes one serialized scrcpy control message */
  sendControl: (bytes) => ipcRenderer.send('dev:control', bytes),
  readPcClipboard: () => ipcRenderer.invoke('dev:pc-clipboard'),
  checkProtected: () => ipcRenderer.invoke('dev:check-protected'),
  setPinned: (on) => ipcRenderer.invoke('dev:pin', on),
  reconnect: () => ipcRenderer.send('dev:reconnect'),
});
