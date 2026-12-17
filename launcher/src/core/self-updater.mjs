import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { detectRuntimePlatform, LAUNCHER_USER_AGENT } from "./config.mjs";
import { cancelResponseBody, fetchWithAllowedRedirects } from "./downloader.mjs";

export const SELF_UPDATE_ALLOWED_HOSTS = Object.freeze([
  "bowcobble.io.vn",
  "www.bowcobble.io.vn",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

const SHA256_RE = /^[0-9a-f]{64}$/i;
const MAX_INSTALLER_BYTES = 512 * 1024 * 1024; // 512 MiB sanity cap

export function compareSemver(a, b) {
  const parse = (raw) => {
    const cleaned = String(raw || "0.0.0").trim().replace(/^v/i, "");
    const [core, pre = ""] = cleaned.split("-", 2);
    const parts = core.split(".").map((n) => {
      const v = Number.parseInt(n, 10);
      return Number.isFinite(v) && v >= 0 ? v : 0;
    });
    return { major: parts[0] || 0, minor: parts[1] || 0, patch: parts[2] || 0, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

export function evaluateLauncherUpdate({ currentVersion, manifest } = {}) {
  const cur = String(currentVersion || "0.0.0").trim();
  const latestVersion = typeof manifest?.launcherLatestVersion === "string" ? manifest.launcherLatestVersion.trim() : null;
  const minVersion = typeof manifest?.minLauncherVersion === "string" ? manifest.minLauncherVersion.trim() : null;
  const newerAvailable = Boolean(latestVersion && compareSemver(latestVersion, cur) > 0);
  const forceUpdate = Boolean(minVersion && compareSemver(cur, minVersion) < 0);
  return {
    currentVersion: cur,
    latestVersion,
    minVersion,
    updateAvailable: newerAvailable || forceUpdate,
    forceUpdate,
  };
}

export function isAllowedSelfUpdateUrl(rawUrl, extraOrigins = []) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\r\n\0\t]/.test(trimmed)) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;

  const allowedExtras = new Set(
    (Array.isArray(extraOrigins) ? extraOrigins : [])
      .map((o) => {
        try {
          return new URL(String(o)).origin.toLowerCase();
        } catch {
          return "";
        }
      })
      .filter(Boolean)
  );
  if (allowedExtras.has(parsed.origin.toLowerCase())) {
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  }

  if (parsed.protocol !== "https:") return false;
  return SELF_UPDATE_ALLOWED_HOSTS.includes(parsed.hostname.toLowerCase());
}

function sanitizeFileName(raw, fallback, requiredExtRe = null) {
  const base = path.basename(String(raw || "")).replace(/[^A-Za-z0-9._-]/g, "");
  if (!base || base === "." || base === "..") return fallback;
  if (requiredExtRe && !requiredExtRe.test(base)) return fallback;
  return base;
}

export function selectPlatformArtifact(manifest, runtimeInfo = detectRuntimePlatform()) {
  const platform = runtimeInfo?.platform || process.platform;
  const arch = runtimeInfo?.arch || process.arch;
  let key = null;
  let fallbackName = "BowCobble-Launcher-Update";
  let requiredExtRe = null;
  if (platform === "win32") {
    key = "windows";
    fallbackName = "BowCobble-Launcher-Windows-Setup.exe";
    requiredExtRe = /\.exe$/i;
  } else if (platform === "darwin") {
    key = arch === "arm64" || arch === "aarch64" ? "macArm64" : "macX64";
    fallbackName = `BowCobble-Launcher-Mac-${arch === "arm64" || arch === "aarch64" ? "arm64" : "x64"}.dmg`;
    requiredExtRe = /\.dmg$/i;
  }
  if (!key) {
    throw new Error(`Tự cập nhật chưa hỗ trợ nền tảng ${platform} (${arch}).`);
  }

  const raw = manifest?.launcherDownloads?.[key];
  const meta = manifest?.launcherDownloadMeta?.[key];
  let url = "";
  let sha256 = "";
  let sizeBytes = 0;
  let fileName = "";
  let version = manifest?.launcherLatestVersion || "";

  if (typeof raw === "string") {
    url = raw.trim();
    sha256 = String(meta?.sha256 || "").trim();
    sizeBytes = Number(meta?.sizeBytes || 0);
    fileName = String(meta?.fileName || "").trim();
    version = String(meta?.version || version || "").trim();
  } else if (raw && typeof raw === "object") {
    url = String(raw.url || "").trim();
    sha256 = String(raw.sha256 || meta?.sha256 || "").trim();
    sizeBytes = Number(raw.sizeBytes || meta?.sizeBytes || 0);
    fileName = String(raw.fileName || meta?.fileName || "").trim();
    version = String(raw.version || version || "").trim();
  }

  if (!url) {
    throw new Error(`Không tìm thấy gói cập nhật Launcher cho nền tảng ${key}.`);
  }
  if (!SHA256_RE.test(sha256)) {
    throw new Error(`Thiếu mã kiểm tra SHA-256 hợp lệ cho gói cập nhật Launcher (${key}).`);
  }
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_INSTALLER_BYTES) {
    throw new Error(`Dung lượng gói cập nhật Launcher không hợp lệ.`);
  }

  let urlBase = "";
  try {
    urlBase = path.basename(new URL(url).pathname);
  } catch {
    urlBase = "";
  }

  return {
    key,
    url,
    sha256: sha256.toLowerCase(),
    sizeBytes,
    fileName: sanitizeFileName(
      fileName || (requiredExtRe && requiredExtRe.test(urlBase) ? urlBase : ""),
      fallbackName,
      requiredExtRe
    ),
    version,
  };
}

function safeUnlink(p) {
  try {
    if (p && fs.existsSync(p)) fs.unlinkSync(p);
  } catch {
    // ignore
  }
}

export async function downloadAndVerifySelfUpdate({
  manifest,
  runtimeInfo = detectRuntimePlatform(),
  tempDir = path.join(os.tmpdir(), "bowcobble-self-update"),
  extraOrigins = [],
  signal,
  onProgress,
  fetchImpl = fetch,
  idleTimeoutMs = 45_000,
}) {
  const artifact = selectPlatformArtifact(manifest, runtimeInfo);
  if (!isAllowedSelfUpdateUrl(artifact.url, extraOrigins)) {
    throw new Error(`Chặn URL cập nhật Launcher ngoài nguồn tin cậy: ${artifact.url}`);
  }

  fs.mkdirSync(tempDir, { recursive: true });
  const destPath = path.join(tempDir, artifact.fileName);
  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.part`;

  const idle = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
  const deadline = setTimeout(() => idle.abort(), idleTimeoutMs);

  let downloadedBytes = 0;
  let totalBytes = artifact.sizeBytes || 0;
  const startedAt = Date.now();
  let lastEmitAt = 0;

  const emit = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < 120) return;
    lastEmitAt = now;
    const elapsedSec = Math.max(0.15, (now - startedAt) / 1000);
    const speedBps = Math.round(downloadedBytes / elapsedSec);
    const effectiveTotal = Math.max(totalBytes, downloadedBytes);
    const etaSeconds =
      speedBps > 0 && effectiveTotal > downloadedBytes
        ? Math.max(1, Math.round((effectiveTotal - downloadedBytes) / speedBps))
        : null;
    const percent = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
    onProgress?.({
      stage: "self-update",
      fileName: artifact.fileName,
      version: artifact.version,
      downloadedBytes,
      totalBytes: totalBytes > 0 ? totalBytes : effectiveTotal,
      speedBps,
      etaSeconds,
      percent,
    });
  };

  try {
    emit(true);
    const resp = await fetchWithAllowedRedirects(
      artifact.url,
      {
        signal: combinedSignal,
        headers: { "User-Agent": LAUNCHER_USER_AGENT },
      },
      {
        isAllowedUrl: (u) => isAllowedSelfUpdateUrl(u, extraOrigins),
        fetchImpl,
      }
    );
    if (!resp.ok) {
      await cancelResponseBody(resp);
      throw new Error(`Không tải được bản cập nhật Launcher (HTTP ${resp.status}).`);
    }
    if (!resp.body) {
      throw new Error("Phản hồi rỗng khi tải bản cập nhật Launcher.");
    }

    const contentLen = Number(resp.headers?.get?.("content-length") || 0);
    if (totalBytes <= 0 && Number.isFinite(contentLen) && contentLen > 0) {
      if (contentLen > MAX_INSTALLER_BYTES) {
        await cancelResponseBody(resp);
        throw new Error("Gói cập nhật Launcher vượt quá giới hạn dung lượng cho phép.");
      }
      totalBytes = contentLen;
    }

    const hasher = crypto.createHash("sha256");
    deadline.refresh();
    const meter = new Transform({
      transform(chunk, _enc, next) {
        deadline.refresh();
        downloadedBytes += chunk.length;
        if (downloadedBytes > MAX_INSTALLER_BYTES) {
          next(new Error("Gói cập nhật Launcher vượt quá giới hạn dung lượng cho phép."));
          return;
        }
        hasher.update(chunk);
        emit(false);
        next(null, chunk);
      },
    });

    await pipeline(Readable.fromWeb(resp.body), meter, fs.createWriteStream(tmpPath), { signal: combinedSignal });
    combinedSignal.throwIfAborted();

    if (artifact.sizeBytes > 0 && downloadedBytes !== artifact.sizeBytes) {
      throw new Error(`Sai dung lượng gói cập nhật Launcher (nhận ${downloadedBytes}, cần ${artifact.sizeBytes}).`);
    }
    const actualSha256 = hasher.digest("hex").toLowerCase();
    const aBuf = Buffer.from(actualSha256, "hex");
    const bBuf = Buffer.from(artifact.sha256, "hex");
    if (aBuf.length !== bBuf.length || !crypto.timingSafeEqual(aBuf, bBuf)) {
      throw new Error("Sai mã kiểm tra SHA-256 cho gói cập nhật Launcher — tệp đã bị hủy để đảm bảo an toàn.");
    }

    fs.renameSync(tmpPath, destPath);
    emit(true);
    return { filePath: destPath, artifact, sha256: actualSha256, bytes: downloadedBytes };
  } catch (err) {
    safeUnlink(tmpPath);
    if (signal?.aborted) {
      throw new Error("Người dùng đã huỷ tải bản cập nhật Launcher.");
    }
    if (idle.signal.aborted) {
      throw new Error(`Hết thời gian chờ khi tải bản cập nhật Launcher (${idleTimeoutMs / 1000}s).`);
    }
    throw err;
  } finally {
    clearTimeout(deadline);
  }
}

export async function applySelfUpdate({
  filePath,
  platform = process.platform,
  spawnImpl = spawn,
  openPathImpl,
}) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error("Không tìm thấy tệp cài đặt Launcher vừa tải.");
  }
  if (platform === "win32") {
    if (!/\.exe$/i.test(filePath)) {
      throw new Error("Từ chối chạy tệp cài đặt Windows không có đuôi .exe.");
    }
    const child = spawnImpl(filePath, ["--updated", "/S", "--force-run"], {
      detached: true,
      shell: false,
      stdio: "ignore",
    });
    child?.unref?.();
    return {
      action: "spawned",
      shouldQuit: true,
      filePath,
    };
  }
  if (platform === "darwin") {
    if (!/\.dmg$/i.test(filePath)) {
      throw new Error("Từ chối mở tệp cài đặt macOS không có đuôi .dmg.");
    }
    if (typeof openPathImpl !== "function") {
      throw new Error("Thiếu hàm openPathImpl để mở tệp DMG trên macOS.");
    }
    const errMsg = await openPathImpl(filePath);
    if (typeof errMsg === "string" && errMsg.trim()) {
      throw new Error(`Không mở được tệp DMG: ${errMsg.trim()}`);
    }
    return {
      action: "opened-dmg",
      shouldQuit: false,
      filePath,
      message: "Kéo BowCobble Launcher vào Applications rồi mở lại.",
    };
  }
  throw new Error(`Chưa hỗ trợ tự cài đặt Launcher trên nền tảng ${platform}.`);
}

export async function performSelfUpdate(options) {
  const downloaded = await downloadAndVerifySelfUpdate(options);
  const applied = await applySelfUpdate({
    filePath: downloaded.filePath,
    platform: options.runtimeInfo?.platform || process.platform,
    spawnImpl: options.spawnImpl,
    openPathImpl: options.openPathImpl,
  });
  return { ...downloaded, ...applied };
}
