"use strict";

(() => {
  const api = window.cobblevnLauncher;
  const $ = (id) => document.getElementById(id);

  const AUTO_CHECK_INTERVAL_MS = 15 * 60 * 1000;
  const SHA256_RE = /^[0-9a-f]{64}$/i;

  let state = {
    launcherVersion: null,
    settings: null,
    status: null,
    manifest: null,
    diff: null,
    launcherUpdate: null,
    offline: false,
    runState: "idle",
    selfUpdating: false,
    selfUpdateApplying: false,
    selfUpdateFailed: false,
    msVerificationUri: "https://www.microsoft.com/link",
    msUserCode: "",
    logs: [],
  };

  let toastTimer = null;

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n <= 0) return "0 MB";
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} MB`;
    return `${(n / 1073741824).toFixed(2)} GB`;
  }

  function formatEta(seconds) {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s <= 0) return "";
    if (s < 60) return `~${Math.round(s)}s`;
    const m = Math.floor(s / 60);
    const r = Math.round(s % 60);
    return r > 0 ? `~${m}p${r}s` : `~${m}p`;
  }

  function formatFriendlyError(raw) {
    let msg = String(raw || "Thao tác thất bại.");
    msg = msg.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim();
    if (/^TypeError:\s*fetch failed$/i.test(msg) || msg === "fetch failed") {
      return "Không kết nối được mạng Internet (kiểm tra Wi-Fi/mạng hoặc thử lại sau ít giây).";
    }
    if (/AbortError/i.test(msg)) {
      return "Yêu cầu bị gián đoạn hoặc hết thời gian chờ. Vui lòng thử lại.";
    }
    return msg;
  }

  function showToast(msg, durationMs = 3800) {
    const el = $("toastBox");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), durationMs);
  }

  function showError(msg, { showCrashBtn = false, showDownloadBtn = false } = {}) {
    const text = formatFriendlyError(msg);
    $("errorText").textContent = text;
    $("btnErrorCrash").classList.toggle("hidden", !showCrashBtn);
    $("btnErrorOpenWeb").classList.toggle("hidden", !showDownloadBtn);
    if (state.logs.at(-1) !== text) appendLogLine(text);
    $("errorBox").classList.remove("hidden");
  }

  function openDownloadPage() {
    const dl = state.manifest?.links?.downloadUrl || `${state.settings?.portalUrl || "https://bowcobble.io.vn"}/download`;
    void api.openExternal(dl);
  }

  function hideError() {
    $("errorBox").classList.add("hidden");
  }

  function hasDirectSelfUpdateArtifact() {
    const mf = state.manifest;
    if (!mf?.launcherDownloads) return false;
    const rt = state.status?.runtime;
    let key = null;
    if (rt?.platform === "win32") key = "windows";
    else if (rt?.platform === "darwin") key = rt.arch === "arm64" ? "macArm64" : "macX64";
    if (!key) return false;
    const raw = mf.launcherDownloads[key];
    const meta = mf.launcherDownloadMeta?.[key];
    const url = typeof raw === "string" ? raw : raw?.url;
    const sha256 = typeof raw === "string" ? meta?.sha256 : (raw?.sha256 || meta?.sha256);
    return Boolean(url && SHA256_RE.test(String(sha256 || "").trim()));
  }

  function switchView(viewName) {
    if (!$("preferences").open) $("preferences").showModal();
    document.querySelectorAll("#preferences [data-view]").forEach((button) => {
      button.classList.toggle("active", button.dataset.view === viewName);
    });
    document.querySelectorAll(".view").forEach((v) => {
      v.classList.toggle("active", v.id === `view-${viewName}`);
    });
  }

  function renderAccounts() {
    const settings = state.settings;
    if (!settings) return;
    const accounts = settings.accounts || [];
    const active = accounts.find((a) => a.id === settings.activeAccountId) || accounts[0];
    $("profileName").textContent = active?.username || "Thêm tài khoản";
    $("accountCurrent").title = active?.username || "Thêm tài khoản";
    $("accountCurrent").disabled = false;

    const msReady = Boolean(settings.microsoftConfigured);
    const msTab = $("tabMicrosoft");
    msTab.disabled = !msReady;
    msTab.setAttribute("aria-disabled", String(!msReady));
    msTab.title = msReady ? "" : "Chưa cấu hình đăng nhập Microsoft ở bản dựng này";
    $("btnStartMsLogin").disabled = !msReady;
    $("lblMsHint").textContent = msReady
      ? "Dùng tài khoản Microsoft có Minecraft Java Edition."
      : "Đăng nhập Microsoft chưa được bật trong bản dựng này.";

    const list = $("accountList");
    list.replaceChildren();
    for (const acc of accounts) {
      const row = document.createElement("div");
      row.className = "line";
      const select = document.createElement("button");
      select.className = "account";
      select.setAttribute("aria-pressed", String(acc.id === active?.id));
      select.textContent = acc.username;
      const type = document.createElement("small");
      type.textContent = acc.type === "microsoft" ? "Microsoft" : "Offline";
      select.append(type);
      select.onclick = async () => {
        state.settings = (await api.selectAccount(acc.id)).settings;
        renderAccounts();
        closeAccountModal();
      };
      const remove = document.createElement("button");
      remove.title = "Gỡ " + acc.username + " khỏi launcher";
      remove.textContent = "Gỡ";
      remove.onclick = async () => {
        if (!window.confirm(remove.title + "?")) return;
        state.settings = (await api.removeAccount(acc.id)).settings;
        renderAccounts();
      };
      row.append(select, remove);
      list.append(row);
    }
  }

  function showRam(gb, saved) {
    $("lblRamVal").textContent = `${gb} GB`;
    $("lblRamHint").textContent = saved ? "Tự lưu cho lần chơi tiếp theo." : "Thả để lưu.";
  }

  function renderSettings() {
    const s = state.settings;
    if (!s) return;
    const maxRam = Math.max(4, Math.min(16, (state.status?.totalMemGb || 8) - 2));
    $("rngRam").max = String(maxRam);
    $("rngRam").value = String(s.ramGb);
    $("rngRam").disabled = false;
    showRam(s.ramGb, true);
    $("chkQuickPlay").checked = Boolean(s.quickPlay);
    $("chkCloseOnLaunch").checked = Boolean(s.closeOnLaunch);
    $("inpCustomJava").value = s.customJavaPath || "";
    $("inpPortalUrl").value = s.portalUrl || "https://bowcobble.io.vn";

    document.querySelectorAll(".preset-card").forEach((card) => {
      card.classList.toggle("active", card.dataset.preset === s.preset);
    });
  }

  function renderChangelog() {
    const mf = state.manifest;
    const packVer = mf?.packVersion || "0.6.0";
    $("lblBannerVer").textContent = `Pack ${packVer}`;
    const list = $("changelogList");
    list.replaceChildren();
    const entries = Array.isArray(mf?.changelog) ? mf.changelog : [];
    if (entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "cl-card";
      const p = document.createElement("p");
      p.textContent = `Phiên bản gói ${packVer} đã sẵn sàng. Cập nhật chi tiết sẽ hiển thị khi có bản mới.`;
      empty.append(p);
      list.append(empty);
      return;
    }

    const first = entries[0];
    if (first && typeof first === "object" && first.title) {
      $("lblBannerTitle").textContent = String(first.title);
    }

    for (const entry of entries) {
      const card = document.createElement("div");
      card.className = "cl-card";
      if (typeof entry === "string") {
        const p = document.createElement("p");
        p.textContent = entry;
        card.append(p);
      } else if (entry && typeof entry === "object") {
        const head = document.createElement("div");
        head.className = "cl-head";
        const title = document.createElement("strong");
        const verLabel = entry.version ? `v${String(entry.version).replace(/^v/i, "")}` : "";
        title.textContent = [verLabel, entry.title].filter(Boolean).join(" · ") || "Cập nhật";
        head.append(title);
        if (entry.date) {
          const date = document.createElement("span");
          date.textContent = String(entry.date);
          head.append(date);
        }
        card.append(head);
        const bullets = Array.isArray(entry.highlights)
          ? entry.highlights
          : Array.isArray(entry.items)
            ? entry.items
            : Array.isArray(entry.changes)
              ? entry.changes
              : [];
        if (bullets.length > 0) {
          const ul = document.createElement("ul");
          for (const b of bullets) {
            const li = document.createElement("li");
            li.textContent = String(b);
            ul.append(li);
          }
          card.append(ul);
        } else if (entry.summary || entry.notes) {
          const p = document.createElement("p");
          p.textContent = String(entry.summary || entry.notes);
          card.append(p);
        }
      }
      list.append(card);
    }
  }

  function renderSelfUpdate() {
    const upd = state.launcherUpdate;
    const latest = upd?.latestVersion || state.manifest?.launcherLatestVersion;
    const forced = Boolean(upd?.forceUpdate);

    $("forceUpdateOverlay").classList.toggle("hidden", !forced);

    if (forced) {
      $("forceUpdateDesc").textContent = `Phiên bản v${state.launcherVersion} đã cũ (tối thiểu v${upd.minVersion}). Hãy cập nhật lên v${latest || upd.minVersion} để tiếp tục.`;
      $("btnForceUpdate").disabled = state.selfUpdating;
      $("btnForceUpdate").textContent = state.selfUpdateApplying
        ? "Đang cài đặt…"
        : state.selfUpdating
          ? "Đang tải…"
          : "Cập nhật";
      $("btnForceCancel").classList.toggle("hidden", !state.selfUpdating || state.selfUpdateApplying);
      $("btnForceOpenWeb").classList.toggle(
        "hidden",
        state.selfUpdating || (hasDirectSelfUpdateArtifact() && !state.selfUpdateFailed)
      );
    }
  }

  function renderManifest() {
    const mf = state.manifest;
    const launcherVer = state.launcherVersion || "1.0.8";
    const packVer = mf?.packVersion || "0.6.0";
    const cobbleVer = mf?.cobblemonVersion || "1.8.4";
    $("lblMetaSummary").textContent = `Launcher v${launcherVer} · Pack ${packVer} · Cobblemon ${cobbleVer}`;
    $("pillOffline").classList.toggle("hidden", !state.offline);

    if (mf) {
      $("pillVersion").textContent = `Fabric ${mf.minecraft || "1.21.1"} · Cobblemon ${cobbleVer}`;
      $("pillPackVer").textContent = `Gói v${packVer}`;
      $("lblServerIp").textContent = mf.server?.host
        ? mf.server.host + (mf.server.port && mf.server.port !== 25565 ? ":" + mf.server.port : "")
        : "play.bowcobble.io.vn:25568";
      $("lblDockFiles").textContent = mf.filesCount ? `${mf.filesCount} tệp` : "Sẵn sàng";
    }
    renderSelfUpdate();
    renderPrimaryCta();
    renderChangelog();
  }

  function renderPrimaryCta() {
    const btn = $("btnPlay");
    const lbl = $("lblPlayText");
    const iconPlay = $("iconPlay");
    const iconUpdate = $("iconUpdate");
    const directBtn = $("btnPlayDirect");
    const diff = state.diff;
    const busy = state.runState === "syncing" || state.runState === "launching" || state.selfUpdating;
    const running = state.runState === "running";

    const hasLauncherUpdate = Boolean(
      state.launcherUpdate?.updateAvailable &&
      state.launcherUpdate?.latestVersion &&
      !state.launcherUpdate?.forceUpdate &&
      !state.offline
    );
    const needsPackUpdate = Boolean(diff && !diff.upToDate && !state.offline);
    const needsUpdate = hasLauncherUpdate || needsPackUpdate;
    btn.classList.toggle("update-ready", needsUpdate);
    iconPlay.classList.toggle("hidden", needsUpdate);
    iconUpdate.classList.toggle("hidden", !needsUpdate);
    directBtn.classList.toggle("hidden", !needsUpdate || busy || running);

    if (hasLauncherUpdate) {
      const latest = state.launcherUpdate.latestVersion;
      lbl.textContent = `Cập nhật v${latest}`;
      btn.title = `Cập nhật BowCobble Launcher lên v${latest} ngay trong ứng dụng (giữ nguyên dữ liệu game)`;
      btn.dataset.mode = "self-update";
      directBtn.textContent = "Để sau";
      directBtn.title = "Bỏ qua cập nhật Launcher lần này và mở game";
    } else if (needsPackUpdate) {
      if (diff.toDownloadCount > 0) {
        lbl.textContent = `Cập nhật · ${diff.toDownloadCount} tệp (${formatBytes(diff.totalDownloadBytes)})`;
      } else {
        lbl.textContent = `Cập nhật · dọn ${diff.toDeleteCount} tệp`;
      }
      btn.title = "Tải và áp dụng bản cập nhật gói game ngay trong Launcher";
      btn.dataset.mode = "update";
      directBtn.textContent = "Mở luôn";
      directBtn.title = "Bỏ qua cập nhật trước và đồng bộ khi mở game";
    } else {
      lbl.textContent = "Chơi ngay";
      btn.title = "";
      btn.dataset.mode = "play";
    }
  }

  function renderRunState(runState) {
    state.runState = runState || "idle";
    const busy = state.runState === "syncing" || state.runState === "launching" || state.selfUpdating;
    $("progress").classList.toggle("hidden", !busy);
    $("btnCancel").classList.toggle(
      "hidden",
      !(state.runState === "syncing" || (state.selfUpdating && !state.selfUpdateApplying))
    );
    $("btnStopGame").classList.toggle("hidden", state.runState !== "running" || state.selfUpdating);
    $("btnPlay").classList.toggle("hidden", busy || state.runState === "running");
    $("btnPlay").disabled = busy || state.runState === "running";
    if (!busy) {
      $("progressFill").value = 0;
      $("lblProgressPct").textContent = "";
      $("lblProgressText").textContent = "Đang chuẩn bị…";
      $("lblProgressDetail").textContent = "";
    }
    renderPrimaryCta();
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
      dot.className = res?.online ? "online" : "offline";
      lbl.textContent = res?.online
        ? res.playersOnline
          ? `${res.playersOnline} người đang chơi`
          : "Máy chủ sẵn sàng"
        : "Chưa kết nối được máy chủ";
    } catch {
      $("serverDot").className = "offline";
      $("lblServerOnline").textContent = "Chưa rõ trạng thái máy chủ";
    }
  }

  async function runCheckUpdates({ refreshManifest = true, fullHash = false, silent = false } = {}) {
    if (state.runState !== "idle") return null;
    try {
      const res = await api.checkUpdates({ refreshManifest, fullHash });
      if (res.manifest) state.manifest = res.manifest;
      if (res.settings) {
        state.settings = res.settings;
        renderAccounts();
      }
      state.diff = res.diff || null;
      state.launcherUpdate = res.launcherUpdate || null;
      state.offline = Boolean(res.offline);
      renderManifest();
      renderPrimaryCta();
      return res;
    } catch (err) {
      if (!silent) showError(err?.message || "Không kiểm tra được cập nhật.");
      return null;
    }
  }

  async function triggerSelfUpdate() {
    if (state.selfUpdating || state.runState !== "idle") return;
    hideError();
    if (!hasDirectSelfUpdateArtifact()) {
      const note = "Chưa có gói tự cập nhật cho hệ điều hành này.";
      state.selfUpdateFailed = true;
      if (state.launcherUpdate?.forceUpdate) {
        $("forceUpdateMsg").textContent = note;
        $("forceUpdateMsg").classList.remove("hidden");
      } else {
        showError(note, { showDownloadBtn: true });
      }
      renderSelfUpdate();
      return;
    }
    const latest = state.launcherUpdate?.latestVersion || state.manifest?.launcherLatestVersion || "";
    state.selfUpdating = true;
    state.selfUpdateApplying = false;
    state.selfUpdateFailed = false;
    $("lblProgressText").textContent = latest ? `Đang tải bản cập nhật v${latest}…` : "Đang tải bản cập nhật…";
    $("lblProgressPct").textContent = "0%";
    $("lblProgressDetail").textContent = "";
    $("progressFill").value = 0;
    $("forceBar").value = 0;
    $("lblForcePct").textContent = "0%";
    $("lblForceDetail").textContent = "";
    $("forceProgressWrap").classList.remove("hidden");
    $("forceUpdateMsg").classList.add("hidden");
    renderSelfUpdate();
    renderRunState(state.runState);
    try {
      const res = await api.selfUpdate();
      if (res?.action === "spawned") {
        state.selfUpdateApplying = true;
        const note = "Đang cài đặt và khởi động lại…";
        $("lblProgressText").textContent = note;
        $("lblProgressPct").textContent = "100%";
        $("lblProgressDetail").textContent = "Launcher sẽ tự mở lại sau giây lát.";
        $("progressFill").value = 100;
        $("forceUpdateMsg").textContent = note;
        $("forceUpdateMsg").classList.remove("hidden");
        renderSelfUpdate();
        renderRunState(state.runState);
        return;
      }
      state.selfUpdating = false;
      state.selfUpdateApplying = false;
      $("forceProgressWrap").classList.add("hidden");
      if (res?.action === "opened-dmg") {
        const note = res.message || "Kéo BowCobble vào Applications rồi mở lại.";
        $("forceUpdateMsg").textContent = note;
        $("forceUpdateMsg").classList.remove("hidden");
        showToast(note, 12000);
      }
      renderSelfUpdate();
      renderRunState(state.runState);
    } catch (err) {
      state.selfUpdating = false;
      state.selfUpdateApplying = false;
      $("forceProgressWrap").classList.add("hidden");
      const msg = formatFriendlyError(err?.message || "Cập nhật Launcher thất bại.");
      if (/đã huỷ tải/i.test(msg)) {
        showToast("Đã hủy tải bản cập nhật.");
      } else {
        state.selfUpdateFailed = true;
        if (state.launcherUpdate?.forceUpdate) {
          $("forceUpdateMsg").textContent = msg;
          $("forceUpdateMsg").classList.remove("hidden");
        } else {
          showError(msg, { showDownloadBtn: true });
        }
      }
      renderSelfUpdate();
      renderRunState(state.runState);
    }
  }

  function openAccountModal() {
    $("offlineErr").classList.add("hidden");
    $("msErr").classList.add("hidden");
    $("msStepStart").classList.remove("hidden");
    $("msStepCode").classList.add("hidden");
    $("accountModal").showModal();
    document.querySelector('[data-auth-tab="offline"]').click();
    $("inpOfflineName").focus();
  }

  function closeAccountModal() {
    $("accountModal").close();
  }

  $("imgUpdateBanner").addEventListener("error", () => {
    $("changelogBannerWrap").classList.add("hidden");
  });

  $("btnChangelog").addEventListener("click", () => {
    renderChangelog();
    $("changelogModal").showModal();
  });

  $("accountModal").addEventListener("close", () => void api.cancelMicrosoftLogin());
  $("preferences").addEventListener("close", () => {
    renderSettings();
    $("preferences").querySelector("details").open = false;
    $("preferences").scrollTop = 0;
    $("lblMaintStatus").textContent = "";
  });
  $("dismissError").onclick = hideError;
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });
  document.querySelectorAll("dialog").forEach((dialog) => {
    dialog.querySelector(".close").onclick = () => dialog.close();
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      const { left, right, top, bottom } = dialog.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dialog.close();
    });
  });

  document.querySelectorAll(".modal-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      if (tab.disabled) return;
      const target = tab.dataset.authTab;
      document.querySelectorAll(".modal-tab").forEach((t) => t.classList.toggle("active", t === tab));
      $("authTabOffline").classList.toggle("active", target === "offline");
      $("authTabMicrosoft").classList.toggle("active", target === "microsoft");
    });
  });

  $("accountCurrent").addEventListener("click", openAccountModal);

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
      $("offlineErr").textContent = formatFriendlyError(err?.message || "Tên nhân vật không hợp lệ.");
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
      $("msErr").textContent = formatFriendlyError(err?.message || "Không thể tạo mã đăng nhập Microsoft.");
      $("msErr").classList.remove("hidden");
    }
  });

  $("btnCopyMsCode").addEventListener("click", () => {
    if (state.msUserCode) void navigator.clipboard?.writeText(state.msUserCode);
    $("btnCopyMsCode").textContent = "Đã chép";
    setTimeout(() => ($("btnCopyMsCode").textContent = "Sao chép mã"), 1500);
  });

  $("btnOpenMsLink").addEventListener("click", () => void api.openExternal(state.msVerificationUri));
  $("btnCancelMsLogin").addEventListener("click", () => {
    void api.cancelMicrosoftLogin();
    $("msStepCode").classList.add("hidden");
    $("msStepStart").classList.remove("hidden");
  });

  async function launchGame() {
    hideError();
    if (!state.settings?.accounts?.length) {
      openAccountModal();
      return;
    }
    try {
      $("btnPlay").disabled = true;
      await api.play();
    } catch (err) {
      showError(err?.message || "Khởi chạy thất bại.");
      renderRunState("idle");
    }
  }

  $("btnPlay").addEventListener("click", async () => {
    const mode = $("btnPlay").dataset.mode;
    if (mode === "self-update") {
      await triggerSelfUpdate();
      return;
    }
    if (mode === "update") {
      hideError();
      try {
        $("btnPlay").disabled = true;
        const res = await api.updatePack();
        state.diff = res.diff;
        state.manifest = res.manifest || state.manifest;
        state.launcherUpdate = res.launcherUpdate || state.launcherUpdate;
        renderManifest();
        renderRunState("idle");
        showToast("Đã cập nhật xong — bấm Chơi ngay!");
      } catch (err) {
        showError(err?.message || "Cập nhật gói game thất bại.");
        renderRunState("idle");
      }
      return;
    }
    await launchGame();
  });

  $("btnPlayDirect").addEventListener("click", () => void launchGame());
  $("btnCancel").addEventListener("click", () => {
    if (state.selfUpdating) void api.cancelSelfUpdate();
    else void api.cancel();
  });
  $("btnStopGame").addEventListener("click", () => void api.stopGame());

  const openDir = () => void api.openGameDir();
  $("btnOpenGameDirSettings").addEventListener("click", openDir);
  $("btnOpenDirLogs").addEventListener("click", openDir);

  const openCrash = async () => {
    try {
      await api.openCrashReport();
    } catch (err) {
      showError(err?.message || "Không tìm thấy báo cáo lỗi.");
    }
  };
  $("btnOpenCrashReport").addEventListener("click", () => void openCrash());
  $("btnOpenCrashLogs").addEventListener("click", () => void openCrash());
  $("btnErrorCrash").addEventListener("click", () => void openCrash());

  $("btnCheckUpdates").addEventListener("click", async () => {
    $("btnCheckUpdates").disabled = true;
    $("lblMaintStatus").textContent = "Đang kiểm tra…";
    const res = await runCheckUpdates({ refreshManifest: true, fullHash: false, silent: true });
    $("btnCheckUpdates").disabled = false;
    if (!res) {
      $("lblMaintStatus").textContent = "Không kiểm tra được lúc này.";
    } else if (res.offline) {
      $("lblMaintStatus").textContent = "Đang ngoại tuyến — dùng dữ liệu đã lưu.";
    } else if (res.launcherUpdate?.updateAvailable && res.launcherUpdate?.latestVersion) {
      $("lblMaintStatus").textContent = `Có Launcher v${res.launcherUpdate.latestVersion} — bấm Cập nhật ở màn hình chính.`;
    } else if (res.diff?.upToDate) {
      $("lblMaintStatus").textContent = `Đã là bản mới nhất (Pack ${res.manifest?.packVersion || "0.6.0"}).`;
    } else {
      $("lblMaintStatus").textContent = `Có cập nhật: ${res.diff.toDownloadCount} tệp (${formatBytes(res.diff.totalDownloadBytes)}).`;
    }
  });

  $("btnRepairPack").addEventListener("click", async () => {
    $("preferences").close();
    hideError();
    try {
      const res = await api.repair();
      state.diff = res.diff;
      state.manifest = res.manifest || state.manifest;
      renderManifest();
      renderRunState("idle");
      showToast(`Đã kiểm tra & sửa xong (tải lại ${res.modRes?.downloadedFiles || 0} tệp).`);
    } catch (err) {
      showError(err?.message || "Sửa lỗi tệp thất bại.");
      renderRunState("idle");
    }
  });

  $("btnResetLite").addEventListener("click", async () => {
    try {
      const res = await api.resetPreset("lite");
      state.settings = res.settings;
      renderSettings();
      $("lblMaintStatus").textContent = "Đã khôi phục cài đặt Siêu nhẹ (Lite) mặc định.";
      void runCheckUpdates({ refreshManifest: false, silent: true });
    } catch (err) {
      $("lblMaintStatus").textContent = formatFriendlyError(err?.message);
    }
  });

  $("btnCopyIp").addEventListener("click", () => {
    const ip = $("lblServerIp").textContent.trim();
    void navigator.clipboard?.writeText(ip);
    $("btnCopyIp").textContent = "Đã chép";
    setTimeout(() => ($("btnCopyIp").textContent = "Sao chép IP"), 1500);
  });

  $("btnCopyLogs").addEventListener("click", () => {
    void navigator.clipboard?.writeText(state.logs.join("\n"));
    $("btnCopyLogs").textContent = "✓ Đã chép";
    setTimeout(() => ($("btnCopyLogs").textContent = "Sao chép nhật ký"), 1500);
  });

  const slider = $("rngRam");
  let ramRevision = 0;
  slider.addEventListener("input", () => {
    ramRevision++;
    showRam(slider.value, false);
  });
  slider.addEventListener("change", async () => {
    const rev = ++ramRevision;
    $("lblRamHint").textContent = "Đang lưu RAM…";
    try {
      const { settings } = await api.updateSettings({ ramGb: Number(slider.value) });
      if (rev !== ramRevision) return;
      state.settings.ramGb = settings.ramGb;
      slider.value = String(settings.ramGb);
      showRam(settings.ramGb, true);
    } catch {
      if (rev !== ramRevision) return;
      slider.value = String(state.settings.ramGb);
      showRam(state.settings.ramGb, true);
      $("lblRamHint").textContent = "Chưa lưu được RAM. Hãy kiểm tra quyền ghi thư mục launcher.";
    }
  });

  document.querySelectorAll(".preset-card").forEach((card) => {
    card.addEventListener("click", () => {
      document.querySelectorAll(".preset-card").forEach((c) => c.classList.toggle("active", c === card));
    });
  });

  $("btnSaveSettings").addEventListener("click", async () => {
    const prevPreset = state.settings?.preset;
    const prevPortal = state.settings?.portalUrl;
    const activePreset = document.querySelector(".preset-card.active")?.dataset?.preset || "smooth";
    let res;
    try {
      res = await api.updateSettings({
        ramGb: Number($("rngRam").value),
        preset: activePreset,
        quickPlay: $("chkQuickPlay").checked,
        closeOnLaunch: $("chkCloseOnLaunch").checked,
        customJavaPath: $("inpCustomJava").value.trim(),
        portalUrl: $("inpPortalUrl").value.trim(),
      });
      if (activePreset !== prevPreset) {
        await api.resetPreset(activePreset);
      }
    } catch (err) {
      $("preferences").close();
      showError(err.message);
      return;
    }
    state.settings = res.settings;
    renderSettings();
    if (res.manifest) {
      state.manifest = res.manifest;
      renderManifest();
    }
    $("lblSavedOk").classList.remove("hidden");
    setTimeout(() => $("lblSavedOk").classList.add("hidden"), 2000);
    void runCheckUpdates({ refreshManifest: res.settings.portalUrl !== prevPortal, silent: true });
  });

  document.querySelectorAll("[data-link]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.link;
      const fallbackBase = state.settings?.portalUrl || "https://bowcobble.io.vn";
      const defaults = {
        siteUrl: fallbackBase,
        topupUrl: `${fallbackBase}/topup`,
        guideUrl: `${fallbackBase}/guide`,
        discordInviteUrl: `${fallbackBase}/link#discord`,
      };
      const url = state.manifest?.links?.[key] || defaults[key];
      if (url) void api.openExternal(url);
    });
  });

  $("btnForceUpdate").addEventListener("click", () => void triggerSelfUpdate());
  $("btnForceCancel").addEventListener("click", () => void api.cancelSelfUpdate());
  $("btnForceOpenWeb").addEventListener("click", openDownloadPage);
  $("btnErrorOpenWeb").addEventListener("click", openDownloadPage);

  api.onEvent((ev) => {
    if (!ev) return;
    if (ev.type === "self-update-progress") {
      if (!state.selfUpdating || state.selfUpdateApplying) return;
      const pct = Math.round(Math.max(0, Math.min(100, Number(ev.percent || 0))));
      const speed = ev.speedBps > 0 ? ` · ${(ev.speedBps / 1048576).toFixed(1)} MB/s` : "";
      const eta = formatEta(ev.etaSeconds);
      const bytes = ev.totalBytes > 0 ? `${formatBytes(ev.downloadedBytes)} / ${formatBytes(ev.totalBytes)}` : formatBytes(ev.downloadedBytes);
      const detail = [bytes + speed, eta ? `còn ${eta}` : ""].filter(Boolean).join(" · ");
      $("progressFill").value = pct;
      $("lblProgressPct").textContent = `${pct}%`;
      $("lblProgressDetail").textContent = detail;
      $("forceBar").value = pct;
      $("lblForcePct").textContent = `${pct}%`;
      $("lblForceDetail").textContent = detail;
      return;
    }
    if (ev.state && ev.type !== "log") renderRunState(ev.state);
    if (ev.type === "progress") {
      $("lblProgressText").textContent = ev.message || "Đang chuẩn bị…";
      const pct = Math.round(Math.max(0, Math.min(100, Number(ev.percent || 0))));
      $("lblProgressPct").textContent = `${pct}%`;
      $("progressFill").value = pct;

      const parts = [];
      if (ev.totalBytes > 0 && ev.stage === "mods") {
        parts.push(`${formatBytes(ev.downloadedBytes)} / ${formatBytes(ev.totalBytes)}`);
      }
      if (ev.speedBps > 0 && !ev.checking) {
        parts.push(`${(ev.speedBps / 1048576).toFixed(1)} MB/s`);
      }
      const eta = formatEta(ev.etaSeconds);
      if (eta && !ev.checking) parts.push(`còn ${eta}`);
      if (ev.currentFile) {
        const retryTag = ev.retry > 1 ? ` (lần ${ev.retry})` : "";
        parts.push(`${ev.currentFile}${retryTag}`);
      } else if (ev.detail) {
        parts.push(ev.detail);
      }
      const detailStr = parts.join(" · ");
      $("lblProgressDetail").textContent = detailStr;
      $("lblProgressDetail").title = detailStr;
    } else if (ev.type === "updated") {
      if (ev.diff) state.diff = ev.diff;
      if (ev.manifest) state.manifest = ev.manifest;
      if (ev.launcherUpdate) state.launcherUpdate = ev.launcherUpdate;
      renderManifest();
      renderRunState("idle");
    } else if (ev.type === "running") {
      hideError();
      state.diff = { upToDate: true, totalDownloadBytes: 0, toDownloadCount: 0, toDeleteCount: 0 };
      renderPrimaryCta();
    } else if (ev.type === "closed" && ev.code) {
      showError(`Game đã đóng bất thường (mã ${ev.code}).`, { showCrashBtn: true });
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
      $("msErr").textContent = formatFriendlyError(res.error);
      $("msErr").classList.remove("hidden");
      $("msStepCode").classList.add("hidden");
      $("msStepStart").classList.remove("hidden");
    }
  });

  async function init() {
    const boot = await api.bootstrap();
    state.launcherVersion = boot.launcherVersion;
    state.settings = boot.settings;
    state.status = boot.status;
    state.manifest = boot.manifest;
    state.launcherUpdate = boot.launcherUpdate || null;
    state.offline = Boolean(boot.offline);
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

    // Kiểm tra diff gói game ngay khi mở (tái sử dụng manifest vừa bootstrap)
    if (state.manifest) {
      void runCheckUpdates({ refreshManifest: false, silent: true });
    }

    void refreshServerPing();
    setInterval(() => void refreshServerPing(), 30_000);
    setInterval(() => {
      if (state.runState === "idle" && !state.selfUpdating) {
        void runCheckUpdates({ refreshManifest: true, silent: true });
      }
    }, AUTO_CHECK_INTERVAL_MS);
  }

  init().catch((err) => showError(err.message));
})();
