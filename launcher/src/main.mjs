import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, safeStorage, shell } from "electron";
import {
  createOfflineAccount,
  pollMicrosoftDeviceCode,
  startMicrosoftDeviceCode,
} from "./core/auth-microsoft.mjs";
import {
  DEFAULT_SERVER_HOST,
  DEFAULT_SERVER_PORT,
  detectRuntimePlatform,
  LAUNCHER_NAME,
  LAUNCHER_VERSION,
  resolveDefaultDataDir,
  SettingsStore,
} from "./core/config.mjs";
import { LaunchOrchestrator } from "./core/launch-orchestrator.mjs";
import { pingMinecraftServer } from "./core/server-ping.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_INDEX = path.join(__dirname, "renderer", "index.html");
const PRELOAD_PATH = path.join(__dirname, "preload.cjs");
const ICON_PATH = path.join(__dirname, "..", "assets", "icon.png");
const BUNDLED_DIR = path.join(__dirname, "..", "assets", "bundled");

let mainWindow = null;
let settingsStore = null;
let orchestrator = null;
let activeMsLoginAbort = null;

function protectSecret(plain) {
  if (!plain) return null;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return `enc:${safeStorage.encryptString(String(plain)).toString("base64")}`;
    }
  } catch {
    // fallback plain on headless linux without keyring
  }
  return String(plain);
}

function unprotectSecret(stored) {
  if (!stored || typeof stored !== "string") return null;
  if (stored.startsWith("enc:")) {
    try {
      if (safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(stored.slice(4), "base64"));
      }
    } catch {
      return null;
    }
  }
  return stored;
}

function decryptStoredAccount(acc) {
  if (!acc || acc.type !== "microsoft") return acc;
  return {
    ...acc,
    accessToken: unprotectSecret(acc.accessToken) || "",
    refreshToken: unprotectSecret(acc.refreshToken) || null,
  };
}

function encryptAccountForStorage(acc) {
  if (!acc || acc.type !== "microsoft") return acc;
  return {
    ...acc,
    accessToken: protectSecret(acc.accessToken),
    refreshToken: protectSecret(acc.refreshToken),
  };
}

function isSafeExternalHttpsUrl(raw) {
  if (typeof raw !== "string") return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function createMainWindow() {
  const isMac = process.platform === "darwin";
  mainWindow = new BrowserWindow({
    width: 1060,
    height: 660,
    minWidth: 920,
    minHeight: 580,
    backgroundColor: "#060a16",
    title: `${LAUNCHER_NAME} · Vĩnh Hà`,
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    titleBarStyle: isMac ? "hiddenInset" : "default",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  // Chặn mở popup / điều hướng ngoài ứng dụng
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalHttpsUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (ev, url) => {
    if (!url.startsWith("file://")) {
      ev.preventDefault();
      if (isSafeExternalHttpsUrl(url)) {
        void shell.openExternal(url);
      }
    }
  });

  void mainWindow.loadFile(RENDERER_INDEX);
}

function registerIpcHandlers(dataDir) {
  ipcMain.handle("launcher:bootstrap", async () => {
    let manifestSummary = null;
    try {
      const { manifest } = await orchestrator.refreshManifestOnly();
      manifestSummary = {
        packVersion: manifest.packVersion,
        launcherLatestVersion: manifest.launcherLatestVersion,
        minecraft: manifest.minecraft,
        fabricLoader: manifest.fabricLoader,
        server: manifest.server,
        links: manifest.links,
        launcherDownloads: manifest.launcherDownloads,
        filesCount: Array.isArray(manifest.files) ? manifest.files.length : 0,
      };
    } catch {
      // Mất mạng lúc mở app vẫn hiển thị UI bình thường
    }
    return {
      ok: true,
      launcherName: LAUNCHER_NAME,
      launcherVersion: LAUNCHER_VERSION,
      settings: settingsStore.getPublicSettings(),
      status: orchestrator.getStatus(),
      manifest: manifestSummary,
    };
  });

  ipcMain.handle("launcher:ping-server", async () => {
    const srv = orchestrator.lastManifest?.server || {
      host: DEFAULT_SERVER_HOST,
      port: DEFAULT_SERVER_PORT,
    };
    return pingMinecraftServer(srv.host, srv.port || 25565, { timeoutMs: 4000 });
  });

  ipcMain.handle("launcher:update-settings", (_ev, patch) => {
    const updated = settingsStore.updatePreferences(patch || {});
    return { ok: true, settings: updated };
  });

  ipcMain.handle("launcher:add-offline-account", (_ev, username) => {
    const account = createOfflineAccount(username);
    const updated = settingsStore.upsertAccount(account);
    return { ok: true, settings: updated };
  });

  ipcMain.handle("launcher:select-account", (_ev, accountId) => {
    const updated = settingsStore.selectAccount(String(accountId || ""));
    return { ok: true, settings: updated };
  });

  ipcMain.handle("launcher:remove-account", (_ev, accountId) => {
    const updated = settingsStore.removeAccount(String(accountId || ""));
    return { ok: true, settings: updated };
  });

  ipcMain.handle("launcher:ms-login-start", async () => {
    if (activeMsLoginAbort) {
      activeMsLoginAbort.abort();
      activeMsLoginAbort = null;
    }
    const clientId = settingsStore.data.microsoftClientId;
    const ctrl = new AbortController();
    activeMsLoginAbort = ctrl;

    const codeInfo = await startMicrosoftDeviceCode(clientId, { signal: ctrl.signal });
    // Poll chạy nền và đẩy kết quả qua sự kiện `launcher:ms-login-result`
    void pollMicrosoftDeviceCode({
      clientId,
      deviceCode: codeInfo.deviceCode,
      intervalSec: codeInfo.interval,
      expiresInSec: codeInfo.expiresIn,
      signal: ctrl.signal,
    })
      .then((account) => {
        if (activeMsLoginAbort === ctrl) activeMsLoginAbort = null;
        const stored = encryptAccountForStorage(account);
        const updated = settingsStore.upsertAccount(stored);
        sendToRenderer("launcher:ms-login-result", { ok: true, settings: updated });
      })
      .catch((err) => {
        if (activeMsLoginAbort === ctrl) activeMsLoginAbort = null;
        sendToRenderer("launcher:ms-login-result", {
          ok: false,
          error: err?.message || "Đăng nhập Microsoft không thành công.",
        });
      });

    return {
      ok: true,
      userCode: codeInfo.userCode,
      verificationUri: codeInfo.verificationUri,
      expiresIn: codeInfo.expiresIn,
    };
  });

  ipcMain.handle("launcher:ms-login-cancel", () => {
    if (activeMsLoginAbort) {
      activeMsLoginAbort.abort();
      activeMsLoginAbort = null;
    }
    return { ok: true };
  });

  ipcMain.handle("launcher:play", async () => {
    // Giải mã token Microsoft tạm trong RAM trước khi khởi chạy
    const activeRaw = settingsStore.getActiveAccount();
    if (!activeRaw) {
      throw new Error("Vui lòng thêm tên nhân vật Offline hoặc đăng nhập Microsoft trước khi chơi.");
    }
    const decrypted = decryptStoredAccount(activeRaw);
    const originalGetActive = settingsStore.getActiveAccount.bind(settingsStore);
    const originalUpsert = settingsStore.upsertAccount.bind(settingsStore);

    settingsStore.getActiveAccount = () => decrypted;
    settingsStore.upsertAccount = (acc) => originalUpsert(encryptAccountForStorage(acc));

    try {
      const res = await orchestrator.launch();
      if (res.closeOnLaunch && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.minimize();
      }
      return { ok: true, pid: res.pid };
    } finally {
      settingsStore.getActiveAccount = originalGetActive;
      settingsStore.upsertAccount = originalUpsert;
    }
  });

  ipcMain.handle("launcher:cancel", () => ({ ok: orchestrator.cancel() }));
  ipcMain.handle("launcher:stop-game", () => ({ ok: orchestrator.stopGame() }));

  ipcMain.handle("launcher:open-game-dir", async () => {
    const dir = path.join(dataDir, "game");
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
    return { ok: true, dir };
  });

  ipcMain.handle("launcher:open-external", async (_ev, url) => {
    if (!isSafeExternalHttpsUrl(url)) {
      throw new Error("Chỉ cho phép mở liên kết HTTPS hợp lệ.");
    }
    await shell.openExternal(url.trim());
    return { ok: true };
  });
}

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    const dataDir = resolveDefaultDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    settingsStore = new SettingsStore(path.join(dataDir, "settings.json"));
    orchestrator = new LaunchOrchestrator({
      settingsStore,
      dataDir,
      bundledDir: BUNDLED_DIR,
      runtimeInfo: detectRuntimePlatform(),
      onEvent: (ev) => sendToRenderer("launcher:event", ev),
    });

    registerIpcHandlers(dataDir);
    createMainWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
