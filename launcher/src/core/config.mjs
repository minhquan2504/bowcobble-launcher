import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LAUNCHER_NAME = "BowCobble Launcher";
export const LAUNCHER_VERSION = "1.0.3";
export const DEFAULT_PORTAL_URL = "https://bowcobble.io.vn";
export const DEFAULT_SERVER_HOST = "play.bowcobble.io.vn";
export const DEFAULT_SERVER_PORT = 25565;
export const DEFAULT_MC_VERSION = "1.21.1";
export const DEFAULT_FABRIC_LOADER = "0.20.1";
export const DEFAULT_VERSION_ID = "CobbleVN-1.21.1";
export const DEFAULT_MICROSOFT_CLIENT_ID = (process.env.COBBLEVN_MS_CLIENT_ID || "").trim();

export function detectRuntimePlatform(platform = process.platform, arch = process.arch) {
  const isMac = platform === "darwin";
  const isWin = platform === "win32";
  const isLinux = platform === "linux";
  const normArch = arch === "arm64" || arch === "aarch64" ? "arm64" : "x64";

  return {
    platform,
    arch: normArch,
    mojangOs: isMac ? "osx" : isWin ? "windows" : "linux",
    adoptiumOs: isMac ? "mac" : isWin ? "windows" : "linux",
    adoptiumArch: normArch === "arm64" ? "aarch64" : "x64",
    isMac,
    isWin,
    isLinux,
    label: isMac
      ? normArch === "arm64"
        ? "macOS Apple Silicon (M1–M4)"
        : "macOS Intel (x86_64)"
      : isWin
        ? "Windows 64-bit"
        : `Linux (${normArch})`,
  };
}

export function resolveDefaultDataDir(platform = process.platform, homeDir = os.homedir(), env = process.env) {
  if (env.COBBLEVN_LAUNCHER_DATA_DIR && env.COBBLEVN_LAUNCHER_DATA_DIR.trim()) {
    return path.resolve(env.COBBLEVN_LAUNCHER_DATA_DIR.trim());
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "CobbleVNLauncher");
  }
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "CobbleVNLauncher");
  }
  const xdg = env.XDG_DATA_HOME || path.join(homeDir, ".local", "share");
  return path.join(xdg, "cobblevn-launcher");
}

export function recommendRamGb(totalMemBytes = os.totalmem()) {
  const gb = Number(totalMemBytes) / (1024 * 1024 * 1024);
  if (!Number.isFinite(gb) || gb <= 0) return 4;
  if (gb <= 6.5) return 3;
  if (gb <= 10) return 4;
  if (gb <= 20) return 6;
  return 8;
}

export function clampRamGb(ramGb, totalMemBytes = os.totalmem()) {
  const sysGb = Math.max(4, Math.floor(Number(totalMemBytes) / (1024 * 1024 * 1024)) || 8);
  const maxSafe = Math.max(4, Math.min(16, sysGb - 2));
  const n = Math.round(Number(ramGb));
  if (!Number.isFinite(n)) return Math.min(4, maxSafe);
  return Math.max(2, Math.min(maxSafe, n));
}

export function normalizePreset(raw) {
  const s = String(raw || "smooth").trim().toLowerCase();
  if (s === "lite" || s === "low") return "lite";
  if (s === "full" || s === "high") return "full";
  return "smooth";
}

export function sanitizePortalUrl(raw) {
  if (typeof raw !== "string") return DEFAULT_PORTAL_URL;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || /[\s\r\n\0]/.test(trimmed)) return DEFAULT_PORTAL_URL;
  try {
    const u = new URL(trimmed);
    const isHttps = u.protocol === "https:";
    const isLocalDev =
      u.protocol === "http:" &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost");
    if (!isHttps && !isLocalDev) return DEFAULT_PORTAL_URL;
    if (u.username || u.password) return DEFAULT_PORTAL_URL;
    return u.origin;
  } catch {
    return DEFAULT_PORTAL_URL;
  }
}

export function defaultSettings(totalMemBytes = os.totalmem(), platform = process.platform) {
  return {
    version: 1,
    portalUrl: sanitizePortalUrl(process.env.COBBLEVN_PORTAL_URL || DEFAULT_PORTAL_URL),
    microsoftClientId: DEFAULT_MICROSOFT_CLIENT_ID,
    ramGb: recommendRamGb(totalMemBytes),
    preset: platform === "darwin" ? "smooth" : "smooth",
    quickPlay: false,
    closeOnLaunch: false,
    customJavaPath: "",
    accounts: [],
    activeAccountId: null,
  };
}

export class SettingsStore {
  constructor(filePath, { totalMemBytes = os.totalmem(), platform = process.platform } = {}) {
    this.filePath = path.resolve(filePath);
    this.totalMemBytes = totalMemBytes;
    this.platform = platform;
    this.data = this._load();
  }

  _load() {
    const base = defaultSettings(this.totalMemBytes, this.platform);
    try {
      if (!fs.existsSync(this.filePath)) return base;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (!raw || typeof raw !== "object") return base;
      const rawPortal =
        typeof raw.portalUrl === "string" && raw.portalUrl.trim().replace(/\/+$/, "").toLowerCase() === "https://cobblevn.vn"
          ? DEFAULT_PORTAL_URL
          : raw.portalUrl || base.portalUrl;
      return {
        ...base,
        portalUrl: sanitizePortalUrl(rawPortal),
        microsoftClientId:
          typeof raw.microsoftClientId === "string" && raw.microsoftClientId.trim()
            ? raw.microsoftClientId.trim()
            : base.microsoftClientId,
        ramGb: clampRamGb(raw.ramGb ?? base.ramGb, this.totalMemBytes),
        preset: normalizePreset(raw.preset || base.preset),
        quickPlay: Boolean(raw.quickPlay),
        closeOnLaunch: Boolean(raw.closeOnLaunch),
        customJavaPath: typeof raw.customJavaPath === "string" ? raw.customJavaPath.trim() : "",
        accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
        activeAccountId: typeof raw.activeAccountId === "string" ? raw.activeAccountId : null,
      };
    } catch {
      return base;
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    return this.data;
  }

  getPublicSettings() {
    return {
      portalUrl: this.data.portalUrl,
      microsoftConfigured: Boolean(this.data.microsoftClientId),
      ramGb: this.data.ramGb,
      preset: this.data.preset,
      quickPlay: this.data.quickPlay,
      closeOnLaunch: this.data.closeOnLaunch,
      customJavaPath: this.data.customJavaPath,
      activeAccountId: this.data.activeAccountId,
      accounts: this.data.accounts.map((a) => ({
        id: a.id,
        type: a.type,
        username: a.username,
        uuid: a.uuid,
        expiresAt: a.expiresAt || null,
      })),
    };
  }

  updatePreferences(patch = {}) {
    if (patch.ramGb !== undefined) this.data.ramGb = clampRamGb(patch.ramGb, this.totalMemBytes);
    if (patch.preset !== undefined) this.data.preset = normalizePreset(patch.preset);
    if (patch.quickPlay !== undefined) this.data.quickPlay = Boolean(patch.quickPlay);
    if (patch.closeOnLaunch !== undefined) this.data.closeOnLaunch = Boolean(patch.closeOnLaunch);
    if (patch.customJavaPath !== undefined) {
      this.data.customJavaPath = typeof patch.customJavaPath === "string" ? patch.customJavaPath.trim() : "";
    }
    if (patch.portalUrl !== undefined) {
      this.data.portalUrl = sanitizePortalUrl(patch.portalUrl);
    }
    this.save();
    return this.getPublicSettings();
  }

  upsertAccount(account) {
    const idx = this.data.accounts.findIndex((a) => a.id === account.id);
    if (idx >= 0) this.data.accounts[idx] = { ...this.data.accounts[idx], ...account };
    else this.data.accounts.unshift(account);
    this.data.activeAccountId = account.id;
    this.save();
    return this.getPublicSettings();
  }

  selectAccount(accountId) {
    const found = this.data.accounts.find((a) => a.id === accountId);
    if (!found) throw new Error("Không tìm thấy tài khoản đã chọn.");
    this.data.activeAccountId = found.id;
    this.save();
    return this.getPublicSettings();
  }

  removeAccount(accountId) {
    this.data.accounts = this.data.accounts.filter((a) => a.id !== accountId);
    if (this.data.activeAccountId === accountId) {
      this.data.activeAccountId = this.data.accounts[0]?.id || null;
    }
    this.save();
    return this.getPublicSettings();
  }

  getActiveAccount() {
    if (!this.data.activeAccountId) return this.data.accounts[0] || null;
    return this.data.accounts.find((a) => a.id === this.data.activeAccountId) || this.data.accounts[0] || null;
  }
}
