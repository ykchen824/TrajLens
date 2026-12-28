const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  getBackendUrl: () => ipcRenderer.invoke("get-backend-url"),
  getApiToken: () => ipcRenderer.invoke("get-api-token"),
  pickPath: (mode) => ipcRenderer.invoke("pick-path", mode),
});
