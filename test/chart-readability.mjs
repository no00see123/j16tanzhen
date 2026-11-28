import fs from "fs";
import vm from "vm";

const code = fs.readFileSync(new URL("../public/chart.js", import.meta.url), "utf8");
const sandbox = { window: {}, console };
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const { scaleFor, timeTicks, labelSpikes } = sandbox.J16Chart;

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

assert(typical.min === 0, "axis starts at 0");
assert(typical.max <= 600, `typical max ${typical.max} still stretches toward the spike`);
assert(typical.max >= 220, `typical max ${typical.max} leaves no room around 200 ms`);
assert(200 / typical.max >= 0.3, `200 ms is only ${(200 / typical.max).toFixed(2)} of the axis`);
assert(20 / typical.max >= 0.03, "the low line has no visible height");
assert(spikes.every((value) => value > typical.max), "peaks must stay above the typical axis");
assert(lowBumps.every((value) => value > typical.max), "low-series bumps must be top spikes, not bottom labels");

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
        if (selector === ".lane-summary" && node.className === "lane-summary") return node;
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
assert(timeLabels.every((item) => item.y > 200), "time labels must sit under the plot");
const valueLabels = texts.filter((item) => Number(item.text) >= 1000);
assert(valueLabels.length > 0 && valueLabels.length <= 4, `spike value labels ${valueLabels.length}`);
assert(valueLabels.every((item) => item.y < 30), "spike values must stay in the top gutter");
assert(!texts.some((item) => Number(item.text) >= 300 && item.y > 180), "latency numbers must not cover the time axis");

console.log(`typical max ${Math.round(typical.max)}; noisy max ${Math.round(noisyScale.max)}; ticks ${ticks.length}; labels ${labels.length}; painted time ${timeLabels.length}`);
