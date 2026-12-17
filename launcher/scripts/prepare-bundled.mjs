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
const allowedConfigs = new Set(["config/fancymenu/assets/bg_fallback.jpg","config/fancymenu/assets/btn_discord.png","config/fancymenu/assets/btn_discord_hover.png","config/fancymenu/assets/btn_glass.png","config/fancymenu/assets/btn_glass_hover.png","config/fancymenu/assets/btn_play.png","config/fancymenu/assets/btn_play_hover.png","config/fancymenu/assets/btn_quit.png","config/fancymenu/assets/btn_quit_hover.png","config/fancymenu/assets/btn_web.png","config/fancymenu/assets/btn_web_hover.png","config/fancymenu/assets/cobblevn_logo.png","config/fancymenu/customizablemenus.txt","config/fancymenu/customization/connect_screen_layout.txt","config/fancymenu/customization/join_multiplayer_screen_layout.txt","config/fancymenu/customization/options_screen_layout.txt","config/fancymenu/customization/select_world_screen_layout.txt","config/fancymenu/customization/title_screen_layout.txt","config/fancymenu/options.txt","config/fancymenu/slideshows/cobblevn_bg/images/bg_1.jpg","config/fancymenu/slideshows/cobblevn_bg/images/bg_2.jpg","config/fancymenu/slideshows/cobblevn_bg/images/bg_3.jpg","config/fancymenu/slideshows/cobblevn_bg/images/bg_4.jpg","config/fancymenu/slideshows/cobblevn_bg/properties.txt","config/mega_showdown/config.json","config/modernfix-mixins.properties","config/modmenu.json","config/particular-common.toml","config/cobbledex-rei-emi-jei.json"]);
for (const item of walkFiles(fancymenuDir)) {
  if (!allowedConfigs.has(item.rel)) continue;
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

const msClientId = (process.env.COBBLEVN_MS_CLIENT_ID || "").trim();
if (msClientId) {
  const buildConfigPath = path.join(BUNDLED_DIR, "config", "build-config.json");
  fs.mkdirSync(path.dirname(buildConfigPath), { recursive: true });
  fs.writeFileSync(buildConfigPath, JSON.stringify({ msClientId }, null, 2) + "\n", "utf8");
  console.log("[prepare-bundled] Baked msClientId into assets/bundled/config/build-config.json.");
}

let packVersion = (process.env.COBBLEVN_PACK_VERSION || "").trim();
if (!packVersion) {
  try {
    const pvPath = path.join(REPO_ROOT, "server", "manifests", "pack-version.json");
    if (fs.existsSync(pvPath)) {
      const pv = JSON.parse(fs.readFileSync(pvPath, "utf8"));
      if (typeof pv?.packVersion === "string" && pv.packVersion.trim()) packVersion = pv.packVersion.trim();
    }
  } catch {
    // ignore
  }
}
if (!packVersion) packVersion = "0.6.0";

const manifest = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  packVersion,
  cobblemonVersion: "1.8.4",
  launcherLatestVersion: pkg.version,
  minLauncherVersion: "1.0.6",
  msClientId: msClientId || null,
  minecraft: "1.21.1",
  fabricLoader: "0.20.1",
  versionId: fabricProfile.id || "CobbleVN-1.21.1",
  javaMajor: 21,
  server: { name: "BowCobble VN", host: "play.bowcobble.io.vn", port: 25568 },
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
