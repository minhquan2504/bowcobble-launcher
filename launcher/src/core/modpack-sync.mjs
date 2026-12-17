import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PACK_VERSION,
  DEFAULT_SERVER_HOST,
  DEFAULT_SERVER_PORT,
  normalizePreset,
  LAUNCHER_USER_AGENT,
} from "./config.mjs";
import {
  cancelResponseBody,
  fetchWithAllowedRedirects,
  hashFileStream,
  isAllowedDownloadUrl,
  runDownloadQueue,
  verifyExistingFile,
} from "./downloader.mjs";

const MANAGED_FILE = ".cobblevn-managed.json";
const COBBLEVN_RP_FILE = "CobbleVN-resourcepack.zip";
const DEFAULT_SHADER_FILE = "ComplementaryUnbound_r5.10.zip";

function migrateManifestServerPort(manifest) {
  if (
    manifest?.server?.host === DEFAULT_SERVER_HOST &&
    (!manifest.server.port || manifest.server.port === 25565)
  ) {
    manifest.server.port = DEFAULT_SERVER_PORT;
  }
  return manifest;
}

export function appendVersionQuery(rawUrl, sha1, { source = "", portalUrl = "" } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl.startsWith("bundled://")) return rawUrl;
  const cleanSha1 = String(sha1 || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(cleanSha1)) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has("v")) return rawUrl;
    let isInternal = source === "cobblevn" || parsed.pathname.includes("/api/launcher/files/");
    if (!isInternal && portalUrl) {
      try {
        if (parsed.origin.toLowerCase() === new URL(portalUrl).origin.toLowerCase()) {
          isInternal = true;
        }
      } catch {
        // ignore invalid portalUrl
      }
    }
    if (!isInternal) return rawUrl;
    parsed.searchParams.set("v", cleanSha1);
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function readManagedManifest(instanceDir) {
  try {
    const managedPath = path.join(instanceDir, MANAGED_FILE);
    if (!fs.existsSync(managedPath)) return { version: null, updatedAt: null, files: {} };
    const raw = JSON.parse(fs.readFileSync(managedPath, "utf8"));
    return {
      version: typeof raw?.version === "string" ? raw.version : null,
      updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : null,
      files: raw?.files && typeof raw.files === "object" ? raw.files : {},
    };
  } catch {
    return { version: null, updatedAt: null, files: {} };
  }
}

export function normalizeSafeRelPath(raw) {
  if (typeof raw !== "string") return null;
  if (/[\0\r\n]/.test(raw)) return null;
  const s = raw.replace(/\\/g, "/").trim();
  if (!s || s.startsWith("/") || /^[a-zA-Z]:/.test(s)) return null;
  const parts = s.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  for (const seg of parts) {
    if (seg === "." || seg === "..") return null;
  }
  return parts.join("/");
}

/**
 * Tải manifest từ Web Portal (`<portalUrl>/api/launcher/manifest`) kèm fallback 2 tầng:
 * 1) Cổng web trực tuyến (timeout 6s)
 * 2) Cache cục bộ `cache/last-manifest.json`
 * 3) Gói manifest nhúng sẵn `assets/bundled/manifest.json` (giúp chạy ngay kể cả khi cobblevn.vn chưa mở domain!)
 */
export async function fetchLauncherManifest(
  portalUrl,
  dataDir,
  { bundledDir = null, fetchImpl = fetch, signal, bypassEtag = false } = {}
) {
  const base = String(portalUrl || "").replace(/\/+$/, "");
  const manifestUrl = `${base}/api/launcher/manifest`;
  const cachePath = path.join(dataDir, "cache", "last-manifest.json");
  const etagPath = path.join(dataDir, "cache", "last-manifest.etag");

  const readCached = () => {
    if (!fs.existsSync(cachePath)) return null;
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      if (cached && Array.isArray(cached.files) && cached.fabricProfile) {
        return migrateManifestServerPort(cached);
      }
    } catch {
      // ignore bad cache
    }
    return null;
  };

  const cachedBefore = readCached();
  let cachedEtag = "";
  let cachedForPortal = false;
  if (!bypassEtag && cachedBefore && fs.existsSync(etagPath)) {
    try {
      const parsedEtag = JSON.parse(fs.readFileSync(etagPath, "utf8"));
      if (parsedEtag && typeof parsedEtag === "object" && parsedEtag.portalUrl === base && typeof parsedEtag.etag === "string") {
        cachedEtag = parsedEtag.etag.trim();
        cachedForPortal = Boolean(cachedEtag);
      }
    } catch {
      cachedEtag = "";
    }
  }

  try {
    const reqCtrl = new AbortController();
    const timer = setTimeout(() => reqCtrl.abort(), 6000);
    const onParentAbort = () => reqCtrl.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    let data = null;
    let respEtag = "";
    let notModified = false;
    try {
      const headers = {
        "User-Agent": LAUNCHER_USER_AGENT,
        Accept: "application/json",
      };
      if (cachedEtag) headers["If-None-Match"] = cachedEtag;
      const resp = await fetchWithAllowedRedirects(
        manifestUrl,
        {
          signal: reqCtrl.signal,
          headers,
        },
        {
          isAllowedUrl: (u) => isAllowedDownloadUrl(u, [base]),
          fetchImpl,
        }
      );
      if (resp.status === 304 && cachedBefore && cachedForPortal) {
        await cancelResponseBody(resp);
        notModified = true;
        data = cachedBefore;
        respEtag = resp.headers?.get?.("etag")?.trim() || cachedEtag;
      } else {
        if (!resp.ok) {
          await cancelResponseBody(resp);
          throw new Error(`Máy chủ web trả về HTTP ${resp.status} khi đọc danh sách mod.`);
        }
        respEtag = resp.headers?.get?.("etag")?.trim() || "";
        data = await resp.json();
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
    if (!data || !Array.isArray(data.files) || !data.fabricProfile) {
      throw new Error("Dữ liệu manifest từ cổng web không hợp lệ.");
    }
    migrateManifestServerPort(data);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    if (!notModified) {
      fs.writeFileSync(cachePath, JSON.stringify(data, null, 2), "utf8");
    }
    if (respEtag) {
      fs.writeFileSync(etagPath, JSON.stringify({ portalUrl: base, etag: respEtag }), "utf8");
    } else if (!notModified && fs.existsSync(etagPath)) {
      try {
        fs.unlinkSync(etagPath);
      } catch {
        // ignore
      }
    }
    return { manifest: data, fromCache: notModified, fromBundled: false, notModified, offline: false, etag: respEtag || null };
  } catch (err) {
    if (signal?.aborted) throw err;
    if (cachedBefore) {
      return {
        manifest: cachedBefore,
        fromCache: true,
        fromBundled: false,
        notModified: false,
        offline: true,
        networkError: err?.message || String(err),
      };
    }
    if (bundledDir) {
      const bundledManifestPath = path.join(bundledDir, "manifest.json");
      if (fs.existsSync(bundledManifestPath)) {
        try {
          const bundled = JSON.parse(fs.readFileSync(bundledManifestPath, "utf8"));
          if (bundled && Array.isArray(bundled.files) && bundled.fabricProfile) {
            migrateManifestServerPort(bundled);
            return {
              manifest: bundled,
              fromCache: false,
              fromBundled: true,
              notModified: false,
              offline: true,
              networkError: err?.message || String(err),
            };
          }
        } catch {
          // ignore bad bundled manifest
        }
      }
    }
    throw new Error(
      `Không kết nối được tới cổng cập nhật (${base}). Hãy kiểm tra kết nối Internet hoặc đổi cổng cập nhật trong Cài Đặt.`
    );
  }
}

export function selectManifestFilesForPreset(files, rawPreset) {
  const preset = normalizePreset(rawPreset);
  const selected = [];
  for (const f of Array.isArray(files) ? files : []) {
    const safeRel = normalizeSafeRelPath(f?.path);
    if (!safeRel || !f?.url) continue;
    const p = String(f.preset || "all").toLowerCase();
    if (p === "full" && preset !== "full") continue;
    if (p === "smooth" && preset === "lite") continue;
    selected.push({ ...f, path: safeRel });
  }
  return selected;
}

function setKeyValueLine(lines, key, sep, val) {
  const prefix = `${key}${sep}`;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(prefix)) {
      lines[i] = `${prefix}${val}`;
      return;
    }
  }
  lines.push(`${prefix}${val}`);
}

export function patchOptionsTxt(existingText, rawPreset, { applyPreset = true } = {}) {
  const preset = normalizePreset(rawPreset);
  const lines = existingText ? String(existingText).replace(/\r\n/g, "\n").split("\n") : [];
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  // Mặc định bật tiếng Việt nếu chưa có
  if (!lines.some((l) => l.startsWith("lang:"))) {
    lines.push("lang:vi_vn");
  }

  let existingPacks = [];
  let rpIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("resourcePacks:")) {
      rpIdx = i;
      try {
        const parsed = JSON.parse(lines[i].slice("resourcePacks:".length).trim());
        if (Array.isArray(parsed)) existingPacks = parsed.map((x) => String(x));
      } catch {
        existingPacks = [];
      }
      break;
    }
  }

  const cvnTok = `file/${COBBLEVN_RP_FILE}`;
  const merged = [];
  const pushUnique = (t) => {
    if (!merged.some((m) => m.toLowerCase() === t.toLowerCase())) merged.push(t);
  };
  pushUnique("vanilla");
  pushUnique("fabric");
  for (const tok of existingPacks) {
    if (tok.toLowerCase() === cvnTok.toLowerCase()) continue;
    pushUnique(tok);
  }
  merged.push(cvnTok);

  const rpLine = `resourcePacks:${JSON.stringify(merged)}`;
  if (rpIdx >= 0) lines[rpIdx] = rpLine;
  else lines.push(rpLine);

  if (preset === "lite" && applyPreset) {
    setKeyValueLine(lines, "renderDistance", ":", "6");
    setKeyValueLine(lines, "simulationDistance", ":", "5");
    setKeyValueLine(lines, "particles", ":", "2");
  }

  return `${lines.join("\n")}\n`;
}

export function applyGraphicPreset(gameDir, rawPreset) {
  const preset = normalizePreset(rawPreset);
  fs.mkdirSync(gameDir, { recursive: true });
  const optionsPath = path.join(gameDir, "options.txt");
  const prevOptions = fs.existsSync(optionsPath) ? fs.readFileSync(optionsPath, "utf8") : "";
  fs.writeFileSync(optionsPath, patchOptionsTxt(prevOptions, preset, { applyPreset: true }), "utf8");

  const irisPath = path.join(gameDir, "config", "iris.properties");
  fs.mkdirSync(path.dirname(irisPath), { recursive: true });
  const prevIris = fs.existsSync(irisPath) ? fs.readFileSync(irisPath, "utf8") : "";
  fs.writeFileSync(irisPath, patchIrisProperties(prevIris, preset), "utf8");
  return { ok: true, preset };
}

export function patchIrisProperties(existingText, rawPreset) {
  const preset = normalizePreset(rawPreset);
  const lines = existingText && existingText.trim()
    ? String(existingText).replace(/\r\n/g, "\n").split("\n")
    : ["# Managed by CobbleVN Launcher"];
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  setKeyValueLine(lines, "enableShaders", "=", preset === "full" ? "true" : "false");
  setKeyValueLine(lines, "shaderPack", "=", DEFAULT_SHADER_FILE);
  return `${lines.join("\n")}\n`;
}

/**
 * Sinh file `servers.dat` chuẩn Minecraft Uncompressed Binary NBT (chỉ ghi khi chưa có hoặc cập nhật IP CobbleVN).
 */
export function buildServersDatBuffer(serverName, serverIp) {
  const chunks = [];
  const pushByte = (b) => chunks.push(Buffer.from([b & 0xff]));
  const pushU16 = (v) => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(v, 0);
    chunks.push(b);
  };
  const pushI32 = (v) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(v, 0);
    chunks.push(b);
  };
  const pushStr = (s) => {
    const b = Buffer.from(String(s), "utf8");
    pushU16(b.length);
    chunks.push(b);
  };

  // Root TAG_Compound ("")
  pushByte(10);
  pushStr("");

  // TAG_List ("servers") of TAG_Compound, length 1
  pushByte(9);
  pushStr("servers");
  pushByte(10);
  pushI32(1);

  // Entry 0 compound: ip, name, acceptTextures=1
  pushByte(8);
  pushStr("ip");
  pushStr(serverIp);

  pushByte(8);
  pushStr("name");
  pushStr(serverName);

  pushByte(1);
  pushStr("acceptTextures");
  pushByte(1);

  pushByte(0); // End entry 0 compound
  pushByte(0); // End root compound
  return Buffer.concat(chunks);
}

// Walk uncompressed Minecraft NBT without decoding/re-encoding player metadata,
// icons or other servers. A malformed/unknown format is left untouched.
export function migrateServersDat(buf, address) {
  const bytes = Buffer.from(address);
  if (!buf || !bytes.length || bytes.length > 65535) return buf;
  const replacements = [];
  let pos = 0;
  function skip(n) {
    if (n < 0 || pos + n > buf.length) throw new RangeError("Invalid NBT");
    pos += n;
  }
  function string() {
    const len = buf.readUInt16BE(pos);
    skip(2 + len);
    return buf.toString("utf8", pos - len, pos);
  }
  function count() {
    const n = buf.readInt32BE(pos);
    skip(4);
    if (n < 0 || n > buf.length - pos) throw new RangeError("Invalid NBT length");
    return n;
  }
  function visit(type, depth, context) {
    if (depth > 64) throw new RangeError("Nested NBT");
    if (type >= 1 && type <= 6) return skip([0, 1, 2, 4, 8, 4, 8][type]);
    if (type === 7 || type === 11 || type === 12) return skip(count() * (type === 7 ? 1 : type === 11 ? 4 : 8));
    if (type === 8) return string();
    if (type === 9) {
      const item = buf.readUInt8(pos++);
      const n = count();
      for (let i = 0; i < n; i++) visit(item, depth + 1, context === "servers" ? "entry" : "");
      return;
    }
    if (type !== 10) throw new RangeError("Unknown NBT tag");
    for (;;) {
      const tag = buf.readUInt8(pos++);
      if (!tag) return;
      const key = string();
      const start = pos;
      const value = visit(tag, depth + 1, context === "root" && key === "servers" ? "servers" : "");
      if (context === "entry" && key === "ip" && tag === 8 && value !== address &&
          /^(?:play\.)?(?:cobblevn\.vn|bowcobble\.io\.vn)(?::25565)?$/i.test(value.trim())) {
        replacements.push([start, pos]);
      }
    }
  }
  try {
    if (buf.readUInt8(pos++) !== 10) return buf;
    string();
    visit(10, 0, "root");
    if (pos !== buf.length || !replacements.length) return buf;
  } catch (err) {
    if (err instanceof RangeError) return buf;
    throw err;
  }
  const len = Buffer.alloc(2);
  len.writeUInt16BE(bytes.length);
  const parts = [];
  let from = 0;
  for (const [start, end] of replacements) {
    parts.push(buf.subarray(from, start), len, bytes);
    from = end;
  }
  return Buffer.concat([...parts, buf.subarray(from)]);
}

function matchesFastManaged(entry, stat, managedEntry) {
  if (!managedEntry || typeof managedEntry !== "object") return false;
  if (typeof managedEntry.size !== "number" || managedEntry.size !== stat.size) return false;
  if (typeof managedEntry.mtimeMs !== "number" || Math.abs(managedEntry.mtimeMs - stat.mtimeMs) >= 1) return false;
  const want512 = String(entry.sha512 || "").toLowerCase();
  const want256 = String(entry.sha256 || "").toLowerCase();
  const want1 = String(entry.sha1 || "").toLowerCase();
  if (want512) return String(managedEntry.sha512 || "").toLowerCase() === want512;
  if (want256) return String(managedEntry.sha256 || "").toLowerCase() === want256;
  if (want1) return String(managedEntry.sha1 || "").toLowerCase() === want1;
  return stat.size > 0;
}

/**
 * So sánh trạng thái modpack trên đĩa với manifest.
 * Mặc định dùng fast path `(size, mtimeMs, sha512/sha1)` từ `.cobblevn-managed.json`; bật `fullHash: true` để kiểm tra SHA thực tế mọi tệp.
 */
export async function diffModpackState({
  instanceDir,
  gameDir,
  manifest,
  managed,
  preset = "smooth",
  fullHash = false,
} = {}) {
  const dir = instanceDir || gameDir;
  if (!dir) throw new Error("Thiếu instanceDir để so sánh modpack.");
  const absDir = fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
  const managedDoc = managed !== undefined ? managed : readManagedManifest(absDir);
  const managedFiles = managedDoc?.files && typeof managedDoc.files === "object" ? managedDoc.files : (managedDoc || {});

  const selected = selectManifestFilesForPreset(manifest?.files || [], preset);
  const selectedPaths = new Set();
  const toDownload = [];
  const toDelete = [];
  const reasons = [];

  for (const entry of selected) {
    selectedPaths.add(entry.path);
    const destPath = path.resolve(absDir, entry.path);
    const relCheck = path.relative(absDir, destPath);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) continue;

    let stat = null;
    try {
      stat = fs.statSync(destPath);
    } catch {
      stat = null;
    }

    if (!stat || !stat.isFile()) {
      toDownload.push({
        path: entry.path,
        size: Number(entry.size || 0),
        reason: "missing",
      });
      reasons.push(`missing:${entry.path}`);
      continue;
    }

    const expectedSize = Number(entry.size || 0);
    if (expectedSize > 0 && stat.size !== expectedSize) {
      toDownload.push({
        path: entry.path,
        size: expectedSize,
        reason: "size-mismatch",
      });
      reasons.push(`size-mismatch:${entry.path}`);
      continue;
    }

    if (!fullHash && matchesFastManaged(entry, stat, managedFiles[entry.path])) {
      continue;
    }

    const valid = await verifyExistingFile(destPath, {
      sha512: entry.sha512 || "",
      sha256: entry.sha256 || "",
      sha1: entry.sha1 || "",
      size: expectedSize,
    });
    if (!valid) {
      toDownload.push({
        path: entry.path,
        size: expectedSize,
        reason: "hash-mismatch",
      });
      reasons.push(`hash-mismatch:${entry.path}`);
    }
  }

  const seenObsolete = new Set();
  for (const oldRel of Object.keys(managedFiles)) {
    const safeRel = normalizeSafeRelPath(oldRel);
    if (!safeRel || selectedPaths.has(safeRel) || seenObsolete.has(safeRel)) continue;
    seenObsolete.add(safeRel);
    const oldFull = path.resolve(absDir, safeRel);
    const check = path.relative(absDir, oldFull);
    if (!check || check.startsWith("..") || path.isAbsolute(check)) continue;
    try {
      if (fs.lstatSync(oldFull).isFile()) {
        toDelete.push({ path: safeRel, reason: "obsolete" });
        reasons.push(`obsolete:${safeRel}`);
      }
    } catch {
      // ignore missing/inaccessible file
    }
  }

  const totalDownloadBytes = toDownload.reduce((sum, item) => sum + (item.size > 0 ? item.size : 0), 0);
  return {
    upToDate: toDownload.length === 0 && toDelete.length === 0,
    totalDownloadBytes,
    toDownloadCount: toDownload.length,
    toDeleteCount: toDelete.length,
    toDownload,
    toDelete,
    reasons,
    checkedFiles: selected.length,
    fullHash: Boolean(fullHash),
  };
}

/**
 * Đồng bộ toàn bộ modpack CobbleVN vào `gameDir`, tự dọn mod cũ (kiểm SHA trước khi xoá) và bảo toàn cấu hình người chơi.
 */
export async function syncCobblevnModpack({
  manifest,
  gameDir,
  portalUrl,
  bundledDir = null,
  preset = "smooth",
  forceApplyPreset = false,
  signal,
  onProgress,
  fetchImpl = fetch,
}) {
  fs.mkdirSync(gameDir, { recursive: true });
  const realGameDir = fs.realpathSync(gameDir);

  const selected = selectManifestFilesForPreset(manifest.files, preset);
  const downloadTasks = [];
  const bundledTasks = [];
  const selectedEntries = [];

  for (const entry of selected) {
    const destPath = path.resolve(realGameDir, entry.path);
    const relCheck = path.relative(realGameDir, destPath);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      throw new Error(`Chặn đường dẫn mod không an toàn: ${entry.path}`);
    }
    selectedEntries.push({ entry, destPath });

    if (String(entry.url || "").startsWith("bundled://")) {
      const bRel = normalizeSafeRelPath(String(entry.url).slice("bundled://".length));
      if (!bRel || !bundledDir) {
        throw new Error(`Thiếu tệp nhúng nội bộ cho ${entry.path}`);
      }
      const srcPath = path.resolve(bundledDir, "files", bRel);
      bundledTasks.push({
        srcPath,
        destPath,
        sha512: entry.sha512 || "",
        sha1: entry.sha1 || "",
        size: Number(entry.size || 0),
      });
      continue;
    }

    const downloadUrl = appendVersionQuery(entry.url, entry.sha1, {
      source: entry.source || "",
      portalUrl,
    });
    downloadTasks.push({
      url: downloadUrl,
      destPath,
      sha512: entry.sha512 || "",
      sha1: entry.sha1 || "",
      size: Number(entry.size || 0),
      label: path.basename(entry.path),
    });
  }

  let bundledCopied = 0;
  let bundledSkipped = 0;
  for (const bt of bundledTasks) {
    if (signal?.aborted) throw new Error("Người dùng đã huỷ tải.");
    if (await verifyExistingFile(bt.destPath, bt)) {
      bundledSkipped++;
      continue;
    }
    if (!fs.existsSync(bt.srcPath)) {
      throw new Error(`Không tìm thấy tệp nhúng nội bộ: ${path.basename(bt.destPath)}`);
    }
    fs.mkdirSync(path.dirname(bt.destPath), { recursive: true });
    // Dùng readFileSync + writeFileSync để trích xuất ổn định 100% từ bên trong Electron app.asar trên mọi OS
    const rawBuf = fs.readFileSync(bt.srcPath);
    fs.writeFileSync(bt.destPath, rawBuf);
    if (bt.sha512) {
      const actual = await hashFileStream(bt.destPath, "sha512");
      if (actual !== bt.sha512.toLowerCase()) {
        fs.unlinkSync(bt.destPath);
        throw new Error(`Tệp nhúng nội bộ bị lỗi toàn vẹn SHA-512: ${path.basename(bt.destPath)}`);
      }
    }
    bundledCopied++;
  }

  const queueResult = await runDownloadQueue(downloadTasks, {
    concurrency: 6,
    cacheDir: bundledDir ? path.join(bundledDir, "verified") : undefined,
    extraOrigins: [portalUrl],
    signal,
    fetchImpl,
    onProgress: (p) => {
      if (typeof onProgress === "function") {
        onProgress({
          stage: "mods",
          ...p,
          speedBps: p.speedBps || 0,
          etaSeconds: p.etaSeconds ?? null,
          currentFile: p.currentFile || p.currentLabel || "",
          downloadedBytes: p.downloadedBytes ?? p.completedBytes ?? 0,
          totalBytes: p.totalBytes ?? 0,
          retry: p.retry ?? p.currentAttempt ?? 1,
        });
      }
    },
  });

  const nextManaged = {};
  for (const { entry, destPath } of selectedEntries) {
    let size = Number(entry.size || 0);
    let mtimeMs = 0;
    try {
      const st = fs.statSync(destPath);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      // ignore if missing
    }
    nextManaged[entry.path] = {
      size,
      mtimeMs,
      sha512: entry.sha512 || "",
      sha1: entry.sha1 || "",
    };
  }

  // Dọn tệp managed cũ đã bị gỡ trên server: kiểm SHA-512/SHA-1 trước khi xoá; nếu người chơi đã sửa thì sao lưu an toàn
  const managedPath = path.join(realGameDir, MANAGED_FILE);
  let removedCount = 0;
  const backedUpObsoleteFiles = [];
  if (fs.existsSync(managedPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(managedPath, "utf8"));
      const prevFiles = prev?.files && typeof prev.files === "object" ? prev.files : {};
      const seenObsolete = new Set();
      for (const oldRel of Object.keys(prevFiles)) {
        const safeRel = normalizeSafeRelPath(oldRel);
        if (!safeRel || Object.prototype.hasOwnProperty.call(nextManaged, safeRel) || seenObsolete.has(safeRel)) continue;
        seenObsolete.add(safeRel);
        const oldFull = path.resolve(realGameDir, safeRel);
        const check = path.relative(realGameDir, oldFull);
        if (!check || check.startsWith("..") || path.isAbsolute(check)) continue;

        try {
          if (!fs.lstatSync(oldFull).isFile()) continue;

          const prevMeta = prevFiles[oldRel] && typeof prevFiles[oldRel] === "object" ? prevFiles[oldRel] : {};
          const hasRecordedHash = Boolean(prevMeta.sha512 || prevMeta.sha256 || prevMeta.sha1);
          const matchesRecorded = hasRecordedHash
            ? await verifyExistingFile(oldFull, {
                sha512: prevMeta.sha512 || "",
                sha256: prevMeta.sha256 || "",
                sha1: prevMeta.sha1 || "",
              })
            : false;

          if (matchesRecorded) {
            fs.unlinkSync(oldFull);
            removedCount++;
          } else {
            // Người chơi đã chỉnh sửa hoặc thiếu hash gốc -> sao lưu sang cobblevn-obsolete-backup thay vì xoá mất
            const backupRoot = path.join(realGameDir, "cobblevn-obsolete-backup");
            let backupDest = path.resolve(backupRoot, safeRel);
            const bCheck = path.relative(backupRoot, backupDest);
            if (!bCheck || bCheck.startsWith("..") || path.isAbsolute(bCheck)) continue;
            fs.mkdirSync(path.dirname(backupDest), { recursive: true });
            if (fs.existsSync(backupDest)) {
              backupDest = `${backupDest}.bak-${Date.now()}`;
            }
            try {
              fs.renameSync(oldFull, backupDest);
            } catch (renameErr) {
              if (renameErr?.code === "EXDEV") {
                fs.copyFileSync(oldFull, backupDest);
                fs.unlinkSync(oldFull);
              } else {
                throw renameErr;
              }
            }
            backedUpObsoleteFiles.push(path.relative(realGameDir, backupDest).replace(/\\/g, "/"));
          }
        } catch {
          // Bỏ qua tệp đang bị khoá/lỗi để tiếp tục dọn các tệp cũ còn lại
        }
      }
    } catch {
      // ignore corrupted managed file
    }
  }

  fs.writeFileSync(
    managedPath,
    JSON.stringify(
      {
        version: manifest.packVersion || DEFAULT_PACK_VERSION,
        updatedAt: new Date().toISOString(),
        files: nextManaged,
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  // Chỉ seed preset cho options.txt (lite) & config/iris.properties ở lần đầu hoặc khi người chơi bấm khôi phục preset
  const optionsPath = path.join(realGameDir, "options.txt");
  const optionsExisted = fs.existsSync(optionsPath);
  const prevOptions = optionsExisted ? fs.readFileSync(optionsPath, "utf8") : "";
  const nextOptions = patchOptionsTxt(prevOptions, preset, { applyPreset: !optionsExisted || Boolean(forceApplyPreset) });
  if (!optionsExisted || nextOptions !== prevOptions) {
    fs.writeFileSync(optionsPath, nextOptions, "utf8");
  }

  const irisPath = path.join(realGameDir, "config", "iris.properties");
  const irisExisted = fs.existsSync(irisPath);
  if (!irisExisted || forceApplyPreset) {
    fs.mkdirSync(path.dirname(irisPath), { recursive: true });
    const prevIris = irisExisted ? fs.readFileSync(irisPath, "utf8") : "";
    fs.writeFileSync(irisPath, patchIrisProperties(prevIris, preset), "utf8");
  }

  const serversDatPath = path.join(realGameDir, "servers.dat");
  const host = manifest.server?.host || DEFAULT_SERVER_HOST;
  const port = manifest.server?.port || (host === DEFAULT_SERVER_HOST ? DEFAULT_SERVER_PORT : 25565);
  const address = port === 25565 ? host : host + ":" + port;
  const existing = fs.existsSync(serversDatPath) ? fs.readFileSync(serversDatPath) : null;
  const updated = existing
    ? (host === DEFAULT_SERVER_HOST ? migrateServersDat(existing, address) : existing)
    : buildServersDatBuffer(manifest.server?.name || "BowCobble VN", address);
  if (updated !== existing) {
    const tmp = serversDatPath + ".bowcobble-" + process.pid;
    fs.writeFileSync(tmp, updated);
    fs.renameSync(tmp, serversDatPath);
  }

  return {
    ...queueResult,
    totalFiles: queueResult.totalFiles + bundledTasks.length,
    downloadedFiles: queueResult.downloadedFiles + bundledCopied,
    skippedFiles: queueResult.skippedFiles + bundledSkipped,
    removedObsoleteFiles: removedCount,
    backedUpObsoleteFiles,
  };
}
