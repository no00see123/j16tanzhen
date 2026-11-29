import fs from "fs";
import vm from "vm";

const chartCode = fs.readFileSync(new URL("../public/chart.js", import.meta.url), "utf8");
const appCode = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const cssCode = fs.readFileSync(new URL("../public/app.css", import.meta.url), "utf8");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function count(text, needle) {
  return text.split(needle).length - 1;
}

const sandbox = { window: {}, console };
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(chartCode, sandbox);
const { scaleFor, findNearestPoint, clusterSpikes } = sandbox.J16Chart;

// Chart data fidelity: axis still starts at 0, linear, no smoothing.
const typical = scaleFor({
  telecom: Array.from({ length: 80 }, (_, i) => 190 + (i % 5) * 8).concat([1829, 2369]),
  unicom: Array.from({ length: 80 }, (_, i) => 205 + (i % 5) * 8),
  mobile: Array.from({ length: 80 }, (_, i) => 16 + (i % 4) * 4),
}, "typical");
assert(typical.min === 0, "typical axis must still start at 0");
assert(typical.max < 600, "typical axis must not be stretched by spikes");
assert(!/smooth|interpolat|bezier|quadratic/i.test(chartCode), "chart must not smooth or interpolate");
assert(!/Math\.log\(/.test(chartCode), "chart must not use a log scale");

// Nearest-bucket lookup returns the exact stored value, nothing averaged.
const t0 = Date.parse("2026-11-29T12:00:00.000Z");
const points = [169, 171, 168].map((avg, i) => ({ t: new Date(t0 + i * 300000).toISOString(), avg_ms: avg, total: 1, fail: 0 }));
assert(findNearestPoint(points, t0 + 300000 + 60000, 450000)?.avg_ms === 171, "nearest bucket must be the stored 171 ms");
assert(findNearestPoint(points, t0 + 3600000, 450000) == null, "far away must be no point, not an invented value");

// Spike clusters keep the true ISP, time and value of the highest spike.
const clusters = clusterSpikes([
  { x: 100, value: 575, color: "#1d6fbf", isp: "telecom", t: "2026-11-29T12:00:00.000Z" },
  { x: 105, value: 668, color: "#1d6fbf", isp: "telecom", t: "2026-11-29T12:05:00.000Z" },
], 28);
assert(clusters.length === 1, "nearby same-colour spikes cluster");
assert(clusters[0].value === 668 && clusters[0].isp === "telecom", "cluster keeps the true highest spike");
assert(clusters[0].t === "2026-11-29T12:05:00.000Z", "cluster keeps the spike time");

// app.js: header values, purity chips, backtrace summary, guide once.
assert(appCode.includes("currentValuesHtml"), "header must show current values");
assert(appCode.includes("latestMs"), "header values come from the latest bucket");
assert(appCode.includes("backtraceSummary"), "backtrace must show a summary first");
assert(appCode.includes("全部 ${report.rows.length} 行回程"), "full backtrace table stays available");
assert(appCode.includes('class="chips"'), "purity must be chips, not a bullet list");
assert(!appCode.includes("<ul>"), "purity bullet list must be gone");
assert(count(appCode, "三条线在同一张图上") === 1, "chart guide must appear once, not per machine card");
assert(appCode.includes('class="chart-guide"'), "guide lives at the top of the panel");

// chart.js: tooltip / spike hit / legends.
assert(chartCode.includes("chart-tooltip"), "chart needs a tooltip element");
assert(chartCode.includes("spikeHit"), "spike markers must be hoverable/clickable");
assert(chartCode.includes("19:00–23:00"), "evening-peak shading needs a legend");
assert(chartCode.includes("下方时间条"), "time ruler needs a label");
assert(chartCode.includes("drawCrosshair"), "chart needs a crosshair");

// app.css: styles for the new UI exist.
for (const cls of [".chart-tooltip", ".chips", ".chip", ".current-values", ".chart-legend", ".backtrace-details", ".chart-guide"]) {
  assert(cssCode.includes(cls), `missing CSS ${cls}`);
}

console.log("ui-pr1 tests passed");
