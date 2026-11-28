(function () {
  const ISPS = [
    { key: "telecom", name: "电信", color: "#1d6fbf" },
    { key: "unicom", name: "联通", color: "#d4522a" },
    { key: "mobile", name: "移动", color: "#1f8a4c" },
  ];
  const SGT = 8 * 60 * 60 * 1000;
  const views = new Map();
  const PLOT_H = 220;
  const RULER_H = 44;

  function mount(host, machine, data) {
    const retentionFrom = Date.parse(data.from);
    const retentionTo = Date.parse(data.now);
    const span = sampleBounds(machine, retentionFrom, retentionTo, data.bucket_seconds * 1000);
    const saved = views.get(machine.id);
    let viewFrom = span.from;
    let viewTo = span.to;
    if (saved && !saved.follows) {
      viewFrom = clamp(saved.from, span.from, span.to);
      viewTo = clamp(saved.to, span.from, span.to);
      if (viewTo - viewFrom < data.bucket_seconds * 1000 * 2) {
        viewFrom = span.from;
        viewTo = span.to;
      }
    }
    const canvas = document.createElement("canvas");
    canvas.className = "stock-chart";
    const summary = document.createElement("p");
    summary.className = "lane-summary";
    host.replaceChildren(summary, canvas);
    const state = {
      machine,
      data,
      fullFrom: span.from,
      fullTo: span.to,
      viewFrom,
      viewTo,
      drag: null,
      follows: !saved || saved.follows,
    };

    function persist() {
      views.set(machine.id, { from: state.viewFrom, to: state.viewTo, follows: state.follows });
    }
    function render() {
      paint(canvas, state);
    }

    canvas.addEventListener("wheel", (event) => {
      if (span.empty) return;
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const layout = layoutOf(canvas);
      const plotW = layout.width - layout.padL - layout.padR;
      const ratio = clamp((event.clientX - rect.left - layout.padL) / plotW, 0, 1);
      const width = state.viewTo - state.viewFrom;
      const center = state.viewFrom + width * ratio;
      const minSpan = data.bucket_seconds * 1000 * 3;
      const maxSpan = state.fullTo - state.fullFrom;
      const next = clamp(width * (event.deltaY > 0 ? 1.18 : 1 / 1.18), minSpan, maxSpan);
      state.viewFrom = clamp(center - next * ratio, state.fullFrom, state.fullTo - next);
      state.viewTo = state.viewFrom + next;
      state.follows = false;
      persist();
      render();
    }, { passive: false });

    canvas.addEventListener("pointerdown", (event) => {
      if (span.empty) return;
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
      const minSpan = data.bucket_seconds * 1000 * 3;
      state.follows = false;
      if (state.drag.kind === "pan" || state.drag.kind === "brush") {
        const base = state.drag.to - state.drag.from;
        const shift = (dx / plotW) * (state.drag.kind === "pan" ? -base : full);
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
      state.follows = true;
      persist();
      render();
    });
    render();
  }

  function paint(canvas, state) {
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(320, canvas.clientWidth || canvas.parentElement.clientWidth || 720);
    const height = PLOT_H + RULER_H;
    canvas.style.height = `${height}px`;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = "12px Segoe UI, PingFang SC, Noto Sans SC, Microsoft YaHei, sans-serif";
    const layout = { width, height, padL: 52, padR: 12, plotTop: 16, plotBottom: PLOT_H - 12, rulerTop: PLOT_H };
    const visible = visiblePoints(state);
    const scale = combinedScale(visible);
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(layout.padL, layout.plotTop, width - layout.padL - layout.padR, layout.plotBottom - layout.plotTop);
    if (!scale) {
      ctx.fillStyle = "#5d6b7a";
      ctx.fillText("还没有可画的延迟", layout.padL + 8, (layout.plotTop + layout.plotBottom) / 2);
      drawRuler(ctx, layout, state);
      return;
    }
    shadeEvenings(ctx, layout, state);
    const yOf = (ms) => layout.plotBottom - ((ms - scale.min) / (scale.max - scale.min)) * (layout.plotBottom - layout.plotTop);
    const xOf = (iso) => layout.padL + ((Date.parse(iso) - state.viewFrom) / (state.viewTo - state.viewFrom)) * (width - layout.padL - layout.padR);
    const bucketMs = state.data.bucket_seconds * 1000;
    const captions = [];
    for (const isp of ISPS) {
      const points = visible.filter((item) => item.isp === isp.key).map((item) => item.point);
      const local = scale.series[isp.key];
      const spikes = points.filter((point) => typeof point.avg_ms === "number" && isSpike(point.avg_ms, local)).length;
      captions.push(local
        ? `${isp.name} 约 ${Math.round(local.center)} ms 抖动 ${Math.round(local.jitter)} ms${spikes ? ` 尖峰 ${spikes}` : ""}`
        : `${isp.name} 无采样`);
      ctx.strokeStyle = isp.color;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      let drawing = false;
      let previous = null;
      for (const point of points) {
        if (typeof point.avg_ms !== "number" || isSpike(point.avg_ms, local)) {
          drawing = false;
          previous = null;
          continue;
        }
        const x = xOf(point.t);
        const y = yOf(point.avg_ms);
        const gap = previous && Date.parse(point.t) - Date.parse(previous.t) > bucketMs * 1.5;
        if (!drawing || gap) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        drawing = true;
        previous = point;
      }
      ctx.stroke();
      for (const point of points) {
        const x = xOf(point.t);
        if (typeof point.avg_ms === "number" && isSpike(point.avg_ms, local)) {
          markSpike(ctx, x, point.avg_ms > scale.max ? layout.plotTop : layout.plotBottom, point.avg_ms, isp.color);
        } else if (point.total > 0 && point.fail === point.total) {
          ctx.strokeStyle = isp.color;
          ctx.beginPath();
          ctx.moveTo(x, layout.plotBottom + 2);
          ctx.lineTo(x + 3, layout.plotBottom + 8);
          ctx.lineTo(x - 3, layout.plotBottom + 8);
          ctx.closePath();
          ctx.stroke();
        }
      }
    }
    ctx.fillStyle = "#5d6b7a";
    ctx.textAlign = "right";
    ctx.fillText(String(Math.round(scale.max)), layout.padL - 4, layout.plotTop + 10);
    ctx.fillText(String(Math.round(scale.min)), layout.padL - 4, layout.plotBottom);
    ctx.textAlign = "left";
    drawRuler(ctx, layout, state);
    const summary = canvas.parentElement.querySelector(".lane-summary");
    if (summary) summary.textContent = `${captions.join(" · ")} · 纵轴 ${Math.round(scale.min)}-${Math.round(scale.max)}`;
  }

  function visiblePoints(state) {
    const rows = [];
    for (const isp of ISPS) {
      for (const point of state.machine.series[isp.key] || []) {
        const t = Date.parse(point.t);
        if (t >= state.viewFrom && t <= state.viewTo) rows.push({ isp: isp.key, point });
      }
    }
    rows.sort((a, b) => (a.point.t < b.point.t ? -1 : 1));
    return rows;
  }

  function sampleBounds(machine, retentionFrom, retentionTo, bucketMs) {
    let min = Infinity;
    let max = -Infinity;
    for (const isp of ISPS) {
      for (const point of machine.series[isp.key] || []) {
        const t = Date.parse(point.t);
        if (t >= retentionFrom && t <= retentionTo) {
          min = Math.min(min, t);
          max = Math.max(max, t);
        }
      }
    }
    if (!Number.isFinite(min)) return { from: retentionTo - bucketMs * 6, to: retentionTo, empty: true };
    const pad = Math.max((max - min) * 0.08, bucketMs);
    return {
      from: Math.max(retentionFrom, min - pad),
      to: Math.min(retentionTo, Math.max(max + pad, min + bucketMs * 2)),
      empty: false,
    };
  }

  function markSpike(ctx, x, y, value, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x, y + 1);
    ctx.lineTo(x + 4, y + 8);
    ctx.lineTo(x - 4, y + 8);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#1b2430";
    ctx.textAlign = "left";
    ctx.fillText(String(Math.round(value)), x + 6, y + 10);
  }

  function shadeEvenings(ctx, layout, state) {
    const plotW = layout.width - layout.padL - layout.padR;
    const span = state.viewTo - state.viewFrom;
    if (!(span > 0)) return;
    let hour = Math.floor(state.viewFrom / 3600000) * 3600000;
    ctx.fillStyle = "rgba(212, 146, 42, 0.12)";
    while (hour < state.viewTo) {
      const sgtHour = new Date(hour + SGT).getUTCHours();
      if (sgtHour >= 19 && sgtHour < 23) {
        const start = Math.max(hour, state.viewFrom);
        const end = Math.min(hour + 3600000, state.viewTo);
        const x = layout.padL + ((start - state.viewFrom) / span) * plotW;
        const w = ((end - start) / span) * plotW;
        ctx.fillRect(x, layout.plotTop, w, layout.plotBottom - layout.plotTop);
      }
      hour += 3600000;
    }
  }

  function drawRuler(ctx, layout, state) {
    const top = layout.rulerTop + 8;
    const plotW = layout.width - layout.padL - layout.padR;
    ctx.fillStyle = "#e7edf3";
    ctx.fillRect(layout.padL, top, plotW, 14);
    const full = state.fullTo - state.fullFrom || 1;
    const x0 = layout.padL + ((state.viewFrom - state.fullFrom) / full) * plotW;
    const x1 = layout.padL + ((state.viewTo - state.fullFrom) / full) * plotW;
    ctx.fillStyle = "rgba(29, 111, 191, 0.35)";
    ctx.fillRect(x0, top, Math.max(2, x1 - x0), 14);
    ctx.fillStyle = "#5d6b7a";
    ctx.textAlign = "left";
    ctx.fillText(shortTime(state.fullFrom), layout.padL, layout.height - 4);
    ctx.textAlign = "right";
    ctx.fillText(shortTime(state.fullTo), layout.width - layout.padR, layout.height - 4);
    ctx.textAlign = "center";
    ctx.fillText("新加坡晚间 19:00–23:00", layout.padL + plotW / 2, layout.height - 4);
  }

  function brushHit(layout, state, x) {
    const plotW = layout.width - layout.padL - layout.padR;
    const full = state.fullTo - state.fullFrom || 1;
    const x0 = layout.padL + ((state.viewFrom - state.fullFrom) / full) * plotW;
    const x1 = layout.padL + ((state.viewTo - state.fullFrom) / full) * plotW;
    if (Math.abs(x - x0) < 8) return "start";
    if (Math.abs(x - x1) < 8) return "end";
    if (x >= x0 && x <= x1) return "brush";
    return "new";
  }

  function layoutOf(canvas) {
    return { width: canvas.clientWidth || 720, padL: 52, padR: 12, rulerTop: PLOT_H };
  }

  function timeAt(layout, state, x) {
    const plotW = layout.width - layout.padL - layout.padR;
    const ratio = clamp((x - layout.padL) / plotW, 0, 1);
    return state.fullFrom + ratio * (state.fullTo - state.fullFrom);
  }

  function combinedScale(visible) {
    const series = {};
    let min = Infinity;
    let max = -Infinity;
    for (const isp of ISPS) {
      const values = visible
        .filter((item) => item.isp === isp.key && typeof item.point.avg_ms === "number")
        .map((item) => item.point.avg_ms);
      const local = robustScale(values);
      if (!local) continue;
      series[isp.key] = local;
      min = Math.min(min, local.min);
      max = Math.max(max, local.max);
    }
    if (!Number.isFinite(min)) return null;
    if (max - min < 8) max = min + 8;
    return { min, max, series };
  }

  function isSpike(value, local) {
    if (!local) return false;
    return value > local.max || value < local.min;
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
    const pad = Math.max(jitter * 4, center * 0.2, 8);
    return { min: Math.max(0, center - pad), max: center + pad, center, jitter };
  }

  function shortTime(ms) {
    const date = new Date(ms);
    return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  window.J16Chart = { mount };
})();
