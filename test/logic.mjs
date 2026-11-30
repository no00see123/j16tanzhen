import fs from "fs";
import {
  BURST_MIN,
  DAYPARTS,
  EXPIRY_SOON_DAYS,
  REGIONS,
  daypartAt,
  eveningHint,
  expiryMark,
  inDaypart,
  inventoryLines,
  inventoryView,
  normalizeFeeAmount,
  parseInterconnect,
  parseInventory,
  parseMachineOrder,
  presentInterconnect,
  probeInterconnectPayload,
  weekKey,
} from "../src/logic.js";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const regions = REGIONS.map((region) => region.label);
assert(regions.join(",") === "新加坡,日本,美西,美东,欧洲", `regions ${regions}`);
assert(DAYPARTS.map((item) => item.id).join(",") === "morning,afternoon,evening,late", "daypart ids");
assert(DAYPARTS.find((item) => item.id === "evening").startHour === 19, "evening start");
assert(DAYPARTS.find((item) => item.id === "evening").endHour === 23, "evening end");
assert(EXPIRY_SOON_DAYS === 30, "soon window");
assert(BURST_MIN >= 10, "burst minimum");

const windows = [
  ["2026-11-29T12:00:00Z", "evening", "2026-W48"],
  ["2026-11-29T00:30:00Z", "morning", "2026-W48"],
  ["2026-11-29T02:00:00Z", null, "2026-W48"],
  ["2026-11-29T05:00:00Z", "afternoon", "2026-W48"],
  ["2026-11-29T07:00:00Z", null, "2026-W48"],
  ["2026-11-28T17:30:00Z", "late", "2026-W48"],
  ["2026-11-28T16:00:00Z", null, "2026-W48"],
  ["2026-11-28T20:00:00Z", null, "2026-W48"],
  ["2026-11-29T15:00:00Z", null, "2026-W48"],
  ["2026-11-29T10:59:00Z", null, "2026-W48"],
  ["2026-11-29T11:00:00Z", "evening", "2026-W48"],
  ["2026-11-30T00:30:00+08:00", null, "2026-W49"],
  ["2027-01-01T02:00:00+08:00", "late", "2026-W53"],
];
for (const [raw, daypart, week] of windows) {
  const date = new Date(raw);
  assert(daypartAt(date) === daypart, `${raw} daypart ${daypartAt(date)} expected ${daypart}`);
  assert(weekKey(date) === week, `${raw} week ${weekKey(date)} expected ${week}`);
}

assert(inDaypart(new Date("2026-11-29T15:04:00Z"), "evening", 5 * 60 * 1000), "grace includes 23:04");
assert(!inDaypart(new Date("2026-11-29T15:06:00Z"), "evening", 5 * 60 * 1000), "grace stops at 23:06");
assert(inDaypart(new Date("2026-11-29T10:56:00Z"), "evening", 5 * 60 * 1000), "grace includes 18:56");
assert(!inDaypart(new Date("2026-11-29T10:54:00Z"), "evening", 5 * 60 * 1000), "grace stops before 18:54");
assert(!inDaypart(new Date("2026-11-29T10:00:00Z"), "evening", 0), "18:00 is not evening");

const now = new Date("2026-11-29T12:05:00Z");
const good = parseInterconnect({
  daypart: "evening",
  sampled_at: "2026-11-29T12:00:00Z",
  samples: [
    { region: "sg", avg_ms: 42.5, success_count: 12, fail_count: 0 },
    { region: "jp", success_count: 0, fail_count: 12 },
  ],
}, now);
assert(!good.error, "valid burst should parse");
assert(good.report.week_key === "2026-W48", "server week key");
assert(good.report.samples[0].avg_ms === 42.5, "average kept");
assert(good.report.samples[1].avg_ms == null, "failed region has no average");

const outside = parseInterconnect({
  daypart: "evening",
  sampled_at: "2026-11-29T08:00:00Z",
  samples: [{ region: "sg", avg_ms: 10, success_count: 12, fail_count: 0 }],
}, now);
assert(outside.error === "invalid_interconnect", "outside the window is rejected");

const shortBurst = parseInterconnect({
  daypart: "evening",
  sampled_at: "2026-11-29T12:00:00Z",
  samples: [{ region: "sg", avg_ms: 10, success_count: 1, fail_count: 0 }],
}, now);
assert(shortBurst.error === "invalid_interconnect", "a single ping is not a burst");

const avgOnFailure = parseInterconnect({
  daypart: "evening",
  sampled_at: "2026-11-29T12:00:00Z",
  samples: [{ region: "sg", avg_ms: 10, success_count: 0, fail_count: 12 }],
}, now);
assert(avgOnFailure.error === "invalid_interconnect", "failed burst cannot carry an average");

const mild = eveningHint([{ evening: 50, late: 40 }, { evening: 48, late: 42 }]);
assert(mild == null, "a small evening gap gets no hint");
const clear = eveningHint([{ evening: 90, late: 40 }, { evening: 80, late: 50 }]);
assert(clear === "晚高峰明显高于深夜。", "a clear evening gap gets one hint");
assert(eveningHint([{ evening: 200, late: null }]) == null, "missing late night stays quiet");
assert(eveningHint([{ evening: 60, late: 40 }]) == null, "1.5x without 30 ms stays quiet");

const partial = presentInterconnect("direct", [
  { region: "sg", daypart: "evening", avg_ms: 80 },
  { region: "jp", daypart: "evening", avg_ms: 70 },
  { region: "sg", daypart: "late", avg_ms: 30 },
  { region: "jp", daypart: "late", avg_ms: 28 },
]);
assert(partial.pending === false, "partial samples are not a waiting state");
assert(partial.regions[0].text === "55 ms", `sg average ${partial.regions[0].text}`);
assert(partial.regions[2].text === "—", "unmeasured region stays blank");
assert(partial.daypart_labels.join("、") === "晚高峰、深夜", partial.daypart_labels.join("、"));
assert(partial.hint === "晚高峰明显高于深夜。", "partial clear gap still hints");
const failedRegion = presentInterconnect("direct", [{ region: "sg", daypart: "morning", avg_ms: null }]);
assert(failedRegion.pending === false, "a failed burst is still a sample");
assert(failedRegion.regions[0].text === "失败", failedRegion.regions[0].text);
assert(failedRegion.regions[1].text === "—", "other regions stay blank");
assert(failedRegion.hint == null, "a failed burst does not invent a comparison");
assert(presentInterconnect("direct", []).pending === true, "no samples is the waiting state");
assert(presentInterconnect("direct", []).hint == null, "waiting state has no hint");
assert(presentInterconnect("relay", [{ region: "sg", daypart: "evening", avg_ms: 80 }]) == null, "relay hides interconnect");
assert(presentInterconnect("landing", [{ region: "sg", daypart: "evening", avg_ms: 80 }]) == null, "landing hides interconnect");

const targets = [
  { id: "eu", label: "欧洲", host: "fra-de-ping.vultr.com", port: 443 },
  { id: "sg", label: "新加坡", host: "sgp-ping.vultr.com", port: 443 },
];
const directConfig = probeInterconnectPayload("direct", targets, [{ daypart: "evening" }, { daypart: "evening" }]);
assert(directConfig.enabled === true, "direct probes are enabled");
assert(directConfig.regions.map((region) => region.id).join(",") === "sg,eu", directConfig.regions.map((region) => region.id).join(","));
assert(directConfig.filled.join(",") === "evening", "filled dayparts are unique");
for (const role of ["relay", "landing"]) {
  const hidden = probeInterconnectPayload(role, targets, [{ daypart: "evening" }]);
  assert(hidden.enabled === false && hidden.regions.length === 0, `${role} must not receive targets`);
}

const today = new Date("2026-11-29T16:00:00Z");
const yearly = inventoryView({
  plan_name: "DMIT LAX.AS3.EB.TINY",
  cpu_label: "EPYC 2 核",
  memory_label: "1 GB",
  traffic_label: "1000 GB",
  expires_on: "2026-12-20",
  fee_cents: 12000,
  fee_period: "year",
}, today);
assert(yearly.monthly_equivalent === 10, `monthly ${yearly.monthly_equivalent}`);
assert(yearly.expiry_mark === "soon", yearly.expiry_mark);
assert(yearly.lines.includes("费用 120/年（合每月 10）"), yearly.lines.join(" | "));
assert(yearly.lines.includes("到期 2026-12-20（30 天内）"), yearly.lines.join(" | "));
assert(inventoryLines(yearly).join(" · ").includes("DMIT LAX.AS3.EB.TINY"), "plan name is shown");

const monthly = inventoryView({ fee_cents: 1650, fee_period: "month", expires_on: "2026-12-31" }, today);
assert(monthly.monthly_equivalent == null, "monthly plans are not converted again");
assert(monthly.lines.join(" ").includes("费用 16.5/月"), monthly.lines.join(" "));
assert(!monthly.lines.join(" ").includes("合每月"), "monthly line has no equivalent");
assert(monthly.expiry_mark == null, "31 days out is not soon");

const expired = inventoryView({ expires_on: "2026-11-29" }, today);
assert(expired.expiry_mark === "expired", expired.expiry_mark);
assert(expired.lines[0] === "已于 2026-11-29 到期", expired.lines[0]);
assert(expiryMark("2026-12-30", today) === "soon", "day 30 is soon");
assert(inventoryView({}, today).lines.length === 0, "blank inventory adds no line");

const oddYear = inventoryView({ fee_cents: 10000, fee_period: "year" }, today);
assert(oddYear.lines.join(" ").includes("合每月 8.33"), oddYear.lines.join(" "));

// PR4: a fee typed the way a human types it must save. "7.99刀/月" is
// 7.99 with the period taken from the fee_period select, not the number.
assert(normalizeFeeAmount("7.99刀/月") === "7.99", "7.99刀/月 normalises to 7.99");
assert(normalizeFeeAmount("$7.99") === "7.99", "$7.99 normalises to 7.99");
assert(normalizeFeeAmount("¥7.99元/月") === "7.99", "¥7.99元/月 normalises to 7.99");
assert(normalizeFeeAmount("7.99") === "7.99", "plain 7.99 is unchanged");
assert(normalizeFeeAmount("") === "", "empty fee stays empty");
assert(normalizeFeeAmount("abc") == null, "abc is not a fee");
assert(normalizeFeeAmount("7.999") == null, "3 decimals are still rejected");
const feeWithSuffix = parseInventory({ fee_amount: "7.99刀/月", fee_period: "month" });
assert(feeWithSuffix.inventory.fee_cents === 799, `7.99刀/月 must save as 799 cents, got ${feeWithSuffix.inventory?.fee_cents}`);
assert(feeWithSuffix.inventory.fee_period === "month", "period comes from the select, not the suffix");
const feeDollarYear = parseInventory({ fee_amount: "$7.99", fee_period: "year" });
assert(feeDollarYear.inventory.fee_cents === 799, "$7.99 must save as 799 cents");
assert(parseInventory({ fee_amount: "abc", fee_period: "month" }).error === "invalid_inventory", "abc is still rejected");
assert(parseInventory({ fee_amount: "7.999", fee_period: "month" }).error === "invalid_inventory", "7.999 is still rejected");

// PR6: machine order must be exactly the panel's ids, each once.
const orderIds = ["a", "b", "c"];
assert(parseMachineOrder({ ids: ["b", "a", "c"] }, orderIds).order.join(",") === "b,a,c", "reorder keeps the given order");
assert(parseMachineOrder({ ids: ["a", "b"] }, orderIds).error === "invalid_order", "a partial list is rejected");
assert(parseMachineOrder({ ids: ["a", "b", "c", "c"] }, orderIds).error === "invalid_order", "a duplicate id is rejected");
assert(parseMachineOrder({ ids: ["a", "b", "x"] }, orderIds).error === "invalid_order", "an unknown id is rejected");
assert(parseMachineOrder({ ids: [] }, orderIds).error === "invalid_order", "an empty list is rejected");
assert(parseMachineOrder(null, orderIds).error === "invalid_order", "a missing body is rejected");
assert(parseMachineOrder({ ids: ["a", "b", "c"] }, []).error === "invalid_order", "no machines means no reorder");
// PR6: interconnect stays exactly 5 Vultr regions — no Taiwan was added
// (Vultr has no Taiwan datacenter; its official FAQ list has no Taipei).
assert(REGIONS.length === 5, `interconnect must stay 5 regions, got ${REGIONS.length}`);
assert(!REGIONS.some((region) => /taiwan|taipei|tpe/i.test(region.id + region.label)), "no Taiwan region may be invented");

assert(parseInventory({}).inventory.plan_name == null, "missing fields stay empty");
assert(parseInventory({ fee_amount: "16.9" }).error === "invalid_inventory", "amount needs a period");
assert(parseInventory({ fee_period: "year" }).error === "invalid_inventory", "period needs an amount");
assert(parseInventory({ expires_on: "2026-02-31" }).error === "invalid_inventory", "invalid date");
const saved = parseInventory({
  plan_name: "DMIT LAX.AS3.EB.TINY",
  cpu: "EPYC 2 核",
  memory: "1 GB",
  traffic: "1000 GB",
  expires_on: "2027-01-01",
  fee_amount: "120",
  fee_period: "year",
});
assert(saved.inventory.fee_cents === 12000, `cents ${saved.inventory.fee_cents}`);
assert(saved.inventory.fee_period === "year", "year period");

const migration = fs.readFileSync(new URL("../migrations/0006_inventory_and_interconnect.sql", import.meta.url), "utf8");
for (const column of ["plan_name", "cpu_label", "memory_label", "traffic_label", "expires_on", "fee_cents", "fee_period"]) {
  assert(migration.includes(`ADD COLUMN ${column}`), `missing ${column}`);
}
for (const host of ["sgp-ping.vultr.com", "hnd-jp-ping.vultr.com", "lax-ca-us-ping.vultr.com", "nj-us-ping.vultr.com", "fra-de-ping.vultr.com"]) {
  assert(migration.includes(host), `missing ${host}`);
}
assert(!/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(migration), "migration must not embed IP addresses");
assert(!/DELETE\s+FROM\s+machines/i.test(migration), "migration must not wipe machines");
assert(!/DROP\s+TABLE/i.test(migration), "migration must not drop tables");
assert(migration.includes("CREATE TABLE interconnect_samples"), "samples table");
assert(migration.includes("CREATE TABLE interconnect_targets"), "targets table");

// PR6: migration 0007 adds sort_order; it must not touch anything else.
const migration7 = fs.readFileSync(new URL("../migrations/0007_sort_order.sql", import.meta.url), "utf8");
assert(migration7.includes("ADD COLUMN sort_order"), "0007 must add sort_order");
assert(migration7.includes("INTEGER NOT NULL DEFAULT 0"), "0007 sort_order defaults to 0");
assert(!/DROP\s+TABLE/i.test(migration7), "0007 must not drop tables");
assert(!/DELETE\s+FROM\s+machines/i.test(migration7), "0007 must not wipe machines");
assert(/does NOT apply/i.test(migration7) || /wrangler d1 migrations apply/i.test(migration7), "0007 must warn that merging does not apply it to production D1");

const worker = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
assert(worker.includes("updateInventory"), "edit route");
assert(worker.includes('request.method === "PUT" && machinePath'), "PUT machine route");
assert(worker.includes("interconnect_samples"), "ingest stores interconnect");
assert(worker.includes("parseInventory"), "inventory parser is wired");
assert(worker.includes("probeInterconnectPayload"), "config is role gated");
assert(worker.includes("parseMachineOrder"), "reorder validation is wired");
assert(worker.includes('PUT /api/admin/machines/order'), "reorder endpoint exists");
assert(worker.includes("ORDER BY m.sort_order, m.name, m.id"), "panel must return machines in sort_order");
assert(worker.includes("MAX(sort_order)"), "new machines go to the end of the order");
assert(worker.includes("INTERCONNECT_RETENTION_MS"), "interconnect retention is separate from 24-hour charts");
assert(!/PANEL_SECRET\s*[:=]\s*["']/.test(worker), "worker must not assign a secret");

console.log("logic tests passed");
