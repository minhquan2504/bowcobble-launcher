import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { clampRamGb, detectRuntimePlatform, LAUNCHER_VERSION, LAUNCHER_USER_AGENT } from "./config.mjs";
import { hashFileStream, runDownloadQueue } from "./downloader.mjs";
import { extractZipFile } from "./zip-extract.mjs";

export const MOJANG_VERSION_MANIFEST_URL = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
export const MOJANG_RESOURCES_BASE = "https://resources.download.minecraft.net";

/**
 * Đánh giá tập `rules` chuẩn Mojang version.json theo hệ điều hành & kiến trúc hiện tại.
 */
export function evaluateMojangRules(rules, runtimeInfo = detectRuntimePlatform()) {
  if (!Array.isArray(rules) || rules.length === 0) return true;
  let allowed = false;
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    let matches = true;
    if (rule.features && typeof rule.features === "object") {
      // Không bật demo / custom_resolution / quick_play rules trong arg mặc định
      matches = false;
    }
    if (matches && rule.os && typeof rule.os === "object") {
      if (rule.os.name && rule.os.name !== runtimeInfo.mojangOs) matches = false;
      if (rule.os.arch) {
        const wantArm = /arm64|aarch64/i.test(rule.os.arch);
        const isArm = runtimeInfo.arch === "arm64";
        if (wantArm !== isArm) matches = false;
      }
    }
    if (matches) {
      allowed = rule.action === "allow";
    }
  }
  return allowed;
}

/**
 * Chuyển toạ độ Maven (`group:artifact:version[:classifier]`) sang đường dẫn tương đối `.jar`.
 */
export function mavenCoordToRelPath(coord) {
  const parts = String(coord || "").trim().split(":");
  if (parts.length < 3) throw new Error(`Toạ độ Maven không hợp lệ: ${coord}`);
  const [group, artifact, version, classifier] = parts;
  const groupPath = group.replace(/\./g, "/");
  const jarName = classifier ? `${artifact}-${version}-${classifier}.jar` : `${artifact}-${version}.jar`;
  return `${groupPath}/${artifact}/${version}/${jarName}`;
}

export function resolveFabricLibraries(fabricProfile, librariesDir) {
  const out = [];
  const libs = Array.isArray(fabricProfile?.libraries) ? fabricProfile.libraries : [];
  for (const lib of libs) {
    if (!lib?.name) continue;
    const relPath = mavenCoordToRelPath(lib.name);
    const baseUrl = String(lib.url || "https://maven.fabricmc.net/").replace(/\/+$/, "");
    out.push({
      name: lib.name,
      relPath,
      destPath: path.join(librariesDir, relPath),
      url: `${baseUrl}/${relPath}`,
      sha1: String(lib.sha1 || "").toLowerCase(),
      sha256: String(lib.sha256 || "").toLowerCase(),
      sha512: String(lib.sha512 || "").toLowerCase(),
      size: Number(lib.size || 0),
    });
  }
  return out;
}

export async function fetchMojangVersionJson(mcVersion, dataDir, { fetchImpl = fetch, signal } = {}) {
  const cachePath = path.join(dataDir, "versions", mcVersion, `${mcVersion}.json`);
  if (fs.existsSync(cachePath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      if (cached && cached.id === mcVersion && cached.downloads?.client?.url) {
        return cached;
      }
    } catch {
      // re-fetch
    }
  }

  const mfResp = await fetchImpl(MOJANG_VERSION_MANIFEST_URL, {
    signal,
    headers: { "User-Agent": LAUNCHER_USER_AGENT },
  });
  if (!mfResp.ok) throw new Error(`Không tải được Mojang version manifest (HTTP ${mfResp.status}).`);
  const mf = await mfResp.json();
  const entry = (Array.isArray(mf?.versions) ? mf.versions : []).find((v) => v.id === mcVersion);
  if (!entry?.url) throw new Error(`Không tìm thấy Minecraft ${mcVersion} trên Mojang Piston Meta.`);

  const verResp = await fetchImpl(entry.url, {
    signal,
    headers: { "User-Agent": LAUNCHER_USER_AGENT },
  });
  if (!verResp.ok) throw new Error(`Không tải được thông tin Minecraft ${mcVersion} (HTTP ${verResp.status}).`);
  const verJson = await verResp.json();

  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify(verJson, null, 2), "utf8");
  return verJson;
}

export function collectMojangLibraries(verJson, librariesDir, runtimeInfo = detectRuntimePlatform()) {
  const classpathJars = [];
  const downloadTasks = [];
  const nativeJars = [];

  for (const lib of Array.isArray(verJson?.libraries) ? verJson.libraries : []) {
    if (!evaluateMojangRules(lib.rules, runtimeInfo)) continue;

    const art = lib.downloads?.artifact;
    if (art?.path && art?.url) {
      const destPath = path.join(librariesDir, art.path);
      classpathJars.push({ name: lib.name || art.path, destPath });
      downloadTasks.push({
        url: art.url,
        destPath,
        sha1: String(art.sha1 || "").toLowerCase(),
        size: Number(art.size || 0),
        label: path.basename(art.path),
      });
    }

    // Legacy classifiers natives (Minecraft 1.21.1 đa số dùng artifact riêng theo OS nhưng vẫn giữ phòng thủ)
    const nativeKey = lib.natives?.[runtimeInfo.mojangOs]?.replace("${arch}", runtimeInfo.arch === "arm64" ? "64" : "64");
    const nativeArt = nativeKey ? lib.downloads?.classifiers?.[nativeKey] : null;
    if (nativeArt?.path && nativeArt?.url) {
      const destPath = path.join(librariesDir, nativeArt.path);
      nativeJars.push(destPath);
      downloadTasks.push({
        url: nativeArt.url,
        destPath,
        sha1: String(nativeArt.sha1 || "").toLowerCase(),
        size: Number(nativeArt.size || 0),
        label: path.basename(nativeArt.path),
      });
    } else if (art?.path && /natives-(?:macos|osx|windows|linux)/i.test(art.path)) {
      nativeJars.push(path.join(librariesDir, art.path));
    }
  }

  return { classpathJars, downloadTasks, nativeJars };
}

/**
 * Tải đủ Minecraft Vanilla 1.21.1 + Fabric 0.20.1 + thư viện + natives + toàn bộ assets (âm thanh/ngôn ngữ).
 */
export async function syncMinecraftAndFabric({
  dataDir,
  mcVersion,
  versionId,
  fabricProfile,
  runtimeInfo = detectRuntimePlatform(),
  signal,
  onProgress,
  fetchImpl = fetch,
}) {
  const librariesDir = path.join(dataDir, "libraries");
  const assetsDir = path.join(dataDir, "assets");
  const nativesDir = path.join(dataDir, "versions", versionId, "natives");
  const clientJarPath = path.join(dataDir, "versions", mcVersion, `${mcVersion}.jar`);

  const verJson = await fetchMojangVersionJson(mcVersion, dataDir, { fetchImpl, signal });

  const mojangLibs = collectMojangLibraries(verJson, librariesDir, runtimeInfo);
  const fabricLibs = resolveFabricLibraries(fabricProfile, librariesDir);

  const coreTasks = [];
  if (verJson.downloads?.client?.url) {
    coreTasks.push({
      url: verJson.downloads.client.url,
      destPath: clientJarPath,
      sha1: String(verJson.downloads.client.sha1 || "").toLowerCase(),
      size: Number(verJson.downloads.client.size || 0),
      label: `minecraft-${mcVersion}.jar`,
    });
  }
  for (const t of mojangLibs.downloadTasks) coreTasks.push(t);
  for (const fl of fabricLibs) {
    coreTasks.push({
      url: fl.url,
      destPath: fl.destPath,
      sha512: fl.sha512,
      sha256: fl.sha256,
      sha1: fl.sha1,
      size: fl.size,
      label: path.basename(fl.relPath),
    });
  }

  await runDownloadQueue(coreTasks, {
    concurrency: 6,
    signal,
    fetchImpl,
    onProgress: (p) => {
      if (typeof onProgress === "function") {
        onProgress({ stage: "minecraft", ...p });
      }
    },
  });

  // Giải nén natives (.dylib / .dll / .so) sạch vào nativesDir — bỏ qua nếu stamp SHA-1/phiên bản đã khớp
  fs.mkdirSync(nativesDir, { recursive: true });
  const taskMetaByDest = new Map();
  for (const t of mojangLibs.downloadTasks) {
    taskMetaByDest.set(path.resolve(t.destPath), { sha1: t.sha1 || "", size: Number(t.size || 0) });
  }
  const existingNativeJars = mojangLibs.nativeJars.filter((nj) => fs.existsSync(nj)).sort();
  const stampEntries = [];
  for (const nj of existingNativeJars) {
    const meta = taskMetaByDest.get(path.resolve(nj));
    let sha1 = meta?.sha1 || "";
    let size = meta?.size || 0;
    if (!sha1) {
      try {
        sha1 = await hashFileStream(nj, "sha1");
      } catch {
        sha1 = "";
      }
    }
    if (!size) {
      try {
        size = fs.statSync(nj).size;
      } catch {
        size = 0;
      }
    }
    stampEntries.push({ jar: path.basename(nj), sha1, size });
  }
  const stampKey = crypto
    .createHash("sha256")
    .update(JSON.stringify({ versionId, mcVersion, os: runtimeInfo.mojangOs, arch: runtimeInfo.arch, jars: stampEntries }))
    .digest("hex");
  const stampPath = path.join(nativesDir, ".natives-stamp.json");
  let nativesUpToDate = false;
  if (fs.existsSync(stampPath)) {
    try {
      const prevStamp = JSON.parse(fs.readFileSync(stampPath, "utf8"));
      const recorded = Array.isArray(prevStamp?.extractedFiles) ? prevStamp.extractedFiles : [];
      if (prevStamp?.key === stampKey && recorded.every((rel) => fs.existsSync(path.join(nativesDir, rel)))) {
        nativesUpToDate = true;
      }
    } catch {
      nativesUpToDate = false;
    }
  }
  if (!nativesUpToDate) {
    const extractedFiles = [];
    for (const nj of existingNativeJars) {
      try {
        const list = extractZipFile(nj, nativesDir, {
          filter: (rel) => /\.(?:dylib|jnilib|dll|so(?:\.\d+)*)$/i.test(rel) && !rel.startsWith("META-INF/"),
        });
        if (Array.isArray(list)) extractedFiles.push(...list);
      } catch {
        // Một số LWJGL jar không có native rời hoặc đã được tải qua classpath trực tiếp
      }
    }
    fs.writeFileSync(
      stampPath,
      JSON.stringify({ key: stampKey, versionId, mcVersion, extractedFiles: [...new Set(extractedFiles)].sort(), updatedAt: new Date().toISOString() }, null, 2) + "\n",
      "utf8"
    );
  }

  // Tải Asset Index & các đối tượng tài nguyên Minecraft (âm thanh, font, vi_vn.json)
  const assetIndex = verJson.assetIndex;
  let assetIndexId = mcVersion;
  if (assetIndex?.id && assetIndex?.url) {
    assetIndexId = assetIndex.id;
    const indexPath = path.join(assetsDir, "indexes", `${assetIndex.id}.json`);
    await runDownloadQueue(
      [
        {
          url: assetIndex.url,
          destPath: indexPath,
          sha1: String(assetIndex.sha1 || "").toLowerCase(),
          size: Number(assetIndex.size || 0),
          label: `assets-${assetIndex.id}.json`,
        },
      ],
      { concurrency: 1, signal, fetchImpl }
    );

    const idxDoc = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const objects = idxDoc?.objects && typeof idxDoc.objects === "object" ? idxDoc.objects : {};
    const seenHashes = new Set();
    const assetTasks = [];
    for (const [assetName, meta] of Object.entries(objects)) {
      const h = String(meta?.hash || "").toLowerCase();
      if (!/^[a-f0-9]{40}$/.test(h) || seenHashes.has(h)) continue;
      seenHashes.add(h);
      const prefix = h.slice(0, 2);
      assetTasks.push({
        url: `${MOJANG_RESOURCES_BASE}/${prefix}/${h}`,
        destPath: path.join(assetsDir, "objects", prefix, h),
        sha1: h,
        size: Number(meta?.size || 0),
        label: path.basename(assetName),
      });
    }

    await runDownloadQueue(assetTasks, {
      concurrency: 10,
      signal,
      fetchImpl,
      onProgress: (p) => {
        if (typeof onProgress === "function") {
          onProgress({ stage: "assets", ...p });
        }
      },
    });
  }

  // Classpath deduplicated theo `group:artifact` (ưu tiên thư viện Fabric trước, tránh trùng ASM cũ!)
  const cpEntries = [];
  const seenCoords = new Set();
  const pushCp = (coord, destPath) => {
    const key = String(coord || destPath).split(":").slice(0, 2).join(":");
    if (key.includes(":") && !/natives-/i.test(destPath)) {
      if (seenCoords.has(key)) return;
      seenCoords.add(key);
    }
    if (!cpEntries.includes(destPath)) cpEntries.push(destPath);
  };

  for (const fl of fabricLibs) pushCp(fl.name, fl.destPath);
  for (const ml of mojangLibs.classpathJars) pushCp(ml.name, ml.destPath);
  if (!cpEntries.includes(clientJarPath)) cpEntries.push(clientJarPath);

  return {
    verJson,
    assetIndexId,
    assetsDir,
    nativesDir,
    classpath: cpEntries,
    mainClass: fabricProfile?.mainClass || "net.fabricmc.loader.impl.launch.knot.KnotClient",
    fabricJvmArgs: Array.isArray(fabricProfile?.arguments?.jvm) ? fabricProfile.arguments.jvm : [],
  };
}

/**
 * Tạo danh sách tham số dòng lệnh an toàn cho `child_process.spawn(javaBin, args, { shell: false })`.
 */
export function buildMinecraftLaunchArgs({
  account,
  ramGb,
  totalMemBytes,
  gameDir,
  assetsDir,
  assetIndexId,
  nativesDir,
  classpath,
  mainClass,
  versionId,
  fabricJvmArgs = [],
  quickPlayServer = null,
  runtimeInfo = detectRuntimePlatform(),
}) {
  const safeRam = clampRamGb(ramGb, totalMemBytes);
  const xms = Math.min(safeRam, 2);
  const cpSep = runtimeInfo.isWin ? ";" : ":";

  const jvmArgs = [];
  if (runtimeInfo.isMac) {
    // BẮT BUỘC trên macOS để LWJGL/GLFW chạy trên main thread
    jvmArgs.push("-XstartOnFirstThread");
  }
  jvmArgs.push(
    `-Xmx${safeRam}G`,
    `-Xms${xms}G`,
    "-XX:+UseG1GC",
    "-XX:+ParallelRefProcEnabled",
    "-XX:MaxGCPauseMillis=200",
    "-XX:+UnlockExperimentalVMOptions",
    "-XX:G1NewSizePercent=20",
    "-XX:G1ReservePercent=20",
    `-Djava.library.path=${nativesDir}`,
    "-Dminecraft.launcher.brand=CobbleVNLauncher",
    `-Dminecraft.launcher.version=${LAUNCHER_VERSION}`
  );
  for (const extra of fabricJvmArgs) {
    if (typeof extra === "string" && extra.trim() && !jvmArgs.includes(extra)) {
      jvmArgs.push(extra);
    }
  }
  jvmArgs.push("-cp", classpath.join(cpSep));

  const gameArgs = [
    mainClass,
    "--username",
    account.username,
    "--version",
    versionId,
    "--gameDir",
    gameDir,
    "--assetsDir",
    assetsDir,
    "--assetIndex",
    assetIndexId,
    "--uuid",
    account.uuid,
    "--accessToken",
    account.accessToken || "0",
    "--userType",
    account.type === "microsoft" ? "msa" : "legacy",
    "--versionType",
    "CobbleVN",
  ];

  if (quickPlayServer && quickPlayServer.host) {
    const addr = quickPlayServer.port && quickPlayServer.port !== 25565
      ? `${quickPlayServer.host}:${quickPlayServer.port}`
      : quickPlayServer.host;
    gameArgs.push("--quickPlayMultiplayer", addr);
  }

  return [...jvmArgs, ...gameArgs];
}
