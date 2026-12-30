(() => {
  const RING_MARKS = [
    { ms: 10, label: "10 ms", r: 0.31 },
    { ms: 50, label: "50 ms", r: 0.50 },
    { ms: 200, label: "200 ms", r: 0.69 },
  ];

  function latencyToNormRadius(peer, isMobile) {
    const innerMin = isMobile ? 0.33 : 0.25;
    if (!peer.online) return isMobile ? 0.80 : 0.78;
    const ms = typeof peer.latencyMs === "number" ? peer.latencyMs : peer.connectionType === "direct" ? 28 : 95;
    if (ms <= 10) {
      return innerMin + (ms / 10) * 0.08;
    }
    if (ms <= 50) {
      return Math.max(innerMin + 0.11, 0.36) + ((ms - 10) / 40) * 0.16;
    }
    if (ms <= 200) {
      return Math.max(innerMin + 0.25, 0.52) + ((ms - 50) / 150) * 0.17;
    }
    return Math.min(0.76, 0.69 + (ms - 200) / 800);
  }

  function hashAngle(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h) % 360;
  }

  function connColor(type) {
    switch (type) {
      case "direct":
        return "#10b981";
      case "relay":
        return "#f59e0b";
      case "peer-relay":
        return "#818cf8";
      default:
        return "#475569";
    }
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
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
          if (hit && this.onSelectNode) {
            this.onSelectNode(hit.raw, hit.isSelf);
          }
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
          const factor = e.deltaY < 0 ? 1.1 : 0.9;
          this.zoomBy(factor);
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

    setPrivacy(enabled) {
      this.privacy = enabled;
    }

    setData(data) {
      this.data = data;
      this.layoutNodes();
    }

    zoomBy(factor) {
      this.zoom = Math.max(0.6, Math.min(2.2, this.zoom * factor));
    }

    resetView() {
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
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
    }

    layoutNodes() {
      if (!this.data) {
        this.nodes = [];
        return;
      }

      const peers = this.data.peers || [];
      const count = peers.length;
      const ordered = [...peers];
      const isMobile = this.width < 720;

      // Distribute peers around the circle evenly so labels stay readable.
      const baseAngles = ordered.map((p, idx) => {
        const golden = -125 + idx * (360 / Math.max(count, 1));
        const jitter = ((hashAngle(p.id || p.hostName) % 10) - 5);
        return ((golden + jitter) * Math.PI) / 180;
      });

      this.nodes = ordered.map((peer, idx) => ({
        id: peer.id,
        raw: peer,
        isSelf: false,
        normR: latencyToNormRadius(peer, isMobile),
        angle: baseAngles[idx],
        sx: 0,
        sy: 0,
        size: isMobile ? 34 : 40,
      }));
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

      ctx.save();
      ctx.scale(this.dpr, this.dpr);
      ctx.clearRect(0, 0, w, h);

      const isMobile = w < 720;
      const cx = w / 2 + this.panX;
      const cy = h / 2 + this.panY - (isMobile ? 28 : 8);
      const baseRadiusX = Math.min(w * (isMobile ? 0.43 : 0.44), 480) * this.zoom;
      const baseRadiusY = Math.min(h * (isMobile ? 0.36 : 0.41), 340) * this.zoom;
      const minScale = Math.min(baseRadiusX, baseRadiusY);

      // 1. Central atmospheric blue glow
      const glow = ctx.createRadialGradient(cx, cy, 8, cx, cy, baseRadiusX * 0.56);
      if (isLight) {
        glow.addColorStop(0, "rgba(37, 99, 235, 0.16)");
        glow.addColorStop(0.4, "rgba(59, 130, 246, 0.06)");
        glow.addColorStop(1, "rgba(246, 247, 249, 0)");
      } else {
        glow.addColorStop(0, "rgba(59, 130, 246, 0.24)");
        glow.addColorStop(0.38, "rgba(56, 189, 248, 0.09)");
        glow.addColorStop(1, "rgba(11, 15, 23, 0)");
      }
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, h);

      // 2. Signature concentric elliptical dotted grid (dense vivid blue inner core -> subtle outer rings)
      const ringCount = 13;
      for (let ri = 1; ri <= ringCount; ri++) {
        const frac = ri / ringCount;
        const rx = baseRadiusX * (0.08 + frac * 0.96);
        const ry = baseRadiusY * (0.08 + frac * 0.96);
        const circumference = 2 * Math.PI * Math.sqrt((rx * rx + ry * ry) / 2);
        const dotCount = Math.max(18, Math.round(circumference / (ri <= 4 ? 13 : 16)));
        const isInnerAura = ri <= 4;

        for (let di = 0; di < dotCount; di++) {
          const theta = (di / dotCount) * Math.PI * 2;
          const x = cx + Math.cos(theta) * rx;
          const y = cy + Math.sin(theta) * ry;

          if (isInnerAura) {
            const pulse = 0.5 + 0.25 * Math.sin(this.t * 2.1 - ri * 0.7);
            const alpha = (0.78 - ri * 0.13) * (0.82 + pulse * 0.25);
            if (isLight) {
              ctx.fillStyle = ri <= 2
                ? `rgba(37, 99, 235, ${alpha.toFixed(3)})`
                : `rgba(59, 130, 246, ${(alpha * 0.85).toFixed(3)})`;
            } else {
              ctx.fillStyle = ri <= 2
                ? `rgba(56, 189, 248, ${alpha.toFixed(3)})`
                : `rgba(59, 130, 246, ${alpha.toFixed(3)})`;
            }
            ctx.beginPath();
            ctx.arc(x, y, ri <= 2 ? 2.15 : 1.75, 0, Math.PI * 2);
            ctx.fill();
          } else {
            const fade = Math.max(0.14, 0.36 - (ri - 4) * 0.025);
            ctx.fillStyle = isLight
              ? `rgba(148, 163, 184, ${(fade * 1.15).toFixed(3)})`
              : `rgba(148, 163, 184, ${fade.toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(x, y, 1.35, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // 3. Latency scale labels along bottom-center vertical axis
      ctx.font = '500 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const mark of RING_MARKS) {
        const y = cy + baseRadiusY * mark.r;
        ctx.fillStyle = isLight ? "rgba(100, 116, 139, 0.78)" : "rgba(148, 163, 184, 0.58)";
        ctx.fillText(mark.label, cx, y + 8);
      }

      // Compute screen positions of peers + gentle collision separation
      for (const node of this.nodes) {
        node.sx = cx + Math.cos(node.angle) * baseRadiusX * node.normR;
        node.sy = cy + Math.sin(node.angle) * baseRadiusY * node.normR;
      }

      const selfClearance = isMobile ? 76 : 92;
      const peerClearanceX = isMobile ? 84 : 104;
      const peerClearanceY = isMobile ? 68 : 78;
      for (let iter = 0; iter < 12; iter++) {
        for (const node of this.nodes) {
          const dx = node.sx - cx;
          const dy = node.sy - cy;
          const dist = Math.hypot(dx, dy) || 1;
          if (dist < selfClearance) {
            const push = (selfClearance - dist) * 0.65;
            node.sx += (dx / dist) * push;
            node.sy += (dy / dist) * push;
          }
        }
        for (let i = 0; i < this.nodes.length; i++) {
          for (let j = i + 1; j < this.nodes.length; j++) {
            const a = this.nodes[i];
            const b = this.nodes[j];
            const dx = b.sx - a.sx;
            const dy = b.sy - a.sy;
            if (Math.abs(dx) < peerClearanceX && Math.abs(dy) < peerClearanceY) {
              const dist = Math.hypot(dx, dy) || 1;
              const nx = dx / dist;
              const ny = dy / dist;
              const push = 4.5;
              a.sx -= nx * push;
              a.sy -= ny * push;
              b.sx += nx * push;
              b.sy += ny * push;
            }
          }
        }
      }

      // 4. Connection links + animated pulse packets
      for (const node of this.nodes) {
        const p = node.raw;
        const color = connColor(p.connectionType);
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(node.sx, node.sy);
        ctx.strokeStyle = p.online ? color : "rgba(100, 116, 139, 0.35)";
        ctx.globalAlpha = p.online ? (this.hoveredId === node.id ? 0.95 : 0.62) : 0.45;
        ctx.lineWidth = this.hoveredId === node.id ? 2.2 : p.online ? 1.5 : 1.1;

        if (p.connectionType === "relay") {
          ctx.setLineDash([5, 5]);
        } else if (p.connectionType === "peer-relay") {
          ctx.setLineDash([3, 4]);
        } else if (!p.online) {
          ctx.setLineDash([2, 5]);
        }
        ctx.stroke();

        // Subtle animated pulse dot traveling along online links
        if (p.online) {
          ctx.setLineDash([]);
          const speed = p.connectionType === "direct" ? 0.48 : 0.28;
          const phase = (this.t * speed + hashAngle(p.id) / 360) % 1;
          const px = cx + (node.sx - cx) * phase;
          const py = cy + (node.sy - cy) * phase;
          ctx.fillStyle = color;
          ctx.globalAlpha = Math.sin(phase * Math.PI) * 0.95;
          ctx.beginPath();
          ctx.arc(px, py, 2.4, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      // 5. Center Self (NAS) glowing node
      const selfSize = Math.max(46, Math.min(58, minScale * 0.22));
      this.selfBox = { cx, cy, size: selfSize };

      const pulseHalo = 1 + 0.08 * Math.sin(this.t * 2.3);
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, selfSize * 0.78 * pulseHalo, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(59, 130, 246, 0.2)";
      ctx.fill();
      ctx.restore();

      const grad = ctx.createLinearGradient(cx - selfSize / 2, cy - selfSize / 2, cx + selfSize / 2, cy + selfSize / 2);
      grad.addColorStop(0, "#2563eb");
      grad.addColorStop(1, "#0ea5e9");
      ctx.save();
      ctx.shadowColor = "rgba(56, 189, 248, 0.65)";
      ctx.shadowBlur = 24;
      drawRoundedRect(ctx, cx - selfSize / 2, cy - selfSize / 2, selfSize, selfSize, 15);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();

      ctx.strokeStyle = "rgba(186, 230, 253, 0.55)";
      ctx.lineWidth = 1.2;
      drawRoundedRect(ctx, cx - selfSize / 2, cy - selfSize / 2, selfSize, selfSize, 15);
      ctx.stroke();

      // Simple crisp NAS emblem inside center node
      ctx.save();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.lineCap = "round";
      drawRoundedRect(ctx, cx - 12, cy - 10, 24, 20, 4);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 5, cy - 5);
      ctx.lineTo(cx - 5, cy + 5);
      ctx.moveTo(cx, cy - 5);
      ctx.lineTo(cx, cy + 5);
      ctx.moveTo(cx + 5, cy + 2);
      ctx.lineTo(cx + 5, cy + 5);
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(cx + 5, cy - 3.5, 1.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      const selfName = this.privacy ? "••••••" : (this.data?.self?.hostName || "NAS");
      ctx.font = '600 12.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      const selfW = ctx.measureText(selfName).width + 14;
      const selfLabelY = cy + selfSize / 2 + 6;
      ctx.fillStyle = isLight ? "rgba(246, 247, 249, 0.88)" : "rgba(11, 15, 23, 0.82)";
      drawRoundedRect(ctx, cx - selfW / 2, selfLabelY, selfW, 20, 6);
      ctx.fill();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = isLight ? "#0f172a" : "#f1f5f9";
      ctx.fillText(selfName, cx, selfLabelY + 10.5);

      // 6. Peer Nodes
      for (const node of this.nodes) {
        const p = node.raw;
        const size = node.size;
        const half = size / 2;
        const isHover = this.hoveredId === node.id;
        const color = connColor(p.connectionType);

        ctx.save();
        if (isHover) {
          ctx.shadowColor = color;
          ctx.shadowBlur = isLight ? 14 : 18;
        } else {
          ctx.shadowColor = isLight ? "rgba(15, 23, 42, 0.12)" : "rgba(0,0,0,0.45)";
          ctx.shadowBlur = isLight ? 10 : 12;
        }
        drawRoundedRect(ctx, node.sx - half, node.sy - half, size, size, 12);
        ctx.fillStyle = isLight ? (p.online ? "#ffffff" : "#f1f5f9") : (p.online ? "#141d2e" : "#101622");
        ctx.fill();
        ctx.restore();

        ctx.strokeStyle = isHover ? color : p.online ? `${color}${isLight ? "88" : "77"}` : (isLight ? "#cbd5e1" : "rgba(100,116,139,0.28)");
        ctx.lineWidth = isHover ? 1.8 : 1.2;
        drawRoundedRect(ctx, node.sx - half, node.sy - half, size, size, 12);
        ctx.stroke();

        // OS glyph badge letter / icon
        this.drawPeerGlyph(ctx, p.os, node.sx, node.sy, p.online ? this.glyphColor(p.os, isLight) : "#94a3b8");

        // Status indicator corner dot
        ctx.beginPath();
        ctx.arc(node.sx + half - 5, node.sy - half + 5, 3.3, 0, Math.PI * 2);
        ctx.fillStyle = p.online ? color : (isLight ? "#94a3b8" : "#475569");
        ctx.fill();

        // Label pill backdrop for crisp legibility over grid dots & links
        const nameText = this.privacy ? "••••" : p.hostName;
        const latLabel = !p.online
          ? "离线"
          : typeof p.latencyMs === "number"
          ? `${Math.round(p.latencyMs * 10) / 10} ms`
          : p.pingStatus === "pinging"
          ? "测速中"
          : p.pingStatus === "timeout"
          ? "超时"
          : "--";

        ctx.font = '500 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        const nameW = ctx.measureText(nameText).width;
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        const latW = ctx.measureText(latLabel).width;
        const pillW = Math.max(nameW, latW) + 12;
        const pillY = node.sy + half + 4;

        ctx.fillStyle = isLight ? "rgba(246, 247, 249, 0.88)" : "rgba(11, 15, 23, 0.78)";
        drawRoundedRect(ctx, node.sx - pillW / 2, pillY - 1, pillW, 33, 6);
        ctx.fill();

        // Hostname label
        ctx.font = '500 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillStyle = p.online ? (isLight ? "#0f172a" : "#e2e8f0") : "#64748b";
        ctx.fillText(nameText, node.sx, pillY + 2);

        // Live Latency label
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillStyle = p.online ? color : "#64748b";
        ctx.fillText(latLabel, node.sx, pillY + 17);
      }

      ctx.restore();
    }

    glyphColor(os, isLight) {
      const s = (os || "").toLowerCase();
      if (s.includes("win")) return isLight ? "#0284c7" : "#38bdf8";
      if (s.includes("android")) return isLight ? "#059669" : "#34d399";
      if (s.includes("linux")) return isLight ? "#d97706" : "#fbbf24";
      return isLight ? "#334155" : "#e2e8f0";
    }

    drawPeerGlyph(ctx, os, x, y, color) {
      const s = (os || "").toLowerCase();
      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 1.6;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      if (s.includes("win")) {
        ctx.fillRect(x - 7, y - 7, 6, 6);
        ctx.fillRect(x + 1, y - 7, 6, 6);
        ctx.fillRect(x - 7, y + 1, 6, 6);
        ctx.fillRect(x + 1, y + 1, 6, 6);
      } else if (s.includes("mac")) {
        drawRoundedRect(ctx, x - 8, y - 6, 16, 10, 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x - 10, y + 7);
        ctx.lineTo(x + 10, y + 7);
        ctx.stroke();
      } else if (s.includes("ios") || s.includes("android")) {
        drawRoundedRect(ctx, x - 5, y - 8, 10, 16, 2.5);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x - 2, y + 5.5);
        ctx.lineTo(x + 2, y + 5.5);
        ctx.stroke();
      } else if (s.includes("tv")) {
        drawRoundedRect(ctx, x - 8, y - 6, 16, 10, 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x - 4, y + 7);
        ctx.lineTo(x + 4, y + 7);
        ctx.stroke();
      } else {
        drawRoundedRect(ctx, x - 8, y - 7, 16, 6, 1.5);
        ctx.stroke();
        drawRoundedRect(ctx, x - 8, y + 1, 16, 6, 1.5);
        ctx.stroke();
      }
      ctx.restore();
    }

    hitTest(clientX, clientY) {
      const rect = this.canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;

      for (let i = this.nodes.length - 1; i >= 0; i--) {
        const n = this.nodes[i];
        const half = n.size / 2 + 6;
        if (Math.abs(x - n.sx) <= half && Math.abs(y - n.sy) <= half) {
          return n;
        }
      }

      if (this.selfBox && this.data?.self) {
        const { cx, cy, size } = this.selfBox;
        const half = size / 2 + 4;
        if (Math.abs(x - cx) <= half && Math.abs(y - cy) <= half) {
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
