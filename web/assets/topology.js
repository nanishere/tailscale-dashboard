(() => {
  const RING_MARKS = [
    { ms: 10, label: "10 ms", r: 0.30 },
    { ms: 50, label: "50 ms", r: 0.56 },
    { ms: 200, label: "200 ms", r: 0.80 },
  ];

  function latencyToNormRadius(peer, isMobile) {
    const inner = isMobile ? 0.34 : 0.28;
    if (!peer.online) return 0.92;
    if (peer.connectionType === "online") return 0.56;
    const ms = typeof peer.latencyMs === "number" ? peer.latencyMs : peer.connectionType === "direct" ? 26 : 92;
    if (ms <= 10) return inner + (ms / 10) * 0.08;
    if (ms <= 50) return 0.36 + ((ms - 10) / 40) * 0.20;
    if (ms <= 200) return 0.56 + ((ms - 50) / 150) * 0.24;
    return Math.min(0.88, 0.80 + (ms - 200) / 800);
  }

  function stunToNormRadius(node, isMobile) {
    const inner = isMobile ? 0.34 : 0.28;
    if (node.status !== "ok" || typeof node.latencyMs !== "number") return 0.94;
    const ms = node.latencyMs;
    if (ms <= 10) return inner + (ms / 10) * 0.08;
    if (ms <= 50) return 0.36 + ((ms - 10) / 40) * 0.20;
    if (ms <= 200) return 0.56 + ((ms - 50) / 150) * 0.24;
    return Math.min(0.88, 0.80 + (ms - 200) / 800);
  }

  function hashAngle(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h) % 360;
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    const cr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + cr, y);
    ctx.lineTo(x + w - cr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + cr);
    ctx.lineTo(x + w, y + h - cr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - cr, y + h);
    ctx.lineTo(x + cr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - cr);
    ctx.lineTo(x, y + cr);
    ctx.quadraticCurveTo(x, y, x + cr, y);
    ctx.closePath();
  }

  function drawHexagon(ctx, cx, cy, r) {
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 3) * i - Math.PI / 6;
      const x = cx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }

  class TopologyRenderer {
    constructor(canvas, tooltip, onSelectNode) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.tooltip = tooltip;
      this.onSelectNode = onSelectNode;

      this.data = null;
      this.stunNodes = [];
      this.privacy = false;
      this.nodes = [];
      this.hoveredId = null;

      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
      this.dragging = false;
      this.dragMoved = false;
      this.lastX = 0;
      this.lastY = 0;
      this.pointers = new Map();
      this.pinchDist = 0;
      this.pinchMidX = 0;
      this.pinchMidY = 0;

      this.width = 0;
      this.height = 0;
      this.dpr = 1;
      this.rafId = 0;
      this.lastNow = 0;
      this.visible = false;
      this.sweepActive = true;
      this.t = 0;
      this.cachedTheme = "";
      this.tokens = null;

      this.reducedMotionMQ = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
      this.reducedMotion = Boolean(this.reducedMotionMQ?.matches);
      if (this.reducedMotionMQ?.addEventListener) {
        this.reducedMotionMQ.addEventListener("change", (e) => {
          this.reducedMotion = e.matches;
          if (this.shouldAnimate()) this.startLoop();
          else {
            this.stopLoop();
            if (this.visible) this.render();
          }
        });
      }

      this.bindEvents();
      this.resize();
    }

    readTokens() {
      const curTheme = document.documentElement.dataset.theme || "dark";
      if (this.tokens && this.cachedTheme === curTheme) return this.tokens;
      this.cachedTheme = curTheme;
      const cs = getComputedStyle(document.documentElement);
      const get = (name, fb) => cs.getPropertyValue(name).trim() || fb;
      this.tokens = {
        isLight: curTheme === "light",
        bg: get("--bg", "#090c10"),
        surface: get("--bg-surface", "#10151d"),
        surfaceOffline: curTheme === "light" ? "#f1f5f9" : "#0c1017",
        border: get("--border", "rgba(148,163,184,0.13)"),
        borderStrong: get("--border-strong", "rgba(148,163,184,0.25)"),
        textPrimary: get("--text-primary", "#f1f5f9"),
        textSecondary: get("--text-secondary", "#94a3b8"),
        textMuted: get("--text-muted", "#8494a7"),
        accent: get("--accent", "#14b8a6"),
        accentStrong: get("--accent-strong", "#0f766e"),
        amber: get("--amber", "#f59e0b"),
        indigo: get("--indigo", "#818cf8"),
        offline: get("--offline", "#475569"),
        fontSans: get("--font-sans", "sans-serif"),
        fontMono: get("--font-mono", "monospace"),
      };
      return this.tokens;
    }

    shouldAnimate() {
      return this.visible && !this.reducedMotion && this.sweepActive;
    }

    requestStaticRender() {
      if (this.visible && !this.rafId) this.render();
    }

    setSweepActive(active) {
      const next = Boolean(active);
      if (this.sweepActive === next) return;
      this.sweepActive = next;
      if (this.shouldAnimate()) {
        this.startLoop();
      } else {
        this.stopLoop();
        if (this.visible) this.render();
      }
    }

    invalidateTheme() {
      this.cachedTheme = "";
      this.requestStaticRender();
    }

    connColor(type, tk) {
      switch (type) {
        case "direct":
        case "online":
          return tk.accent;
        case "relay":
          return tk.amber;
        case "peer-relay":
          return tk.indigo;
        default:
          return tk.offline;
      }
    }

    bindEvents() {
      const getPinchMetrics = () => {
        const pts = Array.from(this.pointers.values());
        const dx = pts[1].x - pts[0].x;
        const dy = pts[1].y - pts[0].y;
        return {
          dist: Math.hypot(dx, dy) || 1,
          midX: (pts[0].x + pts[1].x) / 2,
          midY: (pts[0].y + pts[1].y) / 2,
        };
      };

      this.canvas.addEventListener("pointerdown", (e) => {
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        try { this.canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        if (this.pointers.size === 2) {
          const m = getPinchMetrics();
          this.pinchDist = m.dist;
          this.pinchMidX = m.midX;
          this.pinchMidY = m.midY;
          this.dragging = false;
          this.dragMoved = true;
          this.hideTooltip();
        } else if (this.pointers.size === 1) {
          this.dragging = true;
          this.dragMoved = false;
          this.lastX = e.clientX;
          this.lastY = e.clientY;
        }
      });

      this.canvas.addEventListener("pointermove", (e) => {
        if (this.pointers.has(e.pointerId)) {
          this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        }
        if (this.pointers.size === 2) {
          const m = getPinchMetrics();
          if (this.pinchDist > 0) {
            const factor = m.dist / this.pinchDist;
            this.zoom = Math.max(0.65, Math.min(2.2, this.zoom * factor));
            this.panX += m.midX - this.pinchMidX;
            this.panY += m.midY - this.pinchMidY;
          }
          this.pinchDist = m.dist;
          this.pinchMidX = m.midX;
          this.pinchMidY = m.midY;
          this.dragMoved = true;
          this.hideTooltip();
          this.requestStaticRender();
          return;
        }
        if (this.dragging) {
          const dx = e.clientX - this.lastX;
          const dy = e.clientY - this.lastY;
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) this.dragMoved = true;
          this.panX += dx;
          this.panY += dy;
          this.lastX = e.clientX;
          this.lastY = e.clientY;
          this.hideTooltip();
          this.requestStaticRender();
          return;
        }
        this.updateHover(e.clientX, e.clientY);
      });

      const endPointer = (e, allowTap) => {
        const hadPointer = this.pointers.delete(e.pointerId);
        if (this.pointers.size === 1) {
          const rem = Array.from(this.pointers.values())[0];
          this.lastX = rem.x;
          this.lastY = rem.y;
          this.dragging = true;
          this.dragMoved = true;
          this.pinchDist = 0;
          return;
        }
        if (this.pointers.size === 0) {
          this.pinchDist = 0;
          if (allowTap && hadPointer && this.dragging && !this.dragMoved) {
            const hit = this.hitTest(e.clientX, e.clientY);
            if (hit && this.onSelectNode) this.onSelectNode(hit.raw, hit.isSelf, hit.kind === "stun");
          }
          this.dragging = false;
        }
      };

      this.canvas.addEventListener("pointerup", (e) => endPointer(e, true));
      this.canvas.addEventListener("pointercancel", (e) => endPointer(e, false));
      this.canvas.addEventListener("pointerleave", () => {
        this.hoveredId = null;
        this.hideTooltip();
        this.requestStaticRender();
      });

      this.canvas.addEventListener(
        "wheel",
        (e) => {
          e.preventDefault();
          this.zoomBy(e.deltaY < 0 ? 1.1 : 0.9);
        },
        { passive: false }
      );

      // Prevent iOS Safari native page pinch-zoom over the radar canvas.
      this.canvas.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });
      this.canvas.addEventListener("gesturechange", (e) => e.preventDefault(), { passive: false });

      window.addEventListener("resize", () => this.resize());
    }

    stopLoop() {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
        this.lastNow = 0;
      }
    }

    setVisible(v) {
      this.visible = v;
      if (v) {
        this.resize();
        if (this.shouldAnimate()) {
          this.startLoop();
        } else {
          this.stopLoop();
          this.render();
        }
      } else {
        this.stopLoop();
        this.hideTooltip();
      }
    }

    setPrivacy(enabled) {
      this.privacy = enabled;
      this.requestStaticRender();
    }

    setData(data) {
      this.data = data;
      this.layoutNodes();
      this.requestStaticRender();
    }

    setSTUNNodes(nodes) {
      this.stunNodes = Array.isArray(nodes) ? nodes : [];
      this.layoutNodes();
      this.requestStaticRender();
    }

    zoomBy(factor) {
      this.zoom = Math.max(0.65, Math.min(2.2, this.zoom * factor));
      this.requestStaticRender();
    }

    resetView() {
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
      this.requestStaticRender();
    }

    resize() {
      const rect = this.canvas.parentElement.getBoundingClientRect();
      this.width = Math.max(300, rect.width);
      this.height = Math.max(300, rect.height);
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.canvas.width = Math.round(this.width * this.dpr);
      this.canvas.height = Math.round(this.height * this.dpr);
      this.canvas.style.width = `${this.width}px`;
      this.canvas.style.height = `${this.height}px`;
      this.layoutNodes();
      this.requestStaticRender();
    }

    layoutNodes() {
      const peers = this.data?.peers || [];
      const stuns = this.stunNodes || [];
      if (!peers.length && !stuns.length) {
        this.nodes = [];
        return;
      }
      const total = peers.length + stuns.length;
      const isMobile = this.width <= 780;
      const step = 360 / Math.max(total, 1);

      const peerItems = peers.map((peer, idx) => {
        const base = -140 + idx * step;
        const jitter = (hashAngle(peer.id || peer.hostName) % 12) - 6;
        return {
          id: peer.id,
          kind: "peer",
          raw: peer,
          isSelf: false,
          normR: latencyToNormRadius(peer, isMobile),
          angle: ((base + jitter) * Math.PI) / 180,
          sx: 0,
          sy: 0,
          w: isMobile ? 104 : 132,
          h: isMobile ? 28 : 31,
        };
      });

      const stunItems = stuns.map((s, idx) => {
        const base = -140 + (peers.length + idx) * step;
        const jitter = (hashAngle(s.key || s.regionCode || s.regionName) % 10) - 5;
        return {
          id: `stun:${s.key || s.regionId}`,
          kind: "stun",
          raw: s,
          isSelf: false,
          normR: stunToNormRadius(s, isMobile),
          angle: ((base + jitter) * Math.PI) / 180,
          sx: 0,
          sy: 0,
          w: isMobile ? 104 : 132,
          h: isMobile ? 28 : 31,
        };
      });

      this.nodes = peerItems.concat(stunItems);
    }

    startLoop() {
      if (this.rafId || !this.shouldAnimate()) return;
      this.lastNow = performance.now();
      const step = (now) => {
        if (!this.shouldAnimate()) {
          this.rafId = 0;
          return;
        }
        const dt = Math.min(0.05, Math.max(0, (now - this.lastNow) / 1000));
        this.lastNow = now;
        this.t += dt;
        this.render();
        this.rafId = requestAnimationFrame(step);
      };
      this.rafId = requestAnimationFrame(step);
    }

    render() {
      const ctx = this.ctx;
      const w = this.width;
      const h = this.height;
      const tk = this.readTokens();
      const isLight = tk.isLight;
      const isMobile = w <= 780;

      ctx.save();
      ctx.scale(this.dpr, this.dpr);
      ctx.clearRect(0, 0, w, h);

      const cx = w / 2 + this.panX;
      const cy = h / 2 + this.panY - (isMobile ? 28 : 4);
      const maxR = Math.min(w * (isMobile ? 0.38 : 0.40), h * (isMobile ? 0.32 : 0.40), 340) * this.zoom;

      // 1. Subtle ambient teal core glow
      const glow = ctx.createRadialGradient(cx, cy, 4, cx, cy, maxR * 0.72);
      if (isLight) {
        glow.addColorStop(0, "rgba(13, 148, 136, 0.12)");
        glow.addColorStop(1, "rgba(244, 245, 247, 0)");
      } else {
        glow.addColorStop(0, "rgba(20, 184, 166, 0.18)");
        glow.addColorStop(0.5, "rgba(20, 184, 166, 0.04)");
        glow.addColorStop(1, "rgba(9, 12, 16, 0)");
      }
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, h);

      // 2. Rotating radar sweep cone (active only during auto mode or ongoing probe)
      if (!this.reducedMotion && this.sweepActive) {
        const sweepAngle = (this.t * 0.55) % (Math.PI * 2);
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(sweepAngle);
        const cone = ctx.createLinearGradient(0, 0, maxR, 0);
        cone.addColorStop(0, isLight ? "rgba(13, 148, 136, 0.10)" : "rgba(20, 184, 166, 0.13)");
        cone.addColorStop(1, "rgba(20, 184, 166, 0)");
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, maxR, -0.28, 0.02);
        ctx.closePath();
        ctx.fillStyle = cone;
        ctx.fill();
        ctx.restore();
      }

      // 3. Hairline concentric radar rings + 90° crosshairs + outer compass ticks
      const ringStroke = isLight ? "rgba(15, 23, 42, 0.10)" : "rgba(148, 163, 184, 0.15)";
      const ringDashStroke = isLight ? "rgba(15, 23, 42, 0.06)" : "rgba(148, 163, 184, 0.09)";

      ctx.save();
      ctx.strokeStyle = ringDashStroke;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 5]);
      ctx.beginPath();
      ctx.moveTo(cx - maxR - 14, cy);
      ctx.lineTo(cx + maxR + 14, cy);
      ctx.moveTo(cx, cy - maxR - 14);
      ctx.lineTo(cx, cy + maxR + 14);
      ctx.stroke();
      ctx.restore();

      ctx.save();
      for (let i = 0; i < 72; i++) {
        const a = (i / 72) * Math.PI * 2;
        const major = i % 6 === 0;
        const r1 = maxR + (major ? 4 : 6);
        const r2 = maxR + (major ? 12 : 10);
        ctx.strokeStyle = major
          ? (isLight ? "rgba(15, 23, 42, 0.22)" : "rgba(148, 163, 184, 0.30)")
          : (isLight ? "rgba(15, 23, 42, 0.09)" : "rgba(148, 163, 184, 0.12)");
        ctx.lineWidth = major ? 1.3 : 1;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
        ctx.stroke();
      }
      ctx.restore();

      const labelAngle = -Math.PI / 4;
      for (const mark of RING_MARKS) {
        const rr = maxR * mark.r;
        ctx.beginPath();
        ctx.arc(cx, cy, rr, 0, Math.PI * 2);
        ctx.strokeStyle = ringStroke;
        ctx.lineWidth = 1;
        ctx.stroke();

        const lx = cx + Math.cos(labelAngle) * rr;
        const ly = cy + Math.sin(labelAngle) * rr;
        ctx.font = `600 10px ${tk.fontMono}`;
        const tw = ctx.measureText(mark.label).width + 8;
        ctx.fillStyle = tk.bg;
        drawRoundedRect(ctx, lx - tw / 2, ly - 8, tw, 16, 4);
        ctx.fill();
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = tk.textMuted;
        ctx.fillText(mark.label, lx, ly);
      }

      const stunRegionCounts = new Map();
      for (const s of this.stunNodes || []) {
        stunRegionCounts.set(s.regionId, (stunRegionCounts.get(s.regionId) || 0) + 1);
      }

      // Compute peer & STUN capsule dimensions & positions before separation
      for (const n of this.nodes) {
        const isStun = n.kind === "stun";
        const p = n.raw;
        const stunMulti = isStun && (stunRegionCounts.get(p.regionId) || 0) > 1 && p.nodeName;
        const name = this.privacy ? "••••" : isStun ? (stunMulti ? p.nodeName : (p.regionCode || p.regionName || `#${p.regionId}`)) : p.hostName;
        const lat = isStun
          ? p.status === "ok" && typeof p.latencyMs === "number"
            ? `${p.latencyMs < 10 ? p.latencyMs.toFixed(1) : Math.round(p.latencyMs)} ms`
            : p.status === "probing"
            ? "测速中"
            : p.status === "timeout"
            ? "超时"
            : "--"
          : !p.online
          ? "离线"
          : p.connectionType === "online"
          ? "在线"
          : typeof p.latencyMs === "number"
          ? `${p.latencyMs < 10 ? p.latencyMs.toFixed(1) : Math.round(p.latencyMs)} ms`
          : p.pingStatus === "pinging"
          ? "测速中"
          : p.pingStatus === "timeout"
          ? "超时"
          : "--";
        const maxPillW = isMobile ? 172 : 216;
        ctx.font = `600 ${isMobile ? 10 : 10.5}px ${tk.fontMono}`;
        const latW = ctx.measureText(lat).width;
        ctx.font = `600 ${isMobile ? 10.5 : 11.5}px ${tk.fontSans}`;
        const maxNameW = Math.max(42, maxPillW - (21 + 10 + latW + 11));
        let displayName = name;
        let nameW = ctx.measureText(displayName).width;
        if (nameW > maxNameW) {
          while (displayName.length > 2 && ctx.measureText(`${displayName}…`).width > maxNameW) {
            displayName = displayName.slice(0, -1);
          }
          displayName = `${displayName}…`;
          nameW = ctx.measureText(displayName).width;
        }
        n._labelName = displayName;
        n._labelLat = lat;
        n.w = Math.min(maxPillW, Math.max(84, 21 + nameW + 10 + latW + 11));
        n.h = isMobile ? 28 : 31;
        n.sx = cx + Math.cos(n.angle) * maxR * n.normR;
        n.sy = cy + Math.sin(n.angle) * maxR * n.normR;
      }

      const hexR = isMobile ? 24 : 28;
      for (let iter = 0; iter < 24; iter++) {
        for (const n of this.nodes) {
          const dx = n.sx - cx;
          const dy = n.sy - cy;
          const reqX = hexR + n.w / 2 + 12;
          const reqY = hexR + n.h / 2 + (dy >= 0 ? 32 : 12);
          if (Math.abs(dx) < reqX && Math.abs(dy) < reqY) {
            const dist = Math.hypot(dx, dy) || 1;
            n.sx += (dx / dist) * 6;
            n.sy += (dy / dist) * 6;
          }
        }
        for (let i = 0; i < this.nodes.length; i++) {
          for (let j = i + 1; j < this.nodes.length; j++) {
            const a = this.nodes[i];
            const b = this.nodes[j];
            const minX = (a.w + b.w) / 2 + 10;
            const minY = (a.h + b.h) / 2 + 10;
            const dx = b.sx - a.sx;
            const dy = b.sy - a.sy;
            if (Math.abs(dx) < minX && Math.abs(dy) < minY) {
              const dist = Math.hypot(dx, dy) || 1;
              const nx = dx / dist;
              const ny = dy / dist;
              a.sx -= nx * 4;
              a.sy -= ny * 4;
              b.sx += nx * 4;
              b.sy += ny * 4;
            }
          }
        }
      }

      if (this.zoom <= 1.05 && this.panX === 0) {
        for (const n of this.nodes) {
          const half = n.w / 2 + 8;
          n.sx = Math.max(half, Math.min(w - half, n.sx));
        }
      }

      // 4. Radial connection lines + moving signal pulses
      for (const n of this.nodes) {
        const isStun = n.kind === "stun";
        const p = n.raw;
        const isActive = isStun ? p.status === "ok" : p.online;
        const color = isStun
          ? p.status === "timeout"
            ? tk.amber
            : p.status === "ok"
            ? tk.indigo
            : tk.offline
          : this.connColor(p.connectionType, tk);
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(n.sx, n.sy);
        ctx.strokeStyle = color;
        ctx.globalAlpha = isActive ? (this.hoveredId === n.id ? 0.95 : 0.52) : (isStun && p.status === "timeout" ? 0.45 : 0.28);
        ctx.lineWidth = this.hoveredId === n.id ? 2 : 1.25;
        if (isStun) ctx.setLineDash([4, 4]);
        else if (p.connectionType === "relay") ctx.setLineDash([5, 5]);
        else if (p.connectionType === "peer-relay") ctx.setLineDash([3, 4]);
        else if (!p.online) ctx.setLineDash([2, 5]);
        ctx.stroke();

        if (isActive && !this.reducedMotion && this.sweepActive) {
          ctx.setLineDash([]);
          const speed = isStun ? 0.30 : p.connectionType === "direct" ? 0.45 : 0.26;
          const phase = (this.t * speed + hashAngle(n.id) / 360) % 1;
          ctx.fillStyle = color;
          ctx.globalAlpha = Math.sin(phase * Math.PI) * 0.95;
          ctx.beginPath();
          ctx.arc(cx + (n.sx - cx) * phase, cy + (n.sy - cy) * phase, 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      // 5. Center Self Hub (Teal rounded hexagon emblem)
      this.selfBox = { cx, cy, size: hexR * 2 };

      ctx.save();
      ctx.shadowColor = isLight ? "rgba(15, 118, 110, 0.30)" : "rgba(20, 184, 166, 0.55)";
      ctx.shadowBlur = 22;
      drawHexagon(ctx, cx, cy, hexR);
      const grad = ctx.createLinearGradient(cx - hexR, cy - hexR, cx + hexR, cy + hexR);
      grad.addColorStop(0, tk.accentStrong);
      grad.addColorStop(1, tk.accent);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();

      drawHexagon(ctx, cx, cy, hexR);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.45)";
      ctx.lineWidth = 1.2;
      ctx.stroke();

      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(cx - 6, cy, 2.1, 0, Math.PI * 2);
      ctx.arc(cx, cy, 2.1, 0, Math.PI * 2);
      ctx.arc(cx + 6, cy, 2.1, 0, Math.PI * 2);
      ctx.fill();

      const selfName = this.privacy ? "••••••" : (this.data?.self?.hostName || "NAS");
      ctx.font = `600 11.5px ${tk.fontSans}`;
      const selfW = ctx.measureText(selfName).width + 14;
      const selfY = cy + hexR + 6;
      ctx.fillStyle = tk.surface;
      ctx.strokeStyle = tk.border;
      drawRoundedRect(ctx, cx - selfW / 2, selfY, selfW, 20, 999);
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = tk.textPrimary;
      ctx.fillText(selfName, cx, selfY + 10.5);

      // 6. Peer & STUN Pill Capsules
      for (const n of this.nodes) {
        const isStun = n.kind === "stun";
        const p = n.raw;
        const isActive = isStun ? p.status === "ok" : p.online;
        const color = isStun
          ? p.status === "timeout"
            ? tk.amber
            : p.status === "ok"
            ? tk.indigo
            : tk.offline
          : this.connColor(p.connectionType, tk);
        const isHover = this.hoveredId === n.id;

        const x0 = n.sx - n.w / 2;
        const y0 = n.sy - n.h / 2;

        ctx.save();
        ctx.shadowColor = isHover ? color : isLight ? "rgba(15, 23, 42, 0.08)" : "rgba(0, 0, 0, 0.4)";
        ctx.shadowBlur = isHover ? 16 : 10;
        drawRoundedRect(ctx, x0, y0, n.w, n.h, 999);
        ctx.fillStyle = isActive || (isStun && p.status === "timeout") ? tk.surface : tk.surfaceOffline;
        ctx.fill();
        ctx.restore();

        drawRoundedRect(ctx, x0, y0, n.w, n.h, 999);
        ctx.strokeStyle = isHover ? color : isActive || (isStun && p.status === "timeout") ? color : tk.borderStrong;
        ctx.globalAlpha = isHover ? 1 : isActive ? 0.65 : 0.7;
        ctx.lineWidth = isHover ? 1.6 : 1.1;
        ctx.stroke();
        ctx.globalAlpha = 1;

        if (isStun) {
          ctx.save();
          ctx.translate(x0 + 12, n.sy);
          ctx.rotate(Math.PI / 4);
          ctx.fillStyle = color;
          ctx.fillRect(-3, -3, 6, 6);
          ctx.restore();
        } else {
          ctx.beginPath();
          ctx.arc(x0 + 12, n.sy, 3.2, 0, Math.PI * 2);
          ctx.fillStyle = color;
          ctx.fill();
        }

        ctx.font = `600 ${isMobile ? 10.5 : 11.5}px ${tk.fontSans}`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = isActive || (isStun && p.status === "timeout") ? tk.textPrimary : tk.textMuted;
        ctx.fillText(n._labelName, x0 + 21, n.sy + 0.5);

        ctx.font = `600 ${isMobile ? 10 : 10.5}px ${tk.fontMono}`;
        ctx.textAlign = "right";
        ctx.fillStyle = isActive || (isStun && p.status === "timeout") ? color : tk.textMuted;
        ctx.fillText(n._labelLat, x0 + n.w - 11, n.sy + 0.5);
      }

      ctx.restore();
    }

    hitTest(clientX, clientY) {
      const rect = this.canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;

      for (let i = this.nodes.length - 1; i >= 0; i--) {
        const n = this.nodes[i];
        if (Math.abs(x - n.sx) <= n.w / 2 + 4 && Math.abs(y - n.sy) <= n.h / 2 + 4) {
          return n;
        }
      }

      if (this.selfBox && this.data?.self) {
        const { cx, cy, size } = this.selfBox;
        if (Math.abs(x - cx) <= size / 2 + 4 && Math.abs(y - cy) <= size / 2 + 4) {
          return { id: "__self__", raw: this.data.self, isSelf: true };
        }
      }
      return null;
    }

    updateHover(clientX, clientY) {
      const prevHovered = this.hoveredId;
      const hit = this.hitTest(clientX, clientY);
      this.hoveredId = hit ? hit.id : null;
      this.canvas.style.cursor = hit ? "pointer" : this.dragging ? "grabbing" : "grab";

      if (!hit) {
        this.hideTooltip();
        if (prevHovered !== null) this.requestStaticRender();
        return;
      }

      let name = "";
      let subText = "";
      if (hit.kind === "stun") {
        const s = hit.raw;
        const sameRegion = (this.stunNodes || []).filter((x) => x.regionId === s.regionId).length;
        const title = sameRegion > 1 && s.nodeName
          ? `${s.nodeName}${s.regionName ? ` (${s.regionName})` : ""}`
          : `${s.regionName || s.regionCode || `Region ${s.regionId}`}${s.regionCode ? ` (${s.regionCode})` : ""}`;
        name = this.privacy ? "••••••" : title;
        const kindLabel = s.stunOnly ? "STUNOnly" : "DERP+STUN";
        const addrLabel = this.privacy ? "•••:•••" : `${s.hostName}:${s.port}`;
        const lat = s.status === "ok" && typeof s.latencyMs === "number"
          ? `${s.latencyMs.toFixed(1)} ms${s.probeVia ? ` (${s.probeVia})` : ""}`
          : s.status === "probing"
          ? "测速中"
          : s.status === "timeout"
          ? "超时"
          : "未测";
        subText = `${kindLabel} · ${addrLabel} · ${lat}`;
      } else {
        name = this.privacy ? "••••••" : String(hit.raw.hostName || "");
        const ip = this.privacy ? "100.•••.•••.•••" : String(hit.raw.ip || "");
        let detail = "本机";
        if (!hit.isSelf) {
          if (!hit.raw.online) {
            detail = "离线";
          } else if (hit.raw.connectionType === "online") {
            detail = "在线";
          } else {
            const lat = typeof hit.raw.latencyMs === "number"
              ? `${hit.raw.latencyMs.toFixed(1)} ms`
              : hit.raw.pingStatus === "pinging"
              ? "测速中"
              : hit.raw.pingStatus === "timeout"
              ? "超时"
              : "未测";
            detail = `${hit.raw.via || ""} · ${lat}`;
          }
        }
        subText = `${ip} · ${detail}`;
      }

      if (prevHovered !== hit.id) {
        const titleEl = document.createElement("div");
        const strongEl = document.createElement("strong");
        strongEl.textContent = name;
        titleEl.appendChild(strongEl);
        const subEl = document.createElement("div");
        subEl.className = "topo-tooltip-sub";
        subEl.textContent = subText;
        this.tooltip.replaceChildren(titleEl, subEl);
        this.requestStaticRender();
      }
      this.tooltip.style.left = `${Math.min(window.innerWidth - 200, clientX + 14)}px`;
      this.tooltip.style.top = `${Math.max(12, clientY - 12)}px`;
      this.tooltip.dataset.open = "true";
      this.tooltip.setAttribute("aria-hidden", "false");
    }

    hideTooltip() {
      this.tooltip.dataset.open = "false";
      this.tooltip.setAttribute("aria-hidden", "true");
    }
  }

  window.TopologyRenderer = TopologyRenderer;
})();
