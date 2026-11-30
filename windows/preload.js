const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  check: (address) => ipcRenderer.invoke("check", address),
  saveFile: (file) => ipcRenderer.invoke("save-file", file),
  openExternal: (address) => ipcRenderer.invoke("open-external", address),
  wasm: () => ipcRenderer.invoke("wasm"),
  version: () => ipcRenderer.invoke("version"),
  restartToUpdate: () => ipcRenderer.invoke("restart-to-update"),
  onUpdateReady: (callback) => ipcRenderer.on("update-ready", () => callback()),
});
