import fs from "node:fs";
import os from "node:os";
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
import { evaluateLauncherUpdate, performSelfUpdate } from "./core/self-updater.mjs";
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
let activeSelfUpdateAbort = null;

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

function findLatestCrashOrLog(gameDir) {
  const crashDir = path.join(gameDir, "crash-reports");
  if (fs.existsSync(crashDir)) {
    try {
      const candidates = fs
        .readdirSync(crashDir, { withFileTypes: true })
        .filter((ent) => ent.isFile() && /\.(?:txt|log)$/i.test(ent.name))
        .map((ent) => {
          const full = path.join(crashDir, ent.name);
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (candidates.length > 0) return candidates[0].full;
    } catch {
      // fall through to latest.log
    }
  }
  const latestLog = path.join(gameDir, "logs", "latest.log");
  if (fs.existsSync(latestLog)) return latestLog;
  return null;
}

function createMainWindow() {
  const isMac = process.platform === "darwin";
  mainWindow = new BrowserWindow({
    width: 1060,
    height: 660,
    minWidth: 920,
    minHeight: 580,
    backgroundColor: "#65ccff",
    title: LAUNCHER_NAME,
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
      await orchestrator.refreshManifestOnly();
      manifestSummary = orchestrator.getManifestSummary();
    } catch {
      // Mất mạng lúc mở app vẫn hiển thị UI bình thường
    }
    const launcherUpdate = evaluateLauncherUpdate({
      currentVersion: LAUNCHER_VERSION,
      manifest: orchestrator.lastManifest,
    });
    return {
      ok: true,
      launcherName: LAUNCHER_NAME,
      launcherVersion: LAUNCHER_VERSION,
      settings: settingsStore.getPublicSettings(orchestrator.lastManifest),
      status: orchestrator.getStatus(),
      manifest: manifestSummary,
      launcherUpdate,
      offline: Boolean(orchestrator.lastManifestMeta.offline),
    };
  });

  ipcMain.handle("launcher:check-updates", async (_ev, opts) => {
    const res = await orchestrator.checkUpdates(opts || {});
    return {
      ...res,
      settings: settingsStore.getPublicSettings(orchestrator.lastManifest),
    };
  });

  ipcMain.handle("launcher:update-pack", async (_ev, opts) => {
    return orchestrator.updatePack(opts || {});
  });

  ipcMain.handle("launcher:repair", async () => {
    return orchestrator.updatePack({ fullHash: true });
  });

  ipcMain.handle("launcher:reset-preset", (_ev, preset) => {
    if (preset) settingsStore.updatePreferences({ preset });
    const res = orchestrator.resetGraphicPreset(preset);
    return {
      ...res,
      settings: settingsStore.getPublicSettings(orchestrator.lastManifest),
    };
  });

  ipcMain.handle("launcher:self-update", async () => {
    if (activeSelfUpdateAbort) {
      throw new Error("Đang tải bản cập nhật Launcher rồi.");
    }
    if (!orchestrator.lastManifest) {
      await orchestrator.refreshManifestOnly({ bypassEtag: true });
    }
    const ctrl = new AbortController();
    activeSelfUpdateAbort = ctrl;
    try {
      const result = await performSelfUpdate({
        manifest: orchestrator.lastManifest,
        runtimeInfo: detectRuntimePlatform(),
        tempDir: path.join(app.getPath("temp") || os.tmpdir(), "bowcobble-self-update"),
        extraOrigins: [settingsStore.data.portalUrl],
        signal: ctrl.signal,
        openPathImpl: (p) => shell.openPath(p),
        onProgress: (p) => sendToRenderer("launcher:event", { type: "self-update-progress", ...p }),
      });
      sendToRenderer("launcher:event", { type: "self-update-done", ...result });
      if (result.shouldQuit) {
        setTimeout(() => app.quit(), 250);
      }
      return { ok: true, ...result };
    } finally {
      if (activeSelfUpdateAbort === ctrl) activeSelfUpdateAbort = null;
    }
  });

  ipcMain.handle("launcher:self-update-cancel", () => {
    if (activeSelfUpdateAbort) {
      activeSelfUpdateAbort.abort();
      activeSelfUpdateAbort = null;
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle("launcher:ping-server", async () => {
    const srv = orchestrator.lastManifest?.server || {
      host: DEFAULT_SERVER_HOST,
      port: DEFAULT_SERVER_PORT,
    };
    const port = srv.port || (srv.host === DEFAULT_SERVER_HOST ? DEFAULT_SERVER_PORT : 25565);
    return pingMinecraftServer(srv.host, port, {
      timeoutMs: 4000,
      portalUrl: settingsStore.data.portalUrl,
    });
  });

  ipcMain.handle("launcher:update-settings", (_ev, patch) => {
    settingsStore.updatePreferences(patch || {});
    return {
      ok: true,
      settings: settingsStore.getPublicSettings(orchestrator.lastManifest),
      manifest: orchestrator.getManifestSummary(),
    };
  });

  ipcMain.handle("launcher:add-offline-account", (_ev, username) => {
    const account = createOfflineAccount(username);
    settingsStore.upsertAccount(account);
    return { ok: true, settings: settingsStore.getPublicSettings(orchestrator.lastManifest) };
  });

  ipcMain.handle("launcher:select-account", (_ev, accountId) => {
    settingsStore.selectAccount(String(accountId || ""));
    return { ok: true, settings: settingsStore.getPublicSettings(orchestrator.lastManifest) };
  });

  ipcMain.handle("launcher:remove-account", (_ev, accountId) => {
    settingsStore.removeAccount(String(accountId || ""));
    return { ok: true, settings: settingsStore.getPublicSettings(orchestrator.lastManifest) };
  });

  ipcMain.handle("launcher:ms-login-start", async () => {
    if (activeMsLoginAbort) {
      activeMsLoginAbort.abort();
      activeMsLoginAbort = null;
    }
    const clientId = settingsStore.getMicrosoftClientId(orchestrator.lastManifest);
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
        settingsStore.upsertAccount(stored);
        sendToRenderer("launcher:ms-login-result", {
          ok: true,
          settings: settingsStore.getPublicSettings(orchestrator.lastManifest),
        });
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
    const activeRaw = settingsStore.getActiveAccount();
    if (!activeRaw) {
      throw new Error("Vui lòng thêm tên nhân vật Offline hoặc đăng nhập Microsoft trước khi chơi.");
    }
    const res = await orchestrator.launch();
    if (res.closeOnLaunch && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.minimize();
    }
    return { ok: true, pid: res.pid };
  });

  ipcMain.handle("launcher:cancel", () => ({ ok: orchestrator.cancel() }));
  ipcMain.handle("launcher:stop-game", () => ({ ok: orchestrator.stopGame() }));

  ipcMain.handle("launcher:open-game-dir", async () => {
    const dir = path.join(dataDir, "game");
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
    return { ok: true, dir };
  });

  ipcMain.handle("launcher:open-crash-report", async () => {
    const gameDir = path.join(dataDir, "game");
    const target = findLatestCrashOrLog(gameDir);
    if (!target) {
      throw new Error("Chưa tìm thấy báo cáo lỗi crash hoặc nhật ký latest.log.");
    }
    const errMsg = await shell.openPath(target);
    if (errMsg) {
      throw new Error(`Không mở được tệp báo cáo lỗi: ${errMsg}`);
    }
    return { ok: true, filePath: target };
  });

  ipcMain.handle("launcher:open-external", async (_ev, url) => {
    if (!isSafeExternalHttpsUrl(url)) {
      throw new Error("Chỉ cho phép mở liên kết HTTPS hợp lệ.");
    }
    await shell.openExternal(url.trim());
    return { ok: true };
  });
}

app.setName(LAUNCHER_NAME);
if (process.platform === "win32") app.setAppUserModelId("vn.cobble.launcher");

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
    settingsStore = new SettingsStore(path.join(dataDir, "settings.json"), {
      bundledDir: BUNDLED_DIR,
    });
    orchestrator = new LaunchOrchestrator({
      settingsStore,
      dataDir,
      bundledDir: BUNDLED_DIR,
      runtimeInfo: detectRuntimePlatform(),
      onEvent: (ev) => sendToRenderer("launcher:event", ev),
      decryptAccount: decryptStoredAccount,
      encryptAccount: encryptAccountForStorage,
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
