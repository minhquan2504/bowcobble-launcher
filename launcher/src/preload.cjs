"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("cobblevnLauncher", {
  bootstrap: () => ipcRenderer.invoke("launcher:bootstrap"),
  checkUpdates: (opts) => ipcRenderer.invoke("launcher:check-updates", opts),
  updatePack: (opts) => ipcRenderer.invoke("launcher:update-pack", opts),
  repair: () => ipcRenderer.invoke("launcher:repair"),
  resetPreset: (preset) => ipcRenderer.invoke("launcher:reset-preset", preset),
  selfUpdate: () => ipcRenderer.invoke("launcher:self-update"),
  cancelSelfUpdate: () => ipcRenderer.invoke("launcher:self-update-cancel"),
  pingServer: () => ipcRenderer.invoke("launcher:ping-server"),
  updateSettings: (patch) => ipcRenderer.invoke("launcher:update-settings", patch),
  addOfflineAccount: (username) => ipcRenderer.invoke("launcher:add-offline-account", username),
  selectAccount: (accountId) => ipcRenderer.invoke("launcher:select-account", accountId),
  removeAccount: (accountId) => ipcRenderer.invoke("launcher:remove-account", accountId),
  startMicrosoftLogin: () => ipcRenderer.invoke("launcher:ms-login-start"),
  cancelMicrosoftLogin: () => ipcRenderer.invoke("launcher:ms-login-cancel"),
  play: () => ipcRenderer.invoke("launcher:play"),
  cancel: () => ipcRenderer.invoke("launcher:cancel"),
  stopGame: () => ipcRenderer.invoke("launcher:stop-game"),
  openGameDir: () => ipcRenderer.invoke("launcher:open-game-dir"),
  openCrashReport: () => ipcRenderer.invoke("launcher:open-crash-report"),
  openExternal: (url) => ipcRenderer.invoke("launcher:open-external", url),
  onEvent: (handler) => {
    const wrapped = (_ev, payload) => handler(payload);
    ipcRenderer.on("launcher:event", wrapped);
    return () => ipcRenderer.removeListener("launcher:event", wrapped);
  },
  onMsLoginResult: (handler) => {
    const wrapped = (_ev, payload) => handler(payload);
    ipcRenderer.on("launcher:ms-login-result", wrapped);
    return () => ipcRenderer.removeListener("launcher:ms-login-result", wrapped);
  },
});
