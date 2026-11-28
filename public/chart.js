(function () {
  const ISPS = [
    { key: "telecom", name: "电信", color: "#1d6fbf" },
    { key: "unicom", name: "联通", color: "#d4522a" },
    { key: "mobile", name: "移动", color: "#1f8a4c" },
  ];
  const SGT = 8 * 60 * 60 * 1000;
  const views = new Map();

  function mount(host, machine, data) {
    const fullFrom = Date.parse(data.from);
    const fullTo = Date.parse(data.now);
    const saved = views.get(machine.id);
    let viewFrom = saved?.from ?? fullFrom;
    let viewTo = saved?.to ?? fullTo;
    if (!(viewTo > viewFrom)) {
      viewFrom = fullFrom;
      viewTo = fullTo;
    }
    viewFrom = Math.max(fullFrom, Math.min(viewFrom, fullTo));
    viewTo = Math.max(viewFrom + 1, Math.min(viewTo, fullTo));
    const canvas = document.createElement("canvas");
    canvas.className = "stock-chart";
    const summary = document.createElement("p");
    summary.className = "lane-summary";
    host.replaceChildren(summary, canvas);
    const state = { machine, data, fullFrom, fullTo, viewFrom, viewTo, drag: null };

    function persist() {
      views.set(machine.id, { from: state.viewFrom, to: state.viewTo });
    }
    function render() {
      paint(canvas, state);
    }

    canvas.addEventListener("wheel", (event) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const layout = layoutOf(canvas);
      const plotW = layout.width - layout.padL - layout.padR;
      const ratio = clamp((event.clientX - rect.left - layout.padL) / plotW, 0, 1);
      const span = state.viewTo - state.viewFrom;
      const center = state.viewFrom + span * ratio;
      const minSpan = data.bucket_seconds * 1000 * 4;
      const maxSpan = state.fullTo - state.fullFrom;
      const next = clamp(span * (event.deltaY > 0 ? 1.18 : 1 / 1.18), minSpan, maxSpan);
      state.viewFrom = clamp(center - next * ratio, state.fullFrom, state.fullTo - next);
      state.viewTo = state.viewFrom + next;
      persist();
      render();
    }, { passive: false });

    canvas.addEventListener("pointerdown", (event) => {
      const layout = layoutOf(canvas);
      canvas.setPointerCapture(event.pointerId);
      const edge = event.offsetY >= layout.rulerTop ? brushHit(layout, state, event.offsetX) : "pan";
      state.drag = {
        kind: edge || "new",
        x: event.offsetX,
        from: state.viewFrom,
        to: state.viewTo,
        t: timeAt(layout, state, event.offsetX),
      };
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!state.drag) return;
      const layout = layoutOf(canvas);
      const plotW = layout.width - layout.padL - layout.padR;
      const full = state.fullTo - state.fullFrom;
      const dx = event.offsetX - state.drag.x;
      const minSpan = data.bucket_seconds * 1000 * 4;
      if (state.drag.kind === "pan" || state.drag.kind === "brush") {
        const base = state.drag.to - state.drag.from;
        const shift = dx / plotW * (state.drag.kind === "pan" ? -base : full);
        let from = state.drag.from + shift;
        let to = state.drag.to + shift;
        if (from < state.fullFrom) {
          to += state.fullFrom - from;
          from = state.fullFrom;
        }
        if (to > state.fullTo) {
          from -= to - state.fullTo;
          to = state.fullTo;
        }
        state.viewFrom = from;
        state.viewTo = to;
      } else if (state.drag.kind === "new") {
        const t = timeAt(layout, state, event.offsetX);
        const start = Math.min(state.drag.t, t);
        const end = Math.max(state.drag.t, t);
        state.viewFrom = start;
        state.viewTo = Math.max(end, start + minSpan);
      } else {
        const t = timeAt(layout, state, event.offsetX);
        if (state.drag.kind === "start") state.viewFrom = Math.min(t, state.viewTo - minSpan);
        else state.viewTo = Math.max(t, state.viewFrom + minSpan);
      }
      persist();
      render();
    });
    canvas.addEventListener("pointerup", () => {
      state.drag = null;
    });
    canvas.addEventListener("dblclick", () => {
      state.viewFrom = state.fullFrom;
      state.viewTo = state.fullTo;
      persist();
      render();
    });
    render();
  }

  function paint(canvas, state) {
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(320, canvas.clientWidth || canvas.parentElement.clientWidth || 720);
    const laneH = 108;
    const rulerH = 46;
    const height = laneH * 3 + rulerH;
    canvas.style.height = `${height}px`;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = "12px Segoe UI, PingFang SC, Noto Sans SC, Microsoft YaHei, sans-serif";
    const layout = { width, height, padL: 58, padR: 12, laneH, rulerH, rulerTop: laneH * 3 };
    const captions = [];
    ISPS.forEach((isp, index) => captions.push(drawLane(ctx, layout, state, isp, index * laneH)));
    drawRuler(ctx, layout, state);
    const summary = canvas.parentElement.querySelector(".lane-summary");
    if (summary) summary.textContent = captions.filter(Boolean).join(" · ");
  }

  function drawLane(ctx, layout, state, isp, top) {
    const plotTop = top + 22;
    const plotBottom = top + layout.laneH - 16;
    const points = (state.machine.series[isp.key] || []).filter((point) => {
      const t = Date.parse(point.t);
      return t >= state.viewFrom && t <= state.viewTo;
    });
    const values = points.map((point) => point.avg_ms).filter((value) => typeof value === "number");
    const scale = robustScale(values);
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(layout.padL, plotTop, layout.width - layout.padL - layout.padR, plotBottom - plotTop);
    ctx.fillStyle = "#5d6b7a";
    ctx.textAlign = "left";
    ctx.fillText(isp.name, 8, top + 14);
    if (!scale) {
      ctx.fillText("无采样", layout.padL + 8, (plotTop + plotBottom) / 2);
      return `${isp.name} 无采样`;
    }
    const spikes = values.filter((value) => value > scale.max || value < scale.min).length;
    const caption = `约 ${Math.round(scale.center)} ms · 抖动 ${Math.round(scale.jitter)} ms${spikes ? ` · 尖峰 ${spikes}` : ""}`;
    ctx.fillText(caption, 46, top + 14);
    shadeEvenings(ctx, layout, state, plotTop, plotBottom);
    const yOf = (ms) => plotBottom - ((ms - scale.min) / (scale.max - scale.min)) * (plotBottom - plotTop);
    const xOf = (iso) => layout.padL + ((Date.parse(iso) - state.viewFrom) / (state.viewTo - state.viewFrom)) * (layout.width - layout.padL - layout.padR);
    const bandTop = yOf(scale.center + scale.jitter);
    const bandBottom = yOf(scale.center - scale.jitter);
    ctx.fillStyle = hexAlpha(isp.color, 0.13);
    ctx.fillRect(layout.padL, Math.min(bandTop, bandBottom), layout.width - layout.padL - layout.padR, Math.abs(bandBottom - bandTop));
    ctx.strokeStyle = hexAlpha(isp.color, 0.55);
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(layout.padL, yOf(scale.center));
    ctx.lineTo(layout.width - layout.padR, yOf(scale.center));
    ctx.stroke();
    ctx.setLineDash([]);
    const bucketMs = state.data.bucket_seconds * 1000;
    ctx.strokeStyle = isp.color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    let pen = false;
    let previous = null;
    for (const point of points) {
      if (typeof point.avg_ms !== "number" || point.avg_ms < scale.min || point.avg_ms > scale.max) {
        pen = false;
        previous = null;
        continue;
      }
      const x = xOf(point.t);
      const y = yOf(point.avg_ms);
      if (!pen || (previous && Date.parse(point.t) - Date.parse(previous.t) > bucketMs * 1.5)) {
        ctx.moveTo(x, y);
      } else ctx.lineTo(x, y);
      pen = true;
      previous = point;
    }
    ctx.stroke();
    for (const point of points) {
      const x = xOf(point.t);
      if (typeof point.avg_ms === "number" && point.avg_ms >= scale.min && point.avg_ms <= scale.max) {
        ctx.fillStyle = isp.color;
        ctx.beginPath();
        ctx.arc(x, yOf(point.avg_ms), 2.2, 0, Math.PI * 2);
        ctx.fill();
        if (typeof point.max_ms === "number" && point.max_ms > scale.max) markSpike(ctx, x, plotTop, point.max_ms, isp.color);
      } else if (typeof point.avg_ms === "number") {
        markSpike(ctx, x, point.avg_ms > scale.max ? plotTop : plotBottom, point.avg_ms, isp.color);
      } else if (point.total > 0 && point.fail === point.total) {
        ctx.strokeStyle = isp.color;
        ctx.beginPath();
        ctx.moveTo(x, plotBottom + 3);
        ctx.lineTo(x + 3, plotBottom + 9);
        ctx.lineTo(x - 3, plotBottom + 9);
        ctx.closePath();
        ctx.stroke();
      }
    }
    ctx.fillStyle = "#5d6b7a";
    ctx.textAlign = "right";
    ctx.fillText(String(Math.round(scale.max)), layout.padL - 4, plotTop + 10);
    ctx.fillText(String(Math.round(scale.min)), layout.padL - 4, plotBottom);
    ctx.textAlign = "left";
    return `${isp.name} 约 ${Math.round(scale.center)} ms 抖动 ${Math.round(scale.jitter)} ms 纵轴 ${Math.round(scale.min)}-${Math.round(scale.max)}`;
  }

  function markSpike(ctx, x, y, value, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x, y + 2);
    ctx.lineTo(x + 4, y + 9);
    ctx.lineTo(x - 4, y + 9);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#1b2430";
    ctx.textAlign = "left";
    ctx.fillText(String(Math.round(value)), x + 6, y + 11);
  }

  function shadeEvenings(ctx, layout, state, plotTop, plotBottom) {
    const plotW = layout.width - layout.padL - layout.padR;
    const span = state.viewTo - state.viewFrom;
    let hour = Math.floor(state.viewFrom / 3600000) * 3600000;
    ctx.fillStyle = "rgba(212, 146, 42, 0.10)";
    while (hour < state.viewTo) {
      const sgtHour = new Date(hour + SGT).getUTCHours();
      if (sgtHour >= 19 && sgtHour < 23) {
        const start = Math.max(hour, state.viewFrom);
        const end = Math.min(hour + 3600000, state.viewTo);
        const x = layout.padL + ((start - state.viewFrom) / span) * plotW;
        const w = ((end - start) / span) * plotW;
        ctx.fillRect(x, plotTop, w, plotBottom - plotTop);
      }
      hour += 3600000;
    }
  }

  function drawRuler(ctx, layout, state) {
    const top = layout.rulerTop + 8;
    const plotW = layout.width - layout.padL - layout.padR;
    ctx.fillStyle = "#e7edf3";
    ctx.fillRect(layout.padL, top, plotW, 16);
    const full = state.fullTo - state.fullFrom;
    const x0 = layout.padL + ((state.viewFrom - state.fullFrom) / full) * plotW;
    const x1 = layout.padL + ((state.viewTo - state.fullFrom) / full) * plotW;
    ctx.fillStyle = "rgba(29, 111, 191, 0.35)";
    ctx.fillRect(x0, top, Math.max(2, x1 - x0), 16);
    ctx.fillStyle = "#5d6b7a";
    ctx.textAlign = "left";
    ctx.fillText(shortTime(state.fullFrom), layout.padL, layout.height - 6);
    ctx.textAlign = "right";
    ctx.fillText(shortTime(state.fullTo), layout.width - layout.padR, layout.height - 6);
    ctx.textAlign = "center";
    ctx.fillText("新加坡晚间 19:00–23:00", layout.padL + plotW / 2, layout.height - 6);
  }

  function timeAt(layout, state, x) {
    const plotW = layout.width - layout.padL - layout.padR;
    const ratio = clamp((x - layout.padL) / plotW, 0, 1);
    return state.fullFrom + ratio * (state.fullTo - state.fullFrom);
  }

  function brushHit(layout, state, x) {
    const plotW = layout.width - layout.padL - layout.padR;
    const full = state.fullTo - state.fullFrom;
    const x0 = layout.padL + ((state.viewFrom - state.fullFrom) / full) * plotW;
    const x1 = layout.padL + ((state.viewTo - state.fullFrom) / full) * plotW;
    if (Math.abs(x - x0) < 8) return "start";
    if (Math.abs(x - x1) < 8) return "end";
    if (x >= x0 && x <= x1) return "brush";
    return "new";
  }

  function layoutOf(canvas) {
    const laneH = 108;
    return {
      width: canvas.clientWidth || 720,
      padL: 58,
      padR: 12,
      laneH,
      rulerTop: laneH * 3,
    };
  }

  function robustScale(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const at = (portion) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * portion)))];
    const center = at(0.5);
    const deviations = sorted.map((value) => Math.abs(value - center)).sort((a, b) => a - b);
    const mad = deviations[Math.floor((deviations.length - 1) / 2)] || 0;
    let jitter = mad * 1.4826;
    if (jitter < 1) jitter = Math.max((at(0.75) - at(0.25)) / 2, 1);
    const pad = Math.max(jitter * 4, center * 0.12, 8);
    return { min: Math.max(0, center - pad), max: center + pad, center, jitter };
  }

  function shortTime(ms) {
    const date = new Date(ms);
    return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }

  function hexAlpha(hex, alpha) {
    const value = hex.replace("#", "");
    const r = Number.parseInt(value.slice(0, 2), 16);
    const g = Number.parseInt(value.slice(2, 4), 16);
    const b = Number.parseInt(value.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  window.J16Chart = { mount };
})();
