import { LAUNCHER_USER_AGENT } from "./config.mjs";
import crypto from "node:crypto";

const OFFLINE_USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const MS_OAUTH_BASE = "https://login.microsoftonline.com/consumers/oauth2/v2.0";
const XBL_AUTH_URL = "https://user.auth.xboxlive.com/user/authenticate";
const XSTS_AUTH_URL = "https://xsts.auth.xboxlive.com/xsts/authorize";
const MC_LOGIN_XBOX_URL = "https://api.minecraftservices.com/authentication/login_with_xbox";
const MC_PROFILE_URL = "https://api.minecraftservices.com/minecraft/profile";

export function validateOfflineUsername(raw) {
  const name = String(raw || "").trim();
  if (!OFFLINE_USERNAME_RE.test(name)) {
    return {
      ok: false,
      error: "Tên nhân vật phải dài 3–16 ký tự và chỉ gồm chữ cái không dấu, số hoặc dấu gạch dưới (_).",
    };
  }
  return { ok: true, username: name };
}

/**
 * Sinh đúng UUID v3 chuẩn Minecraft Offline (`UUID.nameUUIDFromBytes("OfflinePlayer:" + name)`).
 * Khớp 100% với Fabric / Paper / EasyAuth trên máy chủ CobbleVN.
 */
export function offlineUuidFromUsername(username) {
  const md5 = crypto.createHash("md5").update(`OfflinePlayer:${username}`, "utf8").digest();
  md5[6] = (md5[6] & 0x0f) | 0x30; // version 3
  md5[8] = (md5[8] & 0x3f) | 0x80; // variant IETF
  const hex = md5.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createOfflineAccount(rawUsername) {
  const check = validateOfflineUsername(rawUsername);
  if (!check.ok) throw new Error(check.error);
  const uuid = offlineUuidFromUsername(check.username);
  return {
    id: `offline:${check.username.toLowerCase()}`,
    type: "offline",
    username: check.username,
    uuid,
    accessToken: "0",
    refreshToken: null,
    expiresAt: null,
  };
}

function formatUuidWithHyphens(rawHex) {
  const hex = String(rawHex || "").replace(/-/g, "").toLowerCase();
  if (hex.length !== 32) return String(rawHex || "");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function postJson(url, body, { fetchImpl = fetch, signal, headers = {} } = {}) {
  const resp = await fetchImpl(url, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": LAUNCHER_USER_AGENT,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const data = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, data };
}

/**
 * Bước 1 Microsoft Device Code Flow — lấy mã 8 ký tự cho người chơi nhập tại https://microsoft.com/link
 */
export async function startMicrosoftDeviceCode(clientId, { fetchImpl = fetch, signal } = {}) {
  const cid = String(clientId || "").trim();
  if (!cid) {
    throw new Error(
      "Chưa cấu hình Azure Client ID cho đăng nhập Microsoft (COBBLEVN_MS_CLIENT_ID). Hiện bạn vẫn có thể đăng nhập bằng tài khoản Offline bình thường."
    );
  }

  const form = new URLSearchParams({
    client_id: cid,
    scope: "XboxLive.signin offline_access",
  });
  const resp = await fetchImpl(`${MS_OAUTH_BASE}/devicecode`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.device_code || !data.user_code) {
    throw new Error(data.error_description || `Không tạo được mã đăng nhập Microsoft (HTTP ${resp.status}).`);
  }

  return {
    deviceCode: String(data.device_code),
    userCode: String(data.user_code),
    verificationUri: String(data.verification_uri || "https://www.microsoft.com/link"),
    expiresIn: Number(data.expires_in || 900),
    interval: Math.max(3, Number(data.interval || 5)),
  };
}

/**
 * Chuyển Microsoft Access Token -> Xbox Live -> XSTS -> Minecraft Java Access Token + Profile.
 */
export async function exchangeMicrosoftTokenToMinecraft(msAccessToken, msRefreshToken, { fetchImpl = fetch, signal } = {}) {
  // 1) Xbox Live
  const xbl = await postJson(
    XBL_AUTH_URL,
    {
      Properties: {
        AuthMethod: "RPS",
        SiteName: "user.auth.xboxlive.com",
        RpsTicket: `d=${msAccessToken}`,
      },
      RelyingParty: "http://auth.xboxlive.com",
      TokenType: "JWT",
    },
    { fetchImpl, signal }
  );
  const xblToken = xbl.data?.Token;
  const userHash = xbl.data?.DisplayClaims?.xui?.[0]?.uhs;
  if (!xbl.ok || !xblToken || !userHash) {
    throw new Error(`Xác thực Xbox Live thất bại (HTTP ${xbl.status}).`);
  }

  // 2) XSTS
  const xsts = await postJson(
    XSTS_AUTH_URL,
    {
      Properties: {
        SandboxId: "RETAIL",
        UserTokens: [xblToken],
      },
      RelyingParty: "rp://api.minecraftservices.com/",
      TokenType: "JWT",
    },
    { fetchImpl, signal }
  );
  if (!xsts.ok || !xsts.data?.Token) {
    const xerr = Number(xsts.data?.XErr || 0);
    if (xerr === 2148916233) {
      throw new Error("Tài khoản Microsoft này chưa có hồ sơ Xbox. Hãy đăng nhập xbox.com để tạo hồ sơ trước.");
    }
    if (xerr === 2148916238) {
      throw new Error("Tài khoản Microsoft thuộc nhóm trẻ em (Family Safety) — cần phụ huynh cấp quyền Xbox.");
    }
    throw new Error(`Xác thực XSTS thất bại (HTTP ${xsts.status}, XErr=${xerr || "unknown"}).`);
  }

  // 3) Minecraft Services login_with_xbox
  const mcAuth = await postJson(
    MC_LOGIN_XBOX_URL,
    { identityToken: `XBL3.0 x=${userHash};${xsts.data.Token}` },
    { fetchImpl, signal }
  );
  const mcToken = mcAuth.data?.access_token;
  const mcExpiresIn = Number(mcAuth.data?.expires_in || 86400);
  if (!mcAuth.ok || !mcToken) {
    throw new Error(`Không lấy được phiên đăng nhập Minecraft Services (HTTP ${mcAuth.status}).`);
  }

  // 4) Minecraft Profile (kiểm tra bản quyền Minecraft Java Edition)
  const profResp = await fetchImpl(MC_PROFILE_URL, {
    method: "GET",
    signal,
    headers: {
      Authorization: `Bearer ${mcToken}`,
      Accept: "application/json",
      "User-Agent": LAUNCHER_USER_AGENT,
    },
  });
  const prof = await profResp.json().catch(() => ({}));
  if (profResp.status === 404 || !prof?.id || !prof?.name) {
    throw new Error("Tài khoản Microsoft này chưa sở hữu Minecraft Java Edition bản quyền.");
  }
  if (!profResp.ok) {
    throw new Error(`Không đọc được hồ sơ Minecraft (HTTP ${profResp.status}).`);
  }

  const uuid = formatUuidWithHyphens(prof.id);
  return {
    id: `msa:${uuid}`,
    type: "microsoft",
    username: String(prof.name),
    uuid,
    accessToken: mcToken,
    refreshToken: msRefreshToken || null,
    expiresAt: new Date(Date.now() + Math.max(300, mcExpiresIn - 120) * 1000).toISOString(),
  };
}

/**
 * Bước 2 Microsoft Device Code Flow — poll cho đến khi người chơi xác nhận trên trình duyệt.
 */
export async function pollMicrosoftDeviceCode({
  clientId,
  deviceCode,
  intervalSec = 5,
  expiresInSec = 900,
  signal,
  fetchImpl = fetch,
}) {
  const deadline = Date.now() + expiresInSec * 1000;
  let waitMs = Math.max(3, intervalSec) * 1000;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Đã huỷ đăng nhập Microsoft.");
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, waitMs);
      const onAbort = () => {
        clearTimeout(t);
        reject(new Error("Đã huỷ đăng nhập Microsoft."));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: String(clientId).trim(),
      device_code: String(deviceCode),
    });
    const resp = await fetchImpl(`${MS_OAUTH_BASE}/token`, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    const data = await resp.json().catch(() => ({}));

    if (resp.ok && data.access_token) {
      return exchangeMicrosoftTokenToMinecraft(data.access_token, data.refresh_token || null, {
        fetchImpl,
        signal,
      });
    }
    if (data.error === "authorization_pending") continue;
    if (data.error === "slow_down") {
      waitMs += 5000;
      continue;
    }
    if (data.error === "access_denied") {
      throw new Error("Bạn đã từ chối đăng nhập Microsoft.");
    }
    if (data.error === "expired_token") {
      throw new Error("Mã đăng nhập Microsoft đã hết hạn. Vui lòng thử lại.");
    }
    throw new Error(data.error_description || `Đăng nhập Microsoft thất bại (${data.error || resp.status}).`);
  }

  throw new Error("Hết thời gian chờ đăng nhập Microsoft.");
}

export async function refreshMicrosoftAccount(account, clientId, { fetchImpl = fetch, signal } = {}) {
  if (!account || account.type !== "microsoft") return account;
  if (account.expiresAt && Date.parse(account.expiresAt) > Date.now() + 5 * 60_000) {
    return account;
  }
  if (!account.refreshToken || !clientId) {
    throw new Error("Phiên đăng nhập Microsoft đã hết hạn — vui lòng đăng nhập lại.");
  }

  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: String(clientId).trim(),
    refresh_token: account.refreshToken,
    scope: "XboxLive.signin offline_access",
  });
  const resp = await fetchImpl(`${MS_OAUTH_BASE}/token`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw new Error("Không làm mới được phiên Microsoft — vui lòng đăng nhập lại.");
  }
  return exchangeMicrosoftTokenToMinecraft(data.access_token, data.refresh_token || account.refreshToken, {
    fetchImpl,
    signal,
  });
}
