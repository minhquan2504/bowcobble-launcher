import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { refreshMicrosoftAccount } from "./auth-microsoft.mjs";
import { detectRuntimePlatform } from "./config.mjs";
import { ensureJava21 } from "./java-manager.mjs";
import { fetchLauncherManifest, syncCobblevnModpack } from "./modpack-sync.mjs";
import { buildMinecraftLaunchArgs, syncMinecraftAndFabric } from "./mojang-fabric.mjs";

const MAX_LOG_LINES = 500;

export class LaunchOrchestrator {
  constructor({
    settingsStore,
    dataDir,
    bundledDir = null,
    runtimeInfo = detectRuntimePlatform(),
    onEvent = () => {},
    fetchImpl = fetch,
    spawnImpl = spawn,
  }) {
    this.settingsStore = settingsStore;
    this.dataDir = path.resolve(dataDir);
    this.bundledDir = bundledDir ? path.resolve(bundledDir) : null;
    this.gameDir = path.join(this.dataDir, "game");
    this.runtimeInfo = runtimeInfo;
    this.onEvent = onEvent;
    this.fetchImpl = fetchImpl;
    this.spawnImpl = spawnImpl;

    this.state = "idle"; // idle | syncing | launching | running
    this.abortController = null;
    this.gameProcess = null;
    this.logs = [];
    this.lastManifest = null;
  }

  _emit(type, payload = {}) {
    try {
      this.onEvent({ type, state: this.state, ...payload });
    } catch {
      // never crash orchestrator on listener error
    }
  }

  _appendLog(source, raw) {
    const lines = String(raw || "").replace(/\r\n/g, "\n").split("\n");
    for (const line of lines) {
      if (!line) continue;
      const entry = `[${new Date().toTimeString().slice(0, 8)}] [${source}] ${line}`;
      this.logs.push(entry);
      if (this.logs.length > MAX_LOG_LINES) this.logs.shift();
      this._emit("log", { line: entry });
    }
  }

  getStatus() {
    return {
      state: this.state,
      dataDir: this.dataDir,
      gameDir: this.gameDir,
      runtime: this.runtimeInfo,
      totalMemGb: Math.round(os.totalmem() / (1024 * 1024 * 1024)),
      logs: this.logs.slice(-150),
      lastManifest: this.lastManifest
        ? {
            packVersion: this.lastManifest.packVersion,
            launcherLatestVersion: this.lastManifest.launcherLatestVersion,
            minecraft: this.lastManifest.minecraft,
            fabricLoader: this.lastManifest.fabricLoader,
            server: this.lastManifest.server,
            links: this.lastManifest.links,
            launcherDownloads: this.lastManifest.launcherDownloads,
            filesCount: Array.isArray(this.lastManifest.files) ? this.lastManifest.files.length : 0,
          }
        : null,
    };
  }

  cancel() {
    if (this.abortController && this.state === "syncing") {
      this.abortController.abort();
      this._appendLog("LAUNCHER", "Đang huỷ tiến trình tải theo yêu cầu...");
      return true;
    }
    return false;
  }

  stopGame() {
    if (this.gameProcess && !this.gameProcess.killed) {
      try {
        this.gameProcess.kill("SIGTERM");
        this._appendLog("LAUNCHER", "Đã gửi tín hiệu dừng tiến trình Minecraft.");
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async refreshManifestOnly() {
    const portalUrl = this.settingsStore.data.portalUrl;
    const { manifest, fromCache, fromBundled } = await fetchLauncherManifest(portalUrl, this.dataDir, {
      bundledDir: this.bundledDir,
      fetchImpl: this.fetchImpl,
    });
    this.lastManifest = manifest;
    return { manifest, fromCache, fromBundled };
  }

  async launch() {
    if (this.state !== "idle") {
      throw new Error(
        this.state === "running"
          ? "Game BowCobble đang chạy rồi!"
          : "Launcher đang tải dữ liệu, vui lòng chờ hoàn tất hoặc bấm Huỷ."
      );
    }

    let account = this.settingsStore.getActiveAccount();
    if (!account) {
      throw new Error("Vui lòng chọn tài khoản Microsoft hoặc nhập tên nhân vật Offline trước khi chơi.");
    }

    this.state = "syncing";
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const settings = this.settingsStore.data;

    this._emit("progress", { stage: "manifest", message: "Đang kiểm tra bản cập nhật BowCobble...", percent: 2 });
    this._appendLog("LAUNCHER", `Bắt đầu khởi chạy BowCobble với tài khoản ${account.username} (${account.type}).`);

    try {
      // 0) Làm mới phiên Microsoft nếu cần
      if (account.type === "microsoft") {
        this._emit("progress", { stage: "auth", message: "Đang xác thực tài khoản Microsoft...", percent: 4 });
        account = await refreshMicrosoftAccount(account, settings.microsoftClientId, {
          fetchImpl: this.fetchImpl,
          signal,
        });
        this.settingsStore.upsertAccount(account);
      }

      // 1) Tải manifest từ cobblevn.vn (tự fallback sang gói nhúng sẵn trong app nếu cổng web chưa mở)
      const { manifest, fromCache, fromBundled } = await fetchLauncherManifest(settings.portalUrl, this.dataDir, {
        bundledDir: this.bundledDir,
        fetchImpl: this.fetchImpl,
        signal,
      });
      this.lastManifest = manifest;
      if (fromBundled) {
        this._appendLog("LAUNCHER", "Cổng web đang bảo trì hoặc chưa trỏ domain — đang dùng gói manifest nhúng sẵn & Modrinth CDN.");
      } else if (fromCache) {
        this._appendLog("LAUNCHER", "Không nối được cổng web — đang dùng bản manifest đã lưu cục bộ.");
      }

      // 2) Bảo đảm Java 21
      const javaInfo = await ensureJava21({
        dataDir: this.dataDir,
        customJavaPath: settings.customJavaPath,
        runtimeInfo: this.runtimeInfo,
        signal,
        fetchImpl: this.fetchImpl,
        onProgress: (p) => {
          this._emit("progress", {
            stage: "java",
            message: p.message,
            percent: Math.round(5 + (p.percent || 0) * 0.15),
          });
        },
      });
      this._appendLog("LAUNCHER", `Dùng Java ${javaInfo.major}: ${javaInfo.javaBin}`);

      // 3) Đồng bộ Minecraft 1.21.1 + Fabric 0.20.1 + Assets
      const mcBundle = await syncMinecraftAndFabric({
        dataDir: this.dataDir,
        mcVersion: manifest.minecraft || "1.21.1",
        versionId: manifest.versionId || "CobbleVN-1.21.1",
        fabricProfile: manifest.fabricProfile,
        runtimeInfo: this.runtimeInfo,
        signal,
        fetchImpl: this.fetchImpl,
        onProgress: (p) => {
          const ratio = p.totalFiles > 0 ? p.completedFiles / p.totalFiles : 0;
          const isAssets = p.stage === "assets";
          const percent = isAssets ? Math.round(35 + ratio * 25) : Math.round(20 + ratio * 15);
          const speedMb = p.speedBps > 0 ? ` · ${(p.speedBps / 1048576).toFixed(1)} MB/s` : "";
          const label = isAssets
            ? `Đang đồng bộ tài nguyên game (${p.completedFiles}/${p.totalFiles})${speedMb}`
            : `Đang tải lõi Minecraft & Fabric (${p.completedFiles}/${p.totalFiles})${speedMb}`;
          this._emit("progress", { stage: p.stage, message: label, percent, ...p });
        },
      });

      // 4) Đồng bộ Modpack CobbleVN + FancyMenu + Resource Pack + options.txt + servers.dat
      const modRes = await syncCobblevnModpack({
        manifest,
        gameDir: this.gameDir,
        portalUrl: settings.portalUrl,
        bundledDir: this.bundledDir,
        preset: settings.preset,
        signal,
        fetchImpl: this.fetchImpl,
        onProgress: (p) => {
          const ratio = p.totalFiles > 0 ? p.completedFiles / p.totalFiles : 0;
          const percent = Math.round(60 + ratio * 35);
          const speedMb = p.speedBps > 0 ? ` · ${(p.speedBps / 1048576).toFixed(1)} MB/s` : "";
          this._emit("progress", {
            stage: "mods",
            message: `Đang đồng bộ gói mod BowCobble (${p.completedFiles}/${p.totalFiles})${speedMb}`,
            percent,
            ...p,
          });
        },
      });
      this._appendLog(
        "LAUNCHER",
        `Đồng bộ mod xong: tải mới ${modRes.downloadedFiles}, giữ sẵn ${modRes.skippedFiles}, dọn cũ ${modRes.removedObsoleteFiles}.`
      );

      // 5) Khởi chạy Minecraft (shell: false — chống command injection 100%)
      this.state = "launching";
      this._emit("progress", { stage: "launching", message: "Đang khởi chạy BowCobble · Vĩnh Hà...", percent: 98 });

      fs.mkdirSync(this.gameDir, { recursive: true });
      const args = buildMinecraftLaunchArgs({
        account,
        ramGb: settings.ramGb,
        totalMemBytes: os.totalmem(),
        gameDir: this.gameDir,
        assetsDir: mcBundle.assetsDir,
        assetIndexId: mcBundle.assetIndexId,
        nativesDir: mcBundle.nativesDir,
        classpath: mcBundle.classpath,
        mainClass: mcBundle.mainClass,
        versionId: manifest.versionId || "CobbleVN-1.21.1",
        fabricJvmArgs: mcBundle.fabricJvmArgs,
        quickPlayServer: settings.quickPlay ? manifest.server : null,
        runtimeInfo: this.runtimeInfo,
      });

      const child = this.spawnImpl(javaInfo.javaBin, args, {
        cwd: this.gameDir,
        shell: false,
        windowsHide: false,
      });
      this.gameProcess = child;
      this.abortController = null;
      this.state = "running";
      this._emit("running", { pid: child.pid || null, message: "BowCobble · Vĩnh Hà đang chạy!" });

      child.stdout?.on("data", (buf) => this._appendLog("MC", buf.toString("utf8")));
      child.stderr?.on("data", (buf) => this._appendLog("MC-ERR", buf.toString("utf8")));
      child.on("error", (err) => {
        this._appendLog("LAUNCHER", `Lỗi khởi chạy Java: ${err.message}`);
        this.gameProcess = null;
        this.state = "idle";
        this._emit("error", { message: `Không khởi chạy được Java: ${err.message}` });
      });
      child.on("close", (code, sig) => {
        this._appendLog("LAUNCHER", `Minecraft đã đóng (exit=${code ?? "null"}, signal=${sig ?? "none"}).`);
        this.gameProcess = null;
        this.state = "idle";
        this._emit("closed", { code, signal: sig });
      });

      return { ok: true, pid: child.pid || null, closeOnLaunch: Boolean(settings.closeOnLaunch) };
    } catch (err) {
      const msg = err?.message || "Khởi chạy thất bại do lỗi không xác định.";
      this._appendLog("LAUNCHER", `LỖI: ${msg}`);
      this.abortController = null;
      this.state = "idle";
      this._emit("error", { message: msg });
      throw err;
    }
  }
}
