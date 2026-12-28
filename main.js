const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");

const BACKEND_HOST = "127.0.0.1";
const PREFERRED_PORT = Number(process.env.TRAJLENS_BACKEND_PORT || 8765);
const IS_DEV = process.env.TRAJLENS_DEV === "1" && !app.isPackaged;
const OPEN_DEVTOOLS = process.env.TRAJLENS_DEVTOOLS === "1";
const API_TOKEN = crypto.randomBytes(24).toString("hex");

let mainWindow = null;
let pyProcess = null;
let activePort = PREFERRED_PORT;
let resolvedBackendUrl = `http://${BACKEND_HOST}:${PREFERRED_PORT}`;
let restartingBackend = false;
const devWatchers = [];

function findAvailablePort(preferredPort) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", () => {
      const fallback = net.createServer();
      fallback.unref();
      fallback.on("error", reject);
      fallback.listen(0, BACKEND_HOST, () => {
        const addr = fallback.address();
        const port = typeof addr === "object" && addr ? addr.port : preferredPort;
        fallback.close(() => resolve(port));
      });
    });
    server.listen(preferredPort, BACKEND_HOST, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : preferredPort;
      server.close(() => resolve(port));
    });
  });
}

function startPythonBackend(port) {
  const childEnv = {
    ...process.env,
    TRAJLENS_USER_DATA_DIR: app.getPath("userData"),
    TRAJLENS_RENDERER_DIR: path.join(__dirname, "renderer"),
    TRAJLENS_API_TOKEN: API_TOKEN,
  };

  const bundledExe = path.join(process.resourcesPath || "", "backend-bin", "trajlens-backend.exe");
  if (app.isPackaged && fs.existsSync(bundledExe)) {
    pyProcess = spawn(bundledExe, ["--host", BACKEND_HOST, "--port", String(port)], {
      cwd: path.dirname(bundledExe),
      env: childEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } else {
    const pythonBin = process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
    const scriptPath = app.isPackaged
      ? path.join(process.resourcesPath, "backend", "server.py")
      : path.join(__dirname, "backend", "server.py");

    pyProcess = spawn(pythonBin, [scriptPath, "--host", BACKEND_HOST, "--port", String(port)], {
      cwd: path.dirname(scriptPath),
      env: childEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  pyProcess.stdout.on("data", (d) => process.stdout.write(`[backend] ${d}`));
  pyProcess.stderr.on("data", (d) => process.stderr.write(`[backend:err] ${d}`));
  pyProcess.on("exit", (code) => {
    console.log(`[backend] exited with code ${code}`);
    pyProcess = null;
  });
}

function stopPythonBackend() {
  if (!pyProcess) return;
  const proc = pyProcess;
  pyProcess = null;
  try {
    proc.kill();
  } catch {
    // Ignore kill errors if process already exited
  }
  if (process.platform === "win32" && proc.pid) {
    try {
      spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // Ignore taskkill errors
    }
  }
}

async function restartPythonBackend() {
  if (restartingBackend) return;
  restartingBackend = true;
  try {
    stopPythonBackend();
    await new Promise((r) => setTimeout(r, 200));
    startPythonBackend(activePort);
    await waitForBackend(resolvedBackendUrl);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.reloadIgnoringCache();
    }
  } catch (err) {
    console.error("[dev] failed to restart backend:", err);
  } finally {
    restartingBackend = false;
  }
}

function setupDevWatchers() {
  if (!IS_DEV) return;

  const rendererDir = path.join(__dirname, "renderer");
  let rendererTimer = null;
  try {
    const rw = fs.watch(rendererDir, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      clearTimeout(rendererTimer);
      rendererTimer = setTimeout(() => {
        console.log(`[dev] renderer changed (${filename}) -> reloaded`);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.reloadIgnoringCache();
        }
      }, 150);
    });
    devWatchers.push(rw);
  } catch (err) {
    console.warn("[dev] renderer watcher unavailable:", err.message);
  }

  const backendDir = path.join(__dirname, "backend");
  let backendTimer = null;
  try {
    const bw = fs.watch(backendDir, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const norm = String(filename).replace(/\\/g, "/");
      if (norm.includes("__pycache__") || norm.endsWith(".pyc") || norm.startsWith("tests/")) {
        return;
      }
      if (!norm.endsWith(".py")) return;
      clearTimeout(backendTimer);
      backendTimer = setTimeout(() => {
        console.log(`[dev] backend changed (${filename}) -> restarting`);
        restartPythonBackend();
      }, 300);
    });
    devWatchers.push(bw);
  } catch (err) {
    console.warn("[dev] backend watcher unavailable:", err.message);
  }
}

function closeDevWatchers() {
  while (devWatchers.length) {
    const w = devWatchers.pop();
    try {
      w.close();
    } catch {
      // Ignore watcher close errors
    }
  }
}

function waitForBackend(backendUrl, retries = 50, intervalMs = 200) {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const probe = () => {
      attempts += 1;
      const req = http.get(
        `${backendUrl}/api/dev/health`,
        { headers: { "X-TrajLens-Token": API_TOKEN } },
        (res) => {
          res.resume();
          resolve();
        }
      );
      req.on("error", () => {
        if (attempts >= retries) {
          reject(new Error("Python backend did not become ready in time."));
        } else {
          setTimeout(probe, intervalMs);
        }
      });
    };
    probe();
  });
}

function createWindow() {
  const iconPath = path.join(__dirname, "build", "icon.ico");
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 1024,
    minHeight: 660,
    title: IS_DEV ? "TrajLens [DEV] — Agent 轨迹审查工作台" : "TrajLens — Agent 轨迹审查工作台",
    backgroundColor: "#0f1117",
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));

  if (IS_DEV) {
    if (OPEN_DEVTOOLS) {
      mainWindow.webContents.openDevTools({ mode: "right" });
    }
    mainWindow.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const key = String(input.key || "").toLowerCase();
      if (key === "f12" || (input.control && input.shift && key === "i")) {
        event.preventDefault();
        mainWindow.webContents.toggleDevTools();
      } else if (key === "f5" || (input.control && !input.shift && key === "r")) {
        event.preventDefault();
        mainWindow.webContents.reloadIgnoringCache();
      } else if (input.control && input.shift && key === "r") {
        event.preventDefault();
        restartPythonBackend();
      }
    });
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

ipcMain.handle("get-backend-url", () => resolvedBackendUrl);
ipcMain.handle("get-api-token", () => API_TOKEN);

ipcMain.handle("pick-path", async (_event, mode) => {
  const properties =
    mode === "file"
      ? ["openFile"]
      : mode === "directory"
        ? ["openDirectory", "createDirectory"]
        : ["openDirectory", "openFile"];
  const res = await dialog.showOpenDialog(mainWindow, {
    title: "选择轨迹文件或本地 Hugging Face 数据集目录",
    properties,
    filters:
      mode === "directory"
        ? undefined
        : [
            { name: "Trajectory & Dataset Files", extensions: ["jsonl", "json", "gz", "traj", "parquet"] },
            { name: "All Files", extensions: ["*"] },
          ],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

app.whenReady().then(async () => {
  try {
    activePort = await findAvailablePort(PREFERRED_PORT);
    resolvedBackendUrl = `http://${BACKEND_HOST}:${activePort}`;
    startPythonBackend(activePort);
    await waitForBackend(resolvedBackendUrl);
  } catch (err) {
    console.error(err);
  }
  createWindow();
  setupDevWatchers();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  closeDevWatchers();
  stopPythonBackend();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  closeDevWatchers();
  stopPythonBackend();
});
