// Pare Link Checker for Windows. The window (app/) reads the file; this process visits the links.
"use strict";
const { app, BrowserWindow, ipcMain, dialog, shell, net, session, Menu } = require("electron");
const path = require("path");
const fs = require("fs");
const { fetchRaw, UA } = require("./fetcher");

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1200, height: 860, minWidth: 720, minHeight: 520,
    title: "Pare Link Checker",
    backgroundColor: "#f3f5f8",
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, "app", "index.html"));
  // Nothing in the window may navigate away or open new windows; web links open in the default browser.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.on("closed", () => { win = null; });
}

ipcMain.handle("check", (_event, address) => {
  if (typeof address !== "string" || !/^https?:\/\//i.test(address)) return { exit: 3, code: 0, ctype: "", final: "", body: "" };
  // Chromium's network stack: uses the Windows proxy settings and certificate store.
  return fetchRaw(address, (url, options) => net.fetch(url, options));
});

ipcMain.handle("save-file", async (_event, file) => {
  const name = String((file && file.name) || "link report.txt").replace(/[\\/:*?"<>|]/g, "-");
  const ext = path.extname(name).slice(1) || "txt";
  const result = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath("documents"), name),
    filters: [{ name: ext.toUpperCase() + " file", extensions: [ext] }],
  });
  if (result.canceled || !result.filePath) return null;
  await fs.promises.writeFile(result.filePath, String((file && file.text) || ""), "utf8");
  shell.showItemInFolder(result.filePath);
  return result.filePath;
});

ipcMain.handle("open-external", (_event, address) => {
  if (typeof address === "string" && /^https?:\/\//i.test(address)) return shell.openExternal(address);
});
ipcMain.handle("version", () => app.getVersion());
// The QR reader's WebAssembly file, handed to the window as bytes.
ipcMain.handle("wasm", () => fs.promises.readFile(path.join(__dirname, "app", "vendor", "zxing_reader.wasm")));

// Updates: downloaded quietly from the GitHub releases, installed when the app closes.
let updater = null;
function startUpdater() {
  if (!app.isPackaged) return;
  try {
    updater = require("electron-updater").autoUpdater;
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.on("update-downloaded", () => { if (win) win.webContents.send("update-ready"); });
    updater.on("error", () => {});
    updater.checkForUpdates().catch(() => {});
  } catch (e) { /* the app works without updates */ }
}
ipcMain.handle("restart-to-update", () => { if (updater) updater.quitAndInstall(true, true); });

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    session.defaultSession.setUserAgent(UA);
    createWindow();
    startUpdater();
  });
  app.on("window-all-closed", () => app.quit());
}
