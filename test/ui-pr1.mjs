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

// Chart data fidelity: auto-centred linear axis (PR2: min is no longer
// forced to 0 — the pooled fixture still starts at 0 only because the
// mobile body sits near 0; see test/chart-readability.mjs for the
// stable-only 160-250 case). Display smoothing is allowed only as a
// 3-point centred moving average that never touches stored values,
// tooltips, spike labels or scale inputs.
const typical = scaleFor({
  telecom: Array.from({ length: 80 }, (_, i) => 190 + (i % 5) * 8).concat([1829, 2369]),
  unicom: Array.from({ length: 80 }, (_, i) => 205 + (i % 5) * 8),
  mobile: Array.from({ length: 80 }, (_, i) => 16 + (i % 4) * 4),
}, "typical");
assert(typical.min === 0 && typical.max === 300, `pooled auto-centred axis should be 0-300, got ${typical.min}-${typical.max}`);
assert(typical.max < 600, "typical axis must not be stretched by spikes");
assert(!/interpolat|bezier|quadratic/i.test(chartCode), "chart must not interpolate or spline");
assert(!/Math\.log\(/.test(chartCode), "chart must not use a log scale");
assert(typeof sandbox.J16Chart.smoothSeries === "function", "smoothing must be an exported, testable function");
assert(typeof sandbox.J16Chart.yTicks === "function", "y ticks must be an exported, testable function");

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
assert(appCode.includes("purity-dial"), "purity must be a score dial, not a text list");
assert(appCode.includes("purityBandColor"), "dial colour must follow the score band");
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

// PR8 hierarchy smoke test (source-level; app.js needs a DOM to run).
// Card order (user-confirmed): identity (vendor/role/status) ->
// machine + package (name + expiry visible, the rest folded) ->
// latency numbers + chart -> purity (its own module) ->
// interconnect + route (one panel) -> delete/pause danger zone.
const cardReturn = appCode.slice(appCode.indexOf("return `<article class=\"card\" data-machine-id="));
assert(cardReturn.indexOf("${inventory}") < cardReturn.indexOf("${latency}"), "package module must come before the latency module");
assert(cardReturn.indexOf("${latency}") < cardReturn.indexOf("${purity}"), "purity must come after the latency module, as its own module");
assert(cardReturn.indexOf("${purity}") < cardReturn.indexOf("${netRoute}"), "interconnect + route must come after purity");
assert(cardReturn.indexOf("${netRoute}") < cardReturn.indexOf("${footer}"), "the delete/pause danger zone must come last");
assert(cardReturn.indexOf("${inventory}") < cardReturn.indexOf("${footer}"), "inventory visual must not be in the danger zone");
const cardFn = appCode.slice(appCode.indexOf("function machineCard"), appCode.indexOf("function showsIp"));
assert(!cardFn.includes('<p class="hint">${esc(roleHint(role))}</p>'), "the per-card role hint paragraph is gone (it lives in the add-machine form)");
// Primary numbers are the biggest on the card: 28-32px in CSS.
assert(/\.cv-num\s*\{[^}]*font-size:\s*36px/.test(cssCode), "current-value numbers must be 36px (PR9)");
// PR8: the "机器和探测目标" admin section moved to the top of the page,
// above the cards, collapsed by default; drafts still captured.
const panel = appCode.slice(appCode.indexOf("function renderPanel"), appCode.indexOf("function adminHtml"));
assert(panel.indexOf("${adminHtml(data)}") < panel.indexOf("${body(data)}"), "admin must render before the cards");
assert(appCode.includes('<details class="card admin" ${adminOpen ? "open" : ""}>'), "admin must be a <details>, collapsed by default (adminOpen false) and opened by the top button");
assert(appCode.includes("captureDraft"), "draft capture must survive the admin move");
// Table view: latency columns first.
const thead = appCode.slice(appCode.indexOf("<thead><tr><th>机器</th>"));
assert(thead.indexOf("电信") < thead.indexOf("回程"), "table latency columns must come before route");
assert(thead.indexOf("回程") < thead.indexOf("纯净度"), "table route must come before purity");
assert(thead.indexOf("最后更新") < thead.indexOf("公网 IP"), "table supporting columns come last");
// Relay IP must never leak: footer and table gate IP/ITDOG on role.
assert(appCode.includes("showsIp(role)"), "IP display must be role-gated");
// Chart guide states the display-only smoothing rule.
assert(appCode.includes("3 点平均轻微平滑"), "guide must state the 3-point display smoothing");
assert(!appCode.includes("没有做平滑"), "the old no-smoothing guide sentence must be gone");
// Route exception chips + backtrace table completeness.
assert(appCode.includes("exception-chip"), "timeout exceptions must be amber/red chips");
assert(appCode.includes("exception-row"), "timeout rows in the backtrace table must be tinted");

// PR3: lane-summary text is gone — only a tiny axis-range caption remains.
// The per-ISP centre/jitter/spike/evening sentence must not come back.
assert(!chartCode.includes("captions.join"), "lane-summary caption join must be gone");
assert(!chartCode.includes("lane-summary"), "lane-summary element must be gone");
assert(chartCode.includes('className = "axis-note"'), "only a tiny axis-note caption may remain");
assert(chartCode.includes("纵轴 ${Math.round(scale.min)}"), "axis note states the axis range");
assert(appCode.includes("purity-dial") && appCode.includes("purity-score"), "purity dial shows the number inside the ring");
assert(appCode.includes("purity-verdict") && appCode.includes("purity-band"), "verdict word sits next to the dial, band-coloured, so good vs bad reads instantly");
assert(appCode.includes("daysLeft"), "inventory renewal must be a days-left countdown");
assert(appCode.includes("inv-plan") && appCode.includes("inv-countdown") && appCode.includes("inv-price"), "inventory top tier: plan name + renewal countdown + price");
assert(appCode.includes("inv-specs"), "CPU/memory/traffic stay as small specs below the top tier");
assert(appCode.includes("ic-row") && appCode.includes("ic-fill"), "interconnect must be bars, not text chips");
assert(appCode.includes("daypart-dot"), "interconnect must show measured dayparts as dots");
assert(appCode.includes("ic-hint-badge"), "evening-vs-late hint is a small badge, not a paragraph");
assert(appCode.includes('id="add-machine-top"'), "add-machine button must be in the top toolbar");
assert(appCode.includes("adminOpen"), "admin open state must survive the 5-minute refresh");
// Purity/interconnect/inventory still carry every field (visual, not dropped).
assert(appCode.includes("purityLines"), "purity fields still come from purityLines");
assert(appCode.includes("ASN ${"), "purity must still show ASN");
assert(appCode.includes("monthly_equivalent"), "annual fee must still show its monthly equivalent");
assert(appCode.includes("expires_on"), "inventory must still show the expiry date");

// PR4: inventory save must work with human-typed fees, give inline
// feedback in the card, and show the saved product info prominently.
assert(appCode.includes("normalizeFeeAmount"), "client must normalise the fee before sending");
assert(appCode.includes("7.99刀"), "client normaliser must accept a 刀/月 suffix");
assert(appCode.includes("inventoryMsg"), "save feedback must live in the card, not only in the top admin error");
assert(appCode.includes('text: "已保存"'), "a successful save must say 已保存 in the card");
assert(appCode.includes("费用只能填数字"), "a bad fee must explain itself inline in the card");
assert(appCode.includes("费用（只填数字，如 7.99）"), "fee label must say only a number is needed");
// Saved inventory is prominent: it renders directly under the header,
// before the chart — never only inside the footer input boxes.
assert(cardReturn.indexOf("${inventory}") !== -1, "machine card must render the inventory visual");
assert(cardReturn.indexOf("${inventory}") < cardReturn.indexOf("${latency}"), "inventory visual must come before the latency module");
assert(cardReturn.indexOf("${inventory}") < cardReturn.indexOf("${footer}"), "inventory visual must not be in the supporting footer");
assert(!appCode.slice(appCode.indexOf("const footer ="), appCode.indexOf("return `<article")).includes("inventoryHtml"), "footer must not render the inventory visual any more");
assert(cssCode.includes(".inv-msg"), "inline save feedback needs styling");
assert(cssCode.includes(".inventory { margin: 12px"), "inventory panel must be a raised panel under the header, not a footer note");

console.log("ui-pr1 tests passed");

// PR6: machine drag sorting (desktop drag + mobile ↑ ↓, saved server-side).
assert(appCode.includes("drag-handle"), "cards need a drag handle");
assert(appCode.includes('draggable="true"'), "the handle must be draggable");
assert(appCode.includes("/api/admin/machines/order"), "reorder must save to the server");
assert(appCode.includes("data-move-up") && appCode.includes("data-move-down"), "↑ ↓ buttons are the touch fallback");
assert(appCode.includes("已保存排序"), "a saved order must be confirmed visibly");
assert(appCode.includes("排序没保存"), "a failed save must be shown, not silent");
assert(appCode.includes("draggingId"), "a drag in progress must block the 5-minute refresh");
assert(appCode.includes("data-machine-id"), "cards must carry their machine id for reordering");
assert(appCode.includes("sort-hint"), "the sort hint must be visible, not hidden");
assert(cssCode.includes(".drag-handle"), "drag handle needs styling");
assert(cssCode.includes(".card.drag-over"), "a drop target needs a visible outline");
assert(cssCode.includes(".sort-msg"), "sort status needs styling");
// PR6: interconnect stays 5 regions, compressed, with the method clarified.
assert(appCode.includes("VPS → Vultr 测速点 TCP 443"), "interconnect must say what it measures: TCP 443 from the VPS to Vultr, not a website");
assert(appCode.includes("daypart-dot"), "compressed interconnect keeps the daypart dots");
assert(appCode.includes("ic-hint-badge"), "compressed interconnect keeps the evening badge");
assert(!/tpe-tw-ping|taiwan|taipei/i.test(appCode), "no Taiwan target may be invented in the frontend");
assert(/\.ic-bars\s*\{[^}]*grid-template-columns:\s*repeat\(5,\s*1fr\)/.test(cssCode), "interconnect bars must be a 5-column row on wide cards (PR9)");
assert(cssCode.includes("height: 6px"), "interconnect bars must be slimmer (6px)");
assert(cssCode.includes(".ic-method"), "the interconnect method line needs styling");
// Route content itself is untouched by the move: verdict + exceptions +
// the collapsed 12-row table all still render.
assert(appCode.includes("backtraceSummary"), "route verdict summary stays");
assert(appCode.includes("全部 ${report.rows.length} 行回程"), "collapsed backtrace table stays");
console.log("ui-pr1 PR6 checks passed");

// PR9: purity is the focus module — a 144px dial, 36px score, 20px
// verdict word — with the IPpure report link at the bottom right.
assert(appCode.includes("purity-top"), "purity must keep its own module");
assert(appCode.includes('href="https://my.ippure.com/"'), "purity needs an IPpure jump link to the official site");
assert(appCode.includes('target="_blank"'), "the IPpure link must open in a new tab");
assert(appCode.includes("在 IPpure 查看完整报告"), "the IPpure link text must say where it goes");
assert(!/iframe.*ippure|ippure.*iframe/i.test(appCode), "IPpure must be a link, never embedded or iframed");
assert(cssCode.includes(".purity-dial { position: relative; width: 144px"), "purity dial must be 144px (PR9)");
assert(cssCode.includes(".purity-link"), "the IPpure link needs quiet muted styling");
console.log("ui-pr1 PR6 purity-top checks passed");

// PR8: card modules + danger zone (user-confirmed order).
assert(appCode.includes("danger-zone"), "delete/pause must be an explicit danger zone, not a quiet footer");
assert(appCode.includes("删除这台机器"), "danger zone must say what it deletes");
assert(appCode.includes("data-copy-stop"), "the stop-probe command needs a copy button in the card");
assert(appCode.includes("stop-cmd"), "the stop-probe command must live in the card, folded");
assert(appCode.includes("pkill -f j16probe.py"), "the stop command must kill the probe process and remove its directory");
assert(appCode.includes("inv-more"), "package basics other than name + expiry must fold away");
assert(appCode.includes("net-route"), "interconnect + route must be one module");
assert(appCode.includes("identity-meta"), "vendor/role/status module must show the machine IP");
assert(cssCode.includes(".danger-zone"), "danger zone needs red-bordered styling");
assert(cssCode.includes(".stop-cmd"), "stop command input needs styling");
assert(cssCode.includes(".inv-more"), "folded package basics need styling");
console.log("ui-pr1 PR8 checks passed");

// PR9: visual redesign per DESIGN.md (module order unchanged).
assert(appCode.includes("statusWord"), "identity module must show a status word, not just a dot");
assert(appCode.includes("请先暂停探测"), "delete must be gated behind pause, with the reason shown");
assert(appCode.includes("我已在机器上跑完"), "the stop-probe step must be markable as done");
assert(appCode.includes("已删除"), "a deleted machine must leave a 5-second banner with a copy button");
assert(appCode.includes("data-stop-toggle"), "the stop-probe command must fold with its copy button always visible");
assert(appCode.includes("inv-progress"), "expiry must show a progress bar");
assert(appCode.includes("route-verdict"), "route must show an 18px verdict line");
assert(appCode.includes("144"), "purity dial must be 144px (PR9)");
assert(cssCode.includes(".ic-dot"), "interconnect columns need coloured dots");
assert(cssCode.includes("width: 144px"), "purity dial CSS must be 144px");
assert(cssCode.includes("font-size: 36px"), "latency numbers must be 36px");
assert(!/font-size: 11px/.test(cssCode), "no 11px text may remain in the card CSS (PR9)");
console.log("ui-pr1 PR9 checks passed");

// PR10 (PR #22): panel read quota — the auto poll runs at 5 minutes
// (data only changes every 5 minutes), and only an explicit refresh or
// a refresh after a mutation bypasses the server cache.
assert(appCode.includes("}, 300000)"), "auto poll must run every 5 minutes, not 60s");
assert(appCode.includes('"/api/panel?fresh=1"'), "a fresh refresh must ask the server with ?fresh=1");
assert(appCode.includes("refresh(true)"), "manual refresh and post-mutation refreshes must bypass the cache");
// PR10 (PR #22): fee currency — USD / CNY / CAD select next to the fee,
// default USD; the card uses the server display string when present.
assert(appCode.includes('name="fee_currency"'), "inventory form needs a currency select");
assert(appCode.includes("加拿大元 C$"), "currency select must offer CAD");
assert(appCode.includes("fee_display"), "card price must use the server display string when a currency is present");
console.log("ui-pr1 PR10 checks passed");
