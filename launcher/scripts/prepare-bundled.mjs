#!/usr/bin/env node
/**
 * Sinh manifest fallback nhẹ cho bản build công khai BowCobble VN Launcher.
 * Khi người chơi mở Launcher, app tự tải manifest trực tiếp từ https://bowcobble.io.vn/api/launcher/manifest
 * (bao gồm toàn bộ mod Modrinth, bản vá nội bộ và Resource Pack tiếng Việt mới nhất).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LAUNCHER_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(LAUNCHER_DIR, "..");
const BUNDLED_DIR = path.join(LAUNCHER_DIR, "assets", "bundled");
const BUNDLED_FILES_DIR = path.join(BUNDLED_DIR, "files");

function walkFiles(dir, prefix = "") {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name === ".DS_Store" || ent.name === "Thumbs.db") continue;
    const full = path.join(dir, ent.name);
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...walkFiles(full, rel));
    else if (ent.isFile()) out.push({ rel, full });
  }
  return out;
}

fs.rmSync(BUNDLED_DIR, { recursive: true, force: true });
fs.mkdirSync(BUNDLED_FILES_DIR, { recursive: true });

const pkg = JSON.parse(fs.readFileSync(path.join(LAUNCHER_DIR, "package.json"), "utf8"));
const fabricPath = path.join(REPO_ROOT, "installer", "windows", "fabric-0.20.1-1.21.1.template.json");
const fabricProfile = JSON.parse(fs.readFileSync(fabricPath, "utf8"));
const fancymenuDir = path.join(REPO_ROOT, "installer", "fancymenu-overrides");

const files = [];
for (const item of walkFiles(fancymenuDir)) {
  if (!item.rel.startsWith("config/")) continue;
  const dest = path.join(BUNDLED_FILES_DIR, item.rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const buf = fs.readFileSync(item.full);
  fs.writeFileSync(dest, buf);
  files.push({
    path: item.rel,
    url: `bundled://${item.rel}`,
    sha1: crypto.createHash("sha1").update(buf).digest("hex"),
    sha512: crypto.createHash("sha512").update(buf).digest("hex"),
    size: buf.length,
    required: true,
    preset: "all",
    source: "cobblevn",
  });
}

const manifest = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  packVersion: (process.env.COBBLEVN_PACK_VERSION || "0.5.2").trim(),
  launcherLatestVersion: String(pkg.version || "1.0.2"),
  minecraft: "1.21.1",
  fabricLoader: "0.20.1",
  versionId: fabricProfile.id || "CobbleVN-1.21.1",
  javaMajor: 21,
  server: { name: "BowCobble VN", host: "play.bowcobble.io.vn", port: 25565 },
  links: {
    siteUrl: "https://bowcobble.io.vn",
    downloadUrl: "https://bowcobble.io.vn/download",
    topupUrl: "https://bowcobble.io.vn/topup",
    guideUrl: "https://bowcobble.io.vn/guide",
    discordInviteUrl: "https://discord.gg/7fMQn84J6D",
  },
  launcherDownloads: { windows: null, macArm64: null, macX64: null },
  fabricProfile,
  files,
};

fs.writeFileSync(path.join(BUNDLED_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`[prepare-bundled] Created lean online-first manifest (${files.length} bundled UI config files).`);
