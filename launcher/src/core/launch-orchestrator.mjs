import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { refreshMicrosoftAccount } from "./auth-microsoft.mjs";
import { DEFAULT_COBBLEMON_VERSION, detectRuntimePlatform, LAUNCHER_VERSION } from "./config.mjs";
import { ensureJava21 } from "./java-manager.mjs";
import {
  applyGraphicPreset,
  diffModpackState,
  fetchLauncherManifest,
  selectManifestFilesForPreset,
  syncCobblevnModpack,
} from "./modpack-sync.mjs";
import { buildMinecraftLaunchArgs, syncMinecraftAndFabric } from "./mojang-fabric.mjs";
import { evaluateLauncherUpdate } from "./self-updater.mjs";

const MAX_LOG_LINES = 500;

function formatModsProgress(p, { basePercent = 60, spanPercent = 35, maxPercent = 95, loggedRef } = {}) {
  const ratio = p.totalBytes ? p.completedBytes / p.totalBytes : p.completedFiles / (p.totalFiles || 1);
  const cap = p.completedFiles < p.totalFiles ? Math.max(basePercent, maxPercent - 1) : maxPercent;
  const percent = Math.min(cap, Math.round(basePercent + ratio * spanPercent));
  const mb = (n) => (Number(n || 0) / 1048576).toFixed(2);
  const speedBps = Number(p.speedBps || 0);
  const etaSeconds = p.etaSeconds ?? null;
  const currentFile = p.currentFile || p.currentLabel || "";
  const downloadedBytes = Number(p.downloadedBytes ?? p.completedBytes ?? 0);
  const totalBytes = Number(p.totalBytes || 0);
  const retry = Number(p.retry ?? p.currentAttempt ?? 1);
  const size = p.currentSize && !p.checking ? ` · ${mb(p.currentBytes)}/${mb(p.currentSize)} MB` : "";
  const speed = speedBps > 0 && !p.checking ? ` · ${(speedBps / 1048576).toFixed(1)} MB/s` : "";
  const action = p.checking ? "Kiểm tra" : retry > 1 ? `Thử lại lần ${retry}/3` : "Tải";
  const detail = currentFile ? `${action} · ${currentFile}${size}${speed}` : "";
  const retryKey = `${currentFile}/${retry}`;
  let shouldLog = false;
  if (retry > 1 && loggedRef && retryKey !== loggedRef.value) {
    loggedRef.value = retryKey;
    shouldLog = true;
  }
  return {
    shouldLog,
    event: {
      stage: "mods",
      message: p.checking
        ? `Kiểm tra ${p.completedFiles}/${p.totalFiles} tệp`
        : `Đồng bộ ${p.completedFiles}/${p.totalFiles} tệp${speed}`,
      detail,
      percent,
      ...p,
      speedBps,
      etaSeconds,
      currentFile,
      downloadedBytes,
      totalBytes,
      retry,
    },
  };
}

export class LaunchOrchestrator {
  constructor({
    settingsStore,
    dataDir,
    bundledDir = null,
    runtimeInfo = detectRuntimePlatform(),
    onEvent = () => {},
    fetchImpl = fetch,
    spawnImpl = spawn,
    decryptAccount = (acc) => acc,
    encryptAccount = (acc) => acc,
  }) {
    this.settingsStore = settingsStore;
    this.dataDir = path.resolve(dataDir);
    this.bundledDir = bundledDir ? path.resolve(bundledDir) : null;
    this.gameDir = path.join(this.dataDir, "game");
    this.runtimeInfo = runtimeInfo;
    this.onEvent = onEvent;
    this.fetchImpl = fetchImpl;
    this.spawnImpl = spawnImpl;
    this.decryptAccount = typeof decryptAccount === "function" ? decryptAccount : (acc) => acc;
    this.encryptAccount = typeof encryptAccount === "function" ? encryptAccount : (acc) => acc;

    this.state = "idle"; // idle | syncing | launching | running
    this.abortController = null;
    this.gameProcess = null;
    this.logs = [];
    this.lastManifest = null;
    this.lastManifestMeta = { fromCache: false, fromBundled: false, notModified: false, offline: false };
    this.lastDiff = null;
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

  getManifestSummary() {
    if (!this.lastManifest) return null;
    return {
      packVersion: this.lastManifest.packVersion,
      packUpdatedAt: this.lastManifest.packUpdatedAt || this.lastManifest.generatedAt || null,
      cobblemonVersion: this.lastManifest.cobblemonVersion || DEFAULT_COBBLEMON_VERSION,
      launcherLatestVersion: this.lastManifest.launcherLatestVersion || null,
      minLauncherVersion: this.lastManifest.minLauncherVersion || null,
      msClientId: this.lastManifest.msClientId || null,
      changelog: Array.isArray(this.lastManifest.changelog) ? this.lastManifest.changelog : [],
      minecraft: this.lastManifest.minecraft,
      fabricLoader: this.lastManifest.fabricLoader,
      server: this.lastManifest.server,
      links: this.lastManifest.links,
      launcherDownloads: this.lastManifest.launcherDownloads,
      launcherDownloadMeta: this.lastManifest.launcherDownloadMeta || null,
      filesCount: selectManifestFilesForPreset(this.lastManifest.files, this.settingsStore.data.preset).length,
      offline: Boolean(this.lastManifestMeta.offline),
      fromCache: Boolean(this.lastManifestMeta.fromCache),
      fromBundled: Boolean(this.lastManifestMeta.fromBundled),
      notModified: Boolean(this.lastManifestMeta.notModified),
    };
  }

  getStatus() {
    return {
      state: this.state,
      dataDir: this.dataDir,
      gameDir: this.gameDir,
      runtime: this.runtimeInfo,
      totalMemGb: Math.floor(os.totalmem() / (1024 * 1024 * 1024)),
      logs: this.logs.slice(-150),
      offline: Boolean(this.lastManifestMeta.offline),
      lastManifest: this.getManifestSummary(),
      lastDiff: this.lastDiff,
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

  async refreshManifestOnly({ bypassEtag = false } = {}) {
    const portalUrl = this.settingsStore.data.portalUrl;
    const res = await fetchLauncherManifest(portalUrl, this.dataDir, {
      bundledDir: this.bundledDir,
      fetchImpl: this.fetchImpl,
      bypassEtag,
    });
    this.lastManifest = res.manifest;
    this.lastManifestMeta = {
      fromCache: Boolean(res.fromCache),
      fromBundled: Boolean(res.fromBundled),
      notModified: Boolean(res.notModified),
      offline: Boolean(res.offline),
    };
    return res;
  }

  async checkUpdates({ fullHash = false, refreshManifest = true } = {}) {
    if (refreshManifest || !this.lastManifest) {
      try {
        await this.refreshManifestOnly({ bypassEtag: Boolean(fullHash) });
      } catch (err) {
        if (!this.lastManifest) throw err;
        this.lastManifestMeta.offline = true;
      }
    }
    const diff = await diffModpackState({
      instanceDir: this.gameDir,
      manifest: this.lastManifest,
      preset: this.settingsStore.data.preset,
      fullHash: Boolean(fullHash),
    });
    this.lastDiff = diff;
    const launcherUpdate = evaluateLauncherUpdate({
      currentVersion: LAUNCHER_VERSION,
      manifest: this.lastManifest,
    });
    const summary = this.getManifestSummary();
    this._emit("updates", { diff, launcherUpdate, manifest: summary, offline: this.lastManifestMeta.offline });
    return {
      ok: true,
      manifest: summary,
      diff,
      launcherUpdate,
      offline: Boolean(this.lastManifestMeta.offline),
      fromCache: Boolean(this.lastManifestMeta.fromCache),
      fromBundled: Boolean(this.lastManifestMeta.fromBundled),
    };
  }

  async updatePack({ fullHash = false, forceApplyPreset = false } = {}) {
    if (this.state !== "idle") {
      throw new Error(
        this.state === "running"
          ? "Vui lòng đóng game BowCobble trước khi cập nhật hoặc sửa lỗi tệp."
          : "Launcher đang tải dữ liệu, vui lòng chờ hoàn tất hoặc bấm Huỷ."
      );
    }

    this.state = "syncing";
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const settings = { ...this.settingsStore.data };
    const modeLabel = fullHash ? "kiểm tra & sửa lỗi tệp" : "cập nhật gói game";

    this._emit("progress", { stage: "manifest", message: `Đang ${modeLabel}...`, percent: 2 });
    this._appendLog("LAUNCHER", `Bắt đầu ${modeLabel} (preset=${settings.preset}).`);

    try {
      const mfRes = await fetchLauncherManifest(settings.portalUrl, this.dataDir, {
        bundledDir: this.bundledDir,
        fetchImpl: this.fetchImpl,
        signal,
        bypassEtag: Boolean(fullHash),
      });
      this.lastManifest = mfRes.manifest;
      this.lastManifestMeta = {
        fromCache: Boolean(mfRes.fromCache),
        fromBundled: Boolean(mfRes.fromBundled),
        notModified: Boolean(mfRes.notModified),
        offline: Boolean(mfRes.offline),
      };

      const loggedRef = { value: "" };
      const modRes = await syncCobblevnModpack({
        manifest: mfRes.manifest,
        gameDir: this.gameDir,
        portalUrl: settings.portalUrl,
        bundledDir: this.bundledDir,
        preset: settings.preset,
        forceApplyPreset: Boolean(forceApplyPreset),
        signal,
        fetchImpl: this.fetchImpl,
        onProgress: (p) => {
          const { shouldLog, event } = formatModsProgress(p, {
            basePercent: 5,
            spanPercent: 90,
            maxPercent: 96,
            loggedRef,
          });
          if (shouldLog) this._appendLog("LAUNCHER", event.detail);
          this._emit("progress", event);
        },
      });

      const backupNote =
        modRes.backedUpObsoleteFiles?.length > 0
          ? `, sao lưu ${modRes.backedUpObsoleteFiles.length} tệp cũ đã chỉnh sửa`
          : "";
      this._appendLog(
        "LAUNCHER",
        `Hoàn tất ${modeLabel}: tải mới ${modRes.downloadedFiles}, từ bộ cài ${modRes.cachedFiles}, giữ sẵn ${modRes.skippedFiles}, dọn cũ ${modRes.removedObsoleteFiles}${backupNote}.`
      );

      this._emit("progress", { stage: "verify", message: "Đang xác nhận trạng thái gói game...", percent: 98 });
      const diff = await diffModpackState({
        instanceDir: this.gameDir,
        manifest: this.lastManifest,
        preset: settings.preset,
        fullHash: Boolean(fullHash),
      });
      this.lastDiff = diff;
      const launcherUpdate = evaluateLauncherUpdate({
        currentVersion: LAUNCHER_VERSION,
        manifest: this.lastManifest,
      });

      this.abortController = null;
      this.state = "idle";
      const summary = this.getManifestSummary();
      this._emit("updated", { modRes, diff, launcherUpdate, manifest: summary, repaired: Boolean(fullHash) });
      return { ok: true, modRes, diff, launcherUpdate, manifest: summary };
    } catch (err) {
      const msg = err?.message || `Không thể ${modeLabel}.`;
      this._appendLog("LAUNCHER", `LỖI: ${msg}`);
      this.abortController = null;
      this.state = "idle";
      this._emit("error", { message: msg });
      throw err;
    }
  }

  resetGraphicPreset(preset) {
    const targetPreset = preset || this.settingsStore.data.preset;
    const res = applyGraphicPreset(this.gameDir, targetPreset);
    this._appendLog("LAUNCHER", `Đã áp dụng lại cài đặt đồ hoạ mặc định (${res.preset}).`);
    return res;
  }

  async launch({ account: explicitAccount = null } = {}) {
    if (this.state !== "idle") {
      throw new Error(
        this.state === "running"
          ? "Game BowCobble đang chạy rồi!"
          : "Launcher đang tải dữ liệu, vui lòng chờ hoàn tất hoặc bấm Huỷ."
      );
    }

    const rawAccount = explicitAccount || this.settingsStore.getActiveAccount();
    if (!rawAccount) {
      throw new Error("Vui lòng chọn tài khoản Microsoft hoặc nhập tên nhân vật Offline trước khi chơi.");
    }
    let account = explicitAccount ? { ...explicitAccount } : this.decryptAccount(rawAccount);

    this.state = "syncing";
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const settings = { ...this.settingsStore.data };

    this._emit("progress", { stage: "manifest", message: "Đang kiểm tra bản cập nhật BowCobble...", percent: 2 });
    this._appendLog("LAUNCHER", `Bắt đầu khởi chạy BowCobble với tài khoản ${account.username} (${account.type}).`);

    try {
      // 1) Tải manifest từ bowcobble.io.vn (tự fallback sang cache hoặc gói nhúng sẵn nếu mất mạng)
      const mfRes = await fetchLauncherManifest(settings.portalUrl, this.dataDir, {
        bundledDir: this.bundledDir,
        fetchImpl: this.fetchImpl,
        signal,
      });
      const { manifest, fromCache, fromBundled, notModified, offline } = mfRes;
      this.lastManifest = manifest;
      this.lastManifestMeta = {
        fromCache: Boolean(fromCache),
        fromBundled: Boolean(fromBundled),
        notModified: Boolean(notModified),
        offline: Boolean(offline),
      };
      if (fromBundled) {
        this._appendLog("LAUNCHER", "Cổng web đang bảo trì hoặc mất mạng — đang dùng gói manifest nhúng sẵn & Modrinth CDN.");
      } else if (offline && fromCache) {
        this._appendLog("LAUNCHER", "Không nối được cổng web — đang dùng bản manifest đã lưu cục bộ.");
      }

      // 1b) Làm mới phiên Microsoft nếu cần (hỗ trợ cả env, build-config, settings và manifest.msClientId)
      if (account.type === "microsoft") {
        this._emit("progress", { stage: "auth", message: "Đang xác thực tài khoản Microsoft...", percent: 4 });
        const msClientId =
          typeof this.settingsStore.getMicrosoftClientId === "function"
            ? this.settingsStore.getMicrosoftClientId(manifest)
            : settings.microsoftClientId || manifest.msClientId || "";
        account = await refreshMicrosoftAccount(account, msClientId, {
          fetchImpl: this.fetchImpl,
          signal,
        });
        this.settingsStore.upsertAccount(this.encryptAccount(account));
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
      const loggedRef = { value: "" };
      const modRes = await syncCobblevnModpack({
        manifest,
        gameDir: this.gameDir,
        portalUrl: settings.portalUrl,
        bundledDir: this.bundledDir,
        preset: settings.preset,
        signal,
        fetchImpl: this.fetchImpl,
        onProgress: (p) => {
          const { shouldLog, event } = formatModsProgress(p, {
            basePercent: 60,
            spanPercent: 35,
            maxPercent: 95,
            loggedRef,
          });
          if (shouldLog) this._appendLog("LAUNCHER", event.detail);
          this._emit("progress", event);
        },
      });
      const backupNote =
        modRes.backedUpObsoleteFiles?.length > 0
          ? `, sao lưu ${modRes.backedUpObsoleteFiles.length} tệp cũ đã sửa`
          : "";
      this._appendLog(
        "LAUNCHER",
        `Đồng bộ mod xong: tải mới ${modRes.downloadedFiles}, từ bộ cài ${modRes.cachedFiles}, giữ sẵn ${modRes.skippedFiles}, dọn cũ ${modRes.removedObsoleteFiles}${backupNote}.`
      );
      this.lastDiff = {
        upToDate: true,
        totalDownloadBytes: 0,
        toDownloadCount: 0,
        toDeleteCount: 0,
        toDownload: [],
        toDelete: [],
        reasons: [],
      };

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

      const ram = args.find((arg) => arg.startsWith("-Xmx"));
      this._appendLog("LAUNCHER", `Giới hạn RAM Minecraft ${ram}`);
      const child = this.spawnImpl(javaInfo.javaBin, args, {
        cwd: this.gameDir,
        shell: false,
        windowsHide: false,
      });
      this.gameProcess = child;
      this.abortController = null;
      this.state = "running";
      this._emit("running", { pid: child.pid || null, message: `BowCobble · Vĩnh Hà đang chạy · RAM tối đa ${ram.slice(4)}B` });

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
