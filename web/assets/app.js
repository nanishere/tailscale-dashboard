(() => {
  const POLL_INTERVAL_MS = 2000;

  const state = {
    view: "overview",
    data: null,
    search: "",
    expandedId: null,
    privacy: false,
    pinging: false,
    toastTimer: 0,
    pollTimer: 0,
  };

  const dom = {
    shell: document.getElementById("app"),
    navBtns: Array.from(document.querySelectorAll(".nav-btn")),
    views: {
      overview: document.getElementById("view-overview"),
      devices: document.getElementById("view-devices"),
      topology: document.getElementById("view-topology"),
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

  function signalHTML(ms) {
    const info = latencyClassAndBars(ms);
    if (typeof ms !== "number") {
      return `<div class="latency-pill"><span class="lat-text">测速中</span></div>`;
    }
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

  function showToast(msg) {
    clearTimeout(state.toastTimer);
    dom.toast.textContent = msg;
    dom.toast.hidden = false;
    state.toastTimer = setTimeout(() => {
      dom.toast.hidden = true;
    }, 1800);
  }

  async function copyText(text, label = "IP") {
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

    const items = [];
    if (isSelf) {
      items.push({ label: "节点类型", val: "本机 (只读监控)" });
      items.push({ label: "系统 / 版本", val: `${node.os || "-"} / ${node.version || "-"}` });
      items.push({ label: "状态", val: node.backendState || "Running" });
      items.push({ label: "默认 DERP", val: node.relay || "-" });
      if (node.dnsName) items.push({ label: "MagicDNS", val: node.dnsName, full: true });
      if (node.allowedIPs?.length) items.push({ label: "AllowedIPs", val: node.allowedIPs.join(", "), full: true });
    } else {
      const meta = connMeta(node.connectionType, node.via);
      items.push({ label: "连接方式", val: meta.text });
      items.push({
        label: "延迟",
        val: node.online && typeof node.latencyMs === "number" ? `${node.latencyMs.toFixed(1)} ms` : node.online ? "测速中" : "离线",
      });
      items.push({ label: "系统", val: node.os || "-" });
      items.push({ label: "DERP 区域", val: node.relay || "-" });
      if (node.curAddr) items.push({ label: "直连端点", val: node.curAddr, full: true });
      if (node.peerRelay) items.push({ label: "对等中继", val: node.peerRelay, full: true });
      items.push({ label: "累计接收 (Rx)", val: formatBytes(node.rxBytes) });
      items.push({ label: "累计发送 (Tx)", val: formatBytes(node.txBytes) });
      if (node.dnsName) items.push({ label: "MagicDNS", val: node.dnsName, full: true });
      if (node.allowedIPs?.length) items.push({ label: "AllowedIPs", val: node.allowedIPs.join(", "), full: true });
      if (!node.online && node.lastSeen) items.push({ label: "最近在线", val: formatRelativeTime(node.lastSeen), full: true });
    }

    dom.popoverBody.innerHTML = items
      .map(
        (it) => `
        <div class="detail-item ${it.full ? "popover-full" : ""}">
          <span class="detail-label">${esc(it.label)}</span>
          <span class="detail-val">${esc(it.val)}</span>
        </div>`
      )
      .join("");

    dom.popover.hidden = false;
  }

  function closePopover() {
    dom.popover.hidden = true;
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
        const latText =
          p.online && typeof p.latencyMs === "number"
            ? `${Math.round(p.latencyMs * 10) / 10} ms`
            : p.online
            ? "测速中"
            : "";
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
              <button type="button" class="copy-icon-btn" data-copy="${esc(s.ip)}" aria-label="复制本机 IP" title="复制 IP">
                ${window.TSIcons.ui.copy}
              </button>
            </span>
          </div>
          ${
            state.expandedId === "__self__"
              ? `<div class="device-detail">
                  <div class="detail-item"><span class="detail-label">MagicDNS</span><span class="detail-val privacy-target">${esc(s.dnsName || "-")}</span></div>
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
              ${p.online ? signalHTML(p.latencyMs) : `<span class="row-offline-label">离线</span>`}
              <button type="button" class="copy-icon-btn" data-copy="${esc(p.ip)}" aria-label="复制 ${esc(p.hostName)} IP" title="复制 IP">
                ${window.TSIcons.ui.copy}
              </button>
            </span>
          </div>
          ${
            isExpanded
              ? `<div class="device-detail">
                  <div class="detail-item"><span class="detail-label">MagicDNS</span><span class="detail-val privacy-target">${esc(p.dnsName || "-")}</span></div>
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
        copyText(btn.getAttribute("data-copy"), "IP");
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
    dom.pingAllLabel.textContent = flag ? "测速中..." : "全部测速";
    dom.btnPingAll.classList.toggle("is-spinning", flag);
    dom.btnTopoPing.classList.toggle("is-spinning", flag);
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

  async function triggerPingAll() {
    if (state.pinging) return;
    setPingingUI(true);
    try {
      const res = await fetch("/api/ping", { method: "POST" });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "测速失败");
      renderAll(payload);
      showToast("已完成在线设备测速");
    } catch (err) {
      showToast(err.message || "测速失败");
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

  dom.btnPingAll.addEventListener("click", triggerPingAll);
  dom.btnTopoPing.addEventListener("click", triggerPingAll);
  dom.btnTopoZoomIn.addEventListener("click", () => topo.zoomBy(1.2));
  dom.btnTopoZoomOut.addEventListener("click", () => topo.zoomBy(0.82));
  dom.btnTopoReset.addEventListener("click", () => topo.resetView());

  dom.popoverClose.addEventListener("click", closePopover);
  dom.popover.addEventListener("click", (e) => {
    if (e.target === dom.popover) closePopover();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !dom.popover.hidden) closePopover();
  });

  // Initial route from hash
  const initialHash = location.hash.replace("#", "");
  if (initialHash === "devices" || initialHash === "topology") {
    setView(initialHash);
  }

  // First fetch + 2s polling
  fetchDashboard(false);
  state.pollTimer = setInterval(() => {
    if (!document.hidden) fetchDashboard(false);
  }, POLL_INTERVAL_MS);
})();
