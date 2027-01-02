(() => {
  const POLL_INTERVAL_MS = 2000;
  const MAX_SPARK_POINTS = 30; // 30 samples * 2s = 60 seconds
  const PING_PREFS_KEY = "ts_dash_ping_prefs";
  const MIN_PING_INTERVAL_SEC = 10;

  let hasLocalPingPrefs = false;
  function loadPingPrefs() {
    try {
      const text = localStorage.getItem(PING_PREFS_KEY);
      if (!text) return { mode: "auto", value: 60, unit: "s" };
      const raw = JSON.parse(text);
      if (raw && typeof raw === "object") hasLocalPingPrefs = true;
      const mode = raw.mode === "manual" ? "manual" : "auto";
      const unit = raw.unit === "m" || raw.unit === "h" ? raw.unit : "s";
      const value = Math.max(1, Math.min(999, Math.floor(Number(raw.value) || 60)));
      return { mode, value, unit };
    } catch {
      return { mode: "auto", value: 60, unit: "s" };
    }
  }

  function pingPrefsIntervalMs(prefs) {
    const mult = prefs.unit === "h" ? 3600 : prefs.unit === "m" ? 60 : 1;
    return Math.max(MIN_PING_INTERVAL_SEC, prefs.value * mult) * 1000;
  }

  function formatPingSummary(prefs) {
    if (prefs.mode === "manual") return "仅手动测速";
    const unitLabel = prefs.unit === "h" ? "小时" : prefs.unit === "m" ? "分钟" : "秒";
    const sec = pingPrefsIntervalMs(prefs) / 1000;
    const rawSec = prefs.value * (prefs.unit === "h" ? 3600 : prefs.unit === "m" ? 60 : 1);
    if (sec === MIN_PING_INTERVAL_SEC && rawSec < MIN_PING_INTERVAL_SEC) {
      return "每 10 秒自动 (下限)";
    }
    return `每 ${prefs.value} ${unitLabel}自动`;
  }

  const state = {
    view: "overview",
    data: null,
    caps: { liveTraffic: true, ping: true, taildrop: true, stun: true },
    rxHistory: [],
    txHistory: [],
    search: "",
    expandedId: null,
    privacy: false,
    pinging: false,
    singleProbing: 0,
    toastTimer: 0,
    pollTimer: 0,
    pollIntervalMs: POLL_INTERVAL_MS,
    pingTimer: 0,
    copiedKey: "",
    copiedTimer: 0,
    lastOverviewHTML: "",
    lastDevicesHTML: "",
    lastPopoverTrigger: null,
    pingPrefs: loadPingPrefs(),
    hasLocalPingPrefs,
    restoredLocalPrefs: false,
    stunNodes: [],
    stunProbing: false,
    logCategory: "all",
    logQuery: "",
    logs: [],
    selectedFile: null,
    selectedTargetId: "",
    targets: [],
    inbox: [],
    saveEnabled: false,
    maxUploadBytes: 2 * 1024 * 1024 * 1024,
    sending: false,
  };

  const dom = {
    shell: document.getElementById("app"),
    navBtns: Array.from(document.querySelectorAll("[data-view]")),
    views: {
      overview: document.getElementById("view-overview"),
      devices: document.getElementById("view-devices"),
      topology: document.getElementById("view-topology"),
      files: document.getElementById("view-files"),
      logs: document.getElementById("view-logs"),
      settings: document.getElementById("view-settings"),
    },
    btnMenu: document.getElementById("btn-menu"),
    topbarMenu: document.getElementById("topbar-menu"),
    btnPrivacy: document.getElementById("btn-privacy"),
    privacyItemIcon: document.getElementById("privacy-item-icon"),
    privacyStatePill: document.getElementById("privacy-state-pill"),
    liveDot: document.getElementById("live-dot"),
    liveText: document.getElementById("live-text"),
    healthBanner: document.getElementById("health-banner"),
    healthBannerText: document.getElementById("health-banner-text"),
    heroStatusDot: document.getElementById("hero-status-dot"),
    heroHost: document.getElementById("hero-host"),
    heroOnlineBtn: document.getElementById("hero-online-btn"),
    heroOnlineCount: document.getElementById("hero-online-count"),
    heroIpCopy: document.getElementById("hero-ip-copy"),
    heroIp: document.getElementById("hero-ip"),
    heroDns: document.getElementById("hero-dns"),
    heroDnsText: document.getElementById("hero-dns-text"),
    heroFeatures: document.getElementById("hero-features"),
    heroStatsStrip: document.getElementById("hero-stats-strip"),
    statDirect: document.getElementById("stat-direct"),
    statRelay: document.getElementById("stat-relay"),
    statOffline: document.getElementById("stat-offline"),
    rateDownVal: document.getElementById("rate-down-val"),
    rateDownUnit: document.getElementById("rate-down-unit"),
    rateUpVal: document.getElementById("rate-up-val"),
    rateUpUnit: document.getElementById("rate-up-unit"),
    telemetryModeNote: document.getElementById("telemetry-mode-note"),
    sparklineCloudNote: document.getElementById("sparkline-cloud-note"),
    rxLine: document.getElementById("rx-line"),
    rxArea: document.getElementById("rx-area"),
    txLine: document.getElementById("tx-line"),
    txArea: document.getElementById("tx-area"),
    overviewStunItems: document.getElementById("overview-stun-items"),
    overviewCards: document.getElementById("overview-cards"),
    btnSeeAllDevices: document.getElementById("btn-see-all-devices"),
    deviceSearch: document.getElementById("device-search"),
    deviceList: document.getElementById("device-list"),
    btnPingAll: document.getElementById("btn-ping-all"),
    pingAllLabel: document.getElementById("ping-all-label"),
    topoCanvas: document.getElementById("topology-canvas"),
    topoTooltip: document.getElementById("topology-tooltip"),
    btnTopoPing: document.getElementById("btn-topo-ping"),
    btnTopoZoomIn: document.getElementById("btn-topo-zoom-in"),
    btnTopoZoomOut: document.getElementById("btn-topo-zoom-out"),
    btnTopoReset: document.getElementById("btn-topo-reset"),
    errorBanner: document.getElementById("error-banner"),
    errorBannerText: document.getElementById("error-banner-text"),
    popover: document.getElementById("node-popover"),
    popoverOs: document.getElementById("popover-os"),
    popoverTitle: document.getElementById("popover-title"),
    popoverSub: document.getElementById("popover-sub"),
    popoverBody: document.getElementById("popover-body"),
    popoverClose: document.getElementById("popover-close"),
    toast: document.getElementById("toast"),
    filesNavDot: document.getElementById("files-nav-dot"),
    filesCloudBanner: document.getElementById("files-cloud-banner"),
    filesSendCard: document.getElementById("files-send-card"),
    filesInboxCard: document.getElementById("files-inbox-card"),
    filesLimitChip: document.getElementById("files-limit-chip"),
    fileInput: document.getElementById("file-input"),
    dropZone: document.getElementById("drop-zone"),
    dropEmpty: document.getElementById("drop-empty"),
    dropSelected: document.getElementById("drop-selected"),
    selectedFileName: document.getElementById("selected-file-name"),
    selectedFileSize: document.getElementById("selected-file-size"),
    btnClearFile: document.getElementById("btn-clear-file"),
    fileTargets: document.getElementById("file-targets"),
    btnSendFile: document.getElementById("btn-send-file"),
    btnSendLabel: document.getElementById("btn-send-label"),
    sendProgressWrap: document.getElementById("send-progress-wrap"),
    sendProgressText: document.getElementById("send-progress-text"),
    sendProgressPct: document.getElementById("send-progress-pct"),
    sendProgressBar: document.getElementById("send-progress-bar"),
    sendStatusMsg: document.getElementById("send-status-msg"),
    inboxCount: document.getElementById("inbox-count"),
    inboxList: document.getElementById("inbox-list"),
    btnRefreshInbox: document.getElementById("btn-refresh-inbox"),
    logsSearch: document.getElementById("logs-search"),
    logsFilterBtns: Array.from(document.querySelectorAll("[data-log-cat]")),
    logsList: document.getElementById("logs-list"),
    btnRefreshLogs: document.getElementById("btn-refresh-logs"),
    pingStrategySummary: document.getElementById("ping-strategy-summary"),
    settingsPingSub: document.getElementById("settings-ping-sub"),
    pingModeBtns: Array.from(document.querySelectorAll("[data-ping-mode]")),
    pingIntervalSection: document.getElementById("ping-interval-section"),
    pingIntervalValue: document.getElementById("ping-interval-value"),
    pingIntervalUnit: document.getElementById("ping-interval-unit"),
    presetChips: Array.from(document.querySelectorAll("[data-preset]")),
    btnSettingsPingNow: document.getElementById("btn-settings-ping-now"),
    stunProbeBtns: Array.from(document.querySelectorAll(".js-stun-probe")),
    devicesStunCount: document.getElementById("devices-stun-count"),
    devicesStunList: document.getElementById("devices-stun-list"),
    settingsStunCount: document.getElementById("settings-stun-count"),
    settingsStunList: document.getElementById("settings-stun-list"),
  };

  window.TSIcons.hydrateIcons(document);

  const topo = new window.TopologyRenderer(dom.topoCanvas, dom.topoTooltip, (node, isSelf, isStun) => {
    if (isStun) openSTUNPopover(node);
    else openPopover(node, isSelf);
  });

  function esc(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function formatRate(bps) {
    const val = Math.max(0, Number(bps) || 0);
    if (val >= 1024 ** 3) return { value: (val / 1024 ** 3).toFixed(1), unit: "GB/s" };
    if (val >= 1024 ** 2) return { value: (val / 1024 ** 2).toFixed(1), unit: "MB/s" };
    if (val >= 1024) return { value: (val / 1024).toFixed(1), unit: "KB/s" };
    return { value: String(Math.round(val)), unit: "B/s" };
  }

  function formatBytes(bytes) {
    const val = Math.max(0, Number(bytes) || 0);
    if (val >= 1024 ** 4) return `${(val / 1024 ** 4).toFixed(2)} TB`;
    if (val >= 1024 ** 3) return `${(val / 1024 ** 3).toFixed(2)} GB`;
    if (val >= 1024 ** 2) return `${(val / 1024 ** 2).toFixed(1)} MB`;
    if (val >= 1024) return `${(val / 1024).toFixed(1)} KB`;
    return `${val} B`;
  }

  function formatRelativeTime(iso) {
    if (!iso) return "--";
    const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    if (diffSec < 60) return "刚刚";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    return `${Math.floor(diffSec / 86400)} 天前`;
  }

  function formatClock(iso) {
    if (!iso) return "-- --:--:--";
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function connMeta(connType, via) {
    switch (connType) {
      case "direct": return { cls: "conn-direct", text: via || "直连" };
      case "online": return { cls: "conn-online", text: via || "在线" };
      case "relay": return { cls: "conn-relay", text: via || "DERP" };
      case "peer-relay": return { cls: "conn-peer-relay", text: via || "对等中继" };
      default: return { cls: "conn-offline", text: "离线" };
    }
  }

  function latencyClassAndBars(ms) {
    if (typeof ms !== "number") return { cls: "", bars: 0, text: "--" };
    const rounded = Math.round(ms * 10) / 10;
    const text = rounded < 10 ? `${rounded.toFixed(1)} ms` : `${Math.round(rounded)} ms`;
    if (ms <= 35) return { cls: "lat-good", bars: 3, text };
    if (ms <= 100) return { cls: "lat-mid", bars: 2, text };
    return { cls: "lat-slow", bars: 1, text };
  }

  function peerLatencyShort(peer) {
    if (!peer.online) return "";
    if (!state.caps.ping) return "在线";
    if (typeof peer.latencyMs === "number") return `${Math.round(peer.latencyMs * 10) / 10} ms`;
    if (peer.pingStatus === "pinging") return "测速中";
    if (peer.pingStatus === "timeout") return "超时";
    return "--";
  }

  function signalHTML(peer) {
    if (!state.caps.ping) return `<div class="latency-pill"><span class="lat-idle">在线</span></div>`;
    if (peer.pingStatus === "pinging") return `<div class="latency-pill"><span class="lat-idle">测速中</span></div>`;
    if (peer.pingStatus === "timeout") return `<div class="latency-pill"><span class="lat-timeout">超时</span></div>`;
    if (typeof peer.latencyMs !== "number") return `<div class="latency-pill"><span class="lat-idle">--</span></div>`;
    const info = latencyClassAndBars(peer.latencyMs);
    return `
      <div class="latency-pill ${info.cls}">
        <span class="signal-bars" aria-hidden="true">
          <span class="signal-bar ${info.bars >= 1 ? "is-on" : ""}"></span>
          <span class="signal-bar ${info.bars >= 2 ? "is-on" : ""}"></span>
          <span class="signal-bar ${info.bars >= 3 ? "is-on" : ""}"></span>
        </span>
        <span class="lat-text tabular">${esc(info.text)}</span>
      </div>`;
  }

  function showToast(msg) {
    clearTimeout(state.toastTimer);
    dom.toast.textContent = msg;
    dom.toast.dataset.open = "true";
    dom.toast.setAttribute("aria-hidden", "false");
    state.toastTimer = setTimeout(() => {
      dom.toast.dataset.open = "false";
      dom.toast.setAttribute("aria-hidden", "true");
    }, 1800);
  }

  function flashCopyButton(btn, key) {
    if (key) {
      state.copiedKey = key;
      clearTimeout(state.copiedTimer);
      state.copiedTimer = setTimeout(() => {
        if (state.copiedKey === key) {
          state.copiedKey = "";
          if (state.data) renderDevices(state.data);
        }
      }, 1200);
    }
    if (!btn) return;
    const prevHTML = btn.dataset.origHtml || btn.innerHTML;
    btn.dataset.origHtml = prevHTML;
    btn.classList.add("is-copied");
    const iconSpan = btn.querySelector(".copy-chip-icon");
    if (iconSpan) iconSpan.innerHTML = window.TSIcons.ui.check;
    else btn.innerHTML = window.TSIcons.ui.check;
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      btn.classList.remove("is-copied");
      btn.innerHTML = prevHTML;
    }, 1200);
  }

  async function copyText(text, label = "IP", btn = null) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    flashCopyButton(btn, `${label}:${text}`);
    showToast(`已复制${label}：${text}`);
  }

  function copyChipHTML(value, copyLabel, shortText, ariaTitle) {
    const isCopied = state.copiedKey === `${copyLabel}:${value}`;
    const icon = isCopied ? window.TSIcons.ui.check : window.TSIcons.ui.copy;
    return `<button type="button" class="copy-chip ${isCopied ? "is-copied" : ""}" data-copy="${esc(value)}" data-copy-label="${esc(copyLabel)}" aria-label="${esc(ariaTitle)}" title="${esc(ariaTitle)}"><span class="copy-chip-icon">${icon}</span><span>${esc(shortText)}</span></button>`;
  }

  function setMenuOpen(open) {
    if (!dom.topbarMenu || !dom.btnMenu) return;
    dom.topbarMenu.dataset.open = open ? "true" : "false";
    dom.topbarMenu.setAttribute("aria-hidden", String(!open));
    dom.btnMenu.setAttribute("aria-expanded", String(open));
    dom.btnMenu.classList.toggle("is-active", open);
  }

  function setView(next) {
    if (!dom.views[next]) return;
    state.view = next;
    setMenuOpen(false);
    dom.navBtns.forEach((btn) => {
      const active = btn.dataset.view === next;
      btn.classList.toggle("is-active", active);
      if (btn.closest("#nav-dock")) {
        if (active) btn.setAttribute("aria-current", "page");
        else btn.removeAttribute("aria-current");
      }
    });
    Object.entries(dom.views).forEach(([key, el]) => el.classList.toggle("is-active", key === next));
    topo.setVisible(next === "topology");
    if (next === "files" && state.caps.taildrop) {
      fetchFileTargets();
      fetchFileInbox();
    }
    if ((next === "devices" || next === "settings") && state.caps.stun) {
      fetchSTUN();
    }
    if (next === "logs") {
      fetchLogs();
    }
    if (history.replaceState) {
      const hash = next === "overview" ? "" : `#${next}`;
      history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
    }
  }

  function buildSparkPath(values, maxVal, w, h, padTop = 10, padBot = 6) {
    if (!values.length) return { line: "", area: "" };
    const usableH = h - padTop - padBot;
    const pts = values.map((v, i) => {
      const x = values.length === 1 ? w : (i / (MAX_SPARK_POINTS - 1)) * w;
      const offset = MAX_SPARK_POINTS - values.length;
      const px = values.length === 1 ? w : ((i + offset) / (MAX_SPARK_POINTS - 1)) * w;
      const y = padTop + usableH * (1 - Math.min(1, v / maxVal));
      return [px, y];
    });
    const line = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
    const first = pts[0];
    const last = pts[pts.length - 1];
    const area = `${line} L${last[0].toFixed(1)},${h} L${first[0].toFixed(1)},${h} Z`;
    return { line, area };
  }

  function renderSparkline() {
    if (!state.caps.liveTraffic) {
      dom.sparklineCloudNote.hidden = false;
      dom.telemetryModeNote.textContent = "Cloud 只读";
      return;
    }
    dom.sparklineCloudNote.hidden = true;
    dom.telemetryModeNote.textContent = "2s 采样";
    const maxVal = Math.max(1024, ...state.rxHistory, ...state.txHistory) * 1.15;
    const rx = buildSparkPath(state.rxHistory, maxVal, 420, 118);
    const tx = buildSparkPath(state.txHistory, maxVal, 420, 118);
    dom.rxLine.setAttribute("d", rx.line);
    dom.rxArea.setAttribute("d", rx.area);
    dom.txLine.setAttribute("d", tx.line);
    dom.txArea.setAttribute("d", tx.area);
  }

  function openPopover(node, isSelf) {
    if (!node) return;
    state.lastPopoverTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const osKind = window.TSIcons.osKind(node.os, isSelf);
    dom.popoverOs.className = `os-badge os-${osKind}`;
    dom.popoverOs.innerHTML = window.TSIcons.osSVG(osKind);
    dom.popoverTitle.textContent = node.hostName || "--";
    dom.popoverSub.textContent = node.ip || "--";

    const quickBtns = [];
    if (node.ip) {
      quickBtns.push(`<button type="button" class="popover-copy-btn" data-pop-copy="${esc(node.ip)}" data-pop-label="IP"><span class="copy-chip-icon">${window.TSIcons.ui.copy}</span><span>复制 IP</span></button>`);
    }
    if (node.dnsName) {
      quickBtns.push(`<button type="button" class="popover-copy-btn" data-pop-copy="${esc(node.dnsName)}" data-pop-label="MagicDNS"><span class="copy-chip-icon">${window.TSIcons.ui.copy}</span><span>复制 MagicDNS</span></button>`);
    }

    const items = [];
    if (isSelf) {
      items.push({ label: "节点类型", val: "本机" });
      items.push({ label: "系统 / 版本", val: `${node.os || "-"} / ${node.version || "-"}` });
      if (node.osHostName) items.push({ label: "OS 主机名", val: node.osHostName });
      items.push({ label: "状态", val: node.backendState || "Running" });
      items.push({ label: "默认 DERP", val: node.relay || "-" });
      if (node.dnsName) items.push({ label: "MagicDNS", val: node.dnsName, full: true });
      if (node.allowedIPs?.length) items.push({ label: "AllowedIPs", val: node.allowedIPs.join(", "), full: true });
    } else {
      const meta = connMeta(node.connectionType, node.via);
      items.push({ label: "连接方式", val: meta.text });
      items.push({ label: "延迟", val: node.online ? (typeof node.latencyMs === "number" ? `${node.latencyMs.toFixed(1)} ms` : peerLatencyShort(node)) : "离线" });
      items.push({ label: "系统", val: node.os || "-" });
      items.push({ label: "DERP 区域", val: node.relay || "-" });
      if (node.osHostName) items.push({ label: "OS 主机名", val: node.osHostName });
      if (node.curAddr) items.push({ label: "直连端点", val: node.curAddr, full: true });
      if (node.peerRelay) items.push({ label: "对等中继", val: node.peerRelay, full: true });
      if (state.caps.liveTraffic) {
        items.push({ label: "累计接收 (Rx)", val: formatBytes(node.rxBytes) });
        items.push({ label: "累计发送 (Tx)", val: formatBytes(node.txBytes) });
      }
      if (node.dnsName) items.push({ label: "MagicDNS", val: node.dnsName, full: true });
      if (node.allowedIPs?.length) items.push({ label: "AllowedIPs", val: node.allowedIPs.join(", "), full: true });
      if (!node.online && node.lastSeen) items.push({ label: "最近在线", val: formatRelativeTime(node.lastSeen), full: true });
    }

    const quickRow = quickBtns.length ? `<div class="popover-quick-copy popover-full">${quickBtns.join("")}</div>` : "";
    dom.popoverBody.innerHTML = quickRow + items.map((it) => `
      <div class="detail-item ${it.full ? "popover-full" : ""}">
        <span class="detail-label">${esc(it.label)}</span>
        <span class="detail-val">${esc(it.val)}</span>
      </div>`).join("");

    dom.popoverBody.querySelectorAll("[data-pop-copy]").forEach((btn) => {
      btn.addEventListener("click", () => copyText(btn.getAttribute("data-pop-copy"), btn.getAttribute("data-pop-label") || "内容", btn));
    });
    dom.popover.dataset.open = "true";
    dom.popover.setAttribute("aria-hidden", "false");
    dom.popoverClose.focus();
  }

  function stunRegionCounts(nodes) {
    const counts = new Map();
    for (const n of nodes || []) {
      counts.set(n.regionId, (counts.get(n.regionId) || 0) + 1);
    }
    return counts;
  }

  function stunDisplayTitle(node, nodes) {
    const counts = stunRegionCounts(nodes);
    if ((counts.get(node.regionId) || 0) > 1 && node.nodeName) {
      return node.nodeName;
    }
    return node.regionName || node.regionCode || `Region ${node.regionId}`;
  }

  function stunShortLabel(node, nodes) {
    const counts = stunRegionCounts(nodes);
    if ((counts.get(node.regionId) || 0) > 1 && node.nodeName) {
      return node.nodeName;
    }
    return node.regionCode || node.regionName || `#${node.regionId}`;
  }

  function openSTUNPopover(node) {
    state.lastPopoverTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dom.popoverOs.className = "inbox-file-icon stun-icon";
    dom.popoverOs.innerHTML = window.TSIcons.ui.server;
    dom.popoverTitle.textContent = stunDisplayTitle(node, state.stunNodes);
    dom.popoverTitle.classList.add("privacy-target");
    dom.popoverSub.textContent = `${node.hostName}:${node.port}`;
    dom.popoverSub.classList.add("privacy-target");

    const statusText = node.status === "ok" && typeof node.latencyMs === "number"
      ? `${node.latencyMs.toFixed(1)} ms`
      : node.status === "probing"
      ? "测速中"
      : node.status === "timeout"
      ? "超时"
      : "未探测";

    const items = [
      { label: "区域代码", val: `${node.regionCode || "-"} (#${node.regionId})` },
      { label: "类型", val: node.stunOnly ? "STUNOnly" : "DERP+STUN" },
      { label: "状态 / 延迟", val: statusText },
      { label: "探测方式", val: node.probeVia || "-" },
      { label: "节点地址", val: `${node.hostName}:${node.port}`, full: true },
    ];
    if (node.checkedAt) {
      items.push({ label: "最近检测", val: formatClock(node.checkedAt), full: true });
    }

    dom.popoverBody.innerHTML = items.map((it) => `
      <div class="detail-item ${it.full ? "popover-full" : ""}">
        <span class="detail-label">${esc(it.label)}</span>
        <span class="detail-val">${esc(it.val)}</span>
      </div>`).join("");

    dom.popover.dataset.open = "true";
    dom.popover.setAttribute("aria-hidden", "false");
    dom.popoverClose.focus();
  }

  function closePopover() {
    dom.popover.dataset.open = "false";
    dom.popover.setAttribute("aria-hidden", "true");
    if (state.lastPopoverTrigger && document.contains(state.lastPopoverTrigger)) {
      state.lastPopoverTrigger.focus();
    }
    state.lastPopoverTrigger = null;
  }

  function applyCapabilities(caps) {
    state.caps = caps || { liveTraffic: true, ping: true, taildrop: true, stun: true };
    dom.btnPingAll.disabled = !state.caps.ping || state.pinging;
    dom.btnTopoPing.disabled = !state.caps.ping || state.pinging;
    dom.btnSettingsPingNow.disabled = !state.caps.ping || state.pinging;
    dom.pingModeBtns.forEach((b) => { b.disabled = !state.caps.ping; });
    dom.pingIntervalValue.disabled = !state.caps.ping;
    dom.pingIntervalUnit.disabled = !state.caps.ping;
    dom.presetChips.forEach((c) => { c.disabled = !state.caps.ping; });
    if (dom.settingsPingSub) {
      dom.settingsPingSub.textContent = state.caps.ping
        ? "多设备共享同步；挂载 /config 目录后重启容器会自动保留"
        : "Cloud API 模式不支持 disco ping 测速，已自动禁用";
    }
    if (dom.heroStatsStrip) {
      dom.heroStatsStrip.style.opacity = state.caps.ping ? "1" : "0.55";
    }
    dom.stunProbeBtns.forEach((b) => { b.disabled = !state.caps.stun || state.stunProbing; });

    dom.filesCloudBanner.hidden = state.caps.taildrop;
    dom.filesSendCard.hidden = !state.caps.taildrop;
    dom.filesInboxCard.hidden = !state.caps.taildrop;
  }

  function renderOverview(data) {
    const { self, summary, traffic, peers, health } = data;
    if (health && health.length) {
      dom.healthBannerText.textContent = health[0];
      dom.healthBanner.hidden = false;
    } else {
      dom.healthBanner.hidden = true;
    }

    dom.heroHost.textContent = self.hostName || "Tailscale";
    dom.heroIp.textContent = self.ip || "--";
    dom.heroOnlineCount.textContent = `${summary.online}/${summary.total}`;
    dom.heroStatusDot.classList.toggle("is-offline", self.backendState !== "Running");
    dom.heroDnsText.textContent = self.dnsName || "MagicDNS";
    dom.heroDns.hidden = !self.dnsName;

    dom.statDirect.textContent = String(summary.directCount || 0);
    dom.statRelay.textContent = String(summary.relayCount || 0);
    dom.statOffline.textContent = String(Math.max(0, summary.total - summary.online));

    const features = [];
    if (self.subnetRouter) features.push({ icon: "route", text: "子网路由" });
    if (self.exitNodeOption) features.push({ icon: "globe", text: "出口可选" });
    if (self.magicDnsEnabled) features.push({ icon: "shield", text: "MagicDNS" });
    dom.heroFeatures.innerHTML = features.map((f) => `<span class="feature-chip">${window.TSIcons.ui[f.icon] || ""}${esc(f.text)}</span>`).join("");

    const down = formatRate(traffic.rxBps);
    const up = formatRate(traffic.txBps);
    dom.rateDownVal.textContent = down.value;
    dom.rateDownUnit.textContent = down.unit;
    dom.rateUpVal.textContent = up.value;
    dom.rateUpUnit.textContent = up.unit;

    if (state.caps.liveTraffic) {
      state.rxHistory.push(Math.max(0, Number(traffic.rxBps) || 0));
      state.txHistory.push(Math.max(0, Number(traffic.txBps) || 0));
      if (state.rxHistory.length > MAX_SPARK_POINTS) state.rxHistory.shift();
      if (state.txHistory.length > MAX_SPARK_POINTS) state.txHistory.shift();
    }
    renderSparkline();

    const preview = peers.slice(0, 6);
    const nextOverviewHTML = preview.length ? preview.map((p) => {
      const osKind = window.TSIcons.osKind(p.os, false);
      const meta = connMeta(p.connectionType, p.via);
      const latText = peerLatencyShort(p);
      return `
        <button type="button" class="mini-card ${p.online ? "" : "is-offline"}" data-peer-id="${esc(p.id)}" role="listitem">
          <span class="os-badge os-${osKind}">${window.TSIcons.osSVG(osKind)}</span>
          <span class="mini-info">
            <span class="mini-name privacy-target">${esc(p.hostName)}</span>
            <span class="mini-sub">
              <span class="conn-tag ${meta.cls}">${esc(meta.text)}</span>
              <span class="privacy-target">${esc(p.ip)}</span>
            </span>
          </span>
          <span class="mini-right">
            <span class="mini-status ${p.online ? "online" : "offline"}"><span class="mini-dot"></span>${p.online ? "在线" : "离线"}</span>
            ${latText ? `<span class="mini-lat tabular">${esc(latText)}</span>` : ""}
          </span>
        </button>`;
    }).join("") : `<div class="empty-state" style="grid-column:1/-1">当前网络暂无其他节点</div>`;

    if (nextOverviewHTML !== state.lastOverviewHTML) {
      state.lastOverviewHTML = nextOverviewHTML;
      dom.overviewCards.innerHTML = nextOverviewHTML;
      dom.overviewCards.querySelectorAll(".mini-card").forEach((card) => {
        card.addEventListener("click", () => {
          const peer = (state.data?.peers || []).find((x) => x.id === card.dataset.peerId);
          if (peer) openPopover(peer, false);
        });
      });
    }
  }

  function renderDevices(data) {
    const q = state.search.trim().toLowerCase();
    const match = (fields) => !q || fields.some((f) => String(f || "").toLowerCase().includes(q));
    const selfMatched = match([data.self.hostName, data.self.osHostName, data.self.ip, data.self.os, data.self.dnsName, "本机"]);
    const filteredPeers = data.peers.filter((p) => match([p.hostName, p.osHostName, p.ip, p.os, p.dnsName, p.via, p.relay]));

    const rows = [];
    if (selfMatched) {
      const s = data.self;
      const expanded = state.expandedId === "__self__";
      rows.push(`
        <div class="device-row-wrap" role="listitem">
          <div class="device-row">
            <button type="button" class="device-row-trigger" data-expand="__self__" aria-expanded="${expanded}">
              <span class="os-badge os-nas">${window.TSIcons.osSVG("nas")}</span>
              <span class="row-main">
                <span class="row-title-line"><span class="row-name privacy-target">${esc(s.hostName)}</span></span>
                <span class="row-ip privacy-target tabular">${esc(s.ip)}</span>
              </span>
            </button>
            <span class="row-right">
              <span class="row-self-badge">本机</span>
              <span class="copy-group">
                ${copyChipHTML(s.ip, "IP", "IP", "复制 IP")}
                ${s.dnsName ? copyChipHTML(s.dnsName, "MagicDNS", "DNS", "复制 MagicDNS") : ""}
              </span>
            </span>
          </div>
          ${expanded ? `
            <div class="device-detail">
              <div class="detail-item"><span class="detail-label">MagicDNS</span><span class="detail-val privacy-target">${esc(s.dnsName || "-")}</span></div>
              ${s.osHostName ? `<div class="detail-item"><span class="detail-label">OS 主机名</span><span class="detail-val privacy-target">${esc(s.osHostName)}</span></div>` : ""}
              <div class="detail-item"><span class="detail-label">系统 / Tailscale</span><span class="detail-val">${esc(s.os || "-")} · ${esc(s.version || "-")}</span></div>
              <div class="detail-item"><span class="detail-label">默认 DERP</span><span class="detail-val">${esc(s.relay || "-")}</span></div>
              <div class="detail-item"><span class="detail-label">AllowedIPs</span><span class="detail-val">${esc((s.allowedIPs || []).join(", ") || "-")}</span></div>
            </div>` : ""}
        </div>`);
    }

    for (const p of filteredPeers) {
      const osKind = window.TSIcons.osKind(p.os, false);
      const meta = connMeta(p.connectionType, p.via);
      const expanded = state.expandedId === p.id;
      rows.push(`
        <div class="device-row-wrap" role="listitem">
          <div class="device-row ${p.online ? "" : "is-offline"}">
            <button type="button" class="device-row-trigger" data-expand="${esc(p.id)}" aria-expanded="${expanded}">
              <span class="os-badge os-${osKind}">${window.TSIcons.osSVG(osKind)}</span>
              <span class="row-main">
                <span class="row-title-line">
                  <span class="row-name privacy-target">${esc(p.hostName)}</span>
                  <span class="conn-tag ${meta.cls}">${esc(meta.text)}</span>
                </span>
                <span class="row-ip privacy-target tabular">${esc(p.ip)}</span>
              </span>
            </button>
            <span class="row-right">
              ${p.online ? signalHTML(p) : `<span class="row-offline-label">离线</span>`}
              <span class="copy-group">
                ${p.online && state.caps.ping ? `<button type="button" class="copy-chip ping-one-btn" data-ping-peer="${esc(p.id)}" title="单独测速" aria-label="测速 ${esc(p.hostName)}"><span class="copy-chip-icon">${window.TSIcons.ui.radar}</span><span>测速</span></button>` : ""}
                ${copyChipHTML(p.ip, "IP", "IP", `复制 ${p.hostName} IP`)}
                ${p.dnsName ? copyChipHTML(p.dnsName, "MagicDNS", "DNS", `复制 ${p.hostName} MagicDNS`) : ""}
              </span>
            </span>
          </div>
          ${expanded ? `
            <div class="device-detail">
              <div class="detail-item"><span class="detail-label">MagicDNS</span><span class="detail-val privacy-target">${esc(p.dnsName || "-")}</span></div>
              ${p.osHostName ? `<div class="detail-item"><span class="detail-label">OS 主机名</span><span class="detail-val privacy-target">${esc(p.osHostName)}</span></div>` : ""}
              <div class="detail-item"><span class="detail-label">系统 / 区域</span><span class="detail-val">${esc(p.os || "-")} · ${esc(p.relay || "-")}</span></div>
              <div class="detail-item"><span class="detail-label">直连端点 / 中继</span><span class="detail-val">${esc(p.curAddr || p.peerRelay || (state.caps.ping ? "经 DERP 中继" : "Cloud API 不提供"))}</span></div>
              ${state.caps.liveTraffic ? `<div class="detail-item"><span class="detail-label">累计流量 (Rx / Tx)</span><span class="detail-val">${esc(formatBytes(p.rxBytes))} / ${esc(formatBytes(p.txBytes))}</span></div>` : ""}
              <div class="detail-item"><span class="detail-label">AllowedIPs</span><span class="detail-val">${esc((p.allowedIPs || []).join(", ") || "-")}</span></div>
              <div class="detail-item"><span class="detail-label">最近在线</span><span class="detail-val">${esc(p.online ? "当前在线" : formatRelativeTime(p.lastSeen))}</span></div>
            </div>` : ""}
        </div>`);
    }

    const nextDevicesHTML = rows.length ? rows.join("") : `<div class="empty-state">没有匹配「${esc(state.search)}」的设备</div>`;
    if (nextDevicesHTML === state.lastDevicesHTML) return;
    state.lastDevicesHTML = nextDevicesHTML;
    dom.deviceList.innerHTML = nextDevicesHTML;

    dom.deviceList.querySelectorAll("[data-ping-peer]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        triggerPingOne(btn.getAttribute("data-ping-peer"), btn);
      });
    });

    dom.deviceList.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        copyText(btn.getAttribute("data-copy"), btn.getAttribute("data-copy-label") || "IP", btn);
      });
    });

    dom.deviceList.querySelectorAll("[data-expand]").forEach((trigger) => {
      trigger.addEventListener("click", () => {
        const id = trigger.getAttribute("data-expand");
        state.expandedId = state.expandedId === id ? null : id;
        renderDevices(state.data);
      });
    });
  }

  function setPollInterval(ms) {
    if (state.pollIntervalMs === ms && state.pollTimer) return;
    state.pollIntervalMs = ms;
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => {
      if (document.hidden) return;
      fetchDashboard();
      if (state.view === "files" && state.caps.taildrop) fetchFileInbox(false);
      if (state.view === "logs") fetchLogs(false);
    }, state.pollIntervalMs);
  }

  function syncTopoSweep() {
    const active =
      (state.pingPrefs.mode === "auto" && state.caps.ping) ||
      state.pinging ||
      state.stunProbing ||
      state.singleProbing > 0 ||
      Boolean(state.data?.pinging);
    topo.setSweepActive(active);
  }

  function renderAll(data) {
    state.data = data;
    applyCapabilities(data.capabilities);
    if (data.pingPrefs && !state.editingPrefs) {
      if (data.prefsConfigured === false && state.hasLocalPingPrefs && !state.restoredLocalPrefs) {
        state.restoredLocalPrefs = true;
        savePingPrefs();
      } else {
        const sp = data.pingPrefs;
        const mode = sp.mode === "manual" ? "manual" : "auto";
        const unit = sp.unit === "m" || sp.unit === "h" ? sp.unit : "s";
        const value = Math.max(1, Math.min(999, Math.floor(Number(sp.value) || 60)));
        if (mode !== state.pingPrefs.mode || unit !== state.pingPrefs.unit || value !== state.pingPrefs.value) {
          state.pingPrefs = { mode, value, unit };
          try { localStorage.setItem(PING_PREFS_KEY, JSON.stringify(state.pingPrefs)); } catch { /* ignore */ }
          renderPingPrefs();
          resetPingTimer();
        }
      }
    }
    const modeLabel = data.mode === "mock" ? "Mock" : data.mode === "cloud" ? "Cloud" : "Local";
    dom.liveText.textContent = modeLabel;
    dom.liveDot.classList.remove("is-error");
    dom.liveDot.classList.toggle("is-cloud", data.mode === "cloud");
    dom.errorBanner.hidden = true;
    setPollInterval(data.mode === "cloud" ? 15000 : POLL_INTERVAL_MS);
    renderOverview(data);
    renderDevices(data);
    topo.setData(data);
    syncTopoSweep();
  }

  function setPingingUI(flag) {
    state.pinging = flag;
    dom.btnPingAll.disabled = flag || !state.caps.ping;
    dom.btnTopoPing.disabled = flag || !state.caps.ping;
    dom.btnSettingsPingNow.disabled = flag || !state.caps.ping;
    dom.pingAllLabel.textContent = flag ? "测速中..." : "全部测速";
    dom.btnPingAll.classList.toggle("is-spinning", flag);
    dom.btnTopoPing.classList.toggle("is-spinning", flag);
    dom.btnSettingsPingNow.classList.toggle("is-spinning", flag);
    syncTopoSweep();
  }

  async function fetchDashboard() {
    try {
      const res = await fetch("/api/dashboard", { cache: "no-store" });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "接口暂不可用");
      renderAll(payload);
    } catch (err) {
      dom.liveDot.classList.add("is-error");
      dom.errorBannerText.textContent = err.message || "无法连接后端服务";
      dom.errorBanner.hidden = false;
    }
  }

  async function triggerPingOne(peerId, btn) {
    if (!peerId || !state.caps.ping) return;
    state.singleProbing++;
    syncTopoSweep();
    if (btn) { btn.disabled = true; btn.classList.add("is-spinning"); }
    try {
      const res = await fetch(`/api/ping?id=${encodeURIComponent(peerId)}`, { method: "POST" });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "测速失败");
      renderAll(payload);
      const p = (payload.peers || []).find((x) => x.id === peerId);
      if (p) {
        const msg = typeof p.latencyMs === "number"
          ? `${p.hostName}：${p.latencyMs.toFixed(1)} ms`
          : p.pingStatus === "timeout"
          ? `${p.hostName}：超时`
          : `${p.hostName}：已触发测速`;
        showToast(msg);
      }
    } catch (err) {
      showToast(err.message || "测速失败");
    } finally {
      state.singleProbing = Math.max(0, state.singleProbing - 1);
      syncTopoSweep();
      if (btn && document.contains(btn)) { btn.disabled = false; btn.classList.remove("is-spinning"); }
    }
  }

  async function triggerPingAll(silent = false) {
    if (state.pinging || !state.caps.ping) return;
    setPingingUI(true);
    try {
      const res = await fetch("/api/ping", { method: "POST" });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "测速失败");
      renderAll(payload);
      if (!silent) showToast("已完成在线设备测速");
    } catch (err) {
      if (!silent) showToast(err.message || "测速失败");
    } finally {
      setPingingUI(false);
    }
  }

  // Logs
  function renderLogs() {
    if (!state.logs.length) {
      dom.logsList.innerHTML = `<div class="empty-state">暂无匹配的日志事件</div>`;
      return;
    }
    dom.logsList.innerHTML = state.logs.map((e) => `
      <div class="log-row">
        <span class="log-time tabular">${esc(formatClock(e.time))}</span>
        <span class="log-tag lvl-${esc(e.level)} cat-${esc(e.category)}">${esc(e.category)}</span>
        <span class="log-msg">${esc(e.message)}</span>
      </div>`).join("");
  }

  async function fetchLogs(manual = false) {
    if (manual) dom.btnRefreshLogs.classList.add("is-spinning");
    try {
      const params = new URLSearchParams();
      if (state.logCategory && state.logCategory !== "all") params.set("category", state.logCategory);
      if (state.logQuery.trim()) params.set("q", state.logQuery.trim());
      const res = await fetch(`/api/logs?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) throw new Error("读取日志失败");
      const payload = await res.json();
      state.logs = payload.events || [];
      renderLogs();
    } catch (err) {
      if (manual) showToast(err.message || "读取日志失败");
    } finally {
      if (manual) setTimeout(() => dom.btnRefreshLogs.classList.remove("is-spinning"), 260);
    }
  }

  dom.logsFilterBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      state.logCategory = btn.dataset.logCat || "all";
      dom.logsFilterBtns.forEach((b) => {
        const active = b === btn;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      fetchLogs(false);
    });
  });
  dom.logsSearch.addEventListener("input", (e) => {
    state.logQuery = e.target.value;
    fetchLogs(false);
  });
  dom.btnRefreshLogs.addEventListener("click", () => fetchLogs(true));

  // Taildrop Files
  function updateSendButtonState() {
    dom.btnSendFile.disabled = state.sending || !state.selectedFile || !state.selectedTargetId;
    dom.btnSendLabel.textContent = state.sending ? "发送中..." : "发送文件";
  }

  function setSelectedFile(file) {
    state.selectedFile = file || null;
    if (state.selectedFile) {
      dom.dropEmpty.hidden = true;
      dom.dropSelected.hidden = false;
      dom.btnClearFile.hidden = false;
      dom.selectedFileName.textContent = state.selectedFile.name;
      dom.selectedFileSize.textContent = formatBytes(state.selectedFile.size);
    } else {
      dom.dropEmpty.hidden = false;
      dom.dropSelected.hidden = true;
      dom.btnClearFile.hidden = true;
      dom.fileInput.value = "";
    }
    dom.sendStatusMsg.hidden = true;
    updateSendButtonState();
  }

  function renderFileTargets() {
    if (!state.targets.length) {
      dom.fileTargets.innerHTML = `<div class="empty-state" style="grid-column:1/-1;padding:16px">暂无可接收 Taildrop 的在线设备</div>`;
      return;
    }
    if (!state.targets.some((t) => t.id === state.selectedTargetId)) state.selectedTargetId = state.targets[0].id;
    dom.fileTargets.innerHTML = state.targets.map((t) => {
      const osKind = window.TSIcons.osKind(t.os, false);
      const sel = t.id === state.selectedTargetId ? "is-selected" : "";
      return `
        <button type="button" class="target-chip ${sel}" data-target-id="${esc(t.id)}" role="radio" aria-checked="${t.id === state.selectedTargetId}">
          <span class="os-badge os-${osKind}" style="width:28px;height:28px;border-radius:8px">${window.TSIcons.osSVG(osKind)}</span>
          <span class="target-chip-info">
            <span class="target-chip-name privacy-target">${esc(t.hostName)}</span>
            <span class="target-chip-ip privacy-target">${esc(t.ip || "-")}</span>
          </span>
        </button>`;
    }).join("");
    dom.fileTargets.querySelectorAll(".target-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        state.selectedTargetId = chip.dataset.targetId;
        renderFileTargets();
        updateSendButtonState();
      });
    });
    updateSendButtonState();
  }

  function renderInbox() {
    const count = state.inbox.length;
    dom.inboxCount.textContent = String(count);
    dom.filesNavDot.hidden = count === 0;
    dom.filesLimitChip.textContent = `上限 ${formatBytes(state.maxUploadBytes).replace(".00 ", " ").replace(".0 ", " ")}`;
    if (!count) {
      dom.inboxList.innerHTML = `<div class="empty-state" style="padding:24px 16px">收件箱为空，其他设备用 Taildrop 发来的文件会显示在这里</div>`;
      return;
    }
    dom.inboxList.innerHTML = state.inbox.map((f) => {
      const metaParts = [formatBytes(f.size)];
      if (f.sender) metaParts.push(`来自 ${f.sender}`);
      if (f.receivedAt) metaParts.push(formatRelativeTime(f.receivedAt));
      const saveBtn = state.saveEnabled
        ? `<button type="button" class="inbox-action-btn" data-save="${esc(f.name)}">${window.TSIcons.ui.save}<span>存到 NAS</span></button>`
        : "";
      return `
        <div class="inbox-row" role="listitem">
          <span class="inbox-file-icon">${window.TSIcons.ui.file}</span>
          <div class="inbox-info">
            <div class="inbox-name">${esc(f.name)}</div>
            <div class="inbox-meta tabular">${esc(metaParts.join(" · "))}</div>
          </div>
          <div class="inbox-actions">
            ${saveBtn}
            <button type="button" class="inbox-action-btn" data-download="${esc(f.name)}">${window.TSIcons.ui.download}<span>下载</span></button>
          </div>
        </div>`;
    }).join("");

    dom.inboxList.querySelectorAll("[data-download]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const name = btn.getAttribute("data-download");
        const a = document.createElement("a");
        a.href = `/api/files/download/${encodeURIComponent(name)}`;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        showToast(`开始下载：${name}`);
        setTimeout(() => fetchFileInbox(), 1200);
      });
    });

    dom.inboxList.querySelectorAll("[data-save]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const name = btn.getAttribute("data-save");
        btn.disabled = true;
        try {
          const res = await fetch(`/api/files/save/${encodeURIComponent(name)}`, { method: "POST" });
          const payload = await res.json();
          if (!res.ok) throw new Error(payload.error || "保存失败");
          showToast(`已保存到 NAS：${payload.savedAs}`);
          fetchFileInbox();
        } catch (err) {
          showToast(err.message || "保存失败");
          btn.disabled = false;
        }
      });
    });
  }

  async function fetchFileTargets() {
    if (!state.caps.taildrop) return;
    try {
      const res = await fetch("/api/files/targets", { cache: "no-store" });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "无法获取目标设备");
      state.targets = payload.targets || [];
      renderFileTargets();
    } catch (err) {
      dom.fileTargets.innerHTML = `<div class="empty-state" style="grid-column:1/-1;padding:16px">${esc(err.message || "无法获取目标设备")}</div>`;
    }
  }

  async function fetchFileInbox(manual = false) {
    if (!state.caps.taildrop) return;
    if (manual) dom.btnRefreshInbox.classList.add("is-spinning");
    try {
      const res = await fetch("/api/files/inbox", { cache: "no-store" });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "无法读取收件箱");
      state.inbox = payload.files || [];
      state.saveEnabled = Boolean(payload.saveEnabled);
      if (payload.maxUploadBytes) state.maxUploadBytes = payload.maxUploadBytes;
      renderInbox();
    } catch (err) {
      if (manual) showToast(err.message || "读取收件箱失败");
      if (!state.inbox.length) {
        dom.inboxList.innerHTML = `<div class="empty-state" style="padding:24px 16px">${esc(err.message || "无法读取 Taildrop 收件箱")}</div>`;
      }
    } finally {
      if (manual) setTimeout(() => dom.btnRefreshInbox.classList.remove("is-spinning"), 260);
    }
  }

  function showSendStatus(msg, isError = false) {
    dom.sendStatusMsg.textContent = msg;
    dom.sendStatusMsg.classList.toggle("is-error", isError);
    dom.sendStatusMsg.hidden = false;
  }

  function sendSelectedFile() {
    if (!state.selectedFile || !state.selectedTargetId || state.sending) return;
    if (state.selectedFile.size > state.maxUploadBytes) {
      showSendStatus(`文件超过上限（${formatBytes(state.maxUploadBytes)}）`, true);
      return;
    }
    state.sending = true;
    dom.sendStatusMsg.hidden = true;
    dom.sendProgressWrap.hidden = false;
    dom.sendProgressText.textContent = "上传到本机中转...";
    dom.sendProgressPct.textContent = "0%";
    dom.sendProgressBar.style.width = "0%";
    updateSendButtonState();

    const fd = new FormData();
    fd.append("targetId", state.selectedTargetId);
    fd.append("file", state.selectedFile, state.selectedFile.name);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/files/send");
    xhr.upload.addEventListener("progress", (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.min(99, Math.round((e.loaded / e.total) * 100));
      dom.sendProgressPct.textContent = `${pct}%`;
      dom.sendProgressBar.style.width = `${pct}%`;
      if (pct >= 99) dom.sendProgressText.textContent = "正在通过 Taildrop 推送...";
    });
    xhr.addEventListener("load", () => {
      state.sending = false;
      let payload = {};
      try { payload = JSON.parse(xhr.responseText || "{}"); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) {
        const sentName = payload.filename || state.selectedFile.name;
        dom.sendProgressPct.textContent = "100%";
        dom.sendProgressBar.style.width = "100%";
        setSelectedFile(null);
        showSendStatus(`已发送：${sentName}`);
        showToast("Taildrop 发送成功");
        setTimeout(() => { dom.sendProgressWrap.hidden = true; }, 1200);
      } else {
        dom.sendProgressWrap.hidden = true;
        showSendStatus(payload.error || "发送失败", true);
      }
      updateSendButtonState();
    });
    xhr.addEventListener("error", () => {
      state.sending = false;
      dom.sendProgressWrap.hidden = true;
      showSendStatus("网络错误，发送中止", true);
      updateSendButtonState();
    });
    xhr.send(fd);
  }

  // Ping Settings
  function savePingPrefs() {
    state.hasLocalPingPrefs = true;
    try { localStorage.setItem(PING_PREFS_KEY, JSON.stringify(state.pingPrefs)); } catch { /* ignore */ }
    syncTopoSweep();
    state.editingPrefs = true;
    fetch("/api/prefs", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(state.pingPrefs),
    })
      .catch(() => { /* ignore */ })
      .finally(() => { state.editingPrefs = false; });
  }

  function renderPingPrefs() {
    const p = state.pingPrefs;
    dom.pingStrategySummary.textContent = formatPingSummary(p);
    dom.pingModeBtns.forEach((btn) => {
      const active = btn.dataset.pingMode === p.mode;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    dom.pingIntervalSection.hidden = p.mode === "manual";
    dom.pingIntervalValue.value = String(p.value);
    dom.pingIntervalUnit.value = p.unit;
    const key = `${p.value}:${p.unit}`;
    dom.presetChips.forEach((chip) => chip.classList.toggle("is-active", chip.dataset.preset === key));
  }

  function resetPingTimer() {
    clearInterval(state.pingTimer);
    state.pingTimer = 0;
    if (state.pingPrefs.mode !== "auto") return;
    state.pingTimer = setInterval(() => {
      if (!document.hidden && state.caps.ping) triggerPingAll(true);
    }, pingPrefsIntervalMs(state.pingPrefs));
  }

  // Custom ACL STUN
  function stunStatusHTML(n) {
    if (n.status === "probing") return `<span class="lat-idle">探测中</span>`;
    if (n.status === "timeout") return `<span class="lat-timeout">超时</span>`;
    if (n.status === "ok" && typeof n.latencyMs === "number") {
      const ms = n.latencyMs < 10 ? n.latencyMs.toFixed(1) : Math.round(n.latencyMs);
      const cls = n.latencyMs <= 40 ? "lat-good" : n.latencyMs <= 100 ? "lat-mid" : "lat-slow";
      return `<div class="latency-pill ${cls}"><span class="lat-text tabular">${esc(ms)} ms</span></div>`;
    }
    return `<span class="lat-idle">--</span>`;
  }

  function renderSTUNInto(countEl, listEl) {
    countEl.textContent = String(state.stunNodes.length);
    if (!state.caps.stun) {
      listEl.innerHTML = `<div class="empty-state" style="padding:20px 16px">Cloud API 模式不支持读取与探测自定义 STUN</div>`;
      return;
    }
    if (!state.stunNodes.length) {
      listEl.innerHTML = `<div class="empty-state" style="padding:20px 16px">未检测到 ACL 自定义 STUN / DERP 服务器</div>`;
      return;
    }
    listEl.innerHTML = state.stunNodes.map((n) => {
      const counts = stunRegionCounts(state.stunNodes);
      const multi = (counts.get(n.regionId) || 0) > 1;
      const title = stunDisplayTitle(n, state.stunNodes);
      const shortLabel = stunShortLabel(n, state.stunNodes);
      const metaRegion = multi && n.regionName ? ` · ${n.regionName}` : "";
      return `
      <div class="inbox-row" role="listitem">
        <span class="inbox-file-icon stun-icon">${window.TSIcons.ui.server}</span>
        <div class="inbox-info">
          <div class="row-title-line">
            <span class="inbox-name privacy-target">${esc(title)}</span>
            <span class="stun-badge">${esc(n.stunOnly ? "STUNOnly" : "DERP+STUN")}</span>
          </div>
          <div class="inbox-meta tabular privacy-target" title="${esc(`${n.hostName}:${n.port}`)}">${esc(n.hostName)}:${esc(n.port)}${esc(metaRegion)} · #${esc(n.regionId)}</div>
        </div>
        <div class="inbox-actions">
          ${stunStatusHTML(n)}
          <button type="button" class="copy-chip stun-one-btn" data-probe-stun="${esc(n.key)}" title="单独探测" aria-label="探测 ${esc(shortLabel)}" ${state.stunProbing ? "disabled" : ""}><span class="copy-chip-icon">${window.TSIcons.ui.radar}</span><span>测速</span></button>
        </div>
      </div>`;
    }).join("");
    listEl.querySelectorAll("[data-probe-stun]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        probeSTUNOne(btn.getAttribute("data-probe-stun"), btn);
      });
    });
  }

  function renderOverviewSTUNStrip() {
    if (!state.caps.stun) {
      dom.overviewStunItems.innerHTML = `<span class="stun-strip-empty">Cloud API 模式不可用</span>`;
      return;
    }
    if (!state.stunNodes.length) {
      dom.overviewStunItems.innerHTML = `<span class="stun-strip-empty">未配置自定义节点</span>`;
      return;
    }
    dom.overviewStunItems.innerHTML = state.stunNodes.slice(0, 4).map((n) => {
      const val = n.status === "ok" && typeof n.latencyMs === "number"
        ? `${n.latencyMs < 10 ? n.latencyMs.toFixed(1) : Math.round(n.latencyMs)} ms`
        : n.status === "timeout" ? "超时" : "--";
      const cls = n.status === "timeout" ? "is-warn" : "";
      return `<span class="stun-mini-pill"><span class="privacy-target">${esc(stunShortLabel(n, state.stunNodes))}</span><span class="stun-mini-ms ${cls}">${esc(val)}</span></span>`;
    }).join("");
  }

  function renderSTUN() {
    renderSTUNInto(dom.devicesStunCount, dom.devicesStunList);
    renderSTUNInto(dom.settingsStunCount, dom.settingsStunList);
    renderOverviewSTUNStrip();
    topo.setSTUNNodes(state.stunNodes);
  }

  async function fetchSTUN() {
    if (!state.caps.stun) { renderSTUN(); return; }
    try {
      const res = await fetch("/api/stun", { cache: "no-store" });
      if (!res.ok) return;
      const payload = await res.json();
      state.stunNodes = payload.nodes || [];
      renderSTUN();
    } catch { /* ignore */ }
  }

  async function probeSTUNOne(key, btn) {
    if (!key || !state.caps.stun) return;
    state.singleProbing++;
    syncTopoSweep();
    if (btn) { btn.disabled = true; btn.classList.add("is-spinning"); }
    try {
      const res = await fetch(`/api/stun/probe?key=${encodeURIComponent(key)}`, { method: "POST" });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "STUN 探测失败");
      state.stunNodes = payload.nodes || [];
      renderSTUN();
      const n = state.stunNodes.find((x) => x.key === key);
      if (n) {
        const label = stunShortLabel(n, state.stunNodes);
        const msg = n.status === "ok" && typeof n.latencyMs === "number"
          ? `${label}：${n.latencyMs.toFixed(1)} ms${n.probeVia ? ` (${n.probeVia})` : ""}`
          : `${label}：超时`;
        showToast(msg);
      }
    } catch (err) {
      showToast(err.message || "STUN 探测失败");
    } finally {
      state.singleProbing = Math.max(0, state.singleProbing - 1);
      syncTopoSweep();
      if (btn && document.contains(btn)) { btn.disabled = false; btn.classList.remove("is-spinning"); }
    }
  }

  async function probeSTUN(silent = false) {
    if (state.stunProbing || !state.caps.stun) return;
    state.stunProbing = true;
    syncTopoSweep();
    dom.stunProbeBtns.forEach((b) => { b.disabled = true; b.classList.add("is-spinning"); });
    try {
      const res = await fetch("/api/stun/probe", { method: "POST" });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "STUN 探测失败");
      state.stunNodes = payload.nodes || [];
      renderSTUN();
      if (!silent) showToast("已完成 STUN 探测");
    } catch (err) {
      if (!silent) showToast(err.message || "STUN 探测失败");
    } finally {
      state.stunProbing = false;
      syncTopoSweep();
      dom.stunProbeBtns.forEach((b) => { b.disabled = !state.caps.stun; b.classList.remove("is-spinning"); });
    }
  }

  // Event Bindings
  dom.navBtns.forEach((btn) => btn.addEventListener("click", () => setView(btn.dataset.view)));
  dom.heroOnlineBtn.addEventListener("click", () => setView("devices"));
  dom.btnSeeAllDevices.addEventListener("click", () => setView("devices"));
  dom.heroIpCopy.addEventListener("click", () => { if (state.data?.self?.ip) copyText(state.data.self.ip, "本机 IP", dom.heroIpCopy); });
  dom.heroDns.addEventListener("click", () => { if (state.data?.self?.dnsName) copyText(state.data.self.dnsName, "本机 MagicDNS", dom.heroDns); });

  if (dom.btnMenu) {
    dom.btnMenu.addEventListener("click", (e) => {
      e.stopPropagation();
      setMenuOpen(dom.topbarMenu?.dataset.open !== "true");
    });
  }

  document.addEventListener("click", (e) => {
    if (dom.topbarMenu?.dataset.open === "true" && !e.target.closest(".topbar-utils")) {
      setMenuOpen(false);
    }
  });

  dom.btnPrivacy.addEventListener("click", () => {
    state.privacy = !state.privacy;
    dom.shell.classList.toggle("privacy-mode", state.privacy);
    dom.btnPrivacy.classList.toggle("is-active", state.privacy);
    dom.btnPrivacy.setAttribute("aria-pressed", String(state.privacy));
    if (dom.privacyItemIcon) {
      dom.privacyItemIcon.innerHTML = state.privacy ? window.TSIcons.ui["eye-off"] : window.TSIcons.ui.eye;
    }
    if (dom.privacyStatePill) {
      dom.privacyStatePill.textContent = state.privacy ? "已开" : "关闭";
    }
    topo.setPrivacy(state.privacy);
  });

  dom.deviceSearch.addEventListener("input", (e) => {
    state.search = e.target.value;
    if (state.data) renderDevices(state.data);
  });

  dom.btnPingAll.addEventListener("click", () => triggerPingAll(false));
  dom.btnTopoPing.addEventListener("click", () => {
    triggerPingAll(false);
    if (state.caps.stun && state.stunNodes.length) probeSTUN(true);
  });
  dom.btnSettingsPingNow.addEventListener("click", () => triggerPingAll(false));
  dom.btnTopoZoomIn.addEventListener("click", () => topo.zoomBy(1.2));
  dom.btnTopoZoomOut.addEventListener("click", () => topo.zoomBy(0.82));
  dom.btnTopoReset.addEventListener("click", () => topo.resetView());

  dom.dropZone.addEventListener("click", (e) => { if (!e.target.closest("#btn-clear-file")) dom.fileInput.click(); });
  dom.dropZone.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); dom.fileInput.click(); } });
  dom.fileInput.addEventListener("change", () => setSelectedFile(dom.fileInput.files?.[0] || null));
  dom.btnClearFile.addEventListener("click", (e) => { e.stopPropagation(); setSelectedFile(null); });
  ["dragenter", "dragover"].forEach((evt) => dom.dropZone.addEventListener(evt, (e) => { e.preventDefault(); dom.dropZone.classList.add("is-dragover"); }));
  ["dragleave", "drop"].forEach((evt) => dom.dropZone.addEventListener(evt, (e) => { e.preventDefault(); dom.dropZone.classList.remove("is-dragover"); }));
  dom.dropZone.addEventListener("drop", (e) => { const f = e.dataTransfer?.files?.[0]; if (f) setSelectedFile(f); });
  dom.btnSendFile.addEventListener("click", sendSelectedFile);
  dom.btnRefreshInbox.addEventListener("click", () => { fetchFileTargets(); fetchFileInbox(true); });

  dom.pingModeBtns.forEach((btn) => btn.addEventListener("click", () => {
    state.pingPrefs.mode = btn.dataset.pingMode === "manual" ? "manual" : "auto";
    savePingPrefs(); renderPingPrefs(); resetPingTimer();
  }));
  const applyInterval = () => {
    state.pingPrefs.value = Math.max(1, Math.min(999, Math.floor(Number(dom.pingIntervalValue.value) || 60)));
    state.pingPrefs.unit = dom.pingIntervalUnit.value;
    savePingPrefs(); renderPingPrefs(); resetPingTimer();
  };
  dom.pingIntervalValue.addEventListener("change", applyInterval);
  dom.pingIntervalUnit.addEventListener("change", applyInterval);
  dom.presetChips.forEach((chip) => chip.addEventListener("click", () => {
    const [v, u] = chip.dataset.preset.split(":");
    state.pingPrefs.mode = "auto"; state.pingPrefs.value = Number(v); state.pingPrefs.unit = u;
    savePingPrefs(); renderPingPrefs(); resetPingTimer();
  }));
  dom.stunProbeBtns.forEach((b) => b.addEventListener("click", () => probeSTUN(false)));

  dom.popoverClose.addEventListener("click", closePopover);
  dom.popover.addEventListener("click", (e) => { if (e.target === dom.popover) closePopover(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (dom.topbarMenu?.dataset.open === "true") {
        setMenuOpen(false);
        dom.btnMenu?.focus();
      }
      if (dom.popover.dataset.open === "true") closePopover();
    }
    if (e.key === "Tab" && dom.popover.dataset.open === "true") {
      const focusables = Array.from(dom.popover.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'));
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  // Theme Switcher
  const THEME_PREFS_KEY = "ts_dash_theme";
  const themeBtns = Array.from(document.querySelectorAll("[data-theme-pref]"));
  const metaThemeColor = document.getElementById("meta-theme-color");
  const systemDarkMQ = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  function loadThemePref() {
    try { const v = localStorage.getItem(THEME_PREFS_KEY); if (v === "light" || v === "dark" || v === "system") return v; } catch { /* ignore */ }
    return "system";
  }
  function applyTheme(pref) {
    const isDark = pref === "dark" || (pref === "system" && Boolean(systemDarkMQ?.matches));
    document.documentElement.dataset.theme = isDark ? "dark" : "light";
    if (metaThemeColor) metaThemeColor.setAttribute("content", isDark ? "#090c10" : "#f4f5f7");
    themeBtns.forEach((b) => { const a = b.dataset.themePref === pref; b.classList.toggle("is-active", a); b.setAttribute("aria-pressed", String(a)); });
    topo.invalidateTheme();
  }
  let currentThemePref = loadThemePref();
  applyTheme(currentThemePref);
  themeBtns.forEach((btn) => btn.addEventListener("click", () => {
    currentThemePref = btn.dataset.themePref || "system";
    try { localStorage.setItem(THEME_PREFS_KEY, currentThemePref); } catch { /* ignore */ }
    applyTheme(currentThemePref);
  }));
  if (systemDarkMQ?.addEventListener) systemDarkMQ.addEventListener("change", () => { if (currentThemePref === "system") applyTheme("system"); });

  // Init
  const initialHash = location.hash.replace("#", "");
  if (dom.views[initialHash]) setView(initialHash);
  renderPingPrefs();
  syncTopoSweep();
  resetPingTimer();

  fetchDashboard(false).then(() => {
    if (state.caps.ping && state.pingPrefs.mode === "auto") triggerPingAll(true);
    if (state.caps.stun) {
      fetchSTUN().then(() => { if (state.stunNodes.length && state.pingPrefs.mode === "auto") probeSTUN(true); });
    } else {
      renderSTUN();
    }
    if (state.caps.taildrop) fetchFileInbox(false);
    fetchLogs(false);
  });

  setPollInterval(POLL_INTERVAL_MS);
})();
