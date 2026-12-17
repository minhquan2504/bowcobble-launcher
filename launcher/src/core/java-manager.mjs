import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { detectRuntimePlatform, LAUNCHER_USER_AGENT } from "./config.mjs";
import { downloadFileAtomic } from "./downloader.mjs";
import { extractZipFile } from "./zip-extract.mjs";

const execFileAsync = promisify(execFile);

export function parseJavaMajorVersion(versionOutput) {
  const s = String(versionOutput || "");
  const m = /version\s+"(\d+)(?:\.(\d+))?/i.exec(s);
  if (!m) return null;
  const first = Number(m[1]);
  const second = Number(m[2] || 0);
  if (!Number.isFinite(first)) return null;
  return first === 1 ? second : first;
}

export async function probeJavaBinary(javaBin) {
  if (!javaBin) return null;
  try {
    const { stdout, stderr } = await execFileAsync(javaBin, ["-version"], {
      timeout: 5000,
      windowsHide: true,
    });
    const out = `${stdout || ""}\n${stderr || ""}`;
    const major = parseJavaMajorVersion(out);
    if (!major) return null;
    const isArm64 = /aarch64|arm64/i.test(out);
    return { javaBin, major, isArm64, raw: out.trim().split(/\r?\n/)[0] || "" };
  } catch {
    return null;
  }
}

export function findJavaBinaryInRuntimeDir(runtimeDir, platform = process.platform) {
  const exeName = platform === "win32" ? "javaw.exe" : "java";
  const altExeName = platform === "win32" ? "java.exe" : "java";
  const directCandidates = [
    path.join(runtimeDir, "bin", exeName),
    path.join(runtimeDir, "bin", altExeName),
    path.join(runtimeDir, "Contents", "Home", "bin", exeName),
  ];
  for (const c of directCandidates) {
    if (fs.existsSync(c)) return c;
  }
  // Kiểm 1 cấp thư mục con (ví dụ jdk-21.0.x+y-jre/Contents/Home/bin/java)
  try {
    for (const ent of fs.readdirSync(runtimeDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const sub = path.join(runtimeDir, ent.name);
      for (const rel of [
        path.join("bin", exeName),
        path.join("bin", altExeName),
        path.join("Contents", "Home", "bin", exeName),
      ]) {
        const candidate = path.join(sub, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export async function fetchAdoptiumJava21Asset(runtimeInfo, { fetchImpl = fetch, signal } = {}) {
  const apiUrl =
    `https://api.adoptium.net/v3/assets/latest/21/hotspot` +
    `?architecture=${encodeURIComponent(runtimeInfo.adoptiumArch)}` +
    `&image_type=jre` +
    `&os=${encodeURIComponent(runtimeInfo.adoptiumOs)}` +
    `&vendor=eclipse`;

  const resp = await fetchImpl(apiUrl, {
    signal,
    headers: { "User-Agent": LAUNCHER_USER_AGENT, Accept: "application/json" },
  });
  if (!resp.ok) {
    throw new Error(`Không truy vấn được Adoptium Java 21 API (HTTP ${resp.status}).`);
  }
  const list = await resp.json();
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`Không tìm thấy gói Java 21 cho ${runtimeInfo.adoptiumOs}/${runtimeInfo.adoptiumArch}.`);
  }
  const pkg = list[0]?.binary?.package;
  if (!pkg?.link || !pkg?.name) {
    throw new Error("Phản hồi Adoptium API thiếu liên kết tải Java 21.");
  }
  return {
    url: pkg.link,
    filename: pkg.name,
    sha256: String(pkg.checksum || "").toLowerCase(),
    size: Number(pkg.size || 0),
    releaseName: String(list[0]?.release_name || "temurin-21"),
  };
}

/**
 * Bảo đảm luôn có Java 21 chuẩn kiến trúc (ưu tiên: customJavaPath -> Java 21 riêng của Launcher -> tự tải Temurin JRE 21).
 */
export async function ensureJava21({
  dataDir,
  customJavaPath = "",
  runtimeInfo = detectRuntimePlatform(),
  signal,
  onProgress,
  fetchImpl = fetch,
}) {
  // 1) Người dùng chỉ định Java riêng
  if (customJavaPath) {
    const probed = await probeJavaBinary(customJavaPath);
    if (probed && probed.major >= 21) return probed;
    throw new Error(`Đường dẫn Java tuỳ chọn không phải Java 21+: ${customJavaPath}`);
  }

  // 2) Java 21 riêng đã tải sẵn trong thư mục Launcher
  const runtimeDir = path.join(dataDir, "runtime", `java-21-${runtimeInfo.adoptiumOs}-${runtimeInfo.adoptiumArch}`);
  const existingBin = findJavaBinaryInRuntimeDir(runtimeDir, runtimeInfo.platform);
  if (existingBin) {
    const probed = await probeJavaBinary(existingBin);
    if (probed && probed.major >= 21) return probed;
  }

  // 3) Kiểm tra Java 21 hệ thống (nếu khớp kiến trúc)
  const sysJava = runtimeInfo.isWin ? "javaw.exe" : "java";
  const sysProbed = await probeJavaBinary(sysJava);
  if (sysProbed && sysProbed.major >= 21) {
    if (!runtimeInfo.isMac || runtimeInfo.arch !== "arm64" || sysProbed.isArm64) {
      return sysProbed;
    }
  }

  // 4) Tự tải Eclipse Temurin JRE 21 từ Adoptium chính chủ
  if (typeof onProgress === "function") {
    onProgress({ stage: "java", message: `Đang lấy thông tin Java 21 (${runtimeInfo.label})...`, percent: 2 });
  }
  const asset = await fetchAdoptiumJava21Asset(runtimeInfo, { fetchImpl, signal });
  const archivePath = path.join(dataDir, "cache", asset.filename);

  let downloadedBytes = 0;
  await downloadFileAtomic({
    url: asset.url,
    destPath: archivePath,
    sha256: asset.sha256,
    size: asset.size,
    signal,
    fetchImpl,
    onBytes: (delta) => {
      downloadedBytes += delta;
      if (typeof onProgress === "function" && asset.size > 0) {
        const pct = Math.min(90, Math.round((downloadedBytes / asset.size) * 85) + 5);
        onProgress({
          stage: "java",
          message: `Đang tải Java 21 (${(downloadedBytes / 1048576).toFixed(1)} / ${(asset.size / 1048576).toFixed(1)} MB)...`,
          percent: pct,
        });
      }
    },
  });

  if (typeof onProgress === "function") {
    onProgress({ stage: "java", message: "Đang giải nén Java 21...", percent: 92 });
  }

  const stagingDir = `${runtimeDir}.staging-${process.pid}`;
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    if (asset.filename.toLowerCase().endsWith(".zip")) {
      extractZipFile(archivePath, stagingDir, { flattenSingleRoot: true });
    } else if (asset.filename.toLowerCase().endsWith(".tar.gz") || asset.filename.toLowerCase().endsWith(".tgz")) {
      await execFileAsync("tar", ["-xzf", archivePath, "-C", stagingDir, "--strip-components=1"], {
        timeout: 120_000,
      });
    } else {
      throw new Error(`Định dạng gói Java không được hỗ trợ: ${asset.filename}`);
    }

    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.renameSync(stagingDir, runtimeDir);
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  } finally {
    try {
      fs.unlinkSync(archivePath);
    } catch {
      // ignore
    }
  }

  const binPath = findJavaBinaryInRuntimeDir(runtimeDir, runtimeInfo.platform);
  if (!binPath) {
    throw new Error("Giải nén Java 21 thành công nhưng không tìm thấy tệp thực thi java.");
  }
  if (!runtimeInfo.isWin) {
    try {
      fs.chmodSync(binPath, 0o755);
    } catch {
      // ignore
    }
  }
  const verified = await probeJavaBinary(binPath);
  if (!verified || verified.major < 21) {
    throw new Error("Không khởi chạy kiểm tra được Java 21 vừa tải.");
  }
  if (typeof onProgress === "function") {
    onProgress({ stage: "java", message: `Đã sẵn sàng Java ${verified.major}!`, percent: 100 });
  }
  return verified;
}
