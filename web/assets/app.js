(() => {
  const POLL_INTERVAL_MS = 2000;
  const PING_PREFS_KEY = "ts_dash_ping_prefs";
  const MIN_PING_INTERVAL_SEC = 10;

  function loadPingPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(PING_PREFS_KEY) || "{}");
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
    const sec = Math.max(MIN_PING_INTERVAL_SEC, prefs.value * mult);
    return sec * 1000;
  }

  function formatPingSummary(prefs) {
    if (prefs.mode === "manual") return "仅手动测速";
    const unitLabel = prefs.unit === "h" ? "小时" : prefs.unit === "m" ? "分钟" : "秒";
    const sec = pingPrefsIntervalMs(prefs) / 1000;
    if (sec === MIN_PING_INTERVAL_SEC && prefs.value * (prefs.unit === "h" ? 3600 : prefs.unit === "m" ? 60 : 1) < MIN_PING_INTERVAL_SEC) {
      return "每 10 秒自动 (下限)";
    }
    return `每 ${prefs.value} ${unitLabel}自动`;
  }

  const state = {
    view: "overview",
    data: null,
    search: "",
    expandedId: null,
    privacy: false,
    pinging: false,
    toastTimer: 0,
    pollTimer: 0,
    pingTimer: 0,
    copiedKey: "",
    copiedTimer: 0,
    pingPrefs: loadPingPrefs(),
    stunNodes: [],
    stunProbing: false,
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
    navBtns: Array.from(document.querySelectorAll(".nav-btn")),
    views: {
      overview: document.getElementById("view-overview"),
      devices: document.getElementById("view-devices"),
      topology: document.getElementById("view-topology"),
      files: document.getElementById("view-files"),
      settings: document.getElementById("view-settings"),
    },
    btnPrivacy: document.getElementById("btn-privacy"),
    btnRefresh: document.getElementById("btn-refresh"),
    liveDot: document.getElementById("live-dot"),
    liveText: document.getElementById("live-text"),
    heroStatusDot: document.getElementById("hero-status-dot"),
    heroHost: document.getElementById("hero-host"),
    heroOnlineBtn: document.getElementById("hero-online-btn"),
    heroOnlineCount: document.getElementById("hero-online-count"),
    heroIpCopy: document.getElementById("hero-ip-copy"),
    heroIp: document.getElementById("hero-ip"),
    heroFeatures: document.getElementById("hero-features"),
    heroDns: document.getElementById("hero-dns"),
    rateDownVal: document.getElementById("rate-down-val"),
    rateDownUnit: document.getElementById("rate-down-unit"),
    rateUpVal: document.getElementById("rate-up-val"),
    rateUpUnit: document.getElementById("rate-up-unit"),
    overviewCards: document.getElementById("overview-cards"),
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
    pingStrategySummary: document.getElementById("ping-strategy-summary"),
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

  const topo = new window.TopologyRenderer(dom.topoCanvas, dom.topoTooltip, (node, isSelf) => {
    openPopover(node, isSelf);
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
    if (val >= 1024 * 1024 * 1024) return { value: (val / 1024 ** 3).toFixed(1), unit: "GB/s" };
    if (val >= 1024 * 1024) return { value: (val / 1024 ** 2).toFixed(1), unit: "MB/s" };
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

  function connMeta(connType, via) {
    switch (connType) {
      case "direct":
        return { cls: "conn-direct", text: via || "直连" };
      case "relay":
        return { cls: "conn-relay", text: via || "DERP" };
      case "peer-relay":
        return { cls: "conn-peer-relay", text: via || "对等中继" };
      default:
        return { cls: "conn-offline", text: "离线" };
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

  function signalHTML(peer) {
    if (peer.pingStatus === "pinging") {
      return `<div class="latency-pill"><span class="lat-idle">测速中</span></div>`;
    }
    if (peer.pingStatus === "timeout") {
      return `<div class="latency-pill"><span class="lat-timeout">超时</span></div>`;
    }
    if (typeof peer.latencyMs !== "number") {
      return `<div class="latency-pill"><span class="lat-idle">--</span></div>`;
    }
    const info = latencyClassAndBars(peer.latencyMs);
    return `
      <div class="latency-pill ${info.cls}">
        <span class="signal-bars" aria-hidden="true">
          <span class="signal-bar ${info.bars >= 1 ? "is-on" : ""}"></span>
          <span class="signal-bar ${info.bars >= 2 ? "is-on" : ""}"></span>
          <span class="signal-bar ${info.bars >= 3 ? "is-on" : ""}"></span>
        </span>
        <span class="lat-text tabular">${esc(info.text)}</span>
      </div>
    `;
  }

  function peerLatencyShort(peer) {
    if (!peer.online) return "";
    if (typeof peer.latencyMs === "number") {
      return `${Math.round(peer.latencyMs * 10) / 10} ms`;
    }
    if (peer.pingStatus === "pinging") return "测速中";
    if (peer.pingStatus === "timeout") return "超时";
    return "--";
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
    if (iconSpan) {
      iconSpan.innerHTML = window.TSIcons.ui.check;
    } else {
      btn.innerHTML = window.TSIcons.ui.check;
    }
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

  function setView(next) {
    if (!dom.views[next]) return;
    state.view = next;
    dom.navBtns.forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.view === next);
    });
    Object.entries(dom.views).forEach(([key, el]) => {
      el.classList.toggle("is-active", key === next);
    });
    topo.setVisible(next === "topology");
    if (next === "files") {
      fetchFileTargets();
      fetchFileInbox();
    }
    if (next === "devices" || next === "settings") {
      fetchSTUN();
    }
    if (history.replaceState) {
      const hash = next === "overview" ? "" : `#${next}`;
      history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
    }
  }

  function openPopover(node, isSelf) {
    if (!node) return;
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
      items.push({
        label: "延迟",
        val: node.online ? (typeof node.latencyMs === "number" ? `${node.latencyMs.toFixed(1)} ms` : peerLatencyShort(node)) : "离线",
      });
      items.push({ label: "系统", val: node.os || "-" });
      items.push({ label: "DERP 区域", val: node.relay || "-" });
      if (node.osHostName) items.push({ label: "OS 主机名", val: node.osHostName });
      if (node.curAddr) items.push({ label: "直连端点", val: node.curAddr, full: true });
      if (node.peerRelay) items.push({ label: "对等中继", val: node.peerRelay, full: true });
      items.push({ label: "累计接收 (Rx)", val: formatBytes(node.rxBytes) });
      items.push({ label: "累计发送 (Tx)", val: formatBytes(node.txBytes) });
      if (node.dnsName) items.push({ label: "MagicDNS", val: node.dnsName, full: true });
      if (node.allowedIPs?.length) items.push({ label: "AllowedIPs", val: node.allowedIPs.join(", "), full: true });
      if (!node.online && node.lastSeen) items.push({ label: "最近在线", val: formatRelativeTime(node.lastSeen), full: true });
    }

    const quickRow = quickBtns.length ? `<div class="popover-quick-copy popover-full">${quickBtns.join("")}</div>` : "";
    dom.popoverBody.innerHTML = quickRow + items
      .map(
        (it) => `
        <div class="detail-item ${it.full ? "popover-full" : ""}">
          <span class="detail-label">${esc(it.label)}</span>
          <span class="detail-val">${esc(it.val)}</span>
        </div>`
      )
      .join("");

    dom.popoverBody.querySelectorAll("[data-pop-copy]").forEach((btn) => {
      btn.addEventListener("click", () => {
        copyText(btn.getAttribute("data-pop-copy"), btn.getAttribute("data-pop-label") || "内容", btn);
      });
    });

    dom.popover.dataset.open = "true";
    dom.popover.setAttribute("aria-hidden", "false");
  }

  function closePopover() {
    dom.popover.dataset.open = "false";
    dom.popover.setAttribute("aria-hidden", "true");
  }

  function renderOverview(data) {
    const { self, summary, traffic, peers } = data;
    dom.heroHost.textContent = self.hostName || "Tailscale";
    dom.heroIp.textContent = self.ip || "--";
    dom.heroOnlineCount.textContent = `${summary.online}/${summary.total}`;
    dom.heroStatusDot.classList.toggle("is-offline", self.backendState !== "Running");
    dom.heroDns.textContent = self.dnsName || "";

    const features = [];
    if (self.subnetRouter) features.push({ icon: "route", text: "子网路由" });
    if (self.exitNodeOption) features.push({ icon: "globe", text: "出口可选" });
    if (self.magicDnsEnabled) features.push({ icon: "shield", text: "MagicDNS" });
    dom.heroFeatures.innerHTML = features
      .map(
        (f) => `<span class="feature-chip">${window.TSIcons.ui[f.icon] || ""}${esc(f.text)}</span>`
      )
      .join("");

    const down = formatRate(traffic.rxBps);
    const up = formatRate(traffic.txBps);
    dom.rateDownVal.textContent = down.value;
    dom.rateDownUnit.textContent = down.unit;
    dom.rateUpVal.textContent = up.value;
    dom.rateUpUnit.textContent = up.unit;

    // Show compact bottom cards matching fnOS style (up to 6 cards cleanly)
    const preview = peers.slice(0, 6);
    dom.overviewCards.innerHTML = preview
      .map((p) => {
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
                <span class="privacy-target tabular">${esc(p.ip)}</span>
              </span>
            </span>
            <span class="mini-right">
              <span class="mini-status ${p.online ? "online" : "offline"}">
                <span class="mini-dot"></span>${p.online ? "在线" : "离线"}
              </span>
              ${latText ? `<span class="mini-lat tabular">${esc(latText)}</span>` : ""}
            </span>
          </button>`;
      })
      .join("");

    dom.overviewCards.querySelectorAll(".mini-card").forEach((card) => {
      card.addEventListener("click", () => {
        const peer = peers.find((x) => x.id === card.dataset.peerId);
        if (peer) openPopover(peer, false);
      });
    });
  }

  function copyChipHTML(value, copyLabel, shortText, ariaTitle) {
    const isCopied = state.copiedKey === `${copyLabel}:${value}`;
    const icon = isCopied ? window.TSIcons.ui.check : window.TSIcons.ui.copy;
    return `<button type="button" class="copy-chip ${isCopied ? "is-copied" : ""}" data-copy="${esc(value)}" data-copy-label="${esc(copyLabel)}" aria-label="${esc(ariaTitle)}" title="${esc(ariaTitle)}"><span class="copy-chip-icon">${icon}</span><span>${esc(shortText)}</span></button>`;
  }

  function renderDevices(data) {
    const q = state.search.trim().toLowerCase();
    const match = (fields) => !q || fields.some((f) => String(f || "").toLowerCase().includes(q));

    const selfMatched = match([data.self.hostName, data.self.ip, data.self.os, data.self.dnsName, "本机"]);
    const filteredPeers = data.peers.filter((p) =>
      match([p.hostName, p.ip, p.os, p.dnsName, p.via, p.relay])
    );

    const rows = [];

    if (selfMatched) {
      const s = data.self;
      rows.push(`
        <div class="device-row-wrap" role="listitem">
          <div class="device-row" data-expand="__self__" tabindex="0" role="button">
            <span class="os-badge os-nas">${window.TSIcons.osSVG("nas")}</span>
            <span class="row-main">
              <span class="row-title-line">
                <span class="row-name privacy-target">${esc(s.hostName)}</span>
              </span>
              <span class="row-ip privacy-target tabular">${esc(s.ip)}</span>
            </span>
            <span class="row-right">
              <span class="row-self-badge">本机</span>
              <span class="copy-group">
                ${copyChipHTML(s.ip, "IP", "IP", "复制 IP")}
                ${s.dnsName ? copyChipHTML(s.dnsName, "MagicDNS", "DNS", "复制 MagicDNS") : ""}
              </span>
            </span>
          </div>
          ${
            state.expandedId === "__self__"
              ? `<div class="device-detail">
                  <div class="detail-item"><span class="detail-label">MagicDNS</span><span class="detail-val privacy-target">${esc(s.dnsName || "-")}</span></div>
                  ${s.osHostName ? `<div class="detail-item"><span class="detail-label">OS 主机名</span><span class="detail-val privacy-target">${esc(s.osHostName)}</span></div>` : ""}
                  <div class="detail-item"><span class="detail-label">系统 / Tailscale</span><span class="detail-val">${esc(s.os || "-")} · ${esc(s.version || "-")}</span></div>
                  <div class="detail-item"><span class="detail-label">默认 DERP</span><span class="detail-val">${esc(s.relay || "-")}</span></div>
                  <div class="detail-item"><span class="detail-label">AllowedIPs</span><span class="detail-val">${esc((s.allowedIPs || []).join(", ") || "-")}</span></div>
                </div>`
              : ""
          }
        </div>
      `);
    }

    for (const p of filteredPeers) {
      const osKind = window.TSIcons.osKind(p.os, false);
      const meta = connMeta(p.connectionType, p.via);
      const isExpanded = state.expandedId === p.id;
      rows.push(`
        <div class="device-row-wrap" role="listitem">
          <div class="device-row ${p.online ? "" : "is-offline"}" data-expand="${esc(p.id)}" tabindex="0" role="button">
            <span class="os-badge os-${osKind}">${window.TSIcons.osSVG(osKind)}</span>
            <span class="row-main">
              <span class="row-title-line">
                <span class="row-name privacy-target">${esc(p.hostName)}</span>
                <span class="conn-tag ${meta.cls}">${esc(meta.text)}</span>
              </span>
              <span class="row-ip privacy-target tabular">${esc(p.ip)}</span>
            </span>
            <span class="row-right">
              ${p.online ? signalHTML(p) : `<span class="row-offline-label">离线</span>`}
              <span class="copy-group">
                ${copyChipHTML(p.ip, "IP", "IP", `复制 ${p.hostName} IP`)}
                ${p.dnsName ? copyChipHTML(p.dnsName, "MagicDNS", "DNS", `复制 ${p.hostName} MagicDNS`) : ""}
              </span>
            </span>
          </div>
          ${
            isExpanded
              ? `<div class="device-detail">
                  <div class="detail-item"><span class="detail-label">MagicDNS</span><span class="detail-val privacy-target">${esc(p.dnsName || "-")}</span></div>
                  ${p.osHostName ? `<div class="detail-item"><span class="detail-label">OS 主机名</span><span class="detail-val privacy-target">${esc(p.osHostName)}</span></div>` : ""}
                  <div class="detail-item"><span class="detail-label">系统 / 区域</span><span class="detail-val">${esc(p.os || "-")} · ${esc(p.relay || "-")}</span></div>
                  <div class="detail-item"><span class="detail-label">直连端点 / 中继</span><span class="detail-val">${esc(p.curAddr || p.peerRelay || "经 DERP 中继")}</span></div>
                  <div class="detail-item"><span class="detail-label">累计流量 (Rx / Tx)</span><span class="detail-val">${esc(formatBytes(p.rxBytes))} / ${esc(formatBytes(p.txBytes))}</span></div>
                  <div class="detail-item"><span class="detail-label">AllowedIPs</span><span class="detail-val">${esc((p.allowedIPs || []).join(", ") || "-")}</span></div>
                  <div class="detail-item"><span class="detail-label">最近在线</span><span class="detail-val">${esc(p.online ? "当前在线" : formatRelativeTime(p.lastSeen))}</span></div>
                </div>`
              : ""
          }
        </div>
      `);
    }

    dom.deviceList.innerHTML = rows.length
      ? rows.join("")
      : `<div class="empty-state">没有匹配「${esc(state.search)}」的设备</div>`;

    dom.deviceList.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        copyText(btn.getAttribute("data-copy"), btn.getAttribute("data-copy-label") || "IP", btn);
      });
    });

    dom.deviceList.querySelectorAll("[data-expand]").forEach((row) => {
      const toggle = () => {
        const id = row.getAttribute("data-expand");
        state.expandedId = state.expandedId === id ? null : id;
        renderDevices(state.data);
      };
      row.addEventListener("click", toggle);
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggle();
        }
      });
    });
  }

  function renderAll(data) {
    state.data = data;
    dom.liveText.textContent = data.mode === "mock" ? "只读 · 演示" : "只读";
    dom.liveDot.classList.remove("is-error");
    dom.errorBanner.hidden = true;

    renderOverview(data);
    renderDevices(data);
    topo.setData(data);
  }

  function setPingingUI(flag) {
    state.pinging = flag;
    dom.btnPingAll.disabled = flag;
    dom.btnTopoPing.disabled = flag;
    dom.btnSettingsPingNow.disabled = flag;
    dom.pingAllLabel.textContent = flag ? "测速中..." : "全部测速";
    dom.btnPingAll.classList.toggle("is-spinning", flag);
    dom.btnTopoPing.classList.toggle("is-spinning", flag);
    dom.btnSettingsPingNow.classList.toggle("is-spinning", flag);
  }

  async function fetchDashboard(manual = false) {
    if (manual) dom.btnRefresh.classList.add("is-spinning");
    try {
      const res = await fetch("/api/dashboard", { cache: "no-store" });
      const payload = await res.json();
      if (!res.ok) {
        throw new Error(payload.error || "接口暂不可用");
      }
      renderAll(payload);
    } catch (err) {
      dom.liveDot.classList.add("is-error");
      dom.errorBannerText.textContent = err.message || "无法连接后端服务";
      dom.errorBanner.hidden = false;
    } finally {
      if (manual) setTimeout(() => dom.btnRefresh.classList.remove("is-spinning"), 260);
    }
  }

  async function triggerPingAll(silent = false) {
    if (state.pinging) return;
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

  // Events
  dom.navBtns.forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.view));
  });

  dom.heroOnlineBtn.addEventListener("click", () => setView("devices"));

  dom.heroIpCopy.addEventListener("click", () => {
    if (state.data?.self?.ip) copyText(state.data.self.ip, "本机 IP");
  });
  dom.heroDns.addEventListener("click", () => {
    if (state.data?.self?.dnsName) copyText(state.data.self.dnsName, "本机 MagicDNS");
  });

  dom.btnPrivacy.addEventListener("click", () => {
    state.privacy = !state.privacy;
    dom.shell.classList.toggle("privacy-mode", state.privacy);
    dom.btnPrivacy.classList.toggle("is-active", state.privacy);
    dom.btnPrivacy.setAttribute("aria-pressed", String(state.privacy));
    dom.btnPrivacy.innerHTML = state.privacy ? window.TSIcons.ui["eye-off"] : window.TSIcons.ui.eye;
    topo.setPrivacy(state.privacy);
  });

  dom.btnRefresh.addEventListener("click", () => fetchDashboard(true));
  dom.deviceSearch.addEventListener("input", (e) => {
    state.search = e.target.value;
    if (state.data) renderDevices(state.data);
  });

  dom.btnPingAll.addEventListener("click", () => triggerPingAll(false));
  dom.btnTopoPing.addEventListener("click", () => triggerPingAll(false));
  dom.btnSettingsPingNow.addEventListener("click", () => triggerPingAll(false));
  dom.btnTopoZoomIn.addEventListener("click", () => topo.zoomBy(1.2));
  dom.btnTopoZoomOut.addEventListener("click", () => topo.zoomBy(0.82));
  dom.btnTopoReset.addEventListener("click", () => topo.resetView());

  dom.popoverClose.addEventListener("click", closePopover);
  dom.popover.addEventListener("click", (e) => {
    if (e.target === dom.popover) closePopover();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dom.popover.dataset.open === "true") closePopover();
  });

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
      dom.selectedFileName.textContent = state.selectedFile.name;
      dom.selectedFileSize.textContent = formatBytes(state.selectedFile.size);
    } else {
      dom.dropEmpty.hidden = false;
      dom.dropSelected.hidden = true;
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
    if (!state.targets.some((t) => t.id === state.selectedTargetId)) {
      state.selectedTargetId = state.targets[0].id;
    }
    dom.fileTargets.innerHTML = state.targets
      .map((t) => {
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
      })
      .join("");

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
      dom.inboxList.innerHTML = `<div class="empty-state" style="padding:26px 16px">收件箱为空，其他设备用 Taildrop 发来的文件会显示在这里</div>`;
      return;
    }

    dom.inboxList.innerHTML = state.inbox
      .map((f) => {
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
      })
      .join("");

    dom.inboxList.querySelectorAll("[data-download]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const name = btn.getAttribute("data-download");
        const url = `/api/files/download/${encodeURIComponent(name)}`;
        const a = document.createElement("a");
        a.href = url;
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
    try {
      const res = await fetch("/api/files/targets", { cache: "no-store" });
      if (!res.ok) return;
      const payload = await res.json();
      state.targets = payload.targets || [];
      renderFileTargets();
    } catch {
      // Keep previous list on transient error
    }
  }

  async function fetchFileInbox(manual = false) {
    if (manual) dom.btnRefreshInbox.classList.add("is-spinning");
    try {
      const res = await fetch("/api/files/inbox", { cache: "no-store" });
      if (!res.ok) return;
      const payload = await res.json();
      state.inbox = payload.files || [];
      state.saveEnabled = Boolean(payload.saveEnabled);
      if (payload.maxUploadBytes) state.maxUploadBytes = payload.maxUploadBytes;
      renderInbox();
    } catch {
      // Silent retry next cycle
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
    // Append targetId before file so streaming multipart parser knows target immediately.
    fd.append("targetId", state.selectedTargetId);
    fd.append("file", state.selectedFile, state.selectedFile.name);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/files/send");

    xhr.upload.addEventListener("progress", (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.min(99, Math.round((e.loaded / e.total) * 100));
      dom.sendProgressPct.textContent = `${pct}%`;
      dom.sendProgressBar.style.width = `${pct}%`;
      if (pct >= 99) {
        dom.sendProgressText.textContent = "正在通过 Taildrop 推送...";
      }
    });

    xhr.addEventListener("load", () => {
      state.sending = false;
      let payload = {};
      try {
        payload = JSON.parse(xhr.responseText || "{}");
      } catch {
        // ignore
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        const sentName = payload.filename || state.selectedFile.name;
        dom.sendProgressPct.textContent = "100%";
        dom.sendProgressBar.style.width = "100%";
        setSelectedFile(null);
        showSendStatus(`已发送：${sentName}`);
        showToast(`Taildrop 发送成功`);
        setTimeout(() => {
          dom.sendProgressWrap.hidden = true;
        }, 1200);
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

  dom.dropZone.addEventListener("click", (e) => {
    if (e.target.closest("#btn-clear-file")) return;
    dom.fileInput.click();
  });
  dom.dropZone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      dom.fileInput.click();
    }
  });
  dom.fileInput.addEventListener("change", () => {
    setSelectedFile(dom.fileInput.files?.[0] || null);
  });
  dom.btnClearFile.addEventListener("click", (e) => {
    e.stopPropagation();
    setSelectedFile(null);
  });
  ["dragenter", "dragover"].forEach((evt) => {
    dom.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      dom.dropZone.classList.add("is-dragover");
    });
  });
  ["dragleave", "drop"].forEach((evt) => {
    dom.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      dom.dropZone.classList.remove("is-dragover");
    });
  });
  dom.dropZone.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) setSelectedFile(file);
  });
  dom.btnSendFile.addEventListener("click", sendSelectedFile);
  dom.btnRefreshInbox.addEventListener("click", () => {
    fetchFileTargets();
    fetchFileInbox(true);
  });

  // Ping Settings & Scheduler
  function savePingPrefs() {
    try {
      localStorage.setItem(PING_PREFS_KEY, JSON.stringify(state.pingPrefs));
    } catch {
      // ignore storage errors
    }
  }

  function renderPingPrefs() {
    const p = state.pingPrefs;
    dom.pingStrategySummary.textContent = formatPingSummary(p);
    dom.pingModeBtns.forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.pingMode === p.mode);
    });
    dom.pingIntervalSection.hidden = p.mode === "manual";
    dom.pingIntervalValue.value = String(p.value);
    dom.pingIntervalUnit.value = p.unit;
    const currentKey = `${p.value}:${p.unit}`;
    dom.presetChips.forEach((chip) => {
      chip.classList.toggle("is-active", chip.dataset.preset === currentKey);
    });
  }

  function resetPingTimer() {
    clearInterval(state.pingTimer);
    state.pingTimer = 0;
    if (state.pingPrefs.mode !== "auto") return;
    const intervalMs = pingPrefsIntervalMs(state.pingPrefs);
    state.pingTimer = setInterval(() => {
      if (!document.hidden) triggerPingAll(true);
    }, intervalMs);
  }

  dom.pingModeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      state.pingPrefs.mode = btn.dataset.pingMode === "manual" ? "manual" : "auto";
      savePingPrefs();
      renderPingPrefs();
      resetPingTimer();
    });
  });

  function applyCustomInterval() {
    const val = Math.max(1, Math.min(999, Math.floor(Number(dom.pingIntervalValue.value) || 60)));
    state.pingPrefs.value = val;
    state.pingPrefs.unit = dom.pingIntervalUnit.value;
    savePingPrefs();
    renderPingPrefs();
    resetPingTimer();
  }

  dom.pingIntervalValue.addEventListener("change", applyCustomInterval);
  dom.pingIntervalUnit.addEventListener("change", applyCustomInterval);

  dom.presetChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      const [v, u] = chip.dataset.preset.split(":");
      state.pingPrefs.mode = "auto";
      state.pingPrefs.value = Number(v);
      state.pingPrefs.unit = u;
      savePingPrefs();
      renderPingPrefs();
      resetPingTimer();
    });
  });

  // Custom ACL STUN / DERP Nodes (rendered on both Devices and Settings)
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
    if (!state.stunNodes.length) {
      listEl.innerHTML = `<div class="empty-state" style="padding:22px 16px">未检测到 ACL 自定义 STUN / DERP 服务器</div>`;
      return;
    }
    listEl.innerHTML = state.stunNodes
      .map((n) => {
        const tag = n.stunOnly ? "STUNOnly" : "DERP+STUN";
        const regionLabel = n.regionName || n.regionCode || `Region ${n.regionId}`;
        return `
          <div class="inbox-row" role="listitem">
            <span class="inbox-file-icon stun-icon">${window.TSIcons.ui.server}</span>
            <div class="inbox-info">
              <div class="row-title-line">
                <span class="inbox-name privacy-target">${esc(regionLabel)}</span>
                <span class="stun-badge">${esc(tag)}</span>
              </div>
              <div class="inbox-meta tabular privacy-target">${esc(n.hostName)}:${esc(n.port)} · #${esc(n.regionId)}</div>
            </div>
            <div class="inbox-actions">
              ${stunStatusHTML(n)}
            </div>
          </div>`;
      })
      .join("");
  }

  function renderSTUN() {
    renderSTUNInto(dom.devicesStunCount, dom.devicesStunList);
    renderSTUNInto(dom.settingsStunCount, dom.settingsStunList);
  }

  async function fetchSTUN() {
    try {
      const res = await fetch("/api/stun", { cache: "no-store" });
      if (!res.ok) return;
      const payload = await res.json();
      state.stunNodes = payload.nodes || [];
      renderSTUN();
    } catch {
      // ignore transient errors
    }
  }

  async function probeSTUN(silent = false) {
    if (state.stunProbing) return;
    state.stunProbing = true;
    dom.stunProbeBtns.forEach((b) => {
      b.disabled = true;
      b.classList.add("is-spinning");
    });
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
      dom.stunProbeBtns.forEach((b) => {
        b.disabled = false;
        b.classList.remove("is-spinning");
      });
    }
  }

  dom.stunProbeBtns.forEach((b) => b.addEventListener("click", () => probeSTUN(false)));

  // 3-State Theme Switcher (system / light / dark)
  const THEME_PREFS_KEY = "ts_dash_theme";
  const themeBtns = Array.from(document.querySelectorAll("[data-theme-pref]"));
  const metaThemeColor = document.getElementById("meta-theme-color");
  const systemDarkMQ = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  function loadThemePref() {
    try {
      const v = localStorage.getItem(THEME_PREFS_KEY);
      if (v === "light" || v === "dark" || v === "system") return v;
    } catch {
      // ignore
    }
    return "system";
  }

  function applyTheme(pref) {
    const isDark = pref === "dark" || (pref === "system" && Boolean(systemDarkMQ?.matches));
    const resolved = isDark ? "dark" : "light";
    document.documentElement.dataset.theme = resolved;
    if (metaThemeColor) {
      metaThemeColor.setAttribute("content", isDark ? "#0b0f17" : "#f6f7f9");
    }
    themeBtns.forEach((btn) => {
      const active = btn.dataset.themePref === pref;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  }

  let currentThemePref = loadThemePref();
  applyTheme(currentThemePref);

  themeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      currentThemePref = btn.dataset.themePref || "system";
      try {
        localStorage.setItem(THEME_PREFS_KEY, currentThemePref);
      } catch {
        // ignore
      }
      applyTheme(currentThemePref);
    });
  });

  if (systemDarkMQ?.addEventListener) {
    systemDarkMQ.addEventListener("change", () => {
      if (currentThemePref === "system") applyTheme("system");
    });
  }

  // Initial route from hash
  const initialHash = location.hash.replace("#", "");
  if (initialHash === "devices" || initialHash === "topology" || initialHash === "files" || initialHash === "settings") {
    setView(initialHash);
  }

  renderPingPrefs();
  resetPingTimer();

  // First fetch + 2s polling (status/traffic only; pings follow user settings)
  fetchDashboard(false).then(() => {
    if (state.pingPrefs.mode === "auto") {
      triggerPingAll(true);
    }
  });
  fetchSTUN().then(() => {
    if (state.stunNodes.length > 0 && state.pingPrefs.mode === "auto") {
      probeSTUN(true);
    }
  });
  fetchFileInbox(false);
  state.pollTimer = setInterval(() => {
    if (!document.hidden) {
      fetchDashboard(false);
      if (state.view === "files") {
        fetchFileInbox(false);
      }
    }
  }, POLL_INTERVAL_MS);
})();
