const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ds', {
  send: (text) => ipcRenderer.invoke('chat:send', text),
  newChat: () => ipcRenderer.invoke('chat:new'),
  showDriver: () => ipcRenderer.invoke('driver:show'),
  hideDriver: () => ipcRenderer.invoke('driver:hide'),
  setAgent: (on) => ipcRenderer.invoke('agent:set', on),
  run: (code) => ipcRenderer.invoke('agent:run', code),
  info: () => ipcRenderer.invoke('app:info'),
  onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
  onActivity: (fn) => ipcRenderer.on('activity', (_e, a) => fn(a)),
});
