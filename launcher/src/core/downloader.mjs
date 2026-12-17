import { LAUNCHER_USER_AGENT } from "./config.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const ALLOWED_DOWNLOAD_HOSTS = Object.freeze([
  "bowcobble.io.vn",
  "www.bowcobble.io.vn",
  "piston-meta.mojang.com",
  "piston-data.mojang.com",
  "launchermeta.mojang.com",
  "launcher.mojang.com",
  "resources.download.minecraft.net",
  "libraries.minecraft.net",
  "maven.fabricmc.net",
  "meta.fabricmc.net",
  "cdn.modrinth.com",
  "api.adoptium.net",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "codeload.github.com",
]);

export function isAllowedDownloadUrl(rawUrl, extraOrigins = []) {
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

  const allowedOrigins = new Set(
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

  if (allowedOrigins.has(parsed.origin.toLowerCase())) {
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
      return true;
    }
    return false;
  }

  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return ALLOWED_DOWNLOAD_HOSTS.includes(host);
}

export function hashFileStream(filePath, algo = "sha1") {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algo);
    const rs = fs.createReadStream(filePath);
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("end", () => resolve(hash.digest("hex").toLowerCase()));
    rs.on("error", reject);
  });
}

export async function verifyExistingFile(filePath, { sha512 = "", sha256 = "", sha1 = "", size = 0 } = {}) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (size > 0 && stat.size !== size) return false;
    if (sha512) return (await hashFileStream(filePath, "sha512")) === sha512.toLowerCase();
    if (sha256) return (await hashFileStream(filePath, "sha256")) === sha256.toLowerCase();
    if (sha1) return (await hashFileStream(filePath, "sha1")) === sha1.toLowerCase();
    return stat.size > 0;
  } catch {
    return false;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Đã huỷ tải."));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Đã huỷ tải."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup error
  }
}

function getHeader(resp, name) {
  try {
    return resp?.headers?.get?.(name) || "";
  } catch {
    return "";
  }
}

export async function cancelResponseBody(resp) {
  try {
    await resp?.body?.cancel?.();
  } catch {
    // ignore body cancel error
  }
}

export const MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Thực thi fetch với `redirect: "manual"`, kiểm tra từng hop redirect qua `isAllowedUrl`
 * TRƯỚC khi gửi request tiếp theo và huỷ `resp.body` trên mọi hop chuyển hướng/lỗi.
 */
export async function fetchWithAllowedRedirects(
  initialUrl,
  init = {},
  { isAllowedUrl, fetchImpl = fetch, maxRedirects = MAX_REDIRECTS } = {}
) {
  if (typeof isAllowedUrl !== "function") {
    throw new Error("Thiếu hàm kiểm tra URL isAllowedUrl.");
  }
  let currentUrl = String(initialUrl || "").trim();
  let method = init.method || "GET";
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isAllowedUrl(currentUrl)) {
      const err = new Error(`Chặn URL tải không hợp lệ / không thuộc nguồn tin cậy: ${currentUrl}`);
      err.discardPart = true;
      throw err;
    }
    const resp = await fetchImpl(currentUrl, {
      ...init,
      method,
      redirect: "manual",
    });
    if (REDIRECT_STATUSES.has(resp.status)) {
      const loc = getHeader(resp, "location").trim();
      await cancelResponseBody(resp);
      if (!loc) {
        const err = new Error(`Phản hồi chuyển hướng HTTP ${resp.status} thiếu tiêu đề Location.`);
        err.discardPart = true;
        throw err;
      }
      let nextUrl;
      try {
        nextUrl = new URL(loc, currentUrl).toString();
      } catch {
        const err = new Error(`Chặn redirect tới URL không hợp lệ: ${loc}`);
        err.discardPart = true;
        throw err;
      }
      if (!isAllowedUrl(nextUrl)) {
        const err = new Error(`Chặn redirect sang nguồn không tin cậy: ${nextUrl}`);
        err.discardPart = true;
        throw err;
      }
      if (hop >= maxRedirects) {
        const err = new Error(`Quá nhiều lượt chuyển hướng (tối đa ${maxRedirects}).`);
        err.discardPart = true;
        throw err;
      }
      if (resp.status === 303 && method !== "GET" && method !== "HEAD") {
        method = "GET";
      }
      currentUrl = nextUrl;
      continue;
    }
    if (resp.url && !isAllowedUrl(resp.url)) {
      await cancelResponseBody(resp);
      const err = new Error(`Chặn redirect sang nguồn không tin cậy: ${resp.url}`);
      err.discardPart = true;
      throw err;
    }
    return resp;
  }
  const err = new Error(`Quá nhiều lượt chuyển hướng (tối đa ${maxRedirects}).`);
  err.discardPart = true;
  throw err;
}

function parseContentRangeStart(headerVal) {
  if (!headerVal) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(headerVal).trim());
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === "*" ? null : Number(m[3]),
  };
}

/**
 * Tải tệp an toàn (strict HTTPS allowlist + hỗ trợ HTTP Range resume với `.part` + kiểm SHA toàn vẹn + atomic rename).
 */
export async function downloadFileAtomic({
  url,
  destPath,
  sha512 = "",
  sha256 = "",
  sha1 = "",
  size = 0,
  etag = "",
  resume = true,
  extraOrigins = [],
  signal,
  onBytes,
  onRetry,
  idleTimeoutMs = 30_000,
  retries = 3,
  fetchImpl = fetch,
}) {
  if (!isAllowedDownloadUrl(url, extraOrigins)) {
    throw new Error(`Chặn URL tải không hợp lệ / không thuộc nguồn tin cậy: ${url}`);
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const hashAlgo = sha512 ? "sha512" : sha256 ? "sha256" : sha1 ? "sha1" : null;
  const expectedHash = (sha512 || sha256 || sha1 || "").toLowerCase();
  const partPath = resume ? `${destPath}.part` : `${destPath}.${process.pid}.${Date.now()}.tmp`;

  let lastErr = null;
  let lastEtag = typeof etag === "string" ? etag.trim() : "";
  let rangeResetCount = 0;

  for (let attempt = 1; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new Error("Người dùng đã huỷ tải.");

    let existingBytes = 0;
    if (resume && fs.existsSync(partPath)) {
      try {
        const st = fs.statSync(partPath);
        if (!st.isFile() || st.size === 0 || (size > 0 && st.size > size)) {
          safeUnlink(partPath);
        } else if (size > 0 && st.size === size && hashAlgo && expectedHash) {
          const actual = await hashFileStream(partPath, hashAlgo);
          if (actual === expectedHash) {
            onBytes?.(st.size, { resumed: true });
            fs.renameSync(partPath, destPath);
            return { destPath, bytes: st.size, resumed: true, resumedBytes: st.size };
          }
          safeUnlink(partPath);
        } else {
          existingBytes = st.size;
        }
      } catch {
        safeUnlink(partPath);
      }
    }

    let reportedBytes = 0;
    const idle = new AbortController();
    const attemptSignal = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
    const deadline = setTimeout(() => idle.abort(), idleTimeoutMs);

    try {
      const headers = { "User-Agent": LAUNCHER_USER_AGENT };
      if (existingBytes > 0) {
        headers.Range = `bytes=${existingBytes}-`;
        if (lastEtag) {
          headers["If-Range"] = lastEtag;
        }
      }

      const resp = await fetchWithAllowedRedirects(
        url,
        {
          signal: attemptSignal,
          headers,
        },
        {
          isAllowedUrl: (u) => isAllowedDownloadUrl(u, extraOrigins),
          fetchImpl,
        }
      );

      if (resp.status === 416 && existingBytes > 0) {
        await cancelResponseBody(resp);
        safeUnlink(partPath);
        lastEtag = "";
        if (rangeResetCount < 1) {
          rangeResetCount++;
          attempt--;
          continue;
        }
        const err = new Error(`HTTP 416 khi tiếp tục tải ${path.basename(destPath)}`);
        err.discardPart = true;
        throw err;
      }

      if (!resp.ok) {
        await cancelResponseBody(resp);
        const err = new Error(`HTTP ${resp.status} khi tải ${path.basename(destPath)}`);
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
          err.discardPart = true;
        }
        throw err;
      }
      if (!resp.body) {
        throw new Error(`Phản hồi rỗng khi tải ${path.basename(destPath)}`);
      }

      const respEtag = getHeader(resp, "etag").trim();
      if (respEtag) lastEtag = respEtag;

      let appendMode = false;
      if (resp.status === 206 && existingBytes > 0) {
        const crHeader = getHeader(resp, "content-range");
        const parsedRange = parseContentRangeStart(crHeader);
        if (!crHeader || !parsedRange || parsedRange.start !== existingBytes) {
          await cancelResponseBody(resp);
          safeUnlink(partPath);
          lastEtag = "";
          if (rangeResetCount < 1) {
            rangeResetCount++;
            attempt--;
            continue;
          }
          const err = new Error(`Content-Range thiếu hoặc không khớp khi tiếp tục tải ${path.basename(destPath)}`);
          err.discardPart = true;
          throw err;
        }
        if (size > 0 && parsedRange.total !== null && parsedRange.total !== size) {
          await cancelResponseBody(resp);
          const err = new Error(
            `Sai dung lượng tệp ${path.basename(destPath)} (máy chủ báo ${parsedRange.total}, cần ${size}).`
          );
          err.discardPart = true;
          throw err;
        }
        appendMode = true;
        reportedBytes = existingBytes;
        onBytes?.(existingBytes, { resumed: true });
      } else {
        existingBytes = 0;
        appendMode = false;
      }

      const hasher = !appendMode && hashAlgo ? crypto.createHash(hashAlgo) : null;
      deadline.refresh();
      const meter = new Transform({
        transform(chunk, _encoding, next) {
          deadline.refresh();
          hasher?.update(chunk);
          reportedBytes += chunk.length;
          onBytes?.(chunk.length, { resumed: false });
          next(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(resp.body),
        meter,
        fs.createWriteStream(partPath, { flags: appendMode ? "a" : "w" }),
        { signal: attemptSignal }
      );
      attemptSignal.throwIfAborted();

      const finalSize = fs.statSync(partPath).size;
      if (size > 0 && finalSize !== size) {
        const err = new Error(
          `Sai dung lượng tệp ${path.basename(destPath)} (nhận ${finalSize}, cần ${size}).`
        );
        err.discardPart = true;
        throw err;
      }
      if (hashAlgo && expectedHash) {
        const actual = hasher ? hasher.digest("hex").toLowerCase() : await hashFileStream(partPath, hashAlgo);
        if (actual !== expectedHash) {
          const err = new Error(
            `Sai mã kiểm tra ${hashAlgo.toUpperCase()} cho ${path.basename(destPath)} — tệp có thể bị lỗi mạng.`
          );
          err.discardPart = true;
          throw err;
        }
      }

      fs.renameSync(partPath, destPath);
      return {
        destPath,
        bytes: finalSize,
        resumed: appendMode,
        resumedBytes: appendMode ? existingBytes : 0,
      };
    } catch (err) {
      lastErr = idle.signal.aborted
        ? new Error(`Không nhận thêm dữ liệu cho ${path.basename(destPath)} trong ${idleTimeoutMs / 1000} giây.`)
        : err;

      let partSize = 0;
      try {
        partSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
      } catch {
        partSize = 0;
      }
      if (!resume || err?.discardPart || partSize === 0) {
        safeUnlink(partPath);
        lastEtag = "";
      }
      if (signal?.aborted) {
        if (!resume || (!hashAlgo && size <= 0) || partSize === 0) safeUnlink(partPath);
        throw new Error("Người dùng đã huỷ tải.");
      }
      if (attempt >= retries) {
        if (!resume || err?.discardPart || partSize === 0 || (!hashAlgo && size <= 0)) {
          safeUnlink(partPath);
        }
        break;
      }
      onRetry?.({ attempt: attempt + 1, retries, discarded: reportedBytes });
      reportedBytes = 0;
      await sleep(500 * attempt, signal);
    } finally {
      clearTimeout(deadline);
    }
  }

  throw new Error(
    `Không tải được ${path.basename(destPath)} sau ${retries} lần. ${lastErr?.message || ""} Bấm Chơi ngay để thử lại.`,
    { cause: lastErr }
  );
}

/**
 * Chạy hàng đợi kiểm tra + tải song song giới hạn `concurrency` với báo cáo tiến độ MB/s & ETA.
 */
export async function runDownloadQueue(
  items,
  { concurrency = 6, extraOrigins = [], signal, onProgress, fetchImpl = fetch, idleTimeoutMs, cacheDir } = {}
) {
  const totalFiles = items.length;
  const totalBytesKnown = items.reduce((sum, it) => sum + (Number(it.size) > 0 ? Number(it.size) : 0), 0);
  let completedFiles = 0;
  let downloadedFiles = 0;
  let skippedFiles = 0;
  let cachedFiles = 0;
  let completedBytes = 0;
  let networkBytes = 0;
  const startedAt = Date.now();
  let lastEmitAt = 0;
  const pending = new Set();
  const stop = new AbortController();
  const queueSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;

  const emit = (current, force = false) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < 120) return;
    lastEmitAt = now;
    const active = current || pending.values().next().value;
    const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
    const speedBps = Math.round(networkBytes / elapsedSec);
    const totalBytes = Math.max(totalBytesKnown, completedBytes);
    const remainingBytes = Math.max(0, totalBytes - completedBytes);
    const etaSeconds = speedBps > 0 && remainingBytes > 0 ? Math.max(1, Math.round(remainingBytes / speedBps)) : null;
    if (typeof onProgress === "function") {
      onProgress({
        completedFiles,
        totalFiles,
        downloadedFiles,
        skippedFiles,
        completedBytes,
        downloadedBytes: completedBytes,
        totalBytes,
        speedBps,
        etaSeconds,
        currentFile: active?.label || "",
        currentLabel: active?.label || "",
        currentSize: active?.size || 0,
        currentBytes: active?.bytes || 0,
        currentAttempt: active?.attempt || 1,
        retry: active?.attempt || 1,
        checking: active?.checking || false,
      });
    }
  };

  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(concurrency, totalFiles || 1));

  async function worker() {
    while (true) {
      if (queueSignal.aborted) throw new Error("Người dùng đã huỷ tải.");
      const idx = nextIdx++;
      if (idx >= totalFiles) return;
      const item = items[idx];
      const label = item.label || path.basename(item.destPath);
      const progress = { label, size: Number(item.size) || 0, bytes: 0, attempt: 1, checking: true };
      pending.add(progress);
      emit(progress);

      const alreadyValid = await verifyExistingFile(item.destPath, item);
      queueSignal.throwIfAborted();
      if (alreadyValid) {
        skippedFiles++;
        completedFiles++;
        if (Number(item.size) > 0) completedBytes += Number(item.size);
        pending.delete(progress);
        emit(null, completedFiles === totalFiles - 1);
        continue;
      }

      // A new manifest hash automatically invalidates the installer cache.
      // Electron supports readFileSync inside app.asar, even for packed Java archives.
      if (cacheDir && /^[a-f0-9]{128}$/i.test(item.sha512 || "")) {
        const src = path.join(cacheDir, item.sha512.toLowerCase());
        const tmp = item.destPath + "." + crypto.randomUUID() + ".tmp";
        try {
          if (fs.existsSync(src)) {
            fs.mkdirSync(path.dirname(tmp), { recursive: true });
            fs.writeFileSync(tmp, fs.readFileSync(src), { flag: "wx" });
            if (await verifyExistingFile(tmp, item)) {
              queueSignal.throwIfAborted();
              fs.renameSync(tmp, item.destPath);
              cachedFiles++;
              completedFiles++;
              completedBytes += progress.size;
              pending.delete(progress);
              emit(null, completedFiles === totalFiles - 1);
              continue;
            }
          }
        } catch {
          // A damaged or inaccessible cache must still allow a verified network download.
          queueSignal.throwIfAborted();
        } finally {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        }
      }
      progress.checking = false;
      emit(progress, completedFiles === totalFiles - 1);
      await downloadFileAtomic({
        url: item.url,
        destPath: item.destPath,
        sha512: item.sha512 || "",
        sha256: item.sha256 || "",
        sha1: item.sha1 || "",
        size: Number(item.size) || 0,
        etag: item.etag || "",
        extraOrigins,
        signal: queueSignal,
        fetchImpl,
        idleTimeoutMs,
        onRetry: ({ attempt, discarded }) => {
          completedBytes = Math.max(0, completedBytes - discarded);
          progress.bytes = 0;
          progress.attempt = attempt;
          emit(progress, true);
        },
        onBytes: (delta, meta) => {
          progress.bytes += delta;
          completedBytes += delta;
          if (!meta?.resumed) networkBytes += delta;
          emit(progress);
        },
      });
      downloadedFiles++;
      completedFiles++;
      pending.delete(progress);
      emit(null, completedFiles === totalFiles - 1);
    }
  }

  emit(null, true);
  const workers = Array.from({ length: workerCount }, () => worker());
  try {
    await Promise.all(workers);
  } catch (err) {
    stop.abort();
    await Promise.allSettled(workers);
    throw err;
  }
  emit(null, true);

  return { totalFiles, downloadedFiles, skippedFiles, cachedFiles, networkBytes };
}
