import fs from "fs";
import {
  BURST_MIN,
  DAYPARTS,
  EXPIRY_SOON_DAYS,
  HEALTH_DEBOUNCE_ROUNDS,
  HEALTH_LATENCY_BAD_MS,
  HEALTH_LATENCY_RECOVER_MS,
  HEARTBEAT_INTERVAL_MS,
  ISPS,
  MACHINE_UPDATE_THROTTLE_MS,
  MIN_PROBE_VERSION,
  PURITY_INTERVAL_MS,
  REGIONS,
  anomalyThresholdMs,
  daypartAt,
  debounceHealthStatus,
  eveningHint,
  expiryMark,
  feeCurrencySymbol,
  filterTargetsByIsps,
  healthStatus,
  inDaypart,
  inventoryLines,
  inventoryView,
  isLatencyBad,
  measurementSchedule,
  measuresHealth,
  measuresLatency,
  measuresPurity,
  measuresRoute,
  nextInterconnectAt,
  nextPurityAt,
  normalizeFeeAmount,
  parseEnabledIsps,
  parseHealth,
  parseInterconnect,
  parseInventory,
  parseMachineOrder,
  presentInterconnect,
  probeInterconnectPayload,
  purityDue,
  recentWeekKeys,
  recoverThresholdMs,
  shouldUpdateMachine,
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

// Panel interconnect query only needs this week and the one before it:
// the panel keeps the latest row per (region, daypart), so older weeks
// are never read. Includes New Year boundaries, where the ISO week year
// differs from the calendar year.
const recentWeeks = [
  ["2026-11-29T12:00:00Z", "2026-W48", "2026-W47"],
  ["2026-11-30T00:30:00+08:00", "2026-W49", "2026-W48"],
  ["2027-01-01T02:00:00+08:00", "2026-W53", "2026-W52"],
  ["2026-01-01T02:00:00+08:00", "2026-W01", "2025-W52"],
  ["2025-12-29T02:00:00+08:00", "2026-W01", "2025-W52"],
];
for (const [raw, current, previous] of recentWeeks) {
  const keys = recentWeekKeys(new Date(raw));
  assert(keys.length === 2, `${raw} recentWeekKeys length ${keys.length}`);
  assert(keys[0] === current, `${raw} current ${keys[0]} expected ${current}`);
  assert(keys[1] === previous, `${raw} previous ${keys[1]} expected ${previous}`);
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
// Role-based measurement: interconnect is now measured (and shown) for
// every role, on the same weekly cadence — it is no longer direct-only.
for (const role of ["relay", "landing"]) {
  const shown = presentInterconnect(role, [{ region: "sg", daypart: "evening", avg_ms: 80 }]);
  assert(shown && shown.pending === false, `${role} now shows interconnect`);
  assert(shown.regions[0].text === "80 ms", `${role} sg average ${shown.regions[0].text}`);
}
const timed = presentInterconnect("direct", [
  { region: "sg", daypart: "evening", avg_ms: 80, sampled_at: "2026-11-29T12:00:00Z" },
  { region: "sg", daypart: "late", avg_ms: 30, sampled_at: "2026-11-28T17:00:00Z" },
]);
assert(timed.sampled_at === "2026-11-29T12:00:00Z", `latest interconnect sample ${timed.sampled_at}`);

const targets = [
  { id: "eu", label: "欧洲", host: "fra-de-ping.vultr.com", port: 443 },
  { id: "sg", label: "新加坡", host: "sgp-ping.vultr.com", port: 443 },
];
const directConfig = probeInterconnectPayload("direct", targets, [{ daypart: "evening" }, { daypart: "evening" }]);
assert(directConfig.enabled === true, "direct probes are enabled");
assert(directConfig.regions.map((region) => region.id).join(",") === "sg,eu", directConfig.regions.map((region) => region.id).join(","));
assert(directConfig.filled.join(",") === "evening", "filled dayparts are unique");
for (const role of ["relay", "landing"]) {
  const enabled = probeInterconnectPayload(role, targets, [{ daypart: "evening" }]);
  assert(enabled.enabled === true && enabled.regions.length === 2, `${role} now receives interconnect targets`);
}

// Role-based measurement (2026-12-02): only direct gets the latency
// series; purity is daily for direct + landing, never relay; the route
// is skipped only for landing; interconnect is shown for every role.
assert(measuresLatency("direct") === true, "direct measures latency");
assert(measuresLatency("relay") === false && measuresLatency("landing") === false, "relay/landing do not measure latency");
assert(measuresPurity("direct") === true && measuresPurity("landing") === true, "direct + landing measure purity");
assert(measuresPurity("relay") === false, "relay never measures purity");
assert(measuresRoute("direct") === true && measuresRoute("relay") === true, "direct + relay measure the route");
assert(measuresRoute("landing") === false, "landing never measures the route");

// Health (attack detection, 2026-12-07): direct only, piggybacked on
// the existing 10 s POST. Status precedence: attack > scanning >
// congested > normal.
assert(measuresHealth("direct") === true, "direct measures health");
assert(measuresHealth("relay") === false && measuresHealth("landing") === false, "relay/landing do not measure health");
assert(parseHealth(null).health === null, "no health field is fine");
assert(parseHealth("junk").health === null, "malformed health is dropped, never a 400");
assert(parseHealth({}).health === null, "empty health object is dropped");
const parsed = parseHealth({ peak_cpu: 95, peak_net_out_bps: 200_000_000, peak_tcp_conns: 1200, failed_logins_5min: 3, alert: true, over_threshold: 5, samples: 10 });
assert(parsed.health && parsed.health.peak_cpu === 95 && parsed.health.alert === true, "valid health is kept");
assert(parseHealth({ peak_cpu: "95" }).health === null, "string peak is dropped");
assert(healthStatus({ latencyBad: true, alert: true, failedLogins: 0 }) === "attack", "latency bad + metrics spiking is an attack");
assert(healthStatus({ latencyBad: false, alert: false, failedLogins: 60 }) === "scanning", "many failed logins is a scan");
assert(healthStatus({ latencyBad: true, alert: false, failedLogins: 0 }) === "congested", "latency bad with normal metrics is congestion");
assert(healthStatus({ latencyBad: false, alert: false, failedLogins: 0 }) === "normal", "everything normal is normal");
assert(healthStatus({ latencyBad: true, alert: true, failedLogins: 60 }) === "attack", "attack beats scanning");
assert(healthStatus({ latencyBad: false, alert: true, failedLogins: 0 }) === "load", "machine metrics spiking with fine latency is load, recorded separately from line congestion");
assert(healthStatus({ latencyBad: false, alert: true, failedLogins: 60 }) === "scanning", "scanning beats load");

// Per-machine anomaly threshold (2026-12-28): judged against its own
// normal; NULL/invalid means the 600 ms default.
assert(anomalyThresholdMs(null) === 600, "null threshold means the 600 ms default");
assert(anomalyThresholdMs(1200) === 1200, "a stored threshold is used as-is");
assert(anomalyThresholdMs(50) === 600, "a too-small threshold falls back to default");
assert(anomalyThresholdMs(99999) === 600, "a too-large threshold falls back to default");
assert(anomalyThresholdMs("1200") === 600, "a non-integer threshold falls back to default");
assert(recoverThresholdMs(600) === 400, "recover line is two thirds of the threshold");
assert(recoverThresholdMs(1200) === 800, "recover line scales with the machine threshold");
assert(isLatencyBad({ maxLatency: 1055, anyFailed: false, wasAbnormal: false, thresholdMs: 1200 }) === false, "ordinary-route normal latency is not abnormal under its own threshold");
assert(isLatencyBad({ maxLatency: 1606, anyFailed: false, wasAbnormal: false, thresholdMs: 1200 }) === true, "a spike above the machine threshold is abnormal");
assert(isLatencyBad({ maxLatency: 900, anyFailed: false, wasAbnormal: true, thresholdMs: 1200 }) === true, "hysteresis holds abnormal above the scaled recover line");
assert(isLatencyBad({ maxLatency: 800, anyFailed: false, wasAbnormal: true, thresholdMs: 1200 }) === false, "recovery at the scaled recover line");

// Latency hysteresis + immediate confirmation (2026-12-26): enter
// abnormal above 600 ms, leave at/below 400 ms, confirm in the same
// round. The old 1000 ms threshold + 3-round debounce hid real spikes
// and left the anomaly count at 0.
assert(HEALTH_LATENCY_BAD_MS === 600, "latency is bad above 600 ms");
assert(HEALTH_LATENCY_RECOVER_MS === 400, "latency recovers at/below 400 ms");
assert(isLatencyBad({ maxLatency: 601, anyFailed: false, wasAbnormal: false }) === true, "601 ms from normal is bad");
assert(isLatencyBad({ maxLatency: 1000, anyFailed: false, wasAbnormal: false }) === true, "a 1000 ms spike from normal is bad");
assert(isLatencyBad({ maxLatency: 600, anyFailed: false, wasAbnormal: false }) === false, "exactly 600 ms from normal is not bad yet");
assert(isLatencyBad({ maxLatency: 160, anyFailed: false, wasAbnormal: false }) === false, "normal latency is not bad");
assert(isLatencyBad({ maxLatency: 500, anyFailed: false, wasAbnormal: true }) === true, "500 ms while abnormal stays bad (hysteresis)");
assert(isLatencyBad({ maxLatency: 401, anyFailed: false, wasAbnormal: true }) === true, "401 ms while abnormal stays bad");
assert(isLatencyBad({ maxLatency: 400, anyFailed: false, wasAbnormal: true }) === false, "400 ms while abnormal recovers");
assert(isLatencyBad({ maxLatency: 160, anyFailed: false, wasAbnormal: true }) === false, "back to normal latency recovers");
assert(isLatencyBad({ maxLatency: null, anyFailed: true, wasAbnormal: false }) === true, "a failed probe is bad");
assert(isLatencyBad({ maxLatency: 160, anyFailed: true, wasAbnormal: false }) === true, "any failed ISP is bad even if another is fast");
assert(isLatencyBad({ maxLatency: null, anyFailed: false, wasAbnormal: false }) === false, "no results is not bad");
assert(HEALTH_DEBOUNCE_ROUNDS === 1, "status confirmation is immediate (1 round)");
const debouncedFlap = debounceHealthStatus({ raw: "congested", confirmed: "normal", pendingStatus: null, pendingCount: 0 });
assert(debouncedFlap.confirmed === "congested" && debouncedFlap.pendingStatus === null && debouncedFlap.pendingCount === 0, "first abnormal round confirms at once");
const debouncedRecover = debounceHealthStatus({ raw: "normal", confirmed: "congested", pendingStatus: null, pendingCount: 0 });
assert(debouncedRecover.confirmed === "normal" && debouncedRecover.pendingStatus === null, "recovery confirms at once");
const debouncedSwitch = debounceHealthStatus({ raw: "attack", confirmed: "congested", pendingStatus: null, pendingCount: 0 });
assert(debouncedSwitch.confirmed === "attack" && debouncedSwitch.pendingStatus === null, "switching abnormal status confirms at once");
const debouncedStay = debounceHealthStatus({ raw: "congested", confirmed: "congested", pendingStatus: null, pendingCount: 0 });
assert(debouncedStay.confirmed === "congested" && debouncedStay.pendingStatus === null, "a raw status equal to confirmed stays confirmed with no pending");

// Per-machine ISP toggle (2026-12-09): which ISPs a direct machine
// measures. NULL = all (backward compatible); a JSON array restricts it.
assert(JSON.stringify(ISPS) === JSON.stringify(["telecom", "unicom", "mobile"]), "the ISP list is telecom, unicom, mobile in panel order");
assert(parseEnabledIsps(null) === null, "a null enabled_isps means all ISPs");
assert(parseEnabledIsps("") === null, "an empty enabled_isps means all ISPs");
assert(parseEnabledIsps("not json") === null, "an invalid enabled_isps means all ISPs");
assert(JSON.stringify(parseEnabledIsps('["unicom"]')) === JSON.stringify(["unicom"]), "a JSON array restricts to those ISPs");
assert(JSON.stringify(parseEnabledIsps('["unicom","bogus"]')) === JSON.stringify(["unicom"]), "unknown ISP names are dropped");
assert(JSON.stringify(parseEnabledIsps("[]")) === JSON.stringify([]), "an empty array means measure no ISP");
const sampleTargets = [{ isp: "telecom" }, { isp: "unicom" }, { isp: "mobile" }];
assert(filterTargetsByIsps(sampleTargets, null).length === 3, "a null filter keeps all targets");
assert(JSON.stringify(filterTargetsByIsps(sampleTargets, ["unicom"]).map((t) => t.isp)) === JSON.stringify(["unicom"]), "a filter keeps only the enabled ISPs");
assert(filterTargetsByIsps(sampleTargets, []).length === 0, "an empty filter keeps no targets");

// Machines-row update throttle (2026-12-09): the row is only written
// when the confirmed status changed, when the debounce pending state
// changed, or when 60 s have passed since the last write.
assert(MACHINE_UPDATE_THROTTLE_MS === 60 * 1000, "the machines-row throttle is 60 s");
const nowMs = Date.now();
assert(shouldUpdateMachine({ confirmedChanged: true, pendingChanged: false, lastUpdateAt: nowMs, now: nowMs }) === true, "a confirmed status change always writes the machines row");
assert(shouldUpdateMachine({ confirmedChanged: false, pendingChanged: true, lastUpdateAt: nowMs, now: nowMs }) === true, "a pending-state change always writes the machines row");
assert(shouldUpdateMachine({ confirmedChanged: false, pendingChanged: false, lastUpdateAt: null, now: nowMs }) === true, "a never-updated row always writes");
assert(shouldUpdateMachine({ confirmedChanged: false, pendingChanged: false, lastUpdateAt: nowMs, now: nowMs }) === false, "an unchanged row within 60 s is skipped");
assert(shouldUpdateMachine({ confirmedChanged: false, pendingChanged: false, lastUpdateAt: nowMs - 59 * 1000, now: nowMs }) === false, "an unchanged row 59 s after the last write is skipped");
assert(shouldUpdateMachine({ confirmedChanged: false, pendingChanged: false, lastUpdateAt: nowMs - 60 * 1000, now: nowMs }) === true, "an unchanged row 60 s after the last write is written");
assert(shouldUpdateMachine({ confirmedChanged: false, pendingChanged: false, lastUpdateAt: "not a date", now: nowMs }) === true, "an unreadable last-update time writes");
assert(PURITY_INTERVAL_MS === 24 * 60 * 60 * 1000, "purity is daily");
assert(HEARTBEAT_INTERVAL_MS === 10 * 60 * 1000, "heartbeat is 10 minutes");
assert(MIN_PROBE_VERSION === 2, "probe version gate");

const purityNow = new Date("2026-11-30T12:00:00Z");
assert(purityDue("direct", null, purityNow) === true, "never measured means due");
assert(purityDue("direct", "2026-11-30T11:00:00Z", purityNow) === false, "measured an hour ago is not due");
assert(purityDue("direct", "2026-11-29T12:00:00Z", purityNow) === true, "measured 24h ago is due");
assert(purityDue("relay", null, purityNow) === false, "relay purity is never due");
assert(nextPurityAt("2026-11-29T12:00:00Z") === "2026-11-30T12:00:00.000Z", "next purity is 24h after the last");
assert(nextPurityAt(null) == null, "no last measurement means no next time yet");

assert(nextInterconnectAt(new Date("2026-11-29T10:00:00Z"), []) === "2026-11-29T11:00:00.000Z", "next window is this evening");
assert(nextInterconnectAt(new Date("2026-11-29T10:00:00Z"), ["evening"]) === "2026-11-29T17:00:00.000Z", "a filled evening moves to Monday's late-night window");
assert(nextInterconnectAt(new Date("2026-11-28T16:30:00Z"), []) === "2026-11-28T17:00:00.000Z", "late night is the next window after midnight SGT");
assert(nextInterconnectAt(new Date("2026-11-29T12:00:00Z"), ["morning", "afternoon", "evening", "late"]) === "2026-11-29T17:00:00.000Z", "a full week moves to next week's late-night window");

const landingSchedule = measurementSchedule("landing", "2026-11-29T12:00:00Z", ["morning"], new Date("2026-11-29T12:00:00Z"));
assert(landingSchedule.measures_latency === false, "landing schedule has no latency");
assert(landingSchedule.measures_purity === true && landingSchedule.measures_route === false, "landing schedule: purity yes, route no");
assert(landingSchedule.purity_next === "2026-11-30T12:00:00.000Z", "landing next purity");
assert(landingSchedule.purity_due === false, "landing purity measured just now is not due");
assert(landingSchedule.interconnect_next === "2026-11-29T17:00:00.000Z", "landing next interconnect is Monday's late-night window");
const relaySchedule = measurementSchedule("relay", null, [], new Date("2026-11-29T12:00:00Z"));
assert(relaySchedule.measures_latency === false && relaySchedule.measures_purity === false, "relay schedule measures neither latency nor purity");
assert(relaySchedule.measures_route === true, "relay schedule keeps the route");
assert(relaySchedule.purity_next == null && relaySchedule.purity_due === false, "relay has no purity schedule");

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
const feeWithSuffix = parseInventory({ fee_amount: "7.99刀/月", fee_period: "month", fee_currency: "USD" });
assert(feeWithSuffix.inventory.fee_cents === 799, `7.99刀/月 must save as 799 cents, got ${feeWithSuffix.inventory?.fee_cents}`);
assert(feeWithSuffix.inventory.fee_period === "month", "period comes from the select, not the suffix");
const feeDollarYear = parseInventory({ fee_amount: "$7.99", fee_period: "year", fee_currency: "USD" });
assert(feeDollarYear.inventory.fee_cents === 799, "$7.99 must save as 799 cents");
assert(parseInventory({ fee_amount: "abc", fee_period: "month" }).error === "invalid_inventory", "abc is still rejected");
assert(parseInventory({ fee_amount: "7.999", fee_period: "month" }).error === "invalid_inventory", "7.999 is still rejected");

// PR10 (PR #22): fee currency — USD / CNY / CAD, all-or-nothing with
// fee and period. Display strings carry the symbol; NULL currency keeps
// exactly the old rendering, with no symbol.
assert(feeCurrencySymbol("USD") === "$", "USD is $");
assert(feeCurrencySymbol("CNY") === "¥", "CNY is ¥");
assert(feeCurrencySymbol("CAD") === "C$", "CAD is C$");
assert(feeCurrencySymbol(null) === "", "no currency means no symbol");
assert(feeCurrencySymbol("") === "", "empty currency means no symbol");
const usdFee = parseInventory({ fee_amount: "7.99", fee_period: "month", fee_currency: "USD" });
assert(usdFee.inventory.fee_currency === "USD", "USD saves");
assert(usdFee.inventory.fee_cents === 799, "USD fee still saves as cents");
assert(parseInventory({ fee_amount: "7.99", fee_period: "month", fee_currency: "EUR" }).error === "invalid_inventory", "EUR is rejected");
assert(parseInventory({ fee_amount: "7.99", fee_period: "month", fee_currency: "usd" }).error === "invalid_inventory", "lowercase usd is rejected");
assert(parseInventory({ fee_amount: "7.99", fee_period: "month" }).error === "invalid_inventory", "fee without currency is rejected");
assert(parseInventory({ fee_period: "month", fee_currency: "USD" }).error === "invalid_inventory", "currency without fee is rejected");
assert(parseInventory({ fee_amount: "7.99", fee_currency: "USD" }).error === "invalid_inventory", "fee + currency without period is rejected");
assert(parseInventory({ fee_currency: "USD" }).error === "invalid_inventory", "currency alone is rejected");
assert(parseInventory({}).error == null, "no fee at all still saves");
const cnyYear = inventoryView({ fee_cents: 12000, fee_period: "year", fee_currency: "CNY" }, today);
assert(cnyYear.fee_display === "¥120/年", `CNY yearly display ${cnyYear.fee_display}`);
assert(cnyYear.monthly_display === "¥10/月", `CNY monthly display ${cnyYear.monthly_display}`);
assert(cnyYear.lines.join(" ").includes("费用 ¥120/年（合每月 ¥10）"), cnyYear.lines.join(" "));
const cadMonth = inventoryView({ fee_cents: 799, fee_period: "month", fee_currency: "CAD" }, today);
assert(cadMonth.fee_display === "C$7.99/月", `CAD monthly display ${cadMonth.fee_display}`);
assert(cadMonth.monthly_display == null, "monthly plans have no monthly-equivalent display");
assert(cadMonth.lines.join(" ").includes("费用 C$7.99/月"), cadMonth.lines.join(" "));
const usdMonth = inventoryView({ fee_cents: 799, fee_period: "month", fee_currency: "USD" }, today);
assert(usdMonth.fee_display === "$7.99/月", `USD monthly display ${usdMonth.fee_display}`);
assert(usdMonth.lines.join(" ").includes("费用 $7.99/月"), usdMonth.lines.join(" "));
// No currency: exactly the old rendering, no symbol.
assert(yearly.fee_display === "120/年", `NULL currency yearly display ${yearly.fee_display}`);
assert(yearly.monthly_display === "10/月", `NULL currency monthly display ${yearly.monthly_display}`);
assert(monthly.fee_display === "16.5/月", `NULL currency monthly display ${monthly.fee_display}`);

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
  fee_currency: "USD",
});
assert(saved.inventory.fee_cents === 12000, `cents ${saved.inventory.fee_cents}`);
assert(saved.inventory.fee_period === "year", "year period");
assert(saved.inventory.fee_currency === "USD", "currency saves");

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
const app = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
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
assert(worker.includes("heartbeat"), "ingest must accept heartbeats");
assert(worker.includes("min_probe_version"), "config must tell probes the minimum version");
assert(worker.includes("purity_due"), "config must say whether purity is due");
assert(worker.includes("measuresLatency"), "panel/config must gate latency on role");
assert(worker.includes("filterTargetsByIsps"), "probe config must filter targets by the machine's enabled ISPs");
assert(worker.includes("parseEnabledIsps"), "probe config and panel must parse enabled_isps");
assert(worker.includes("enabled_isps"), "the machines row must carry the per-machine ISP toggle");
assert(worker.includes("updateMachineIsps"), "there must be an endpoint to set a machine's enabled ISPs");
assert(worker.includes("/isps"), "the ISP endpoint must live under /api/admin/machines/:id/isps");
assert(worker.includes("shouldUpdateMachine"), "ingest must throttle the machines-row UPDATE");
assert(worker.includes("needsMachineUpdate"), "ingest must skip the machines-row UPDATE when nothing changed");
assert(worker.includes("health_updated_at"), "the throttle must read the last machines-row write time");
assert(app.includes("enabledIsps"), "the panel must know each machine's enabled ISPs");
assert(app.includes("data-isp-toggle"), "the latency section must have ISP checkboxes");
assert(app.includes("toggleIsp"), "toggling an ISP checkbox must save it");
assert(app.includes("/isps"), "the panel must call the ISP endpoint");
assert(app.includes("box.checked = !box.checked"), "a failed ISP save must flip the checkbox back at once instead of silently reverting on refresh");
assert(!worker.includes('(machine?.role || "direct") === "direct"'), "the direct-only interconnect gate must be gone");
assert(worker.includes("directIds"), "panel must skip measurements for landing/relay");
assert(worker.includes("measurementSchedule"), "panel must return the per-machine schedule");
// PR10 (PR #22): panel read quota — interconnect only needs this week
// and last week, and panel loads share one server cache. The cache is
// 5 min (2026-12-08), matching the panel's 5 min auto-refresh, after
// reads hit the 5M/day cap with a 60s cache.
assert(worker.includes("week_key IN (?, ?)"), "panel interconnect query must only take this week and last week, not 180 days");
assert(worker.includes("recentWeekKeys"), "panel must use recentWeekKeys for the interconnect window");
assert(worker.includes("caches.default"), "panel must share one server cache across tabs");
assert(worker.includes("max-age=300"), "panel cache must be 5 min, matching the panel auto-refresh");
assert(!worker.includes("max-age=60"), "the old 60s panel cache must be gone");
assert(worker.includes("fresh=1"), "a fresh refresh must bypass the cache with ?fresh=1");
assert(!/PANEL_SECRET\s*[:=]\s*["']/.test(worker), "worker must not assign a secret");
// Health (attack detection, 2026-12-07): snapshot piggybacked on the
// existing last_seen_at UPDATE (0 extra rows/writes); events only on
// status change; panel returns the snapshot + 24 h events.
assert(worker.includes("healthStatus"), "ingest must compute a health status");
assert(worker.includes("parseHealth"), "ingest must parse the health field");
assert(worker.includes("health_events"), "ingest/panel must use the health_events table");
assert(worker.includes("health_status"), "machines must store the health status");
assert(worker.includes("health_json"), "machines must store the health snapshot");
assert(worker.includes("measuresHealth"), "config must gate health on role");
// Anomaly recording fix + probe autostart (2026-12-26): latency
// hysteresis in ingest, and the installer registers autostart so the
// probe survives reboot/crash with no expiry-based stop logic.
assert(worker.includes("isLatencyBad"), "ingest must apply latency hysteresis");
assert(worker.includes("maxLatency"), "ingest must track the worst ISP latency");
const installSh = fs.readFileSync(new URL("../probe/install.sh", import.meta.url), "utf8");
assert(installSh.includes("j16probe.service"), "installer must register a systemd service for autostart");
assert(installSh.includes("Restart=always"), "the probe service must restart on crash");
assert(installSh.includes("systemctl enable"), "the probe service must be enabled for boot");
assert(installSh.includes("@reboot"), "installer must keep an @reboot fallback without systemd");
assert(!/expir/i.test(installSh.replace(/#[^\n]*/g, "")), "installer must not stop the probe based on expiry");
// Exceedance counting (2026-12-26): +1 per over-threshold sample on
// the open event; panel shows the 24 h total as the stability number.
assert(worker.includes("exceed_rounds"), "ingest/panel must carry exceed_rounds");
assert(worker.includes("exceed_rounds = exceed_rounds + 1"), "each over-threshold round must count +1");
assert(worker.includes("lineExceedance"), "ingest must detect raw over-threshold rounds");
assert(app.includes("exceed_rounds"), "panel must show exceedance rounds");
const migration13 = fs.readFileSync(new URL("../migrations/0013_health_event_exceed_rounds.sql", import.meta.url), "utf8");
assert(migration13.includes("ALTER TABLE health_events ADD COLUMN exceed_rounds"), "0013 must add exceed_rounds");
// Per-machine threshold + load records + list cap (2026-12-28).
assert(worker.includes("anomaly_threshold_ms"), "worker must carry the per-machine anomaly threshold");
assert(worker.includes("updateMachineThreshold"), "threshold endpoint must exist");
assert(app.includes("data-threshold"), "panel must offer a per-machine threshold input");
assert(app.includes("saveThreshold"), "changing the threshold must save it");
assert(app.includes('"load"') || app.includes("load:"), "panel must know the load status");
assert(app.includes("EVENT_LIST_CAP"), "anomaly lists must cap rendered entries");
const migration14 = fs.readFileSync(new URL("../migrations/0014_machine_anomaly_threshold.sql", import.meta.url), "utf8");
assert(migration14.includes("ALTER TABLE machines ADD COLUMN anomaly_threshold_ms"), "0014 must add anomaly_threshold_ms");
const migration11 = fs.readFileSync(new URL("../migrations/0011_add_health.sql", import.meta.url), "utf8");
assert(migration11.includes("ALTER TABLE machines ADD COLUMN health_status"), "0011 must add health_status");
assert(migration11.includes("CREATE TABLE health_events"), "0011 must create health_events");
assert(migration11.includes("started_at"), "health_events must keep the start time");
// Per-machine ISP toggle + machines-row throttle (2026-12-09): 0012 adds
// the enabled_isps column. NULL means all ISPs (backward compatible).
const migration12 = fs.readFileSync(new URL("../migrations/0012_machine_isp_toggle.sql", import.meta.url), "utf8");
assert(migration12.includes("ALTER TABLE machines ADD COLUMN enabled_isps"), "0012 must add enabled_isps");
assert(!/DROP\s+TABLE/i.test(migration12), "0012 must not drop tables");
// Fix (2026-12-07): deleteMachine must clean up health_events, or the
// D1 foreign key (enforced by default) blocks deleting any machine
// that ever had an abnormal event.
assert(worker.includes("DELETE FROM health_events WHERE machine_id = ?"), "deleteMachine must delete the machine's health_events");
// Fix (2026-12-07): a fresh read (?fresh=1) does not rewrite the 60s
// panel cache, so without invalidation a non-fresh read within 60s
// serves the stale payload and a deleted machine pops back up.
assert(worker.includes("caches.default.delete(PANEL_CACHE_URL)"), "mutations must invalidate the panel cache");
assert(worker.includes("await invalidatePanelCache();"), "deleteMachine and createMachine must invalidate the panel cache");
// Danger zone folds by default (2026-12-07): a details element, closed
// unless the user opened it (openDanger is captured across refreshes).
assert(app.includes('details class="danger-zone"'), "the danger zone must be a foldable details element");
assert(app.includes("openDanger"), "the danger zone open state must survive a refresh");
// Compact (2026-12-07): one machine was two screens tall. The space
// comes from the interconnect block and the purity module, never from
// the latency chart (the chart stays full height and full width — the
// purity module must not share its row). No module is removed.
const chart = fs.readFileSync(new URL("../public/chart.js", import.meta.url), "utf8");
const css = fs.readFileSync(new URL("../public/app.css", import.meta.url), "utf8");
assert(!app.includes('<div class="card-mid">'), "the purity module must not share the chart row");
assert(app.includes('width="104" height="104"'), "the purity dial must be 104px, not 144px");
assert(chart.includes("const PLOT_BOTTOM = 244;"), "the chart must stay full height, never shrunk to save space");
assert(css.includes(".card { padding: 12px; }"), "the card padding must be 12px, not 16px");
assert(css.includes(".purity-dial { position: relative; width: 104px; height: 104px;"), "the purity dial CSS must be 104px");
// Purity module (2026-12-07): the score lives only in the dial, the IP
// is a copy button, the IP type is tags not yes/no, and the rest folds.
assert(app.includes('data-copy-ip='), "the IP must be a copy button");
assert(app.includes("async function copyIp(button)"), "a copyIp handler must copy the IP");
assert(!app.includes('<span class="purity-fact-label">欺诈分</span>'), "the purity score must not be repeated as text");
assert(!app.includes("非住宅") && !app.includes("非广播"), "residential and broadcast must be tags, not yes/no");
assert(app.includes("机房") && app.includes("原生"), "a datacenter IP gets a 机房 tag and a native IP gets a 原生 tag");
assert(app.includes('details class="purity-more"'), "the extra purity info must fold");
assert(app.includes("purity-metrics") === false, "the old yes/no metrics row must be gone");
// Interconnect (2026-12-07): the space comes from here. No h4 subheads
// (the section heading already says it), the method shares the daypart
// row, and the route verdict shares a line with the sample time.
assert(!app.includes("<h4>国际互联</h4>") && !app.includes("<h4>回程</h4>"), "the interconnect and route must not repeat their headings");
assert(app.includes('class="route-time"'), "the route sample time must share the verdict line");
assert(css.includes("font-size: 16px; font-weight: 700; color: var(--text);"), "the interconnect values must be 16px, not 20px");
assert(css.includes(".ic-track { flex: none; width: 100%; min-width: 0; height: 4px;"), "the interconnect bars must be 4px, not 6px");

// Health events split (2026-12-08): line congestion and machine
// over-threshold are two different causes, so they get two separate
// 24 h lists. Congested is the line list; attack and scanning are the
// machine list. The old single combined list must be gone.
assert(app.includes("24 小时异常线路记录"), "the line events must have their own 24 h list");
assert(app.includes("24 小时机器异常记录"), "the machine events must have their own 24 h list");
assert(app.includes('event.status === "congested"'), "congested must go to the line list");
assert(app.includes('event.status === "attack" || event.status === "scanning"'), "attack and scanning must go to the machine list");
assert(!app.includes("24 小时异常记录（${events.length}）"), "the old combined 24 h list must be gone");

console.log("logic tests passed");
