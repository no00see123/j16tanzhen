import fs from "fs";
import vm from "vm";

// Chart fidelity (PR2, chart-design §5.3): raw values preserved, spikes
// true, scale linear and shared, smoothing display-only and bounded,
// gaps/failures never drawn through, evening delta from raw buckets.
const code = fs.readFileSync(new URL("../public/chart.js", import.meta.url), "utf8");
const sandbox = { window: {}, console };
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const { scaleFor, smoothSeries, yTicks, findNearestPoint, clusterSpikes, eveningDeltaFor } =
  sandbox.J16Chart;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const stable = Array.from({ length: 80 }, (_, index) => 190 + (index % 5) * 8);
const spikes = [1829, 1940, 2369, 1937, 1658, 1800, 2100];
const low = Array.from({ length: 80 }, (_, index) => 16 + (index % 4) * 4);
const lowBumps = [382, 666, 424, 510, 390];
const t0 = Date.parse("2026-11-28T07:41:00Z");
const at = (index) => new Date(t0 + index * 300000).toISOString();

// 1. Raw values preserved — tooltip lookup is exact, smoothing never feeds it.
const pts = stable.concat(spikes).map((avg, i) => ({
  t: at(i), avg_ms: avg, total: 1, fail: 0,
}));
for (const p of pts) {
  const found = findNearestPoint(pts, Date.parse(p.t), 300000 * 1.5);
  assert(found.avg_ms === p.avg_ms, `tooltip must return raw ${p.avg_ms}, got ${found.avg_ms}`);
}
// Smoothing never changes the scale inputs either: scaleFor consumes raw only.
const typical = scaleFor({
  telecom: stable.concat(spikes),
  unicom: stable.map((value) => value + 15).concat([1700, 2200]),
  mobile: low.concat(lowBumps),
}, "typical");
assert(typical.min === 0 && typical.max === 300, `pooled axis should be 0-300, got ${typical.min}-${typical.max}`);

// 2. Smoothing is display-only and bounded: 3-pt mean, never outside its
//    window, never across a gap/spike/failure. Alternating 190/222 calms.
const sm = smoothSeries(
  [190, 222, 190, 222, 190].map((avg, i) => ({ t: at(i), avg_ms: avg })),
  300000,
);
assert(sm.every((v) => v >= 190 && v <= 222), "smoothed value left its raw window");
assert(Math.max(...sm) - Math.min(...sm) < 32, "smoothing did not calm the jitter");
assert(Math.abs(sm[0] - (190 + 222) / 2) < 1e-9, "run endpoint uses only the 2 available buckets");
// A spike breaks the smoothed line and never smears into neighbours.
// (The scale max is passed in: off-scale is defined by the axis, not by a
// second spike detector inside the smoother.)
const withSpike = smoothSeries(
  [{ t: at(0), avg_ms: 200 }, { t: at(1), avg_ms: 210 }, { t: at(2), avg_ms: 2369 }, { t: at(3), avg_ms: 205 }],
  300000, 300,
);
assert(withSpike[2] === null, "spike bucket must be null in the smoothed series");
assert(withSpike[1] !== 900 && withSpike[3] !== 900, "spike must not smear into neighbours");
assert(Math.abs(withSpike[1] - 205) < 1e-9 && withSpike[3] === 205, "neighbours keep their own 2-bucket mean");
// Gaps and failures break the line too.
const withGap = smoothSeries(
  [{ t: at(0), avg_ms: 200 }, { t: at(1), avg_ms: 210 }, { t: at(4), avg_ms: 205 }],
  300000,
);
assert(withGap[2] === 205, "a lone bucket after a gap is its own raw value");
const withFail = smoothSeries(
  [{ t: at(0), avg_ms: 200 }, { t: at(1), avg_ms: 210, total: 5, fail: 5 }, { t: at(2), avg_ms: 205 }],
  300000,
);
assert(withFail[1] === null, "a failed bucket must break the smoothed line");
assert(withFail[0] === 200 && withFail[2] === 205, "failed bucket must not enter a neighbour's mean");
// Missing (non-numeric) buckets break the line.
const withMissing = smoothSeries(
  [{ t: at(0), avg_ms: 200 }, { t: at(1), avg_ms: null }, { t: at(2), avg_ms: 205 }],
  300000,
);
assert(withMissing[1] === null && withMissing[0] === 200 && withMissing[2] === 205,
  "a missing bucket must break the smoothed line");

// 3. Spikes are true: cluster value = max raw, never the mean, never clipped.
const clusters = clusterSpikes(
  spikes.map((v, i) => ({ x: 100 + i * 40, value: v, color: "#1d6fbf", isp: "telecom", t: at(i) })),
  28,
);
assert(Math.max(...clusters.map((c) => c.value)) === 2369, "spike label must be the true max");

// 4. Scale is linear, shared, labelled: one min/max for all three ISPs,
//    5 evenly spaced ticks, and the tick spacing is constant.
assert(typical.series.telecom && typical.series.unicom && typical.series.mobile,
  "all three ISPs share the one axis");
const ticks = yTicks(typical);
assert(ticks.length === 5, `expected 5 y ticks, got ${ticks.length}`);
for (let i = 1; i < ticks.length; i++) {
  assert(Math.abs((ticks[i] - ticks[i - 1]) - (ticks[1] - ticks[0])) <= 5,
    "y ticks must be evenly spaced (linear scale)");
}
assert(Math.abs(ticks[0] - typical.min) <= 5 && Math.abs(ticks[4] - typical.max) <= 5,
  "ticks must span the axis");

// 5. Evening delta is computed from raw buckets: evening +40 ms vs rest.
const eveningPts = [];
for (let i = 0; i < 24; i++) {
  // 11:00-15:00 UTC = 19:00-23:00 SGT (evening); the rest is daytime.
  const hour = 8 + Math.floor(i / 2);
  const base = Date.parse("2026-11-28T00:00:00Z") + hour * 3600000 + (i % 2) * 1800000;
  eveningPts.push({ t: new Date(base).toISOString(), avg_ms: hour >= 11 && hour < 15 ? 240 : 200, total: 1, fail: 0 });
}
assert(eveningDeltaFor(eveningPts) === 40, `evening delta should be +40, got ${eveningDeltaFor(eveningPts)}`);
// Fewer than 6 evening buckets: no claim at all.
const fewEvening = eveningPts.filter((p) => {
  const h = new Date(Date.parse(p.t) + 8 * 3600000).getUTCHours();
  return !(h >= 19 && h < 23);
}).concat(eveningPts.filter((p) => {
  const h = new Date(Date.parse(p.t) + 8 * 3600000).getUTCHours();
  return h >= 19 && h < 23;
}).slice(0, 3));
assert(eveningDeltaFor(fewEvening) === null, "evening delta needs >= 6 buckets per side");
// A < 10 ms delta is omitted, not reported as ±0.
const flatEvening = eveningPts.map((p) => ({ ...p, avg_ms: 200 }));
assert(eveningDeltaFor(flatEvening) === null, "a sub-10 ms evening delta must be omitted");

// 6. Gaps and failures are not drawn through, and the tooltip can still
//    name a failed bucket (findNearestPoint returns it; the UI says 失败).
const failedPts = [
  { t: at(0), avg_ms: 200, total: 1, fail: 0 },
  { t: at(1), avg_ms: null, total: 5, fail: 5 },
  { t: at(2), avg_ms: 205, total: 1, fail: 0 },
];
assert(findNearestPoint(failedPts, Date.parse(at(1)), 450000)?.fail === 5,
  "tooltip lookup must still return the failed bucket");

// 7. Paint-level: the axis note states ONLY the axis range + mode —
//    via the mock-DOM mount harness. (Evening delta is still computed from
//    raw buckets and asserted in §5; it is visible in the chart shading,
//    not restated as a sentence.)
const texts = [];
const ctx = {
  font: "", fillStyle: "", strokeStyle: "", textAlign: "left", textBaseline: "alphabetic",
  lineWidth: 1, lineJoin: "miter", globalAlpha: 1,
  setTransform() {}, clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {},
  lineTo() {}, stroke() {}, fill() {}, closePath() {}, strokeText() {}, arc() {},
  fillText(text) { texts.push(String(text)); },
  measureText(text) { return { width: String(text).length * 7 }; },
  save() {}, restore() {},
};
function element(className) {
  return {
    className, style: {}, hidden: false, clientWidth: 900, width: 0, height: 0,
    parentElement: null, children: [], textContent: "",
    replaceChildren(...kids) { this.children = kids; for (const kid of kids) kid.parentElement = this; },
    append(...kids) { this.children.push(...kids); for (const kid of kids) kid.parentElement = this; },
    addEventListener() {}, setAttribute() {},
    querySelector(selector) {
      const queue = [...this.children];
      while (queue.length) {
        const node = queue.shift();
        if (selector === ".axis-note" && node.className === "axis-note") return node;
        queue.push(...(node.children || []));
      }
      return null;
    },
    getContext() { return ctx; },
  };
}
sandbox.document = { createElement: (tag) => element(tag) };
const host = element("chart-host");
const fromIso = "2026-11-28T07:41:00.000Z";
sandbox.J16Chart.mount(host, {
  id: "machine-1",
  series: {
    telecom: stable.concat(spikes).map((avg, index) => ({ t: new Date(Date.parse(fromIso) + index * 300000).toISOString(), avg_ms: avg, total: 1, fail: 0 })),
    unicom: stable.map((avg, index) => ({ t: new Date(Date.parse(fromIso) + index * 300000).toISOString(), avg_ms: avg + 12, total: 1, fail: 0 })),
    mobile: low.concat(lowBumps).map((avg, index) => ({ t: new Date(Date.parse(fromIso) + index * 300000).toISOString(), avg_ms: avg, total: 1, fail: 0 })),
  },
}, { from: "2026-11-25T18:40:00.000Z", now: "2026-11-28T18:40:00.000Z", bucket_seconds: 300 });
const summary = host.querySelector(".axis-note");
// Mount fixture: unicom is stable+12 with no spikes, so the shared body
// tops out at 234 ms and the axis is 0-290 (same formula, different data).
// PR3: the axis note is ONLY the range + mode. Centre, jitter, spikes and
// the evening delta must NOT be re-stated as text — they are already in
// the top numbers, the chart, the spike markers and the tooltip.
assert(summary && /^纵轴 0-290 · 常见$/.test(summary.textContent),
  `axis note must be only range + mode, got: ${summary?.textContent}`);
assert(!/抖动|晚高峰|尖峰|电信|联通|移动/.test(summary.textContent),
  "axis note must not restate per-ISP centre/jitter/spike/evening text");

// Evening-delta mount: telecom evening buckets +40 ms vs rest.
const host2 = element("chart-host");
const dayPts = [];
for (let i = 0; i < 48; i++) {
  const t = new Date(Date.parse("2026-11-27T00:00:00Z") + i * 3600000).toISOString();
  const h = new Date(Date.parse(t) + 8 * 3600000).getUTCHours();
  dayPts.push({ t, avg_ms: h >= 19 && h < 23 ? 240 : 200, total: 1, fail: 0 });
}
sandbox.J16Chart.mount(host2, {
  id: "machine-2",
  series: { telecom: dayPts, unicom: dayPts.map((p) => ({ ...p, avg_ms: 210 })), mobile: [] },
}, { from: "2026-11-26T00:00:00.000Z", now: "2026-11-29T00:00:00.000Z", bucket_seconds: 300 });
const summary2 = host2.querySelector(".axis-note");
assert(summary2 && /^纵轴 \d+-\d+ · 常见$/.test(summary2.textContent),
  `axis note must stay range-only even with an evening delta, got: ${summary2?.textContent}`);

// 8. REGRESSION (PR5, user report 2026-11-30): a unicom spike over
//    1000 ms among ~70 ms values must be VISIBLE, not a flat line + triangle.
//    Fixture mirrors the HK card: telecom ~11, unicom ~71 with one 1200 ms
//    bucket, mobile ~133 — here all three sit near 70 ms so the axis stays
//    centred and the spike is the only off-scale point.
const regBase = Array.from({ length: 60 }, (_, i) => 68 + (i % 5));
const regUnicom = regBase.slice();
regUnicom[30] = 1200;
const regScale = scaleFor({
  telecom: regBase,
  unicom: regUnicom,
  mobile: regBase.map((v) => v + 60),
}, "typical");
assert(regScale.max <= 450, `normal axis must stay centred, got max ${regScale.max} (was 0-438 on the HK card)`);
assert(1200 > regScale.max, "the 1200 ms spike must be off the typical axis");
assert(regScale.min === 0 || regScale.min > 0, "axis stays linear and shared");
// (i) The spike draws as a clamped excursion to the top edge.
const { clampToScale, spikeStemsFor, isOffScale } = sandbox.J16Chart;
assert(isOffScale(1200, regScale), "1200 ms must be off-scale in typical mode");
assert(clampToScale(1200, regScale) === regScale.max,
  `spike must clamp to the axis top (${regScale.max}), got ${clampToScale(1200, regScale)}`);
assert(clampToScale(70, regScale) === 70, "normal values are never clamped");
const regRows = regUnicom.map((avg, i) => ({ isp: "unicom", point: { t: at(i), avg_ms: avg, total: 1, fail: 0 } }));
const regStems = spikeStemsFor(regRows, regScale);
assert(regStems.length === 1 && regStems[0].value === 1200 && regStems[0].clampedTo === regScale.max,
  `exactly one spike stem, true value 1200, got ${JSON.stringify(regStems)}`);
// (ii) The largest spike is always labelled, with ISP + true value — even
//     when 6 other spikes already fill the label budget.
const regClusters = clusterSpikes(
  [1200, 515, 722, 784, 538, 600, 650].map((v, i) => ({ x: 100 + i * 40, value: v, color: "#d4522a", isp: "unicom", t: at(i) })),
  28,
);
const regLabels = sandbox.J16Chart.labelSpikes(regClusters, 76, 6);
assert(regLabels.some((c) => c.value === 1200 && c.isp === "unicom"),
  `largest spike 1200 (unicom) must be labelled, got ${JSON.stringify(regLabels.map((c) => c.value))}`);
// (iii) Full-scale mode still shows the true 1200 peak as a line peak.
const regFull = scaleFor({ telecom: regBase, unicom: regUnicom, mobile: regBase }, "full");
assert(regFull.max >= 1200 && !isOffScale(1200, regFull),
  `full mode must reach the true peak, got max ${regFull.max}`);
assert(clampToScale(1200, regFull) === 1200, "full mode must not clamp the spike");
// Smoothing still breaks at the spike and never smears it.
const regSmooth = smoothSeries(
  regUnicom.slice(28, 33).map((avg, i) => ({ t: at(28 + i), avg_ms: avg })),
  300000, regScale.max,
);
assert(regSmooth[2] === null, "smoothed line must break at the 1200 ms spike");
assert(regSmooth[1] !== null && regSmooth[1] < 200 && regSmooth[3] !== null && regSmooth[3] < 200,
  "spike must not smear into neighbours");

console.log("chart fidelity: raw preserved, spikes true, scale linear, labels match");
