(function () {
  const ISPS = [
    { key: "telecom", name: "电信", color: "#1d6fbf", line: "#5ea3e8" },
    { key: "unicom", name: "联通", color: "#d4522a", line: "#f08a5e" },
    { key: "mobile", name: "移动", color: "#1f8a4c", line: "#4cc07e" },
  ];
  const SGT = 8 * 60 * 60 * 1000;
  const views = new Map();
  const PLOT_TOP = 24;
  // Compact (2026-12-07): the plot was 244px tall and pushed a card to
  // two screens. 160px keeps every value and spike at its true height
  // (the Y axis auto-centres), it only makes the chart shorter.
  const PLOT_BOTTOM = 160;
  const AXIS_H = 22;
  const RULER_H = 32;
  const CANVAS_H = PLOT_BOTTOM + AXIS_H + RULER_H;
  const MAX_SPIKE_LABELS = 6;
  const SPIKE_LABEL_GAP = 76;
  const SPIKE_CLUSTER_GAP = 28;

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
    const summary = document.createElement("p");
    summary.className = "axis-note";
    const tools = document.createElement("div");
    tools.className = "chart-tools";
    const scaleButton = document.createElement("button");
    scaleButton.type = "button";
    scaleButton.className = "tiny scale-toggle";
    tools.append(scaleButton);
    const canvas = document.createElement("canvas");
    canvas.className = "stock-chart";
    const legend = document.createElement("div");
    legend.className = "chart-legend";
    legend.innerHTML = '<span class="evening-key"><span class="evening-swatch"></span>阴影 19:00–23:00 晚高峰</span><span class="ruler-key">下方时间条：蓝段是当前区间，拖动可改区间</span>';
    const tooltip = document.createElement("div");
    tooltip.className = "chart-tooltip";
    tooltip.hidden = true;
    host.replaceChildren(summary, tools, canvas, legend, tooltip);
    const state = {
      machine,
      data,
      fullFrom: span.from,
      fullTo: span.to,
      viewFrom,
      viewTo,
      drag: null,
      follows: !saved || saved.follows,
      fullScale: Boolean(saved && saved.fullScale),
      hover: null,
      spikeHover: null,
      tapStart: null,
      clusters: [],
      tooltip,
    };

    function persist() {
      views.set(machine.id, {
        from: state.viewFrom,
        to: state.viewTo,
        follows: state.follows,
        fullScale: state.fullScale,
      });
    }
    function render() {
      scaleButton.hidden = span.empty;
      scaleButton.textContent = state.fullScale ? "常见延迟" : "完整纵轴";
      scaleButton.setAttribute("aria-pressed", state.fullScale ? "true" : "false");
      paint(canvas, state);
      updateTooltip(canvas, state);
    }
    scaleButton.addEventListener("click", () => {
      state.fullScale = !state.fullScale;
      state.hover = null;
      state.spikeHover = null;
      persist();
      render();
    });

    canvas.addEventListener("wheel", (event) => {
      if (span.empty) return;
      state.hover = null;
      state.spikeHover = null;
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
      state.tapStart = { x: event.offsetX, y: event.offsetY, time: Date.now(), moved: false };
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
      if (state.tapStart && (Math.abs(event.offsetX - state.tapStart.x) > 6 || Math.abs(event.offsetY - state.tapStart.y) > 6)) {
        state.tapStart.moved = true;
      }
      if (!state.drag) {
        // Hover (mouse only; touch uses a tap, handled on pointerup).
        if (event.pointerType === "touch") return;
        const layout = layoutOf(canvas);
        if (event.offsetY >= layout.rulerTop) { state.hover = null; state.spikeHover = null; render(); return; }
        state.hover = hoverAt(layout, state, event.offsetX);
        state.spikeHover = spikeHit(state, event.offsetX, event.offsetY);
        render();
        return;
      }
      state.hover = null;
      state.spikeHover = null;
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
    canvas.addEventListener("pointerup", (event) => {
      const tap = state.tapStart;
      state.tapStart = null;
      state.drag = null;
      if (tap && !tap.moved && Date.now() - tap.time < 600) {
        const layout = layoutOf(canvas);
        if (tap.y < layout.rulerTop) {
          state.hover = hoverAt(layout, state, tap.x);
          state.spikeHover = spikeHit(state, tap.x, tap.y);
          render();
        }
      }
    });
    canvas.addEventListener("pointerleave", () => {
      if (state.drag) return;
      state.hover = null;
      state.spikeHover = null;
      render();
    });
    canvas.addEventListener("dblclick", () => {
      state.viewFrom = state.fullFrom;
      state.viewTo = state.fullTo;
      state.follows = true;
      state.hover = null;
      state.spikeHover = null;
      persist();
      render();
    });
    render();
  }

  function paint(canvas, state) {
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(320, canvas.clientWidth || canvas.parentElement.clientWidth || 720);
    const height = CANVAS_H;
    canvas.style.height = `${height}px`;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = "12px Segoe UI, PingFang SC, Noto Sans SC, Microsoft YaHei, sans-serif";
    const layout = {
      width,
      height,
      padL: 48,
      padR: 16,
      plotTop: PLOT_TOP,
      plotBottom: PLOT_BOTTOM,
      rulerTop: PLOT_BOTTOM + AXIS_H,
    };
    const visible = visiblePoints(state);
    const scale = state.fullScale ? fullScale(visible) : typicalScale(visible);
    ctx.fillStyle = "#16181d";
    ctx.fillRect(layout.padL, layout.plotTop, width - layout.padL - layout.padR, layout.plotBottom - layout.plotTop);
    if (!scale) {
      ctx.fillStyle = "#8a8f9c";
      ctx.fillText("还没有可画的延迟", layout.padL + 8, (layout.plotTop + layout.plotBottom) / 2);
      drawRuler(ctx, layout, state);
      const emptySummary = canvas.parentElement.querySelector(".axis-note");
      if (emptySummary) emptySummary.textContent = "还没有可画的延迟";
      return;
    }
    shadeEvenings(ctx, layout, state);
    const yOf = (ms) => layout.plotBottom - ((ms - scale.min) / (scale.max - scale.min)) * (layout.plotBottom - layout.plotTop);
    const xOf = (iso) => layout.padL + ((Date.parse(iso) - state.viewFrom) / (state.viewTo - state.viewFrom)) * (width - layout.padL - layout.padR);
    const bucketMs = state.data.bucket_seconds * 1000;
    drawYAxis(ctx, layout, scale, yOf);
    // No per-ISP text caption here (PR3): centre, jitter, spikes and the
    // evening delta are already readable from the top numbers, the chart,
    // the spike markers and the tooltip. Only the axis range stays, below.
    const spikes = [];
    state.smoothed = {};
    for (const isp of ISPS) {
      const points = visible.filter((item) => item.isp === isp.key).map((item) => item.point);
      const local = scale.series[isp.key];
      const smoothed = smoothSeries(points, bucketMs, state.fullScale ? null : scale.max);
      state.smoothed[isp.key] = new Map();
      points.forEach((point, index) => {
        if (smoothed[index] != null) state.smoothed[isp.key].set(point.t, smoothed[index]);
      });
      // Jitter band (half-IQR around the smoothed line), then faint raw
      // polyline, then the smoothed centre line. No area fill.
      if (local) drawBand(ctx, points, smoothed, local.jitter, xOf, yOf, isp.line, bucketMs);
      // Raw line: off-scale spikes are NOT skipped. They are drawn clamped
      // to the top edge (yOf(scale.max) = plotTop), so a 1000+ ms jump is a
      // visible excursion in the line, not a flat line + triangle. The value
      // itself is never capped: spike markers, labels and tooltip show the
      // true ms. Smoothed line below still breaks at spikes.
      strokeSegments(ctx, segmentsFor(points, (point) => {
        if (!isRawDrawable(point)) return null;
        return yOf(clampToScale(point.avg_ms, scale));
      }, bucketMs, xOf), { color: isp.line, width: 1, alpha: 0.30 });
      strokeSegments(ctx, segmentsFor(points, (_point, index) => (
        smoothed[index] == null ? null : yOf(smoothed[index])
      ), bucketMs, xOf), { color: isp.line, width: 1.8, alpha: 1 });
      for (const point of points) {
        const x = xOf(point.t);
        if (typeof point.avg_ms === "number" && isOffScale(point.avg_ms, scale)) {
          spikes.push({ x, value: point.avg_ms, color: isp.line, isp: isp.key, t: point.t });
        } else if (point.total > 0 && point.fail === point.total) {
          ctx.strokeStyle = isp.line;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(x, layout.plotBottom - 7);
          ctx.lineTo(x, layout.plotBottom - 1);
          ctx.stroke();
        }
      }
    }
    const clusters = clusterSpikes(spikes, SPIKE_CLUSTER_GAP);
    state.clusters = clusters;
    // Spike stems: a short vertical stem at each spike's true time, from the
    // top edge down, so the clamped excursion in the line is unmistakable
    // even where the 1px raw line is faint.
    drawSpikeStems(ctx, clusters, layout);
    for (const cluster of clusters) markSpike(ctx, cluster.x, layout.plotTop, cluster.color);
    drawSpikeLabels(ctx, layout, labelSpikes(clusters, SPIKE_LABEL_GAP, MAX_SPIKE_LABELS));
    drawCrosshair(ctx, layout, state, scale, yOf, xOf);
    drawTimeAxis(ctx, layout, state);
    drawRuler(ctx, layout, state);
    const summary = canvas.parentElement.querySelector(".axis-note");
    if (summary) {
      const mode = state.fullScale ? "完整" : "常见";
      summary.textContent = `纵轴 ${Math.round(scale.min)}-${Math.round(scale.max)} · ${mode}`;
    }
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

  function markSpike(ctx, x, y, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + 3.5, y + 7);
    ctx.lineTo(x - 3.5, y + 7);
    ctx.closePath();
    ctx.fill();
  }

  function drawSpikeLabels(ctx, layout, labels) {
    ctx.font = "11px Segoe UI, PingFang SC, Noto Sans SC, Microsoft YaHei, sans-serif";
    ctx.textAlign = "center";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#16181d";
    ctx.lineJoin = "round";
    for (const label of labels) {
      const isp = ISPS.find((item) => item.key === label.isp);
      const text = isp ? `${isp.name}${Math.round(label.value)}` : String(Math.round(label.value));
      const half = ctx.measureText(text).width / 2 + 2;
      const x = clamp(label.x, layout.padL + half, layout.width - layout.padR - half);
      const y = layout.plotTop - 6;
      ctx.strokeText(text, x, y);
      ctx.fillStyle = label.color;
      ctx.fillText(text, x, y);
    }
  }

  function drawYAxis(ctx, layout, scale, yOf) {
    const ticks = yTicks(scale);
    ctx.font = "12px Segoe UI, PingFang SC, Noto Sans SC, Microsoft YaHei, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.strokeStyle = "rgba(204, 204, 220, 0.08)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const tick of ticks) {
      const y = yOf(tick);
      ctx.moveTo(layout.padL, y);
      ctx.lineTo(layout.width - layout.padR, y);
    }
    ctx.stroke();
    ctx.fillStyle = "#8a8f9c";
    for (const tick of ticks) {
      ctx.fillText(String(Math.round(tick)), layout.padL - 6, yOf(tick));
    }
    ctx.textBaseline = "alphabetic";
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

  function drawTimeAxis(ctx, layout, state) {
    const plotW = layout.width - layout.padL - layout.padR;
    const ticks = timeTicks(state.viewFrom, state.viewTo, plotW);
    ctx.font = "11px Segoe UI, PingFang SC, Noto Sans SC, Microsoft YaHei, sans-serif";
    ctx.fillStyle = "#8a8f9c";
    ctx.textBaseline = "alphabetic";
    let lastRight = layout.padL;
    for (const t of ticks) {
      const x = layout.padL + ((t - state.viewFrom) / (state.viewTo - state.viewFrom)) * plotW;
      const label = axisTime(t, state.viewTo - state.viewFrom);
      const width = ctx.measureText(label).width;
      const left = x - width / 2;
      const right = x + width / 2;
      if (left < layout.padL || right > layout.width - layout.padR) continue;
      if (left < lastRight + 8) continue;
      ctx.fillRect(x, layout.plotBottom, 1, 5);
      ctx.textAlign = "center";
      ctx.fillText(label, x, layout.plotBottom + 16);
      lastRight = right;
    }
  }

  function drawRuler(ctx, layout, state) {
    const top = layout.rulerTop + 6;
    const plotW = layout.width - layout.padL - layout.padR;
    ctx.fillStyle = "rgba(204, 204, 220, 0.12)";
    ctx.fillRect(layout.padL, top, plotW, 10);
    const full = state.fullTo - state.fullFrom || 1;
    const x0 = layout.padL + ((state.viewFrom - state.fullFrom) / full) * plotW;
    const x1 = layout.padL + ((state.viewTo - state.fullFrom) / full) * plotW;
    ctx.fillStyle = "rgba(94, 163, 232, 0.45)";
    ctx.fillRect(x0, top, Math.max(2, x1 - x0), 10);
    const zoomed = state.viewFrom > state.fullFrom + 1000 || state.viewTo < state.fullTo - 1000;
    if (!zoomed) return;
    ctx.font = "11px Segoe UI, PingFang SC, Noto Sans SC, Microsoft YaHei, sans-serif";
    ctx.fillStyle = "#8a8f9c";
    ctx.textAlign = "left";
    ctx.fillText(shortTime(state.fullFrom), layout.padL, layout.height - 2);
    ctx.textAlign = "right";
    ctx.fillText(shortTime(state.fullTo), layout.width - layout.padR, layout.height - 2);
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
    return { width: canvas.clientWidth || 720, padL: 48, padR: 16, rulerTop: PLOT_BOTTOM + AXIS_H };
  }

  function timeAt(layout, state, x) {
    const plotW = layout.width - layout.padL - layout.padR;
    const ratio = clamp((x - layout.padL) / plotW, 0, 1);
    return state.fullFrom + ratio * (state.fullTo - state.fullFrom);
  }

  function valuesFor(visible, isp) {
    return visible
      .filter((item) => item.isp === isp && typeof item.point.avg_ms === "number")
      .map((item) => item.point.avg_ms)
      .sort((a, b) => a - b);
  }

  function floor10(value) { return Math.floor(value / 10) * 10; }
  function ceil10(value) { return Math.ceil(value / 10) * 10; }

  // Auto-centred linear shared axis (chart-design §2): per-ISP body from a
  // Tukey fence capped at median*2.5, shared range = body span + padding,
  // min span 48 ms, lo floored to 10 ms and clamped at 0, hi ceiled to 10 ms.
  // Raw values only; smoothing never feeds the scale.
  function typicalScale(visible) {
    const series = {};
    let rawLo = Infinity;
    let rawHi = -Infinity;
    for (const isp of ISPS) {
      const values = valuesFor(visible, isp.key);
      if (!values.length) continue;
      const center = quantile(values, 0.5);
      const q1 = quantile(values, 0.25);
      const q3 = quantile(values, 0.75);
      const iqr = q3 - q1;
      const upperFence = q3 + 1.5 * iqr;
      const inFence = values.filter((value) => value <= upperFence);
      const bodyHi = Math.min(inFence[inFence.length - 1], center * 2.5);
      const lowerFence = q1 - 1.5 * iqr;
      const bodyLo = values.find((value) => value >= lowerFence);
      series[isp.key] = { center, jitter: Math.max(iqr / 2, 1), max: bodyHi, eveningDelta: null };
      rawLo = Math.min(rawLo, bodyLo);
      rawHi = Math.max(rawHi, bodyHi);
    }
    if (!Number.isFinite(rawLo)) return null;
    const bodySpan = rawHi - rawLo;
    const bodyMid = (rawLo + rawHi) / 2;
    const pad = Math.max(0.25 * bodySpan, 24);
    const span = Math.max(bodySpan + 2 * pad, 48);
    const lo = Math.max(0, floor10(bodyMid - span / 2));
    const hi = ceil10(bodyMid + span / 2);
    return { min: lo, max: hi, series, mode: "typical" };
  }

  function fullScale(visible) {
    const series = {};
    let max = 0;
    let any = false;
    for (const isp of ISPS) {
      const values = valuesFor(visible, isp.key);
      if (!values.length) continue;
      any = true;
      const center = quantile(values, 0.5);
      const peak = values[values.length - 1];
      series[isp.key] = { center, jitter: Math.max((quantile(values, 0.75) - quantile(values, 0.25)) / 2, 1), max: peak, eveningDelta: null };
      max = Math.max(max, peak);
    }
    if (!any) return null;
    return { min: 0, max: Math.max(ceil10(max * 1.05), 48), series, mode: "full" };
  }

  function isOffScale(value, scale) {
    if (!scale || scale.mode === "full") return false;
    return value > scale.max;
  }

  // 5 Y ticks, evenly spaced lo..hi inclusive, each rounded to the nearest
  // 5 ms. The label IS the tick value: gridlines are drawn at yOf(label).
  function yTicks(scale) {
    if (!scale) return [];
    const step = (scale.max - scale.min) / 4;
    const ticks = [];
    for (let i = 0; i < 5; i += 1) ticks.push(Math.round((scale.min + i * step) / 5) * 5);
    return ticks;
  }

  function toMs(t) { return typeof t === "number" ? t : Date.parse(t); }

  // A bucket is drawable when it has a numeric average, is not a whole-bucket
  // failure, and (in typical mode) is not off-scale. Gaps stay gaps.
  // NOTE: this is only for the smoothed line / jitter band. The RAW line
  // must not use it — see isRawDrawable / clampToScale below.
  function isDrawable(point, scale) {
    if (!point || typeof point.avg_ms !== "number") return false;
    if (point.total > 0 && point.fail === point.total) return false;
    return !isOffScale(point.avg_ms, scale);
  }

  // Raw-line drawable: numeric and not a whole-bucket failure. Off-scale
  // spikes ARE drawable — clamped, never skipped (PR5 fix).
  function isRawDrawable(point) {
    if (!point || typeof point.avg_ms !== "number") return false;
    if (point.total > 0 && point.fail === point.total) return false;
    return true;
  }

  // Clamp a raw value to the visible axis for DRAWING only. The returned
  // value is the top edge in typical mode (a spike excursion), the true
  // value in full mode. Never use this for labels, tooltips or the scale.
  function clampToScale(value, scale) {
    if (!scale || scale.mode === "full") return value;
    return Math.min(value, scale.max);
  }

  // Off-scale points in the visible window, as spike stems: each carries
  // its TRUE value plus the axis value it is clamped to for drawing.
  function spikeStemsFor(rows, scale) {
    const stems = [];
    for (const row of rows || []) {
      const point = row.point;
      if (!point || typeof point.avg_ms !== "number") continue;
      if (point.total > 0 && point.fail === point.total) continue;
      if (isOffScale(point.avg_ms, scale)) {
        stems.push({ isp: row.isp, t: point.t, value: point.avg_ms, clampedTo: scale.max });
      }
    }
    return stems;
  }

  function drawSpikeStems(ctx, clusters, layout) {
    ctx.save();
    for (const cluster of clusters) {
      ctx.strokeStyle = cluster.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cluster.x, layout.plotTop);
      ctx.lineTo(cluster.x, layout.plotTop + 14);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Display-only 3-point centred moving average (chart-design §3). Returns
  // one entry per input point: the smoothed value, or null where the line
  // must break (gap, missing/failed bucket, off-scale spike). A spike value
  // never enters a neighbour's mean. Stored values, tooltips, spike labels
  // and scale inputs are never smoothed.
  function smoothSeries(points, bucketMs, maxInScale) {
    const out = new Array(points.length).fill(null);
    const usable = (point) => {
      if (!point || typeof point.avg_ms !== "number") return false;
      if (point.total > 0 && point.fail === point.total) return false;
      if (typeof maxInScale === "number" && point.avg_ms > maxInScale) return false;
      return true;
    };
    let i = 0;
    while (i < points.length) {
      if (!usable(points[i])) { i += 1; continue; }
      let j = i;
      while (j + 1 < points.length && usable(points[j + 1])
        && toMs(points[j + 1].t) - toMs(points[j].t) <= bucketMs * 1.5) j += 1;
      for (let k = i; k <= j; k += 1) {
        let sum = 0;
        let n = 0;
        for (const m of [k - 1, k, k + 1]) {
          if (m >= i && m <= j) { sum += points[m].avg_ms; n += 1; }
        }
        out[k] = sum / n;
      }
      i = j + 1;
    }
    return out;
  }

  // Split time-ordered points into drawable segments of [x, y] pairs.
  // valueFn(point, index) returns a y (or null to break). A new segment
  // starts after a null and after a time gap > 1.5 buckets from the
  // previous drawn point.
  function segmentsFor(points, valueFn, bucketMs, xOf) {
    const segments = [];
    let current = null;
    let previous = null;
    points.forEach((point, index) => {
      const y = valueFn(point, index);
      const gap = previous && toMs(point.t) - toMs(previous.t) > bucketMs * 1.5;
      if (y == null || gap) {
        current = null;
        if (y == null) { previous = null; return; }
      }
      if (!current) { current = []; segments.push(current); }
      current.push([xOf(point.t), y]);
      previous = point;
    });
    return segments;
  }

  function strokeSegments(ctx, segments, { color, width, alpha }) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const segment of segments) {
      if (!segment.length) continue;
      ctx.beginPath();
      segment.forEach(([x, y], index) => {
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
    ctx.restore();
  }

  function hexA(hex, alpha) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }

  // Constant half-IQR band around the smoothed line, ISP colour at 0.08.
  // Segments follow the same breaks as the smoothed line (nulls and gaps).
  function drawBand(ctx, points, smoothed, jitter, xOf, yOf, color, bucketMs) {
    const segments = segmentsFor(points, (_point, index) => (
      smoothed[index] == null ? null : smoothed[index]
    ), bucketMs, (point) => point);
    ctx.save();
    ctx.fillStyle = hexA(color, 0.08);
    for (const segment of segments) {
      if (!segment.length) continue;
      ctx.beginPath();
      segment.forEach(([point, value], index) => {
        const x = xOf(point.t);
        const y = yOf(value + jitter);
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      for (let index = segment.length - 1; index >= 0; index -= 1) {
        const [point, value] = segment[index];
        ctx.lineTo(xOf(point.t), yOf(value - jitter));
      }
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // Evening delta: median of SGT 19:00-23:00 buckets minus median of the
  // rest, per ISP, from raw buckets. Null when either side has < 6 buckets
  // or |delta| < 10 ms (no claim without data).
  function eveningDeltaFor(points) {
    const evening = [];
    const rest = [];
    for (const point of points) {
      if (typeof point.avg_ms !== "number") continue;
      if (point.total > 0 && point.fail === point.total) continue;
      const hour = new Date(Date.parse(point.t) + SGT).getUTCHours();
      (hour >= 19 && hour < 23 ? evening : rest).push(point.avg_ms);
    }
    if (evening.length < 6 || rest.length < 6) return null;
    evening.sort((a, b) => a - b);
    rest.sort((a, b) => a - b);
    const delta = Math.round(quantile(evening, 0.5) - quantile(rest, 0.5));
    return Math.abs(delta) >= 10 ? delta : null;
  }

  function clusterSpikes(spikes, gap) {
    const sorted = spikes.slice().sort((a, b) => a.x - b.x || b.value - a.value);
    const clusters = [];
    for (const spike of sorted) {
      const last = clusters[clusters.length - 1];
      if (last && last.color === spike.color && Math.abs(last.x - spike.x) < gap) {
        last.count += 1;
        if (spike.value > last.value) {
          last.value = spike.value;
          last.x = spike.x;
          last.isp = spike.isp;
          last.t = spike.t;
        }
        continue;
      }
      clusters.push({ x: spike.x, value: spike.value, color: spike.color, count: 1, isp: spike.isp, t: spike.t });
    }
    return clusters;
  }

  // Nearest stored 5-minute bucket per ISP at a time. Pure lookup: the
  // returned avg_ms values are exactly the stored bucket averages.
  function findNearestPoint(points, timeMs, maxDt) {
    let best = null;
    let bestDt = Infinity;
    for (const point of points || []) {
      const dt = Math.abs(Date.parse(point.t) - timeMs);
      if (dt < bestDt) { bestDt = dt; best = point; }
    }
    return best && bestDt <= maxDt ? best : null;
  }

  function nearestAt(state, timeMs) {
    const bucketMs = state.data.bucket_seconds * 1000;
    return ISPS.map((isp) => ({
      isp: isp.key,
      point: findNearestPoint(state.machine.series[isp.key] || [], timeMs, bucketMs * 1.5),
    }));
  }

  function viewTimeAt(layout, state, x) {
    const plotW = layout.width - layout.padL - layout.padR;
    const ratio = clamp((x - layout.padL) / plotW, 0, 1);
    return state.viewFrom + ratio * (state.viewTo - state.viewFrom);
  }

  function hoverAt(layout, state, x) {
    const clampedX = clamp(x, layout.padL, layout.width - layout.padR);
    return { x: clampedX, timeMs: viewTimeAt(layout, state, clampedX) };
  }

  function spikeHit(state, x, y) {
    if (!state.clusters || y > PLOT_TOP + 20) return null;
    let best = null;
    let bestDx = Infinity;
    for (const cluster of state.clusters) {
      const dx = Math.abs(cluster.x - x);
      if (dx < bestDx) { bestDx = dx; best = cluster; }
    }
    return bestDx <= 16 ? best : null;
  }

  function hoverTimeText(ms) {
    const date = new Date(ms);
    return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }

  function drawCrosshair(ctx, layout, state, scale, yOf, xOf) {
    if (!state.hover) return;
    const hx = clamp(state.hover.x, layout.padL, layout.width - layout.padR);
    ctx.strokeStyle = "rgba(242, 243, 245, 0.45)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hx, layout.plotTop);
    ctx.lineTo(hx, layout.plotBottom);
    ctx.stroke();
    for (const row of nearestAt(state, state.hover.timeMs)) {
      const point = row.point;
      if (!point || typeof point.avg_ms !== "number") continue;
      const isp = ISPS.find((item) => item.key === row.isp);
      const y = isOffScale(point.avg_ms, scale) ? layout.plotTop : yOf(point.avg_ms);
      ctx.fillStyle = isp.line;
      ctx.beginPath();
      ctx.arc(xOf(point.t), y, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function updateTooltip(canvas, state) {
    const tooltip = state.tooltip;
    if (!tooltip) return;
    if (state.spikeHover) {
      const cluster = state.spikeHover;
      const isp = ISPS.find((item) => item.key === cluster.isp) || { name: "", color: cluster.color };
      const count = cluster.count > 1 ? `（附近共 ${cluster.count} 个尖峰，最高为此值）` : "";
      const time = cluster.t ? hoverTimeText(Date.parse(cluster.t)) : hoverTimeText(state.hover ? state.hover.timeMs : state.viewFrom);
      tooltip.innerHTML = `<div class="tooltip-title">${time}</div><div><span style="color:${isp.color}">●</span> ${isp.name} 尖峰 ${Math.round(cluster.value)} ms${count}</div>`;
      tooltip.hidden = false;
    } else if (state.hover) {
      const rows = nearestAt(state, state.hover.timeMs).filter((row) => row.point);
      if (!rows.length) { tooltip.hidden = true; return; }
      const lines = rows.map((row) => {
        const isp = ISPS.find((item) => item.key === row.isp);
        const point = row.point;
        if (point.total > 0 && point.fail === point.total) {
          return `<div><span style="color:${isp.color}">●</span> ${isp.name} 失败</div>`;
        }
        if (typeof point.avg_ms !== "number") {
          return `<div><span style="color:${isp.color}">●</span> ${isp.name} 无采样</div>`;
        }
        const value = `${Math.round(point.avg_ms)} ms`;
        const smoothed = state.smoothed?.[row.isp]?.get(point.t);
        const suffix = typeof smoothed === "number" && Math.abs(smoothed - point.avg_ms) >= 2
          ? ` <span style="color:#8a8f9c">（平滑 ${Math.round(smoothed)} ms）</span>`
          : "";
        return `<div><span style="color:${isp.color}">●</span> ${isp.name} ${value}${suffix}</div>`;
      }).join("");
      tooltip.innerHTML = `<div class="tooltip-title">${hoverTimeText(state.hover.timeMs)}</div>${lines}`;
      tooltip.hidden = false;
    } else {
      tooltip.hidden = true;
      return;
    }
    const width = canvas.clientWidth || 720;
    const left = clamp((state.spikeHover ? state.spikeHover.x : state.hover.x) + 12, 8, Math.max(8, width - 200));
    tooltip.style.left = `${left}px`;
    tooltip.style.top = "8px";
  }

  // Largest spikes first, but the single largest spike in the window is
  // ALWAYS labelled — it must never be silently dropped because 4-6 other
  // labels already filled the limit (PR5: a 1200 ms spike is the news).
  function labelSpikes(clusters, gap, limit) {
    const chosen = [];
    const sorted = clusters.slice().sort((a, b) => b.value - a.value);
    for (const cluster of sorted) {
      if (chosen.length >= limit) break;
      if (chosen.length > 0 && chosen.some((item) => Math.abs(item.x - cluster.x) < gap)) continue;
      chosen.push(cluster);
    }
    return chosen.sort((a, b) => a.x - b.x);
  }

  function timeTicks(from, to, plotWidth) {
    const span = to - from;
    if (!(span > 0) || !(plotWidth > 0)) return [];
    const steps = [5, 10, 15, 30, 60, 120, 180, 360, 720, 1440].map((minutes) => minutes * 60000);
    const minGapPx = 88;
    let step = steps[steps.length - 1];
    for (const candidate of steps) {
      if ((span / candidate) * minGapPx <= plotWidth) {
        step = candidate;
        break;
      }
    }
    const ticks = [];
    let t = Math.ceil(from / step) * step;
    if (t < from) t += step;
    for (; t <= to + 1; t += step) ticks.push(t);
    return ticks;
  }

  function quantile(sorted, portion) {
    if (!sorted.length) return 0;
    const index = (sorted.length - 1) * portion;
    const low = Math.floor(index);
    const high = Math.ceil(index);
    if (low === high) return sorted[low];
    return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
  }

  function axisTime(ms, span) {
    const date = new Date(ms);
    const hour = String(date.getHours()).padStart(2, "0");
    const minute = String(date.getMinutes()).padStart(2, "0");
    if (span >= 20 * 60 * 60 * 1000) return `${date.getMonth() + 1}/${date.getDate()} ${hour}:${minute}`;
    return `${hour}:${minute}`;
  }

  function shortTime(ms) {
    const date = new Date(ms);
    return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function scaleFor(seriesValues, mode) {
    const visible = [];
    for (const isp of ISPS) {
      for (const avg of seriesValues[isp.key] || []) {
        if (typeof avg === "number") visible.push({ isp: isp.key, point: { avg_ms: avg, t: "1970-01-01T00:00:00.000Z" } });
      }
    }
    return mode === "full" ? fullScale(visible) : typicalScale(visible);
  }

  window.J16Chart = { mount, scaleFor, timeTicks, labelSpikes, clusterSpikes, findNearestPoint, smoothSeries, yTicks, eveningDeltaFor, clampToScale, spikeStemsFor, isOffScale };
})();
