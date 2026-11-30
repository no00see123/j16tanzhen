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

export function showsInterconnect(role) {
  return role === "direct";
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
  for (const sample of samples || []) {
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
  if (plan.error || cpu.error || memory.error || traffic.error || expires.error || fee.error || period.error) {
    return { error: "invalid_inventory" };
  }
  if ((fee.cents == null) !== (period.period == null)) return { error: "invalid_inventory" };
  return {
    inventory: {
      plan_name: plan.text,
      cpu: cpu.text,
      memory: memory.text,
      traffic: traffic.text,
      expires_on: expires.date,
      fee_cents: fee.cents,
      fee_period: period.period,
    },
  };
}

export function inventoryView(row, now = new Date()) {
  const feeAmount = row?.fee_cents == null ? null : row.fee_cents / 100;
  const monthly = monthlyEquivalent(row?.fee_cents, row?.fee_period);
  const view = {
    plan_name: row?.plan_name || null,
    cpu: row?.cpu_label || row?.cpu || null,
    memory: row?.memory_label || row?.memory || null,
    traffic: row?.traffic_label || row?.traffic || null,
    expires_on: row?.expires_on || null,
    fee_amount: feeAmount,
    fee_period: row?.fee_period || null,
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
    const amount = formatAmount(view.fee_amount);
    if (view.fee_period === "year") lines.push(`费用 ${amount}/年（合每月 ${formatAmount(view.monthly_equivalent)}）`);
    else lines.push(`费用 ${amount}/月`);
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

function dateUtc(iso) {
  const [year, month, day] = iso.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

function sgtDateUtc(now) {
  const parts = sgtParts(now);
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}
