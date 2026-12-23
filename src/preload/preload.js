'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('joe', {
  getState: () => ipcRenderer.invoke('app:state'),
  setKey: (key) => ipcRenderer.invoke('key:set', key),
  revealKey: () => ipcRenderer.invoke('key:reveal'),
  setName: (name) => ipcRenderer.invoke('name:set', name),
  settingsUnlock: () => ipcRenderer.invoke('settings:unlock'),
  settingsLock: () => ipcRenderer.send('settings:lock'),
  memoryList: () => ipcRenderer.invoke('memory:list'),
  memorySave: (change) => ipcRenderer.invoke('memory:save', change),
  memoryDelete: (id) => ipcRenderer.invoke('memory:delete', id),
  saveVisual: () => ipcRenderer.invoke('visual:save'),
  getSettings: (options) => ipcRenderer.invoke('settings:get', options),
  setProvider: (provider) => ipcRenderer.invoke('settings:provider', provider),
  setModel: (change) => ipcRenderer.invoke('settings:model', change),
  setTier: (tier) => ipcRenderer.invoke('settings:tier', tier),
  startListening: (options) => ipcRenderer.invoke('stt:start', options),
  sendAudio: (pcm) => ipcRenderer.send('stt:audio', pcm),
  commit: () => ipcRenderer.send('stt:commit'),
  stopListening: () => ipcRenderer.send('stt:cancel'),
  cancel: () => ipcRenderer.send('turn:cancel'),
  submitInput: (id, submission) => ipcRenderer.invoke('turn:input-submit', id, submission),
  idleHide: () => ipcRenderer.invoke('window:idle'),
  historyUnlock: () => ipcRenderer.invoke('history:unlock'),
  historyLock: () => ipcRenderer.send('history:lock'),
  historyList: (before) => ipcRenderer.invoke('history:list', before),
  historyPreview: (id) => ipcRenderer.invoke('history:preview', id),
  historyDownload: (id) => ipcRenderer.invoke('history:download', id),
  updateState: () => ipcRenderer.invoke('update:state'),
  updateCheck: () => ipcRenderer.invoke('update:check'),
  updateInstall: () => ipcRenderer.invoke('update:install'),
  onEvent: (handler) => {
    ipcRenderer.on('joe:event', (_event, payload) => handler(payload));
  },
});
