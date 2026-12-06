import fs from "fs";
import vm from "vm";

const code = fs.readFileSync(new URL("../public/chart.js", import.meta.url), "utf8");
const sandbox = { window: {}, console };
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const { scaleFor, timeTicks, labelSpikes, yTicks } = sandbox.J16Chart;
// The time axis sits under the plot. Read the plot bottom from the
// source so the assertion follows the chart height (the compact pass
// shortened it from 244 to 160) instead of hardcoding an old pixel.
const plotBottom = Number(/const PLOT_BOTTOM = (\d+);/.exec(code)?.[1] ?? 244);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const stable = Array.from({ length: 80 }, (_, index) => 190 + (index % 5) * 8);
const spikes = [1829, 1940, 2369, 1937, 1658, 1800, 2100];
const low = Array.from({ length: 80 }, (_, index) => 16 + (index % 4) * 4);
const lowBumps = [382, 666, 424, 510, 390];

const typical = scaleFor({
  telecom: stable.concat(spikes),
  unicom: stable.map((value) => value + 15).concat([1700, 2200]),
  mobile: low.concat(lowBumps),
}, "typical");

// Auto-centred, linear, shared axis — NOT anchored at 0. The pooled fixture
// still starts at 0 only because the mobile body sits near 0; a high body
// must lift the axis off 0 (that is the fix for the empty-space complaint).
assert(typical.min === 0, "pooled axis still starts at 0 when a body is near 0");
assert(typical.max === 300, `pooled typical max should be 300, got ${typical.max}`);
assert(typical.max <= 600, `typical max ${typical.max} still stretches toward the spike`);
assert(typical.max >= 220, `typical max ${typical.max} leaves no room around 200 ms`);
assert(200 / typical.max >= 0.3, `200 ms is only ${(200 / typical.max).toFixed(2)} of the axis`);
assert(20 / typical.max >= 0.03, "the low line has no visible height");
assert(spikes.every((value) => value > typical.max), "peaks must stay above the typical axis");
assert(lowBumps.every((value) => value > typical.max), "low-series bumps must be top spikes, not bottom labels");

const stableOnly = scaleFor({ telecom: stable.concat(spikes) }, "typical");
assert(stableOnly.min === 160 && stableOnly.max === 250,
  `stable-only axis should centre on its body, got ${stableOnly.min}-${stableOnly.max}`);
assert(stableOnly.min > 0, "a high body must lift the axis off 0");

const lowOnly = scaleFor({ mobile: low.concat(lowBumps) }, "typical");
assert(lowOnly.min === 0 && lowOnly.max === 60,
  `low-only axis should be 0-60, got ${lowOnly.min}-${lowOnly.max}`);

// Linearity + labels: 5 evenly spaced ticks, values are the scale's own.
const yTickValues = yTicks(typical);
assert(yTickValues.length === 5, `expected 5 y ticks, got ${yTickValues.length}`);
assert(Math.abs(yTickValues[0] - typical.min) <= 5 && Math.abs(yTickValues[4] - typical.max) <= 5,
  "ticks must span the axis (labels rounded to nearest 5 ms)");
for (let i = 1; i < yTickValues.length; i++) {
  assert(Math.abs((yTickValues[i] - yTickValues[i - 1]) - (yTickValues[1] - yTickValues[0])) <= 5,
    "y ticks must be evenly spaced (linear scale)");
}
// Body occupies a sane fraction of the plot (neither squashed nor filling it).
assert((237 - 16) / (typical.max - typical.min) >= 0.35 &&
       (237 - 16) / (typical.max - typical.min) <= 0.8,
  "body should occupy 35-80% of plot height");

const noisy = stable.slice(0, 56).concat(Array.from({ length: 24 }, () => 1900));
const noisyScale = scaleFor({ telecom: noisy, unicom: stable, mobile: low }, "typical");
assert(noisyScale.max < 800, `fat tail still sets the axis at ${noisyScale.max}`);
assert(1900 > noisyScale.max, "a fat tail is still on scale");

const full = scaleFor({ telecom: stable.concat(spikes), unicom: [], mobile: [] }, "full");
assert(full.mode === "full", "full mode flag");
assert(full.max >= 2369, "full mode hides the real peak");

const from = Date.parse("2026-11-28T07:41:00Z");
const to = Date.parse("2026-11-28T18:35:00Z");
const ticks = timeTicks(from, to, 800);
assert(ticks.length >= 4 && ticks.length <= 10, `expected a sparse time axis, got ${ticks.length}`);
for (let index = 1; index < ticks.length; index += 1) {
  assert(ticks[index] > ticks[index - 1], "time ticks must increase");
}

const crowded = Array.from({ length: 30 }, (_, index) => ({
  x: 40 + index * 22,
  value: 1000 + (index % 7) * 180,
  color: "#d4522a",
}));
const labels = labelSpikes(crowded, 76, 4);
assert(labels.length <= 4, `too many spike labels: ${labels.length}`);
for (let index = 1; index < labels.length; index += 1) {
  assert(Math.abs(labels[index].x - labels[index - 1].x) >= 76, "spike labels overlap");
}

const texts = [];
const ctx = {
  font: "",
  fillStyle: "",
  strokeStyle: "",
  textAlign: "left",
  textBaseline: "alphabetic",
  lineWidth: 1,
  lineJoin: "miter",
  setTransform() {},
  clearRect() {},
  fillRect() {},
  beginPath() {},
  moveTo() {},
  lineTo() {},
  stroke() {},
  fill() {},
  closePath() {},
  strokeText() {},
  fillText(text, x, y) { texts.push({ text: String(text), x, y, align: ctx.textAlign }); },
  save() {},
  restore() {},
  measureText(text) { return { width: String(text).length * 7 }; },
};
function element(className) {
  return {
    className,
    style: {},
    hidden: false,
    clientWidth: 900,
    width: 0,
    height: 0,
    parentElement: null,
    children: [],
    textContent: "",
    replaceChildren(...kids) {
      this.children = kids;
      for (const kid of kids) kid.parentElement = this;
    },
    append(...kids) {
      this.children.push(...kids);
      for (const kid of kids) kid.parentElement = this;
    },
    addEventListener() {},
    setAttribute() {},
    querySelector(selector) {
      const queue = [...this.children];
      while (queue.length) {
        const node = queue.shift();
        if ((selector === ".lane-summary" || selector === ".axis-note") && (node.className === "lane-summary" || node.className === "axis-note")) return node;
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
const samples = stable.concat(spikes);
sandbox.J16Chart.mount(host, {
  id: "machine-1",
  series: {
    telecom: samples.map((avg, index) => ({ t: new Date(Date.parse(fromIso) + index * 300000).toISOString(), avg_ms: avg, total: 1, fail: 0 })),
    unicom: stable.map((avg, index) => ({ t: new Date(Date.parse(fromIso) + index * 300000).toISOString(), avg_ms: avg + 12, total: 1, fail: 0 })),
    mobile: low.concat(lowBumps).map((avg, index) => ({ t: new Date(Date.parse(fromIso) + index * 300000).toISOString(), avg_ms: avg, total: 1, fail: 0 })),
  },
}, {
  from: "2026-11-25T18:40:00.000Z",
  now: "2026-11-28T18:40:00.000Z",
  bucket_seconds: 300,
});
const timeLabels = texts.filter((item) => /^\d{1,2}:\d{2}$/.test(item.text) || /^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/.test(item.text));
assert(timeLabels.length >= 4, `time axis has ${timeLabels.length} labels`);
assert(timeLabels.every((item) => item.y > plotBottom), "time labels must sit under the plot");
// Spike labels now read "联通1200" (ISP + true value, PR5) and the limit is
// 6, not 4 — the largest spike must never be dropped. Parse the trailing number.
const spikeValueOf = (text) => { const m = /\d+$/.exec(String(text)); return m ? Number(m[0]) : NaN; };
const valueLabels = texts.filter((item) => spikeValueOf(item.text) >= 1000);
assert(valueLabels.length > 0 && valueLabels.length <= 6, `spike value labels ${valueLabels.length}`);
assert(valueLabels.every((item) => item.y < 30), "spike values must stay in the top gutter");
assert(!texts.some((item) => Number(item.text) >= 300 && item.y > plotBottom), "latency numbers must not cover the time axis");

console.log(`typical ${typical.min}-${typical.max}; stable ${stableOnly.min}-${stableOnly.max}; low ${lowOnly.min}-${lowOnly.max}; noisy max ${Math.round(noisyScale.max)}; yTicks ${yTickValues.join(",")}; ticks ${ticks.length}; labels ${labels.length}; painted time ${timeLabels.length}`);
