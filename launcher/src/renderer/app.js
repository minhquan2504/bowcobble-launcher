"use strict";

(() => {
  const api = window.cobblevnLauncher;
  const $ = (id) => document.getElementById(id);

  const PRESET_LABELS = {
    lite: "Siêu nhẹ",
    smooth: "Mượt",
    full: "Đầy đủ (Shader)",
  };

  let state = {
    launcherVersion: "1.0.0",
    settings: null,
    status: null,
    manifest: null,
    msVerificationUri: "https://www.microsoft.com/link",
    msUserCode: "",
    logs: [],
  };

  function compareSemver(a, b) {
    const pa = String(a || "0.0.0").split(".").map((n) => Number(n) || 0);
    const pb = String(b || "0.0.0").split(".").map((n) => Number(n) || 0);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
  }

  function switchView(viewName) {
    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === viewName);
    });
    document.querySelectorAll(".view").forEach((v) => {
      v.classList.toggle("active", v.id === `view-${viewName}`);
    });
  }

  function renderAccounts() {
    const settings = state.settings;
    if (!settings) return;
    const curEl = $("accountCurrent");
    const listEl = $("accountList");
    const active = (settings.accounts || []).find((a) => a.id === settings.activeAccountId) || settings.accounts?.[0];

    if (!active) {
      curEl.className = "account-current empty";
      curEl.textContent = "Bấm + Thêm để nhập tên chơi";
    } else {
      curEl.className = "account-current";
      curEl.innerHTML = "";
      const nameSpan = document.createElement("span");
      nameSpan.textContent = active.username;
      const tag = document.createElement("span");
      tag.className = `account-tag ${active.type === "microsoft" ? "microsoft" : "offline"}`;
      tag.textContent = active.type === "microsoft" ? "Microsoft" : "Offline";
      curEl.appendChild(nameSpan);
      curEl.appendChild(tag);
    }

    listEl.innerHTML = "";
    for (const acc of settings.accounts || []) {
      const row = document.createElement("div");
      row.className = `account-item${active && acc.id === active.id ? " active" : ""}`;
      const left = document.createElement("span");
      left.textContent = `${acc.type === "microsoft" ? "🟢" : "⚪"} ${acc.username}`;
      row.addEventListener("click", async () => {
        const res = await api.selectAccount(acc.id);
        state.settings = res.settings;
        renderAccounts();
      });

      const delBtn = document.createElement("button");
      delBtn.className = "account-del";
      delBtn.title = "Xoá tài khoản khỏi Launcher";
      delBtn.textContent = "✕";
      delBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const res = await api.removeAccount(acc.id);
        state.settings = res.settings;
        renderAccounts();
      });

      row.appendChild(left);
      row.appendChild(delBtn);
      listEl.appendChild(row);
    }
  }

  function renderSettings() {
    const s = state.settings;
    if (!s) return;
    const maxRam = Math.max(4, Math.min(16, (state.status?.totalMemGb || 8) - 2));
    $("rngRam").max = String(maxRam);
    $("rngRam").value = String(s.ramGb);
    $("lblRamVal").textContent = `${s.ramGb} GB`;
    $("lblDockRam").textContent = `${s.ramGb} GB`;
    $("lblDockPreset").textContent = PRESET_LABELS[s.preset] || "Mượt";
    $("chkQuickPlay").checked = Boolean(s.quickPlay);
    $("chkCloseOnLaunch").checked = Boolean(s.closeOnLaunch);
    $("inpCustomJava").value = s.customJavaPath || "";
    $("inpPortalUrl").value = s.portalUrl || "https://bowcobble.io.vn";

    document.querySelectorAll(".preset-card").forEach((card) => {
      card.classList.toggle("active", card.dataset.preset === s.preset);
    });
  }

  function renderManifest() {
    const mf = state.manifest;
    if (!mf) return;
    $("pillVersion").textContent = `Fabric ${mf.minecraft || "1.21.1"} · Cobblemon 1.8.4`;
    $("pillPackVer").textContent = `Gói v${mf.packVersion || "0.5.2"}`;
    $("lblServerIp").textContent = mf.server?.host || "play.bowcobble.io.vn";
    $("lblDockFiles").textContent = mf.filesCount ? `${mf.filesCount} tệp` : "Sẵn sàng";

    if (!mf.links?.discordInviteUrl) {
      $("btnDiscordLink").classList.add("hidden");
    } else {
      $("btnDiscordLink").classList.remove("hidden");
    }

    if (mf.launcherLatestVersion && compareSemver(mf.launcherLatestVersion, state.launcherVersion) > 0) {
      $("updateBannerText").textContent = `Đã có BowCobble Launcher v${mf.launcherLatestVersion} mới!`;
      $("updateBanner").classList.remove("hidden");
    }
  }

  function renderRunState(runState) {
    const playBtn = $("btnPlay");
    const playLabel = $("btnPlayLabel");
    const cancelBtn = $("btnCancel");
    const stopBtn = $("btnStopGame");

    if (runState === "syncing") {
      playBtn.disabled = true;
      playLabel.textContent = "ĐANG TẢI...";
      cancelBtn.classList.remove("hidden");
      stopBtn.classList.add("hidden");
    } else if (runState === "launching") {
      playBtn.disabled = true;
      playLabel.textContent = "ĐANG MỞ GAME...";
      cancelBtn.classList.add("hidden");
      stopBtn.classList.add("hidden");
    } else if (runState === "running") {
      playBtn.disabled = true;
      playLabel.textContent = "ĐANG CHẠY GAME";
      cancelBtn.classList.add("hidden");
      stopBtn.classList.remove("hidden");
    } else {
      playBtn.disabled = false;
      playLabel.textContent = "CHƠI NGAY";
      cancelBtn.classList.add("hidden");
      stopBtn.classList.add("hidden");
    }
  }

  function appendLogLine(line) {
    state.logs.push(line);
    if (state.logs.length > 500) state.logs.shift();
    const box = $("logConsole");
    box.textContent = state.logs.join("\n");
    box.scrollTop = box.scrollHeight;
  }

  async function refreshServerPing() {
    try {
      const res = await api.pingServer();
      const dot = $("serverDot");
      const lbl = $("lblServerOnline");
      if (res?.online) {
        dot.className = "status-dot online";
        lbl.textContent = `Đang hoạt động · ${res.playersOnline}/${res.playersMax} người chơi · ${res.latencyMs}ms`;
      } else {
        dot.className = "status-dot offline";
        lbl.textContent = "Máy chủ tạm bảo trì hoặc chưa mở cổng";
      }
    } catch {
      $("lblServerOnline").textContent = "Không kiểm tra được trạng thái máy chủ";
    }
  }

  function formatFriendlyError(raw) {
    let msg = String(raw || "Khởi chạy thất bại.");
    msg = msg.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim();
    if (/^TypeError:\s*fetch failed$/i.test(msg) || msg === "fetch failed") {
      return "Không kết nối được mạng Internet (kiểm tra Wi-Fi/mạng hoặc thử lại sau ít giây).";
    }
    return msg;
  }

  function showError(msg) {
    $("errorText").textContent = formatFriendlyError(msg);
    $("errorBox").classList.remove("hidden");
  }

  function hideError() {
    $("errorBox").classList.add("hidden");
  }

  function openAccountModal() {
    $("offlineErr").classList.add("hidden");
    $("msErr").classList.add("hidden");
    $("msStepStart").classList.remove("hidden");
    $("msStepCode").classList.add("hidden");
    $("accountModal").classList.remove("hidden");
    $("inpOfflineName").focus();
  }

  function closeAccountModal() {
    $("accountModal").classList.add("hidden");
    void api.cancelMicrosoftLogin();
  }

  // Event wiring
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  document.querySelectorAll(".modal-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const target = tab.dataset.authTab;
      document.querySelectorAll(".modal-tab").forEach((t) => t.classList.toggle("active", t === tab));
      $("authTabOffline").classList.toggle("active", target === "offline");
      $("authTabMicrosoft").classList.toggle("active", target === "microsoft");
    });
  });

  $("btnAddAccount").addEventListener("click", openAccountModal);
  $("btnCloseModal").addEventListener("click", closeAccountModal);

  $("btnSubmitOffline").addEventListener("click", async () => {
    const name = $("inpOfflineName").value.trim();
    $("offlineErr").classList.add("hidden");
    try {
      const res = await api.addOfflineAccount(name);
      state.settings = res.settings;
      $("inpOfflineName").value = "";
      renderAccounts();
      closeAccountModal();
    } catch (err) {
      $("offlineErr").textContent = err?.message || "Tên nhân vật không hợp lệ.";
      $("offlineErr").classList.remove("hidden");
    }
  });

  $("inpOfflineName").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") $("btnSubmitOffline").click();
  });

  $("btnStartMsLogin").addEventListener("click", async () => {
    $("msErr").classList.add("hidden");
    try {
      const res = await api.startMicrosoftLogin();
      state.msUserCode = res.userCode;
      state.msVerificationUri = res.verificationUri || "https://www.microsoft.com/link";
      $("lblMsCode").textContent = res.userCode;
      $("msStepStart").classList.add("hidden");
      $("msStepCode").classList.remove("hidden");
    } catch (err) {
      $("msErr").textContent = err?.message || "Không thể tạo mã đăng nhập Microsoft.";
      $("msErr").classList.remove("hidden");
    }
  });

  $("btnCopyMsCode").addEventListener("click", () => {
    if (state.msUserCode) void navigator.clipboard?.writeText(state.msUserCode);
    $("btnCopyMsCode").textContent = "✓ Đã copy";
    setTimeout(() => ($("btnCopyMsCode").textContent = "📋 Copy mã"), 1500);
  });

  $("btnOpenMsLink").addEventListener("click", () => {
    void api.openExternal(state.msVerificationUri);
  });

  $("btnCancelMsLogin").addEventListener("click", () => {
    void api.cancelMicrosoftLogin();
    $("msStepCode").classList.add("hidden");
    $("msStepStart").classList.remove("hidden");
  });

  $("btnPlay").addEventListener("click", async () => {
    hideError();
    if (!state.settings?.accounts?.length) {
      openAccountModal();
      return;
    }
    try {
      await api.play();
    } catch (err) {
      showError(err?.message || "Khởi chạy thất bại.");
      renderRunState("idle");
    }
  });

  $("btnCancel").addEventListener("click", () => void api.cancel());
  $("btnStopGame").addEventListener("click", () => void api.stopGame());
  $("btnViewErrorLog").addEventListener("click", () => switchView("logs"));

  const openDir = () => void api.openGameDir();
  $("btnOpenGameDirQuick").addEventListener("click", openDir);
  $("btnOpenGameDirSettings").addEventListener("click", openDir);
  $("btnOpenDirLogs").addEventListener("click", openDir);

  $("btnCopyIp").addEventListener("click", () => {
    const ip = $("lblServerIp").textContent.trim();
    void navigator.clipboard?.writeText(ip);
    $("btnCopyIp").textContent = "Đã copy!";
    setTimeout(() => ($("btnCopyIp").textContent = "Copy IP"), 1500);
  });

  $("btnCopyLogs").addEventListener("click", () => {
    void navigator.clipboard?.writeText(state.logs.join("\n"));
    $("btnCopyLogs").textContent = "✓ Đã chép";
    setTimeout(() => ($("btnCopyLogs").textContent = "📋 Sao chép Log"), 1500);
  });

  $("rngRam").addEventListener("input", () => {
    $("lblRamVal").textContent = `${$("rngRam").value} GB`;
  });

  document.querySelectorAll(".preset-card").forEach((card) => {
    card.addEventListener("click", () => {
      document.querySelectorAll(".preset-card").forEach((c) => c.classList.toggle("active", c === card));
    });
  });

  $("btnSaveSettings").addEventListener("click", async () => {
    const activePreset = document.querySelector(".preset-card.active")?.dataset?.preset || "smooth";
    const res = await api.updateSettings({
      ramGb: Number($("rngRam").value),
      preset: activePreset,
      quickPlay: $("chkQuickPlay").checked,
      closeOnLaunch: $("chkCloseOnLaunch").checked,
      customJavaPath: $("inpCustomJava").value.trim(),
      portalUrl: $("inpPortalUrl").value.trim(),
    });
    state.settings = res.settings;
    renderSettings();
    $("lblSavedOk").classList.remove("hidden");
    setTimeout(() => $("lblSavedOk").classList.add("hidden"), 2000);
  });

  document.querySelectorAll(".link-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.link;
      const fallbackBase = state.settings?.portalUrl || "https://bowcobble.io.vn";
      const defaults = {
        siteUrl: fallbackBase,
        topupUrl: `${fallbackBase}/topup`,
        guideUrl: `${fallbackBase}/guide`,
        discordInviteUrl: state.manifest?.links?.discordInviteUrl || "",
      };
      const url = state.manifest?.links?.[key] || defaults[key];
      if (url) void api.openExternal(url);
    });
  });

  $("btnDownloadUpdate").addEventListener("click", () => {
    const dl = state.manifest?.links?.downloadUrl || `${state.settings?.portalUrl || "https://bowcobble.io.vn"}/download`;
    void api.openExternal(dl);
  });

  api.onEvent((ev) => {
    if (!ev) return;
    if (ev.state) renderRunState(ev.state);
    if (ev.type === "progress") {
      $("lblProgressText").textContent = ev.message || "Đang đồng bộ...";
      const pct = Math.max(0, Math.min(100, Number(ev.percent || 0)));
      $("lblProgressPct").textContent = `${pct}%`;
      $("progressFill").style.width = `${pct}%`;
    } else if (ev.type === "running") {
      $("lblProgressText").textContent = ev.message || "BowCobble · Vĩnh Hà đang chạy!";
      $("lblProgressPct").textContent = "100%";
      $("progressFill").style.width = "100%";
      hideError();
    } else if (ev.type === "closed") {
      $("lblProgressText").textContent =
        ev.code && ev.code !== 0
          ? `Minecraft đã đóng bất thường (mã ${ev.code}) — mở tab Nhật Ký Log để xem chi tiết.`
          : "Sẵn sàng khởi chạy BowCobble · Vĩnh Hà";
      $("lblProgressPct").textContent = "0%";
      $("progressFill").style.width = "0%";
    } else if (ev.type === "error") {
      showError(ev.message || "Đã xảy ra lỗi khi khởi chạy.");
    } else if (ev.type === "log" && ev.line) {
      appendLogLine(ev.line);
    }
  });

  api.onMsLoginResult((res) => {
    if (res?.ok) {
      state.settings = res.settings;
      renderAccounts();
      closeAccountModal();
    } else if (res?.error) {
      $("msErr").textContent = res.error;
      $("msErr").classList.remove("hidden");
      $("msStepCode").classList.add("hidden");
      $("msStepStart").classList.remove("hidden");
    }
  });

  async function init() {
    const boot = await api.bootstrap();
    state.launcherVersion = boot.launcherVersion || "1.0.0";
    state.settings = boot.settings;
    state.status = boot.status;
    state.manifest = boot.manifest;
    state.logs = Array.isArray(boot.status?.logs) ? boot.status.logs : [];

    $("lblLauncherVer").textContent = `v${state.launcherVersion}`;
    $("lblPlatform").textContent = boot.status?.runtime?.label || "Desktop";
    if (state.logs.length > 0) {
      $("logConsole").textContent = state.logs.join("\n");
    }

    renderAccounts();
    renderSettings();
    renderManifest();
    renderRunState(boot.status?.state || "idle");
    void refreshServerPing();
    setInterval(() => void refreshServerPing(), 30_000);
  }

  void init();
})();
