// Asia/Singapore (UTC+8, no daylight saving), same offset as the chart's evening shade.
// Interconnect is one short TCP burst per daypart per ISO week, not a continuous series.
export const SGT_OFFSET_MS = 8 * 60 * 60 * 1000;
export const WINDOW_GRACE_MS = 5 * 60 * 1000;
export const INTERCONNECT_SKEW_MS = 10 * 60 * 1000;
export const INTERCONNECT_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const INTERCONNECT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
export const BURST_MIN = 10;
export const BURST_MAX = 20;
export const EXPIRY_SOON_DAYS = 30;

// The three ISPs a direct machine measures latency to, in panel order.
export const ISPS = ["telecom", "unicom", "mobile"];

// Per-machine ISP toggle (2026-12-09): parse the machines.enabled_isps
// column. NULL/empty/invalid means all ISPs (backward compatible); a JSON
// array like '["unicom"]' means only those. Unknown names are dropped.
// Returns null for "all", or an array (possibly empty = measure none).
export function parseEnabledIsps(value) {
  if (value == null || value === "") return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return parsed.filter((isp) => ISPS.includes(isp));
}

// Filter a targets list to only the enabled ISPs. null means all.
export function filterTargetsByIsps(targets, enabledIsps) {
  if (enabledIsps == null) return targets;
  const wanted = new Set(enabledIsps);
  return targets.filter((target) => wanted.has(target.isp));
}

// Machines-row update throttle (2026-12-09): the ingest used to UPDATE
// the machines row every 10 s round (last_seen_at + health), ~8640 writes
// a day per direct machine, even when nothing changed. Now the row is
// only written when the confirmed health status changed, when the
// debounce pending state changed, or when this long has passed since
// the last write — whichever comes first. last_seen_at stays fresh
// enough for the 15-minute offline threshold, and the 4 health numbers
// stay fresh enough for the 5-minute panel refresh.
export const MACHINE_UPDATE_THROTTLE_MS = 60 * 1000;
export function shouldUpdateMachine({ confirmedChanged, pendingChanged, lastUpdateAt, now }) {
  if (confirmedChanged || pendingChanged) return true;
  if (lastUpdateAt == null) return true;
  const last = new Date(lastUpdateAt).getTime();
  if (!Number.isFinite(last)) return true;
  return now - last >= MACHINE_UPDATE_THROTTLE_MS;
}

export const REGIONS = [
  { id: "sg", label: "新加坡" },
  { id: "jp", label: "日本" },
  { id: "usw", label: "美西" },
  { id: "use", label: "美东" },
  { id: "eu", label: "欧洲" },
];
// No Taiwan/Taipei region: Vultr has no Taiwan datacenter — its official
// looking-glass list (vultr.com/resources/faq, "How can I test Vultr
// download speeds?", checked 2026-11-30) lists 32 locations and none is
// in Taiwan, and Taipei's nearest Vultr region is Tokyo. Do NOT invent
// tpe-tw-ping.vultr.com: *.ping.vultr.com resolves via wildcard, so DNS
// alone proves nothing. Adding a real 6th region later is one REGIONS
// entry + one interconnect_targets row in a migration (the probe payload
// is built from REGIONS order against that table).

// Morning and afternoon are two hours. Evening matches the existing 19:00–23:00 shade.
// Late night is 01:00–04:00, after midnight and well before the morning window.
export const DAYPARTS = [
  { id: "morning", label: "早间", startHour: 8, endHour: 10 },
  { id: "afternoon", label: "午间", startHour: 13, endHour: 15 },
  { id: "evening", label: "晚高峰", startHour: 19, endHour: 23 },
  { id: "late", label: "深夜", startHour: 1, endHour: 4 },
];

const REGION_IDS = new Set(REGIONS.map((region) => region.id));
const DAYPART_IDS = new Set(DAYPARTS.map((daypart) => daypart.id));

export const PURITY_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;
export const MIN_PROBE_VERSION = 2;

// Role-based measurement (2026-12-02): only direct machines get the
// 60-second three-network latency series. Landing skips latency and the
// route; relay skips latency and purity. All three roles measure
// interconnect on the existing weekly 4-daypart cadence, and
// landing/relay stay visible with a 10-minute heartbeat that only
// updates last_seen_at. Purity is daily for direct + landing, never
// for relay. This is what keeps D1 writes under the free-tier limit:
// a landing/relay machine drops from ~6500 rows/day to ~150/~850.
export function measuresLatency(role) {
  return role === "direct";
}

export function measuresPurity(role) {
  return role === "direct" || role === "landing";
}

export function measuresRoute(role) {
  return role !== "landing";
}

// Health (attack detection, 2026-12-07): direct machines only. The
// probe samples locally every 1 s and piggybacks a window summary on
// the existing 10 s POST, so there are no extra requests and no extra
// D1 rows for the snapshot.
export function measuresHealth(role) {
  return role === "direct";
}

// Health status thresholds (starting values, tune from real peaks).
export const HEALTH_FAILED_LOGINS_THRESHOLD = 50; // in a 5-minute window
// Default per-machine anomaly threshold: enter abnormal when the worst
// ISP latency is above this, or a probe failed. Was a global 1000 ms,
// then 600 ms (2026-12-26); made per-machine on 2026-12-28 because an
// ordinary-route machine whose normal latency already averages above
// 600 ms would otherwise sit in "abnormal" half the day (2355
// over-threshold rounds, 1532 episodes in 24 h on the SG machine).
// Each machine is judged against its own normal: NULL in the database
// means this default.
export const HEALTH_LATENCY_BAD_MS = 600;
export const ANOMALY_THRESHOLD_MIN_MS = 100;
export const ANOMALY_THRESHOLD_MAX_MS = 10000;

// Effective anomaly threshold for a machine: the stored value when it
// is a sane integer, otherwise the default.
export function anomalyThresholdMs(value) {
  return Number.isInteger(value) && value >= ANOMALY_THRESHOLD_MIN_MS && value <= ANOMALY_THRESHOLD_MAX_MS
    ? value
    : HEALTH_LATENCY_BAD_MS;
}

// Leave abnormal only when the worst ISP latency falls to/below this.
// Two thirds of the enter threshold (600 -> 400), so the hysteresis
// band scales with the machine's own threshold and latency hovering
// near one line cannot flap the status every round.
export function recoverThresholdMs(thresholdMs) {
  return Math.round(anomalyThresholdMs(thresholdMs) * 2 / 3);
}
export const HEALTH_LATENCY_RECOVER_MS = recoverThresholdMs(HEALTH_LATENCY_BAD_MS);

// Is this round's latency "bad" for health purposes? A failed probe is
// always bad. Otherwise hysteresis applies: from normal, bad starts
// above the machine's threshold; once abnormal, it stays bad until the
// worst latency recovers to the recover line or below.
export function isLatencyBad({ maxLatency, anyFailed, wasAbnormal, thresholdMs }) {
  if (anyFailed) return true;
  if (maxLatency == null) return false;
  const threshold = anomalyThresholdMs(thresholdMs);
  return wasAbnormal ? maxLatency > recoverThresholdMs(threshold) : maxLatency > threshold;
}

// Lenient parse: a malformed health field is dropped, never a 400 —
// it must not lose the latency data in the same report.
export function parseHealth(value) {
  if (value == null) return { health: null };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { health: null };
  const num = (v, min, max) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) return null;
    return v;
  };
  const int = (v, min, max) => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) return null;
    return v;
  };
  const health = {
    peak_cpu: num(value.peak_cpu, 0, 100),
    peak_net_in_bps: int(value.peak_net_in_bps, 0, 10_000_000_000),
    peak_net_out_bps: int(value.peak_net_out_bps, 0, 10_000_000_000),
    peak_load1: num(value.peak_load1, 0, 10000),
    peak_tcp_conns: int(value.peak_tcp_conns, 0, 1000000),
    failed_logins_5min: int(value.failed_logins_5min, 0, 1000000),
    over_threshold: int(value.over_threshold, 0, 3600),
    samples: int(value.samples, 0, 3600),
    first_crossing_ts: typeof value.first_crossing_ts === "number" && Number.isFinite(value.first_crossing_ts) ? value.first_crossing_ts : null,
    alert: value.alert === true,
  };
  // A health object with no usable field at all is dropped.
  if (
    health.peak_cpu == null && health.peak_net_in_bps == null && health.peak_net_out_bps == null &&
    health.peak_load1 == null && health.peak_tcp_conns == null && health.failed_logins_5min == null
  ) {
    return { health: null };
  }
  return { health };
}

// Status from this round's latency + health. Precedence:
// attack > scanning > load > congested > normal. Line and machine
// problems stay separate records: congested is latency-only, load is
// machine-metrics-only (2026-12-28: load spikes used to record nothing
// when latency stayed fine), attack is both at once, scanning is
// failed logins. Load and congested cannot co-occur — both together
// is attack by definition.
export function healthStatus({ latencyBad, alert, failedLogins }) {
  if (latencyBad && alert) return "attack";
  if (failedLogins != null && failedLogins > HEALTH_FAILED_LOGINS_THRESHOLD) return "scanning";
  if (alert) return "load";
  if (latencyBad) return "congested";
  return "normal";
}

// Status confirmation is immediate (2026-12-26). The old 3-round
// (30 s) debounce, combined with the old 1000 ms threshold, filtered
// out real spikes the user could see — ~1000 ms jumps never reached
// the anomaly records and the 24 h count sat at 0. Flap protection
// now comes from the latency hysteresis in isLatencyBad (enter above
// 600 ms, leave at/below 400 ms), not from delaying confirmation, so
// a spike records in the round it happens. The pending-state plumbing
// is kept so the stored shape does not change; with 1 round it simply
// confirms at once.
export const HEALTH_DEBOUNCE_ROUNDS = 1;
export function debounceHealthStatus({ raw, confirmed, pendingStatus, pendingCount }) {
  let nextPendingStatus = pendingStatus;
  let nextPendingCount = pendingCount;
  let nextConfirmed = confirmed;
  if (raw === confirmed) {
    nextPendingStatus = null;
    nextPendingCount = 0;
  } else if (pendingStatus === raw) {
    nextPendingCount = pendingCount + 1;
  } else {
    nextPendingStatus = raw;
    nextPendingCount = 1;
  }
  if (nextPendingCount >= HEALTH_DEBOUNCE_ROUNDS) {
    nextConfirmed = raw;
    nextPendingStatus = null;
    nextPendingCount = 0;
  }
  return { confirmed: nextConfirmed, pendingStatus: nextPendingStatus, pendingCount: nextPendingCount };
}

export function showsInterconnect(role) {
  return role === "direct" || role === "relay" || role === "landing";
}

export function purityDue(role, lastReportedAt, now = new Date()) {
  if (!measuresPurity(role)) return false;
  if (!lastReportedAt) return true;
  const at = new Date(lastReportedAt);
  if (!Number.isFinite(at.getTime())) return true;
  return now.getTime() - at.getTime() >= PURITY_INTERVAL_MS;
}

export function nextPurityAt(lastReportedAt) {
  if (!lastReportedAt) return null;
  const at = new Date(lastReportedAt);
  if (!Number.isFinite(at.getTime())) return null;
  return new Date(at.getTime() + PURITY_INTERVAL_MS).toISOString();
}

// Next interconnect window not yet filled this ISO week: scan the four
// dayparts from now forward (SGT). If the week is fully filled, the
// next window is Monday morning of next week. Returns ISO or null.
export function nextInterconnectAt(now, filledDayparts) {
  const filled = new Set(Array.isArray(filledDayparts) ? filledDayparts : []);
  const currentWeek = weekKey(now);
  for (let dayOffset = 0; dayOffset < 8; dayOffset++) {
    const day = new Date(now.getTime() + dayOffset * 86400000);
    const parts = sgtParts(day);
    const inCurrentWeek = weekKey(day) === currentWeek;
    // Dayparts are listed morning-first, but late night (01:00) is
    // chronologically first in the day, so take the earliest candidate.
    let best = null;
    for (const daypart of DAYPARTS) {
      if (inCurrentWeek && filled.has(daypart.id)) continue;
      const candidate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, daypart.startHour - 8, 0, 0));
      if (candidate.getTime() <= now.getTime()) continue;
      if (!best || candidate < best) best = candidate;
    }
    if (best) return best.toISOString();
  }
  return null;
}

// Per-machine measurement schedule, for /api/panel: what this role
// measures, when purity was last measured / is next due, and the next
// interconnect window. interconnect_last is filled in by the panel
// handler from the week's samples.
export function measurementSchedule(role, purityReportedAt, filledDayparts, now = new Date()) {
  return {
    measures_latency: measuresLatency(role),
    measures_purity: measuresPurity(role),
    measures_route: measuresRoute(role),
    purity_last: purityReportedAt || null,
    purity_next: measuresPurity(role) ? nextPurityAt(purityReportedAt) : null,
    purity_due: purityDue(role, purityReportedAt, now),
    interconnect_next: nextInterconnectAt(now, filledDayparts),
  };
}


export function sgtParts(date) {
  const shifted = new Date(date.getTime() + SGT_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
  };
}

export function daypartAt(date) {
  const parts = sgtParts(date);
  const minutes = parts.hour * 60 + parts.minute;
  for (const daypart of DAYPARTS) {
    if (minutes >= daypart.startHour * 60 && minutes < daypart.endHour * 60) return daypart.id;
  }
  return null;
}

export function inDaypart(date, daypartId, graceMs = 0) {
  const daypart = DAYPARTS.find((item) => item.id === daypartId);
  if (!daypart) return false;
  const parts = sgtParts(date);
  const minutes = parts.hour * 60 + parts.minute + parts.second / 60;
  const graceMinutes = graceMs / 60000;
  const start = daypart.startHour * 60 - graceMinutes;
  const end = daypart.endHour * 60 + graceMinutes;
  return minutes >= start && minutes < end;
}

export function weekKey(date) {
  const parts = sgtParts(date);
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const weekday = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - weekday);
  const isoYear = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}

// Panel reads: the panel only keeps the latest interconnect row per
// (region, daypart), so it only ever needs this week and the one before
// it — a new week starts empty until its first windows fill, and the
// previous week covers that gap. The 180-day scan it replaced read
// ~3,600 rows per panel load for the same 140 rows.
export function recentWeekKeys(now) {
  const current = weekKey(now);
  const previous = weekKey(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000));
  return [current, previous];
}

export function probeInterconnectPayload(role, targetRows, filledRows) {
  if (!showsInterconnect(role)) return { enabled: false, regions: [], filled: [] };
  const byId = new Map((targetRows || []).map((row) => [row.id, row]));
  const regions = [];
  for (const region of REGIONS) {
    const row = byId.get(region.id);
    if (!row || typeof row.host !== "string" || !row.host.trim()) continue;
    const port = row.port == null ? 443 : row.port;
    regions.push({
      id: region.id,
      label: typeof row.label === "string" && row.label.trim() ? row.label : region.label,
      host: row.host.trim(),
      port,
    });
  }
  const filled = [];
  for (const row of filledRows || []) {
    if (DAYPART_IDS.has(row.daypart) && !filled.includes(row.daypart)) filled.push(row.daypart);
  }
  return { enabled: regions.length > 0, regions, filled };
}

export function presentInterconnect(role, samples) {
  if (!showsInterconnect(role)) return null;
  const byRegion = new Map();
  const seenDayparts = new Set();
  let sampledAt = null;
  for (const sample of samples || []) {
    if (sample.sampled_at && (!sampledAt || sample.sampled_at > sampledAt)) sampledAt = sample.sampled_at;
    if (!REGION_IDS.has(sample.region) || !DAYPART_IDS.has(sample.daypart)) continue;
    seenDayparts.add(sample.daypart);
    if (!byRegion.has(sample.region)) byRegion.set(sample.region, {});
    const avg = sample.avg_ms == null ? null : sample.avg_ms;
    byRegion.get(sample.region)[sample.daypart] = avg;
  }
  const regions = REGIONS.map((region) => {
    const dayparts = byRegion.get(region.id) || {};
    const values = DAYPARTS.map((daypart) => dayparts[daypart.id]).filter((value) => typeof value === "number");
    const attempted = Object.prototype.hasOwnProperty.call(dayparts, "morning")
      || Object.prototype.hasOwnProperty.call(dayparts, "afternoon")
      || Object.prototype.hasOwnProperty.call(dayparts, "evening")
      || Object.prototype.hasOwnProperty.call(dayparts, "late");
    const avg = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
    let text = "—";
    if (values.length) text = `${Math.round(avg)} ms`;
    else if (attempted) text = "失败";
    return { id: region.id, label: region.label, avg_ms: avg, text };
  });
  const measured = DAYPARTS.filter((daypart) => seenDayparts.has(daypart.id));
  return {
    pending: measured.length === 0,
    sampled_at: sampledAt,
    regions,
    dayparts: measured.map((daypart) => daypart.id),
    daypart_labels: measured.map((daypart) => daypart.label),
    hint: eveningHint(REGIONS.map((region) => ({
      evening: byRegion.get(region.id)?.evening ?? null,
      late: byRegion.get(region.id)?.late ?? null,
    }))),
  };
}

// Hint only when the evening mean is both 1.5x and 30 ms above the late-night mean.
export function eveningHint(pairs) {
  const usable = (pairs || []).filter((pair) => typeof pair.evening === "number" && typeof pair.late === "number");
  if (!usable.length) return null;
  const evening = usable.reduce((sum, pair) => sum + pair.evening, 0) / usable.length;
  const late = usable.reduce((sum, pair) => sum + pair.late, 0) / usable.length;
  if (evening >= late * 1.5 && evening - late >= 30) return "晚高峰明显高于深夜。";
  return null;
}

// Machine order: the saved list must contain exactly the panel's machine
// ids, each once, no unknown ids. Anything else is rejected so a stale
// or partial client list can never silently drop a machine.
export function parseMachineOrder(value, existingIds) {
  const existing = Array.isArray(existingIds) ? existingIds : [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "invalid_order" };
  const ids = value.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length !== existing.length) return { error: "invalid_order" };
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== "string" || !id || seen.has(id) || !existing.includes(id)) return { error: "invalid_order" };
    seen.add(id);
  }
  return { order: ids };
}

export function parseInterconnect(value, now = new Date()) {
  if (value == null) return { report: null };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "invalid_interconnect" };
  if (!DAYPART_IDS.has(value.daypart)) return { error: "invalid_interconnect" };
  let at = now;
  if (value.sampled_at != null) {
    if (typeof value.sampled_at !== "string") return { error: "invalid_interconnect" };
    at = new Date(value.sampled_at);
  }
  if (!Number.isFinite(at.getTime())) return { error: "invalid_interconnect" };
  const skew = at.getTime() - now.getTime();
  if (skew > INTERCONNECT_SKEW_MS || now.getTime() - at.getTime() > INTERCONNECT_MAX_AGE_MS) {
    return { error: "invalid_interconnect" };
  }
  if (!inDaypart(at, value.daypart, WINDOW_GRACE_MS)) return { error: "invalid_interconnect" };
  if (!Array.isArray(value.samples) || value.samples.length < 1 || value.samples.length > REGIONS.length) {
    return { error: "invalid_interconnect" };
  }
  const seen = new Set();
  const samples = [];
  for (const item of value.samples) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { error: "invalid_interconnect" };
    if (!REGION_IDS.has(item.region) || seen.has(item.region)) return { error: "invalid_interconnect" };
    const success = integerIn(item.success_count, 0, BURST_MAX);
    const fail = integerIn(item.fail_count, 0, BURST_MAX);
    if (success == null || fail == null) return { error: "invalid_interconnect" };
    const total = success + fail;
    if (total < BURST_MIN || total > BURST_MAX) return { error: "invalid_interconnect" };
    let avg = null;
    if (success > 0) {
      if (typeof item.avg_ms !== "number" || !Number.isFinite(item.avg_ms) || item.avg_ms < 0 || item.avg_ms > 60000) {
        return { error: "invalid_interconnect" };
      }
      avg = item.avg_ms;
    } else if (item.avg_ms != null) {
      return { error: "invalid_interconnect" };
    }
    seen.add(item.region);
    samples.push({ region: item.region, avg_ms: avg, success_count: success, fail_count: fail });
  }
  return { report: { daypart: value.daypart, at, week_key: weekKey(at), samples } };
}

export function parseInventory(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const plan = optionalText(source.plan_name, 80);
  const cpu = optionalText(source.cpu, 60);
  const memory = optionalText(source.memory, 40);
  const traffic = optionalText(source.traffic, 40);
  const expires = parseExpiresOn(source.expires_on);
  const fee = parseFeeAmount(source.fee_amount);
  const period = parseFeePeriod(source.fee_period);
  const currency = parseFeeCurrency(source.fee_currency);
  if (plan.error || cpu.error || memory.error || traffic.error || expires.error || fee.error || period.error || currency.error) {
    return { error: "invalid_inventory" };
  }
  // Fee, period and currency are all-or-nothing: a fee needs a period
  // and a currency, and a currency with no fee is equally invalid.
  if ((fee.cents == null) !== (period.period == null) || (fee.cents == null) !== (currency.currency == null)) return { error: "invalid_inventory" };
  return {
    inventory: {
      plan_name: plan.text,
      cpu: cpu.text,
      memory: memory.text,
      traffic: traffic.text,
      expires_on: expires.date,
      fee_cents: fee.cents,
      fee_period: period.period,
      fee_currency: currency.currency,
    },
  };
}

export function inventoryView(row, now = new Date()) {
  const feeAmount = row?.fee_cents == null ? null : row.fee_cents / 100;
  const monthly = monthlyEquivalent(row?.fee_cents, row?.fee_period);
  const currency = row?.fee_currency || null;
  const symbol = feeCurrencySymbol(currency);
  const view = {
    plan_name: row?.plan_name || null,
    cpu: row?.cpu_label || row?.cpu || null,
    memory: row?.memory_label || row?.memory || null,
    traffic: row?.traffic_label || row?.traffic || null,
    expires_on: row?.expires_on || null,
    fee_amount: feeAmount,
    fee_period: row?.fee_period || null,
    fee_currency: currency,
    // Display strings carry the symbol (e.g. "$7.99/月", "¥10/月" for a
    // yearly fee's monthly equivalent). NULL currency means exactly the
    // old rendering: no symbol, same numbers as before.
    fee_display: feeAmount == null || !row?.fee_period ? null : `${symbol}${formatAmount(feeAmount)}${row.fee_period === "year" ? "/年" : "/月"}`,
    monthly_display: row?.fee_period === "year" && monthly != null ? `${symbol}${formatAmount(monthly)}/月` : null,
    monthly_equivalent: monthly,
    expiry_mark: expiryMark(row?.expires_on, now),
  };
  view.lines = inventoryLines(view);
  return view;
}

export function monthlyEquivalent(feeCents, period) {
  if (feeCents == null || period !== "year") return null;
  return Math.round(feeCents / 12) / 100;
}

export function expiryMark(expiresOn, now = new Date()) {
  if (!expiresOn) return null;
  const diffDays = Math.round((dateUtc(expiresOn) - sgtDateUtc(now)) / 86400000);
  if (!Number.isFinite(diffDays)) return null;
  if (diffDays < 0) return "expired";
  if (diffDays <= EXPIRY_SOON_DAYS) return "soon";
  return null;
}

export function inventoryLines(view) {
  const lines = [];
  if (view.plan_name) lines.push(view.plan_name);
  if (view.cpu) lines.push(`CPU ${view.cpu}`);
  if (view.memory) lines.push(`内存 ${view.memory}`);
  if (view.traffic) lines.push(`流量 ${view.traffic}`);
  if (view.fee_amount != null && view.fee_period) {
    // Symbol is "" for NULL currency, so old rows render exactly as
    // before; a currency adds its symbol in front of both amounts.
    const symbol = feeCurrencySymbol(view.fee_currency);
    const amount = formatAmount(view.fee_amount);
    if (view.fee_period === "year") lines.push(`费用 ${symbol}${amount}/年（合每月 ${symbol}${formatAmount(view.monthly_equivalent)}）`);
    else lines.push(`费用 ${symbol}${amount}/月`);
  }
  if (view.expires_on) {
    if (view.expiry_mark === "expired") lines.push(`已于 ${view.expires_on} 到期`);
    else if (view.expiry_mark === "soon") lines.push(`到期 ${view.expires_on}（30 天内）`);
    else lines.push(`到期 ${view.expires_on}`);
  }
  return lines;
}

export function formatAmount(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  return (Math.round(value * 100) / 100).toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function integerIn(value, min, max) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

function optionalText(value, max) {
  if (value == null || value === "") return { text: null };
  if (typeof value !== "string") return { error: true };
  const text = value.trim();
  if (!text || [...text].length > max || /[\u0000-\u001f\u007f]/.test(text)) return { error: true };
  return { text };
}

function parseExpiresOn(value) {
  if (value == null || value === "") return { date: null };
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return { error: true };
  const [year, month, day] = value.split("-").map(Number);
  if (year < 2000 || year > 2100) return { error: true };
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return { error: true };
  return { date: value };
}

// Fee a human types: "7.99", "7.99刀", "7.99刀/月", "$7.99", "¥7.99",
// "7.99元/月" all mean 7.99. Currency symbols and unit suffixes are
// stripped; the billing period comes from the separate fee_period
// select, never from the number. Returns the normalised numeric string,
// "" for empty, or null for anything that is not a number.
export function normalizeFeeAmount(value) {
  if (value == null) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value !== "string") return null;
  let text = value.trim();
  if (!text) return "";
  text = text
    .replace(/[¥￥$€£]/g, "")
    .replace(/(?:USD|CNY|RMB|美元|人民币|刀|元|块|円)/gi, "")
    .replace(/\/\s*(?:月|年|每月|每年|month|year)s?/gi, "")
    .replace(/,/g, "")
    .trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  return text;
}

function parseFeeAmount(value) {
  if (value == null || value === "") return { cents: null };
  let amount = value;
  if (typeof amount === "string") {
    const text = normalizeFeeAmount(amount);
    if (text == null || text === "") return { error: true };
    amount = Number(text);
  }
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 1000000) return { error: true };
  const cents = Math.round(amount * 100);
  if (Math.abs(cents / 100 - amount) > 0.001) return { error: true };
  return { cents };
}

function parseFeePeriod(value) {
  if (value == null || value === "") return { period: null };
  if (value === "month" || value === "year") return { period: value };
  return { error: true };
}

// Fee currency: exactly USD (美元 $), CNY (人民币 ¥) or CAD (加拿大元
// C$) when a fee is present, absent otherwise. The amount box keeps
// accepting "7.99刀" — the select wins, the typed symbol is stripped.
export const FEE_CURRENCIES = ["USD", "CNY", "CAD"];

export function feeCurrencySymbol(currency) {
  if (currency === "USD") return "$";
  if (currency === "CNY") return "¥";
  if (currency === "CAD") return "C$";
  return "";
}

function parseFeeCurrency(value) {
  if (value == null || value === "") return { currency: null };
  if (typeof value !== "string" || !FEE_CURRENCIES.includes(value)) return { error: true };
  return { currency: value };
}

function dateUtc(iso) {
  const [year, month, day] = iso.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

function sgtDateUtc(now) {
  const parts = sgtParts(now);
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}
