import fs from "node:fs";
import path from "node:path";
import { normalizePreset } from "./config.mjs";
import { hashFileStream, runDownloadQueue, verifyExistingFile } from "./downloader.mjs";

const MANAGED_FILE = ".cobblevn-managed.json";
const COBBLEVN_RP_FILE = "CobbleVN-resourcepack.zip";
const DEFAULT_SHADER_FILE = "ComplementaryUnbound_r5.10.zip";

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
export async function fetchLauncherManifest(portalUrl, dataDir, { bundledDir = null, fetchImpl = fetch, signal } = {}) {
  const base = String(portalUrl || "").replace(/\/+$/, "");
  const manifestUrl = `${base}/api/launcher/manifest`;
  const cachePath = path.join(dataDir, "cache", "last-manifest.json");

  try {
    const reqCtrl = new AbortController();
    const timer = setTimeout(() => reqCtrl.abort(), 6000);
    const onParentAbort = () => reqCtrl.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    let resp;
    try {
      resp = await fetchImpl(manifestUrl, {
        signal: reqCtrl.signal,
        headers: {
          "User-Agent": "CobbleVNLauncher/1.0.0",
          Accept: "application/json",
        },
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
    if (!resp.ok) {
      throw new Error(`Máy chủ web trả về HTTP ${resp.status} khi đọc danh sách mod.`);
    }
    const data = await resp.json();
    if (!data || !Array.isArray(data.files) || !data.fabricProfile) {
      throw new Error("Dữ liệu manifest từ cổng web không hợp lệ.");
    }
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(data, null, 2), "utf8");
    return { manifest: data, fromCache: false, fromBundled: false };
  } catch (err) {
    if (signal?.aborted) throw err;
    if (fs.existsSync(cachePath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        if (cached && Array.isArray(cached.files) && cached.fabricProfile) {
          return { manifest: cached, fromCache: true, fromBundled: false, networkError: err?.message || String(err) };
        }
      } catch {
        // ignore bad cache
      }
    }
    if (bundledDir) {
      const bundledManifestPath = path.join(bundledDir, "manifest.json");
      if (fs.existsSync(bundledManifestPath)) {
        try {
          const bundled = JSON.parse(fs.readFileSync(bundledManifestPath, "utf8"));
          if (bundled && Array.isArray(bundled.files) && bundled.fabricProfile) {
            return { manifest: bundled, fromCache: false, fromBundled: true, networkError: err?.message || String(err) };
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

export function patchOptionsTxt(existingText, rawPreset) {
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

  if (preset === "lite") {
    setKeyValueLine(lines, "renderDistance", ":", "6");
    setKeyValueLine(lines, "simulationDistance", ":", "5");
    setKeyValueLine(lines, "particles", ":", "2");
  }

  return `${lines.join("\n")}\n`;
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

/**
 * Đồng bộ toàn bộ modpack CobbleVN vào `gameDir`, tự dọn mod cũ trong `.cobblevn-managed.json` và vá config.
 */
export async function syncCobblevnModpack({
  manifest,
  gameDir,
  portalUrl,
  bundledDir = null,
  preset = "smooth",
  signal,
  onProgress,
  fetchImpl = fetch,
}) {
  fs.mkdirSync(gameDir, { recursive: true });
  const realGameDir = fs.realpathSync(gameDir);

  const selected = selectManifestFilesForPreset(manifest.files, preset);
  const downloadTasks = [];
  const bundledTasks = [];
  const nextManaged = {};

  for (const entry of selected) {
    const destPath = path.resolve(realGameDir, entry.path);
    const relCheck = path.relative(realGameDir, destPath);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      throw new Error(`Chặn đường dẫn mod không an toàn: ${entry.path}`);
    }
    nextManaged[entry.path] = {
      sha1: entry.sha1 || "",
      sha512: entry.sha512 || "",
    };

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

    downloadTasks.push({
      url: entry.url,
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
    extraOrigins: [portalUrl],
    signal,
    fetchImpl,
    onProgress: (p) => {
      if (typeof onProgress === "function") {
        onProgress({ stage: "mods", ...p });
      }
    },
  });

  // Dọn tệp managed cũ đã bị gỡ trên server (KHÔNG đụng saves/screenshots/xaero hay tệp người chơi tự thêm)
  const managedPath = path.join(realGameDir, MANAGED_FILE);
  let removedCount = 0;
  if (fs.existsSync(managedPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(managedPath, "utf8"));
      const prevFiles = prev?.files && typeof prev.files === "object" ? prev.files : {};
      for (const oldRel of Object.keys(prevFiles)) {
        if (Object.prototype.hasOwnProperty.call(nextManaged, oldRel)) continue;
        const safeRel = normalizeSafeRelPath(oldRel);
        if (!safeRel) continue;
        const oldFull = path.resolve(realGameDir, safeRel);
        const check = path.relative(realGameDir, oldFull);
        if (!check || check.startsWith("..") || path.isAbsolute(check)) continue;
        if (fs.existsSync(oldFull)) {
          fs.unlinkSync(oldFull);
          removedCount++;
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
        version: manifest.packVersion || "0.5.2",
        updatedAt: new Date().toISOString(),
        files: nextManaged,
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  // Vá options.txt, config/iris.properties & servers.dat
  const optionsPath = path.join(realGameDir, "options.txt");
  const prevOptions = fs.existsSync(optionsPath) ? fs.readFileSync(optionsPath, "utf8") : "";
  fs.writeFileSync(optionsPath, patchOptionsTxt(prevOptions, preset), "utf8");

  const irisPath = path.join(realGameDir, "config", "iris.properties");
  fs.mkdirSync(path.dirname(irisPath), { recursive: true });
  const prevIris = fs.existsSync(irisPath) ? fs.readFileSync(irisPath, "utf8") : "";
  fs.writeFileSync(irisPath, patchIrisProperties(prevIris, preset), "utf8");

  const serversDatPath = path.join(realGameDir, "servers.dat");
  const srvHost = manifest.server?.host || "play.bowcobble.io.vn";
  const srvPort = manifest.server?.port && manifest.server.port !== 25565 ? `:${manifest.server.port}` : "";
  const existingServersBuf = fs.existsSync(serversDatPath) ? fs.readFileSync(serversDatPath) : null;
  const needsServersRefresh =
    !existingServersBuf ||
    (srvHost !== "play.cobblevn.vn" && existingServersBuf.includes(Buffer.from("play.cobblevn.vn", "utf8"))) ||
    existingServersBuf.includes(Buffer.from("BowCobble · Vĩnh Hà", "utf8")) ||
    existingServersBuf.includes(Buffer.from("CobbleVN · Vĩnh Hà", "utf8"));
  if (needsServersRefresh) {
    fs.writeFileSync(serversDatPath, buildServersDatBuffer(manifest.server?.name || "BowCobble VN", `${srvHost}${srvPort}`));
  }

  return {
    ...queueResult,
    totalFiles: queueResult.totalFiles + bundledTasks.length,
    downloadedFiles: queueResult.downloadedFiles + bundledCopied,
    skippedFiles: queueResult.skippedFiles + bundledSkipped,
    removedObsoleteFiles: removedCount,
  };
}
