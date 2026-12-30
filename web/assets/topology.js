(() => {
  // Logarithmic radar rings (original telemetry style — circular hairline rings + compass ticks)
  const RING_MARKS = [
    { ms: 10, label: "10 ms", r: 0.30 },
    { ms: 50, label: "50 ms", r: 0.56 },
    { ms: 200, label: "200 ms", r: 0.80 },
  ];

  function latencyToNormRadius(peer, isMobile) {
    const inner = isMobile ? 0.34 : 0.28;
    if (!peer.online) return 0.92;
    const ms = typeof peer.latencyMs === "number" ? peer.latencyMs : peer.connectionType === "direct" ? 26 : 92;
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

  function connColor(type, isLight) {
    switch (type) {
      case "direct":
        return isLight ? "#0d9488" : "#14b8a6";
      case "relay":
        return isLight ? "#d97706" : "#f59e0b";
      case "peer-relay":
        return isLight ? "#4f46e5" : "#818cf8";
      default:
        return isLight ? "#94a3b8" : "#475569";
    }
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

      this.width = 0;
      this.height = 0;
      this.dpr = 1;
      this.rafId = 0;
      this.visible = false;
      this.t = 0;

      this.bindEvents();
      this.resize();
    }

    bindEvents() {
      this.canvas.addEventListener("pointerdown", (e) => {
        this.dragging = true;
        this.dragMoved = false;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
        this.canvas.setPointerCapture(e.pointerId);
      });

      this.canvas.addEventListener("pointermove", (e) => {
        if (this.dragging) {
          const dx = e.clientX - this.lastX;
          const dy = e.clientY - this.lastY;
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) this.dragMoved = true;
          this.panX += dx;
          this.panY += dy;
          this.lastX = e.clientX;
          this.lastY = e.clientY;
          this.hideTooltip();
          return;
        }
        this.updateHover(e.clientX, e.clientY);
      });

      const endDrag = (e) => {
        if (this.dragging && !this.dragMoved) {
          const hit = this.hitTest(e.clientX, e.clientY);
          if (hit && this.onSelectNode) this.onSelectNode(hit.raw, hit.isSelf);
        }
        this.dragging = false;
      };

      this.canvas.addEventListener("pointerup", endDrag);
      this.canvas.addEventListener("pointercancel", endDrag);
      this.canvas.addEventListener("pointerleave", () => {
        this.hoveredId = null;
        this.hideTooltip();
      });

      this.canvas.addEventListener(
        "wheel",
        (e) => {
          e.preventDefault();
          this.zoomBy(e.deltaY < 0 ? 1.1 : 0.9);
        },
        { passive: false }
      );

      window.addEventListener("resize", () => this.resize());
    }

    setVisible(v) {
      this.visible = v;
      if (v) {
        this.resize();
        this.startLoop();
      } else if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
        this.hideTooltip();
      }
    }

    setPrivacy(enabled) { this.privacy = enabled; }
    setData(data) { this.data = data; this.layoutNodes(); }
    zoomBy(factor) { this.zoom = Math.max(0.65, Math.min(2.2, this.zoom * factor)); }
    resetView() { this.zoom = 1; this.panX = 0; this.panY = 0; }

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
    }

    layoutNodes() {
      if (!this.data) { this.nodes = []; return; }
      const peers = this.data.peers || [];
      const count = peers.length;
      const isMobile = this.width < 780;

      this.nodes = peers.map((peer, idx) => {
        const base = -140 + idx * (360 / Math.max(count, 1));
        const jitter = (hashAngle(peer.id || peer.hostName) % 12) - 6;
        return {
          id: peer.id,
          raw: peer,
          isSelf: false,
          normR: latencyToNormRadius(peer, isMobile),
          angle: ((base + jitter) * Math.PI) / 180,
          sx: 0,
          sy: 0,
          w: isMobile ? 104 : 132,
          h: isMobile ? 30 : 34,
        };
      });
    }

    startLoop() {
      if (this.rafId) return;
      const step = () => {
        if (!this.visible) return;
        this.t += 0.016;
        this.render();
        this.rafId = requestAnimationFrame(step);
      };
      this.rafId = requestAnimationFrame(step);
    }

    render() {
      const ctx = this.ctx;
      const w = this.width;
      const h = this.height;
      const isLight = document.documentElement.dataset.theme === "light";
      const isMobile = w < 780;

      ctx.save();
      ctx.scale(this.dpr, this.dpr);
      ctx.clearRect(0, 0, w, h);

      const cx = w / 2 + this.panX;
      const cy = h / 2 + this.panY - (isMobile ? 28 : 4);
      const maxR = Math.min(w * (isMobile ? 0.38 : 0.40), h * (isMobile ? 0.32 : 0.40), 340) * this.zoom;

      // 1. Subtle ambient teal core glow
      const glow = ctx.createRadialGradient(cx, cy, 4, cx, cy, maxR * 0.72);
      if (isLight) {
        glow.addColorStop(0, "rgba(13, 148, 136, 0.14)");
        glow.addColorStop(1, "rgba(244, 245, 247, 0)");
      } else {
        glow.addColorStop(0, "rgba(20, 184, 166, 0.18)");
        glow.addColorStop(0.5, "rgba(20, 184, 166, 0.04)");
        glow.addColorStop(1, "rgba(9, 12, 16, 0)");
      }
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, h);

      // 2. Subtle rotating radar sweep cone (original telemetry aesthetic)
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

      // 3. Hairline concentric radar rings + 90° crosshairs + outer compass ticks
      const ringStroke = isLight ? "rgba(15, 23, 42, 0.10)" : "rgba(148, 163, 184, 0.15)";
      const ringDashStroke = isLight ? "rgba(15, 23, 42, 0.06)" : "rgba(148, 163, 184, 0.09)";

      // Crosshairs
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

      // Outer compass tick ring (72 subtle degree ticks)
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

      // Rings + 45° diagonal latency labels
      const labelAngle = -Math.PI / 4; // top-right 45° diagonal (distinct from fnOS bottom vertical labels)
      for (const mark of RING_MARKS) {
        const rr = maxR * mark.r;
        ctx.beginPath();
        ctx.arc(cx, cy, rr, 0, Math.PI * 2);
        ctx.strokeStyle = ringStroke;
        ctx.lineWidth = 1;
        ctx.stroke();

        const lx = cx + Math.cos(labelAngle) * rr;
        const ly = cy + Math.sin(labelAngle) * rr;
        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
        const tw = ctx.measureText(mark.label).width + 8;
        ctx.fillStyle = isLight ? "#f4f5f7" : "#090c10";
        drawRoundedRect(ctx, lx - tw / 2, ly - 8, tw, 16, 4);
        ctx.fill();
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = isLight ? "rgba(71, 85, 105, 0.85)" : "rgba(148, 163, 184, 0.72)";
        ctx.fillText(mark.label, lx, ly);
      }

      // Compute peer screen positions + iterative capsule separation
      for (const n of this.nodes) {
        n.sx = cx + Math.cos(n.angle) * maxR * n.normR;
        n.sy = cy + Math.sin(n.angle) * maxR * n.normR;
      }

      const selfClearX = isMobile ? 74 : 96;
      const selfClearY = isMobile ? 54 : 62;
      for (let iter = 0; iter < 16; iter++) {
        for (const n of this.nodes) {
          const dx = n.sx - cx;
          const dy = n.sy - cy;
          if (Math.abs(dx) < selfClearX && Math.abs(dy) < selfClearY) {
            const dist = Math.hypot(dx, dy) || 1;
            n.sx += (dx / dist) * 5;
            n.sy += (dy / dist) * 5;
          }
        }
        for (let i = 0; i < this.nodes.length; i++) {
          for (let j = i + 1; j < this.nodes.length; j++) {
            const a = this.nodes[i];
            const b = this.nodes[j];
            const minX = (a.w + b.w) / 2 + 12;
            const minY = (a.h + b.h) / 2 + 12;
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

      // Clamp capsules cleanly inside viewport edges when not panning.
      if (this.zoom <= 1.05 && this.panX === 0) {
        for (const n of this.nodes) {
          const half = n.w / 2 + 8;
          n.sx = Math.max(half, Math.min(w - half, n.sx));
        }
      }

      // 4. Radial connection lines + moving signal pulses
      for (const n of this.nodes) {
        const p = n.raw;
        const color = connColor(p.connectionType, isLight);
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(n.sx, n.sy);
        ctx.strokeStyle = color;
        ctx.globalAlpha = p.online ? (this.hoveredId === n.id ? 0.95 : 0.52) : 0.28;
        ctx.lineWidth = this.hoveredId === n.id ? 2 : 1.25;
        if (p.connectionType === "relay") ctx.setLineDash([5, 5]);
        else if (p.connectionType === "peer-relay") ctx.setLineDash([3, 4]);
        else if (!p.online) ctx.setLineDash([2, 5]);
        ctx.stroke();

        if (p.online) {
          ctx.setLineDash([]);
          const speed = p.connectionType === "direct" ? 0.45 : 0.26;
          const phase = (this.t * speed + hashAngle(p.id) / 360) % 1;
          ctx.fillStyle = color;
          ctx.globalAlpha = Math.sin(phase * Math.PI) * 0.95;
          ctx.beginPath();
          ctx.arc(cx + (n.sx - cx) * phase, cy + (n.sy - cy) * phase, 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      // 5. Center Self Hub (Teal rounded hexagon emblem)
      const hexR = isMobile ? 24 : 28;
      this.selfBox = { cx, cy, size: hexR * 2 };

      ctx.save();
      ctx.shadowColor = isLight ? "rgba(13, 148, 136, 0.35)" : "rgba(20, 184, 166, 0.55)";
      ctx.shadowBlur = 22;
      drawHexagon(ctx, cx, cy, hexR);
      const grad = ctx.createLinearGradient(cx - hexR, cy - hexR, cx + hexR, cy + hexR);
      grad.addColorStop(0, "#0f766e");
      grad.addColorStop(1, "#14b8a6");
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();

      drawHexagon(ctx, cx, cy, hexR);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.45)";
      ctx.lineWidth = 1.2;
      ctx.stroke();

      // Hub mini 3-dot icon
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(cx - 6, cy, 2.1, 0, Math.PI * 2);
      ctx.arc(cx, cy, 2.1, 0, Math.PI * 2);
      ctx.arc(cx + 6, cy, 2.1, 0, Math.PI * 2);
      ctx.fill();

      const selfName = this.privacy ? "••••••" : (this.data?.self?.hostName || "NAS");
      ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      const selfW = ctx.measureText(selfName).width + 14;
      const selfY = cy + hexR + 6;
      ctx.fillStyle = isLight ? "rgba(255,255,255,0.92)" : "rgba(16,21,29,0.92)";
      ctx.strokeStyle = isLight ? "#e2e8f0" : "rgba(148,163,184,0.2)";
      drawRoundedRect(ctx, cx - selfW / 2, selfY, selfW, 20, 999);
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = isLight ? "#0f172a" : "#f1f5f9";
      ctx.fillText(selfName, cx, selfY + 10.5);

      // 6. Peer Pill Capsules
      for (const n of this.nodes) {
        const p = n.raw;
        const color = connColor(p.connectionType, isLight);
        const isHover = this.hoveredId === n.id;

        const name = this.privacy ? "••••" : p.hostName;
        const lat = !p.online
          ? "离线"
          : typeof p.latencyMs === "number"
          ? `${p.latencyMs < 10 ? p.latencyMs.toFixed(1) : Math.round(p.latencyMs)} ms`
          : p.pingStatus === "pinging"
          ? "测速中"
          : p.pingStatus === "timeout"
          ? "超时"
          : "--";

        ctx.font = `600 ${isMobile ? 10.5 : 11.5}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
        const nameW = ctx.measureText(name).width;
        ctx.font = `600 ${isMobile ? 10 : 10.5}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        const latW = ctx.measureText(lat).width;
        n.w = Math.min(isMobile ? 148 : 196, Math.max(84, 22 + nameW + 10 + latW + 12));
        n.h = isMobile ? 28 : 31;

        const x0 = n.sx - n.w / 2;
        const y0 = n.sy - n.h / 2;

        ctx.save();
        ctx.shadowColor = isHover ? color : isLight ? "rgba(15, 23, 42, 0.08)" : "rgba(0, 0, 0, 0.4)";
        ctx.shadowBlur = isHover ? 16 : 10;
        drawRoundedRect(ctx, x0, y0, n.w, n.h, 999);
        ctx.fillStyle = isLight ? (p.online ? "#ffffff" : "#f1f5f9") : (p.online ? "#10151d" : "#0c1017");
        ctx.fill();
        ctx.restore();

        drawRoundedRect(ctx, x0, y0, n.w, n.h, 999);
        ctx.strokeStyle = isHover ? color : p.online ? `${color}${isLight ? "77" : "66"}` : (isLight ? "#cbd5e1" : "rgba(100,116,139,0.28)");
        ctx.lineWidth = isHover ? 1.6 : 1.1;
        ctx.stroke();

        // Status dot
        ctx.beginPath();
        ctx.arc(x0 + 12, n.sy, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();

        // Machine name
        ctx.font = `600 ${isMobile ? 10.5 : 11.5}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = p.online ? (isLight ? "#0f172a" : "#f1f5f9") : "#64748b";
        ctx.fillText(name, x0 + 21, n.sy + 0.5);

        // Latency
        ctx.font = `600 ${isMobile ? 10 : 10.5}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        ctx.textAlign = "right";
        ctx.fillStyle = p.online ? color : "#64748b";
        ctx.fillText(lat, x0 + n.w - 11, n.sy + 0.5);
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
        return;
      }

      const name = this.privacy ? "••••••" : hit.raw.hostName;
      const ip = this.privacy ? "100.•••.•••.•••" : hit.raw.ip;
      let detail = "本机";
      if (!hit.isSelf) {
        if (!hit.raw.online) {
          detail = "离线";
        } else {
          const lat = typeof hit.raw.latencyMs === "number"
            ? `${hit.raw.latencyMs.toFixed(1)} ms`
            : hit.raw.pingStatus === "pinging"
            ? "测速中"
            : hit.raw.pingStatus === "timeout"
            ? "超时"
            : "未测";
          detail = `${hit.raw.via} · ${lat}`;
        }
      }

      if (prevHovered !== hit.id) {
        this.tooltip.innerHTML = `<div><strong>${name}</strong></div><div class="topo-tooltip-sub">${ip} · ${detail}</div>`;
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
