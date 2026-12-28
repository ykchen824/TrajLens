#!/usr/bin/env node
/**
 * Fast Electron + Python hot-reload dev runner.
 * - Ensures Electron binary is extracted
 * - Launches Electron with TRAJLENS_DEV=1 (renderer & backend hot-reload inside main.js)
 * - Watches main.js & preload.js and respawns Electron on changes
 */

const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const ELECTRON_EXE = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const INSTALL_JS = path.join(ROOT, "node_modules", "electron", "install.js");
const OPEN_DEVTOOLS = process.argv.includes("--devtools");

function ensureElectronBinary() {
  if (fs.existsSync(ELECTRON_EXE)) return;
  if (!fs.existsSync(INSTALL_JS)) {
    console.error("[dev] Missing node_modules/electron. Run `npm install` first.");
    process.exit(1);
  }
  console.log("[dev] Extracting Electron binary from cache...");
  const res = spawnSync(process.execPath, [INSTALL_JS], {
    cwd: path.dirname(INSTALL_JS),
    stdio: "inherit",
  });
  if (res.status !== 0 || !fs.existsSync(ELECTRON_EXE)) {
    console.error("[dev] Failed to extract Electron binary.");
    process.exit(res.status || 1);
  }
}

let child = null;
let intentionalRestart = false;
let shuttingDown = false;

function getElectronBin() {
  try {
    return require("electron");
  } catch {
    return ELECTRON_EXE;
  }
}

function launchElectron() {
  const bin = getElectronBin();
  child = spawn(bin, ["."], {
    cwd: ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      TRAJLENS_DEV: "1",
      TRAJLENS_DEVTOOLS: OPEN_DEVTOOLS ? "1" : "0",
    },
  });

  child.on("exit", (code) => {
    child = null;
    if (intentionalRestart && !shuttingDown) {
      intentionalRestart = false;
      launchElectron();
      return;
    }
    if (!shuttingDown) {
      process.exit(code ?? 0);
    }
  });
}

function restartElectron(reason) {
  if (shuttingDown) return;
  console.log(`[dev] ${reason} -> restarting Electron...`);
  if (!child) {
    launchElectron();
    return;
  }
  intentionalRestart = true;
  child.kill();
}

function watchMainProcessFiles() {
  const targets = ["main.js", "preload.js"];
  let debounce = null;
  for (const name of targets) {
    const filePath = path.join(ROOT, name);
    fs.watch(filePath, () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => restartElectron(`${name} changed`), 250);
    });
  }
}

function shutdown() {
  shuttingDown = true;
  if (child) {
    try {
      child.kill();
    } catch {
      // Ignore
    }
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

ensureElectronBinary();
watchMainProcessFiles();
launchElectron();
