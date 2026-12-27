import {
  HEARTBEAT_INTERVAL_MS,
  INTERCONNECT_RETENTION_MS,
  ISPS,
  MIN_PROBE_VERSION,
  PURITY_INTERVAL_MS,
  anomalyThresholdMs,
  debounceHealthStatus,
  filterTargetsByIsps,
  healthStatus,
  inventoryView,
  isLatencyBad,
  measurementSchedule,
  measuresHealth,
  measuresLatency,
  parseEnabledIsps,
  parseHealth,
  parseInterconnect,
  parseInventory,
  parseMachineOrder,
  presentInterconnect,
  probeInterconnectPayload,
  purityDue,
  recentWeekKeys,
  shouldUpdateMachine,
  weekKey,
} from "./logic.js";

const ROLES = ["direct", "relay", "landing"];
const BUCKET_MS = 5 * 60 * 1000;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const OFFLINE_AFTER_MS = 15 * 60 * 1000;
const FUTURE_SKEW_MS = 2 * 60 * 1000;
const COOKIE = "j16_panel";
const MIN_SECRET_LENGTH = 16;
// Fixed synthetic key for the /api/panel server cache: every viewer sees
// the same panel, so one cached copy serves all tabs.
const PANEL_CACHE_URL = "https://j16tanzhen.local/api/panel";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url, ctx);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(_event, env) {
    await purgeOldMeasurements(env);
  },
};

async function handleApi(request, env, url, ctx) {
  try {
    const route = `${request.method} ${url.pathname}`;
    if (route === "POST /api/session") return login(request, env);
    if (route === "POST /api/logout") return logout(request);
    if (route === "GET /api/panel") return panel(request, env, ctx);
    if (route === "POST /api/admin/machines") return createMachine(request, env);
    if (route === "PUT /api/admin/machines/order") return reorderMachines(request, env);
    if (route === "PUT /api/admin/targets") return replaceTargets(request, env);
    if (route === "GET /api/probe/config") return probeConfig(request, env);
    if (route === "POST /api/ingest") return ingest(request, env);
    const machinePath = /^\/api\/admin\/machines\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (request.method === "PUT" && machinePath) return updateInventory(request, env, machinePath[1]);
    if (request.method === "DELETE" && machinePath) return deleteMachine(request, env, machinePath[1]);
    const probePath = /^\/api\/admin\/machines\/([0-9a-f-]{36})\/probe$/i.exec(url.pathname);
    if (request.method === "POST" && probePath) return setProbePaused(request, env, probePath[1]);
    const tokenPath = /^\/api\/admin\/machines\/([0-9a-f-]{36})\/token$/i.exec(url.pathname);
    if (request.method === "POST" && tokenPath) return rotateIngestToken(request, env, tokenPath[1]);
    const ispsPath = /^\/api\/admin\/machines\/([0-9a-f-]{36})\/isps$/i.exec(url.pathname);
    if (request.method === "PUT" && ispsPath) return updateMachineIsps(request, env, ispsPath[1]);
    const thresholdPath = /^\/api\/admin\/machines\/([0-9a-f-]{36})\/threshold$/i.exec(url.pathname);
    if (request.method === "PUT" && thresholdPath) return updateMachineThreshold(request, env, thresholdPath[1]);
    return json({ error: "not_found" }, 404);
  } catch (error) {
    console.error(error);
    return json({ error: "database_error" }, 500);
  }
}

async function login(request, env) {
  const secret = panelSecret(env);
  if (!secret) return json({ error: "secret_not_configured" }, 503);
  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  const given = body.value?.secret;
  if (typeof given !== "string") return json({ error: "unauthorized" }, 401);
  const givenHash = await sha256Hex(given);
  const realHash = await sha256Hex(secret);
  if (!safeEqual(givenHash, realHash)) return json({ error: "unauthorized" }, 401);
  return json({ ok: true }, 200, { "set-cookie": sessionCookie(await signSession(secret), request) });
}

function logout(request) {
  return json({ ok: true }, 200, { "set-cookie": clearCookie(request) });
}

async function panel(request, env, ctx) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  // Panel read quota: one open tab used to poll every 60s and scan the
  // whole 24h + 180d on every load (~8M rows/day vs the 5M/day D1 free
  // read limit). Cached loads share one server-side copy; only an
  // explicit refresh (?fresh=1) re-queries. Never cache an error: auth
  // already ran above, and only a 200 response is stored below.
  // The cache is 5 min, matching the panel's 5 min auto-refresh, so the
  // DB is hit at most once per refresh cycle instead of once a minute
  // (2026-12-08: reads were at the 5M/day cap with a 60s cache).
  const fresh = new URL(request.url).searchParams.get("fresh") === "1";
  if (!fresh && typeof caches !== "undefined") {
    const hit = await caches.default.match(PANEL_CACHE_URL).catch(() => null);
    if (hit) return hit;
  }
  const now = new Date();
  const from = new Date(now.getTime() - RETENTION_MS);
  const machineRows = await env.DB.prepare(
    `SELECT m.id, m.name, m.created_at, m.last_seen_at, m.public_ipv4, m.check_port, m.role,
            m.probe_paused, m.route_status, m.purity_json,
            m.purity_fraud_score, m.purity_is_residential, m.purity_is_broadcast,
            m.purity_ip, m.purity_asn, m.purity_as_organization, m.purity_reported_at,
            m.health_status, m.health_json, m.health_updated_at, m.enabled_isps,
            m.anomaly_threshold_ms,
            m.plan_name, m.cpu_label, m.memory_label, m.traffic_label, m.expires_on,
            m.fee_cents, m.fee_period, m.fee_currency, m.sort_order,
            t.token_plain AS ingest_token
     FROM machines m
     LEFT JOIN ingest_tokens t ON t.machine_id = m.id
     ORDER BY m.sort_order, m.name, m.id`,
  ).all();
  // Role-based reads: landing/relay machines never write latency rows,
  // so do not read measurements for them; landing never writes routes.
  // This is the read-side half of the role-based measurement change —
  // a landing/relay card used to scan the full 24-hour measurements
  // table on every panel load.
  const directIds = machineRows.results
    .filter((machine) => measuresLatency(machine.role || "direct"))
    .map((machine) => machine.id);
  const routeIds = machineRows.results
    .filter((machine) => (machine.role || "direct") !== "landing")
    .map((machine) => machine.id);
  const measurementQuery = directIds.length
    ? env.DB.prepare(
      `SELECT machine_id, isp, bucket_start, total_count, fail_count,
              latency_min_ms, latency_max_ms, latency_sum_ms, probed_ip
       FROM measurements
       WHERE bucket_start >= ? AND machine_id IN (${directIds.map(() => "?").join(",")})
       ORDER BY machine_id, isp, bucket_start`,
    )
      .bind(from.toISOString(), ...directIds)
      .all()
    : Promise.resolve({ results: [] });
  const routeQuery = routeIds.length
    ? env.DB.prepare(
      `SELECT machine_id, target_id, isp, sampled_at, hops_json, line_label
       FROM route_samples
       WHERE sampled_at >= ? AND machine_id IN (${routeIds.map(() => "?").join(",")})
       ORDER BY sampled_at DESC`,
    )
      .bind(from.toISOString(), ...routeIds)
      .all()
    : Promise.resolve({ results: [] });
  const [targetRows, measurementRows, routeRows, interconnectRows, healthEventRows] = await Promise.all([
    env.DB.prepare("SELECT id, isp, label, host, port, created_at FROM targets").all(),
    measurementQuery,
    routeQuery,
    env.DB.prepare(
      `SELECT machine_id, region, daypart, week_key, sampled_at, avg_ms
       FROM interconnect_samples
       WHERE week_key IN (?, ?)
       ORDER BY sampled_at DESC`,
    )
      .bind(...recentWeekKeys(now))
      .all(),
    // Health events, last 24 h only. The table only ever holds
    // abnormal events (a few rows a day at most), so this is cheap.
    env.DB.prepare(
      `SELECT machine_id, status, started_at, ended_at, peak_json, exceed_rounds
       FROM health_events
       WHERE started_at >= ?
       ORDER BY started_at DESC`,
    )
      .bind(from.toISOString())
      .all(),
  ]);

  const healthEventsByMachine = new Map();
  for (const row of healthEventRows.results) {
    let list = healthEventsByMachine.get(row.machine_id);
    if (!list) {
      list = [];
      healthEventsByMachine.set(row.machine_id, list);
    }
    list.push({
      status: row.status,
      started_at: row.started_at,
      ended_at: row.ended_at,
      exceed_rounds: row.exceed_rounds || 0,
      peak: parseJsonObject(row.peak_json),
    });
  }

  const seriesByMachine = new Map();
  for (const row of measurementRows.results) {
    let series = seriesByMachine.get(row.machine_id);
    if (!series) {
      series = emptySeries();
      seriesByMachine.set(row.machine_id, series);
    }
    const point = toPoint(row);
    const bucket = series[row.isp];
    const previous = bucket[bucket.length - 1];
    if (previous && previous.t === point.t) mergePoint(previous, point);
    else bucket.push(point);
  }

  const routesByMachine = new Map();
  const backtraceByMachine = new Map();
  for (const row of routeRows.results) {
    let parsed = null;
    try {
      parsed = JSON.parse(row.hops_json);
    } catch {
      parsed = null;
    }
    if (parsed && !Array.isArray(parsed) && parsed.kind === "backtrace" && Array.isArray(parsed.rows)) {
      if (!backtraceByMachine.has(row.machine_id)) {
        backtraceByMachine.set(row.machine_id, { sampled_at: row.sampled_at, rows: parsed.rows });
      }
      continue;
    }
    let routes = routesByMachine.get(row.machine_id);
    if (!routes) {
      routes = {};
      routesByMachine.set(row.machine_id, routes);
    }
    if (!row.isp || routes[row.isp]) continue;
    const hops = Array.isArray(parsed) ? parsed : [];
    routes[row.isp] = {
      target_id: row.target_id,
      isp: row.isp,
      sampled_at: row.sampled_at,
      line_label: row.line_label,
      hops,
    };
  }

  const interconnectByMachine = new Map();
  const seenInterconnect = new Set();
  const filledByMachine = new Map();
  const currentWeek = weekKey(now);
  for (const row of interconnectRows.results) {
    const key = `${row.machine_id}:${row.region}:${row.daypart}`;
    if (seenInterconnect.has(key)) continue;
    seenInterconnect.add(key);
    let list = interconnectByMachine.get(row.machine_id);
    if (!list) {
      list = [];
      interconnectByMachine.set(row.machine_id, list);
    }
    list.push(row);
    if (row.week_key === currentWeek) {
      let filled = filledByMachine.get(row.machine_id);
      if (!filled) {
        filled = new Set();
        filledByMachine.set(row.machine_id, filled);
      }
      filled.add(row.daypart);
    }
  }

  const machines = machineRows.results.map((machine) => ({
    id: machine.id,
    name: machine.name,
    role: machine.role || "direct",
    created_at: machine.created_at,
    last_seen_at: machine.last_seen_at,
    public_ipv4: machine.public_ipv4,
    check_port: machine.check_port ?? 443,
    probe_paused: machine.probe_paused === 1,
    route_status: machine.route_status,
    // Per-machine ISP toggle (2026-12-09): null = all ISPs. The panel
    // uses this to show only the enabled ISPs' numbers and checkboxes.
    enabled_isps: parseEnabledIsps(machine.enabled_isps),
    // Per-machine anomaly threshold (2026-12-28): effective value, so
    // the panel input shows what ingest actually uses.
    anomaly_threshold_ms: anomalyThresholdMs(machine.anomaly_threshold_ms),
    offline: isOffline(machine.last_seen_at, now.getTime()),
    routes: routesByMachine.get(machine.id) ?? {},
    backtrace: backtraceByMachine.get(machine.id) ?? null,
    ingest_token: typeof machine.ingest_token === "string" && machine.ingest_token ? machine.ingest_token : null,
    purity: {
      fraud_score: machine.purity_fraud_score,
      is_residential: machine.purity_is_residential,
      is_broadcast: machine.purity_is_broadcast,
      ip: machine.purity_ip,
      asn: machine.purity_asn,
      as_organization: machine.purity_as_organization,
      reported_at: machine.purity_reported_at,
      detail: parseJsonObject(machine.purity_json),
    },
    // Health (direct machines only): null when the probe never sent
    // one (old probe, or landing/relay). The snapshot is the latest
    // 10 s window; health_events holds the last 24 h of abnormals.
    health: machine.health_json
      ? {
          status: machine.health_status || "normal",
          updated_at: machine.health_updated_at,
          detail: parseJsonObject(machine.health_json),
        }
      : null,
    health_events: healthEventsByMachine.get(machine.id) ?? [],
    inventory: inventoryView(machine, now),
    interconnect: presentInterconnect(machine.role || "direct", interconnectByMachine.get(machine.id) || []),
    schedule: {
      ...measurementSchedule(
        machine.role || "direct",
        machine.purity_reported_at,
        [...(filledByMachine.get(machine.id) || [])],
        now,
      ),
      interconnect_last: latestSampledAt(interconnectByMachine.get(machine.id) || []),
    },
    series: seriesByMachine.get(machine.id) ?? emptySeries(),
  }));

  const order = new Map(ISPS.map((isp, index) => [isp, index]));
  const targets = targetRows.results
    .slice()
    .sort((a, b) => order.get(a.isp) - order.get(b.isp))
    .map((target) => ({ ...target, port: target.port ?? 80 }));

  const payload = {
    now: now.toISOString(),
    from: from.toISOString(),
    bucket_seconds: BUCKET_MS / 1000,
    offline_after_seconds: OFFLINE_AFTER_MS / 1000,
    targets,
    machines,
  };
  const response = json(payload);
  if (!fresh && ctx && typeof caches !== "undefined") {
    // The live response keeps no-store; the stored copy is a separate
    // Response with a cacheable header, so caches.default.put accepts it.
    const toCache = json(payload, 200, { "cache-control": "public, max-age=300" });
    ctx.waitUntil(caches.default.put(PANEL_CACHE_URL, toCache));
  }
  return response;
}

async function createMachine(request, env) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  const name = cleanText(body.value?.name, 40);
  if (!name) return json({ error: "invalid_name" }, 400);
  const publicIpv4 = parsePublicIpv4(body.value?.public_ipv4);
  if (!publicIpv4) return json({ error: "invalid_ipv4" }, 400);
  const checkPort = parsePort(body.value?.check_port, 443);
  if (checkPort == null) return json({ error: "invalid_port" }, 400);
  const role = parseRole(body.value?.role);
  if (!role) return json({ error: "invalid_role" }, 400);
  const inventory = parseInventory(body.value);
  if (inventory.error) return json({ error: inventory.error }, 400);
  const fields = inventory.inventory;
  const id = crypto.randomUUID();
  const token = newIngestToken();
  const createdAt = new Date().toISOString();
  // New machines go to the end of the user's order, not into the middle
  // of the old alphabetical order.
  const maxRow = await env.DB.prepare("SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM machines").first();
  const sortOrder = (maxRow?.max_order ?? 0) + 1;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO machines (
         id, name, created_at, last_seen_at, public_ipv4, check_port, role,
         plan_name, cpu_label, memory_label, traffic_label, expires_on, fee_cents, fee_period,
         fee_currency, sort_order
       ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      name,
      createdAt,
      publicIpv4,
      checkPort,
      role,
      fields.plan_name,
      fields.cpu,
      fields.memory,
      fields.traffic,
      fields.expires_on,
      fields.fee_cents,
      fields.fee_period,
      fields.fee_currency,
      sortOrder,
    ),
    env.DB.prepare(
      "INSERT INTO ingest_tokens (machine_id, token_hash, created_at, token_plain) VALUES (?, ?, ?, ?)",
    ).bind(id, await sha256Hex(token), createdAt, token),
  ]);
  await invalidatePanelCache();
  return json(
    { id, name, role, created_at: createdAt, public_ipv4: publicIpv4, check_port: checkPort, token },
    201,
  );
}

async function reorderMachines(request, env) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  const existing = await env.DB.prepare("SELECT id FROM machines").all();
  const parsed = parseMachineOrder(body.value, existing.results.map((row) => row.id));
  if (parsed.error) return json({ error: parsed.error }, 400);
  // One batch: every machine gets its new position, or none does.
  await env.DB.batch(
    parsed.order.map((id, index) =>
      env.DB.prepare("UPDATE machines SET sort_order = ? WHERE id = ?").bind(index, id),
    ),
  );
  return json({ ok: true, ids: parsed.order });
}

async function updateInventory(request, env, id) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  const inventory = parseInventory(body.value);
  if (inventory.error) return json({ error: inventory.error }, 400);
  const existing = await env.DB.prepare("SELECT id FROM machines WHERE id = ?").bind(id).first();
  if (!existing) return json({ error: "not_found" }, 404);
  const fields = inventory.inventory;
  await env.DB.prepare(
    `UPDATE machines SET
       plan_name = ?, cpu_label = ?, memory_label = ?, traffic_label = ?,
       expires_on = ?, fee_cents = ?, fee_period = ?, fee_currency = ?
     WHERE id = ?`,
  )
    .bind(
      fields.plan_name,
      fields.cpu,
      fields.memory,
      fields.traffic,
      fields.expires_on,
      fields.fee_cents,
      fields.fee_period,
      fields.fee_currency,
      id,
    )
    .run();
  return json({ ok: true, inventory: inventoryView({ ...fields, cpu_label: fields.cpu, memory_label: fields.memory, traffic_label: fields.traffic }) });
}

// Invalidate the 60s panel cache after a mutation that adds or removes
// a machine. A fresh read (?fresh=1) does not rewrite the cache, so
// without this a non-fresh /api/panel read within 60s serves the stale
// cached payload and a deleted machine pops back up. A cache failure
// must never fail the mutation (the entry self-expires in 60s).
async function invalidatePanelCache() {
  if (typeof caches === "undefined") return;
  try {
    await caches.default.delete(PANEL_CACHE_URL);
  } catch {
    // Ignore: the stale entry self-expires in 60s.
  }
}

async function deleteMachine(request, env, id) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const existing = await env.DB.prepare("SELECT id FROM machines WHERE id = ?").bind(id).first();
  if (!existing) return json({ error: "not_found" }, 404);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM measurements WHERE machine_id = ?").bind(id),
    env.DB.prepare("DELETE FROM route_samples WHERE machine_id = ?").bind(id),
    env.DB.prepare("DELETE FROM interconnect_samples WHERE machine_id = ?").bind(id),
    env.DB.prepare("DELETE FROM health_events WHERE machine_id = ?").bind(id),
    env.DB.prepare("DELETE FROM ingest_tokens WHERE machine_id = ?").bind(id),
    env.DB.prepare("DELETE FROM machines WHERE id = ?").bind(id),
  ]);
  await invalidatePanelCache();
  return json({ ok: true });
}

async function rotateIngestToken(request, env, id) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const existing = await env.DB.prepare("SELECT id FROM machines WHERE id = ?").bind(id).first();
  if (!existing) return json({ error: "not_found" }, 404);
  const token = newIngestToken();
  const createdAt = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO ingest_tokens (machine_id, token_hash, created_at, token_plain)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(machine_id) DO UPDATE SET
       token_hash = excluded.token_hash,
       created_at = excluded.created_at,
       token_plain = excluded.token_plain`,
  )
    .bind(id, await sha256Hex(token), createdAt, token)
    .run();
  return json({ id, token });
}

function newIngestToken() {
  return `j16_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

async function setProbePaused(request, env, id) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  if (typeof body.value?.paused !== "boolean") return json({ error: "invalid_pause" }, 400);
  const existing = await env.DB.prepare("SELECT id FROM machines WHERE id = ?").bind(id).first();
  if (!existing) return json({ error: "not_found" }, 404);
  await env.DB.prepare("UPDATE machines SET probe_paused = ? WHERE id = ?")
    .bind(body.value.paused ? 1 : 0, id)
    .run();
  return json({ ok: true, paused: body.value.paused });
}

// Per-machine ISP toggle (2026-12-09): set which ISPs a direct machine
// measures. Body: { enabled_isps: ["unicom"] } or { enabled_isps: null }
// for all ISPs. An empty array means measure none. Unknown ISP names
// are rejected. The probe picks it up on its next config fetch (10 s),
// and the panel cache is invalidated so the checkboxes update at once.
async function updateMachineIsps(request, env, id) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  const enabled = body.value?.enabled_isps;
  if (enabled !== null && !Array.isArray(enabled)) return json({ error: "invalid_isps" }, 400);
  if (enabled != null && !enabled.every((isp) => ISPS.includes(isp))) return json({ error: "invalid_isps" }, 400);
  const existing = await env.DB.prepare("SELECT id FROM machines WHERE id = ?").bind(id).first();
  if (!existing) return json({ error: "not_found" }, 404);
  await env.DB.prepare("UPDATE machines SET enabled_isps = ? WHERE id = ?")
    .bind(enabled == null ? null : JSON.stringify(enabled), id)
    .run();
  await invalidatePanelCache();
  return json({ ok: true, enabled_isps: enabled });
}

// Per-machine anomaly threshold (2026-12-28): each machine is judged
// against its own normal latency. Body: { anomaly_threshold_ms: 1200 }
// or { anomaly_threshold_ms: null } to reset to the 600 ms default.
// Ingest reads it on every round, so it applies within 10 s.
async function updateMachineThreshold(request, env, id) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  const value = body.value?.anomaly_threshold_ms;
  if (value !== null && anomalyThresholdMs(value) !== value) {
    return json({ error: "invalid_threshold" }, 400);
  }
  const existing = await env.DB.prepare("SELECT id FROM machines WHERE id = ?").bind(id).first();
  if (!existing) return json({ error: "not_found" }, 404);
  await env.DB.prepare("UPDATE machines SET anomaly_threshold_ms = ? WHERE id = ?")
    .bind(value, id)
    .run();
  await invalidatePanelCache();
  return json({ ok: true, anomaly_threshold_ms: anomalyThresholdMs(value) });
}

async function replaceTargets(request, env) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  const parsed = parseTargets(body.value?.targets);
  if (parsed.error) return json({ error: parsed.error }, 400);

  const existing = await env.DB.prepare("SELECT id, isp FROM targets").all();
  const byIsp = new Map(existing.results.map((row) => [row.isp, row.id]));
  const now = new Date().toISOString();
  const statements = [];
  const seen = new Set();
  const saved = [];

  for (const target of parsed.targets) {
    seen.add(target.isp);
    const currentId = byIsp.get(target.isp);
    if (currentId) {
      statements.push(
        env.DB.prepare("UPDATE targets SET label = ?, host = ?, port = ? WHERE id = ?").bind(
          target.label,
          target.host,
          target.port,
          currentId,
        ),
      );
      saved.push({ id: currentId, ...target });
    } else {
      const id = crypto.randomUUID();
      statements.push(
        env.DB.prepare(
          "INSERT INTO targets (id, isp, label, host, port, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).bind(id, target.isp, target.label, target.host, target.port, now),
      );
      saved.push({ id, ...target, created_at: now });
    }
  }
  for (const [isp, id] of byIsp) {
    if (!seen.has(isp)) {
      statements.push(env.DB.prepare("DELETE FROM targets WHERE id = ?").bind(id));
    }
  }
  if (statements.length > 0) await env.DB.batch(statements);
  saved.sort((a, b) => ISPS.indexOf(a.isp) - ISPS.indexOf(b.isp));
  return json({ targets: saved });
}

async function probeConfig(request, env) {
  const machineId = await machineIdFromToken(request, env);
  if (!machineId) return json({ error: "unauthorized" }, 401);
  const now = new Date();
  const [targets, machine, interconnectTargets, filled] = await Promise.all([
    env.DB.prepare("SELECT id, isp, label, host, port FROM targets").all(),
    env.DB.prepare("SELECT probe_paused, role, purity_reported_at, purity_ip, enabled_isps FROM machines WHERE id = ?").bind(machineId).first(),
    env.DB.prepare("SELECT id, label, host, port FROM interconnect_targets").all(),
    env.DB.prepare(
      "SELECT daypart FROM interconnect_samples WHERE machine_id = ? AND week_key = ?",
    )
      .bind(machineId, weekKey(now))
      .all(),
  ]);
  const role = machine?.role || "direct";
  const order = new Map(ISPS.map((isp, index) => [isp, index]));
  // Per-machine ISP toggle (2026-12-09): only the enabled ISPs are
  // returned, so the probe never measures (and never writes) a disabled
  // one. NULL = all ISPs. The probe itself needs no change.
  const enabledTargets = measuresLatency(role)
    ? filterTargetsByIsps(targets.results, parseEnabledIsps(machine?.enabled_isps))
    : [];
  // Role-based measurement: only direct machines receive latency
  // targets. Landing/relay get an empty list, which the probe treats
  // as "do not measure latency". Purity is daily for direct + landing
  // (never relay); the probe also re-measures immediately when its
  // egress IP changes. min_probe_version lets an old probe warn
  // instead of silently keeping the 60-second full schedule.
  return json({
    machine_id: machineId,
    role,
    mode: measuresLatency(role) ? "full" : "sparse",
    min_probe_version: MIN_PROBE_VERSION,
    paused: machine?.probe_paused === 1,
    method: "tcp",
    targets: enabledTargets
      .slice()
      .sort((a, b) => order.get(a.isp) - order.get(b.isp))
      .map((target) => ({ ...target, port: target.port ?? 80 })),
    purity_due: purityDue(role, machine?.purity_reported_at, now),
    purity_ip: machine?.purity_ip || null,
    purity_interval_seconds: PURITY_INTERVAL_MS / 1000,
    heartbeat_interval_seconds: HEARTBEAT_INTERVAL_MS / 1000,
    health: measuresHealth(role),
    interconnect: probeInterconnectPayload(role, interconnectTargets.results, filled.results),
  });
}

async function ingest(request, env) {
  const machineId = await machineIdFromToken(request, env);
  if (!machineId) return json({ error: "unauthorized" }, 401);

  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  const purity = parsePurity(body.value?.purity);
  if (purity.error) return json({ error: purity.error }, 400);
  // Health is lenient: a malformed health field is dropped, never a
  // 400 — it must not lose the latency data in the same report.
  const { health } = parseHealth(body.value?.health);
  const hasResults = Array.isArray(body.value?.results) && body.value.results.length > 0;
  const hasRouteInput = Array.isArray(body.value?.routes) && body.value.routes.length > 0;
  const backtrace = parseBacktrace(body.value?.backtrace);
  if (backtrace.error) return json({ error: "invalid_route" }, 400);
  const routeStatus = normalizeRouteStatus(body.value?.route_status);
  if (routeStatus?.error) return json({ error: "invalid_route" }, 400);
  const interconnect = parseInterconnect(body.value?.interconnect);
  if (interconnect.error) return json({ error: interconnect.error }, 400);
  // Heartbeat (landing/relay, every 10 min): no measurements, just
  // "still alive" + the current egress IP so the probe can notice an
  // IP change. Only updates last_seen_at — 1 row write.
  const heartbeat = body.value?.heartbeat === true;
  const egressIp = parseHeartbeatIp(body.value?.egress_ip);
  if (egressIp?.error) return json({ error: "invalid_heartbeat" }, 400);
  if (!hasResults && !purity.purity && !hasRouteInput && !backtrace.rows && !routeStatus && !interconnect.report && !heartbeat && !health) {
    return json({ error: "invalid_results" }, 400);
  }

  const statements = [];
  let bucket = null;
  let accepted = 0;
  let maxLatency = null;
  let anyFailed = false;
  let targetsById = new Map();
  if (hasResults || hasRouteInput) {
    const targetRows = await env.DB.prepare("SELECT id, isp, host, port FROM targets").all();
    targetsById = new Map(targetRows.results.map((row) => [row.id, row]));
  }
  if (hasResults) {
    const parsed = parseResults(body.value, targetsById);
    if (parsed.error) return json({ error: parsed.error }, 400);
    bucket = bucketStart(parsed.at);
    accepted = parsed.results.length;
    anyFailed = parsed.results.some((r) => !r.ok);
    maxLatency = parsed.results.reduce(
      (worst, r) => (r.latency != null && (worst == null || r.latency > worst) ? r.latency : worst),
      null,
    );
    statements.push(
      ...parsed.results.map((result) =>
        env.DB.prepare(
          `INSERT INTO measurements (
             machine_id, target_id, isp, bucket_start,
             total_count, fail_count, latency_min_ms, latency_max_ms, latency_sum_ms, probed_ip
           ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
           ON CONFLICT (machine_id, target_id, bucket_start) DO UPDATE SET
             total_count = total_count + 1,
             fail_count = fail_count + excluded.fail_count,
             latency_min_ms = CASE
               WHEN excluded.latency_min_ms IS NULL THEN measurements.latency_min_ms
               WHEN measurements.latency_min_ms IS NULL THEN excluded.latency_min_ms
               WHEN excluded.latency_min_ms < measurements.latency_min_ms THEN excluded.latency_min_ms
               ELSE measurements.latency_min_ms
             END,
             latency_max_ms = CASE
               WHEN excluded.latency_max_ms IS NULL THEN measurements.latency_max_ms
               WHEN measurements.latency_max_ms IS NULL THEN excluded.latency_max_ms
               WHEN excluded.latency_max_ms > measurements.latency_max_ms THEN excluded.latency_max_ms
               ELSE measurements.latency_max_ms
             END,
             latency_sum_ms = COALESCE(measurements.latency_sum_ms, 0) + COALESCE(excluded.latency_sum_ms, 0),
             probed_ip = COALESCE(excluded.probed_ip, measurements.probed_ip)`,
        ).bind(
          machineId,
          result.target.id,
          result.target.isp,
          bucket,
          result.ok ? 0 : 1,
          result.latency,
          result.latency,
          result.latency,
          result.probed,
        ),
      ),
    );
  }
  let routes = { routes: [] };
  if (hasRouteInput) {
    routes = parseRoutes(body.value.routes, targetsById);
    if (routes.error) return json({ error: routes.error }, 400);
    for (const route of routes.routes) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO route_samples (
             id, machine_id, target_id, isp, sampled_at, hops_json, line_label
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          crypto.randomUUID(),
          machineId,
          route.target.id,
          route.target.isp,
          route.sampled_at,
          JSON.stringify(route.hops),
          route.line,
        ),
      );
    }
  }

  const seenAt = new Date().toISOString();
  if (backtrace.rows) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO route_samples (
           id, machine_id, target_id, isp, sampled_at, hops_json, line_label
         ) VALUES (?, ?, NULL, NULL, ?, ?, NULL)`,
      ).bind(
        crypto.randomUUID(),
        machineId,
        seenAt,
        JSON.stringify({ kind: "backtrace", rows: backtrace.rows }),
      ),
    );
  }
  // Health snapshot + status (direct machines only). The snapshot is
  // piggybacked on the existing last_seen_at UPDATE below — 0 extra
  // rows, 0 extra writes. Events are written only on status change.
  //
  // Latency hysteresis + immediate confirmation (2026-12-26): enter
  // abnormal above the machine's threshold (default 600 ms, per-machine
  // since 2026-12-28; or on a failed probe), leave only at/below two
  // thirds of it, and confirm in the same round. The old combination —
  // a 1000 ms threshold plus a 3-round (30 s) debounce — filtered out
  // real spikes the user could see, leaving the anomaly count at 0.
  // The previous confirmed status drives hysteresis, so it is read
  // before the status is computed. Only the confirmed status is
  // stored and only its change writes an event; the pending state
  // rides inside health_json, so no migration is needed.
  //
  // Machines-row throttle (2026-12-09): the row used to be UPDATE'd on
  // every 10 s round (~8640 writes a day per direct machine) even when
  // nothing changed. Now it is only written when the confirmed status
  // changed, when the debounce pending state changed, or when 60 s have
  // passed since the last write. last_seen_at stays fresh enough for
  // the 15-minute offline threshold, and the 4 health numbers stay
  // fresh enough for the 5-minute panel refresh.
  let confirmedStatus = null;
  let storedHealth = health;
  let needsMachineUpdate = !health || !!purity.purity;
  if (health) {
    const prev = await env.DB.prepare("SELECT health_status, health_json, health_updated_at, anomaly_threshold_ms FROM machines WHERE id = ?").bind(machineId).first();
    const prevStatus = prev?.health_status || "normal";
    const thresholdMs = anomalyThresholdMs(prev?.anomaly_threshold_ms);
    const latencyBad = isLatencyBad({
      maxLatency,
      anyFailed,
      wasAbnormal: prevStatus === "congested" || prevStatus === "attack",
      thresholdMs,
    });
    const status = healthStatus({
      latencyBad,
      alert: health.alert === true,
      failedLogins: health.failed_logins_5min,
    });
    let prevPending = {};
    try {
      prevPending = JSON.parse(prev?.health_json || "{}");
    } catch {
      prevPending = {};
    }
    const prevPendingStatus = typeof prevPending._pending_status === "string" ? prevPending._pending_status : null;
    const prevPendingCount = Number.isInteger(prevPending._pending_count) ? prevPending._pending_count : 0;
    const debounced = debounceHealthStatus({
      raw: status,
      confirmed: prevStatus,
      pendingStatus: prevPendingStatus,
      pendingCount: prevPendingCount,
    });
    confirmedStatus = debounced.confirmed;
    storedHealth = { ...health, _pending_status: debounced.pendingStatus, _pending_count: debounced.pendingCount };
    const confirmedChanged = prevStatus !== confirmedStatus;
    const pendingChanged = debounced.pendingStatus !== prevPendingStatus || debounced.pendingCount !== prevPendingCount;
    needsMachineUpdate = shouldUpdateMachine({
      confirmedChanged,
      pendingChanged,
      lastUpdateAt: prev?.health_updated_at,
      now: Date.now(),
    }) || !!purity.purity;
    // Exceedance counting (2026-12-26): measurements are discrete 10 s
    // samples with no continuity, so stability is counted sample by
    // sample — every round whose worst latency is over the machine's
    // threshold (or failed) is +1 on the open event. The 24 h sum
    // weights sustained congestion more than a brief spike, in
    // proportion to duration.
    // Extra writes are bounded by exceedance rounds only (a normal
    // line adds ~0; even a machine over threshold all day adds at most
    // 8640/day, well inside the D1 write budget).
    const lineExceedance = isLatencyBad({ maxLatency, anyFailed, wasAbnormal: false, thresholdMs });
    if (confirmedChanged) {
      if (prevStatus !== "normal") {
        // Close the open event from the previous abnormal status.
        statements.push(
          env.DB.prepare("UPDATE health_events SET ended_at = ? WHERE machine_id = ? AND ended_at IS NULL").bind(seenAt, machineId),
        );
      }
      if (confirmedStatus !== "normal") {
        // Open a new event + prune events older than 24 h.
        statements.push(
          env.DB.prepare(
            `INSERT INTO health_events (id, machine_id, status, started_at, ended_at, peak_json, exceed_rounds)
             VALUES (?, ?, ?, ?, NULL, ?, ?)`,
          ).bind(crypto.randomUUID(), machineId, confirmedStatus, seenAt, JSON.stringify(health), lineExceedance ? 1 : 0),
        );
        statements.push(
          env.DB.prepare("DELETE FROM health_events WHERE machine_id = ? AND started_at < ?").bind(
            machineId,
            new Date(Date.now() - RETENTION_MS).toISOString(),
          ),
        );
      }
    } else if (confirmedStatus !== "normal" && lineExceedance) {
      // Same abnormal episode, another over-threshold sample: +1.
      statements.push(
        env.DB.prepare(
          "UPDATE health_events SET exceed_rounds = exceed_rounds + 1 WHERE machine_id = ? AND ended_at IS NULL",
        ).bind(machineId),
      );
    }
  }
  const healthCols = health ? ", health_status = ?, health_json = ?, health_updated_at = ?" : "";
  const healthVals = health ? [confirmedStatus, JSON.stringify(storedHealth), seenAt] : [];
  // The machines row is only written when it needs to be (see above).
  // Skipping it does not lose latency data: the measurement upserts
  // above are separate statements in the same batch.
  if (needsMachineUpdate) {
  if (purity.purity) {
    const report = purity.purity;
    statements.push(
      env.DB.prepare(
        `UPDATE machines SET
           last_seen_at = ?,
           purity_fraud_score = ?,
           purity_is_residential = ?,
           purity_is_broadcast = ?,
           purity_ip = ?,
           purity_asn = ?,
           purity_as_organization = ?,
           purity_reported_at = ?,
           purity_json = ?${healthCols}
         WHERE id = ?`,
      ).bind(
        seenAt,
        report.fraud,
        flagToInt(report.residential),
        flagToInt(report.broadcast),
        report.ip,
        report.asn,
        report.org,
        seenAt,
        report.snapshot ? JSON.stringify(report.snapshot) : null,
        ...healthVals,
        machineId,
      ),
    );
  } else {
    statements.push(
      env.DB.prepare(`UPDATE machines SET last_seen_at = ?${healthCols} WHERE id = ?`).bind(seenAt, ...healthVals, machineId),
    );
  }
  }
  const storedRouteStatus = backtrace.rows || routes.routes.length > 0 ? "ok" : routeStatus;
  if (storedRouteStatus) {
    statements.push(
      env.DB.prepare("UPDATE machines SET route_status = ?, last_seen_at = ? WHERE id = ?").bind(
        storedRouteStatus,
        seenAt,
        machineId,
      ),
    );
  }
  let interconnectCount = 0;
  if (interconnect.report) {
    // Interconnect is no longer direct-only: landing and relay measure
    // it on the same weekly cadence. The host is still validated
    // against the server's own interconnect_targets catalog.
    const catalog = await env.DB.prepare("SELECT id, host FROM interconnect_targets").all();
    const hosts = new Map(catalog.results.map((row) => [row.id, row.host]));
    for (const sample of interconnect.report.samples) {
      const host = hosts.get(sample.region);
      if (!host) return json({ error: "invalid_interconnect" }, 400);
      statements.push(
        env.DB.prepare(
          `INSERT INTO interconnect_samples (
             machine_id, region, daypart, week_key, sampled_at, avg_ms, success_count, fail_count, host
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (machine_id, region, daypart, week_key) DO UPDATE SET
             sampled_at = excluded.sampled_at,
             avg_ms = excluded.avg_ms,
             success_count = excluded.success_count,
             fail_count = excluded.fail_count,
             host = excluded.host`,
        ).bind(
          machineId,
          sample.region,
          interconnect.report.daypart,
          interconnect.report.week_key,
          interconnect.report.at.toISOString(),
          sample.avg_ms,
          sample.success_count,
          sample.fail_count,
          host,
        ),
      );
      interconnectCount += 1;
    }
  }
  if (statements.length === 0) return json({ error: "invalid_results" }, 400);
  await env.DB.batch(statements);
  return json({
    ok: true,
    heartbeat,
    accepted,
    routes: routes.routes.length,
    backtrace: backtrace.rows ? backtrace.rows.length : 0,
    interconnect: interconnectCount,
    bucket_start: bucket,
    method: "tcp",
  });
}

async function machineIdFromToken(request, env) {
  const token = bearerToken(request);
  if (!token) return null;
  const machine = await env.DB.prepare(
    "SELECT machine_id FROM ingest_tokens WHERE token_hash = ?",
  )
    .bind(await sha256Hex(token))
    .first();
  return machine?.machine_id ?? null;
}

async function purgeOldMeasurements(env) {
  const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
  const interconnectCutoff = new Date(Date.now() - INTERCONNECT_RETENTION_MS).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM measurements WHERE bucket_start < ?").bind(cutoff),
    env.DB.prepare("DELETE FROM route_samples WHERE sampled_at < ?").bind(cutoff),
    env.DB.prepare("DELETE FROM interconnect_samples WHERE sampled_at < ?").bind(interconnectCutoff),
  ]);
}

function parseHeartbeatIp(value) {
  if (value == null || value === "") return { ip: null };
  if (typeof value !== "string" || !isIp(value.trim())) return { error: true };
  return { ip: value.trim() };
}

function parseRole(value) {
  if (value == null || value === "") return "direct";
  return ROLES.includes(value) ? value : null;
}

function parseBacktrace(value) {
  if (value == null) return { rows: null };
  if (!Array.isArray(value) || value.length < 1 || value.length > 12) return { error: "invalid_route" };
  const cities = ["北京", "上海", "广州", "成都"];
  const seen = new Set();
  const rows = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return { error: "invalid_route" };
    if (!cities.includes(item.city) || !ISPS.includes(item.isp)) return { error: "invalid_route" };
    const key = `${item.city}:${item.isp}`;
    if (seen.has(key)) return { error: "invalid_route" };
    seen.add(key);
    if (typeof item.ip !== "string" || !isIp(item.ip.trim())) return { error: "invalid_route" };
    if (typeof item.result !== "string") return { error: "invalid_route" };
    const result = item.result.trim();
    if (!result || [...result].length > 80) return { error: "invalid_route" };
    rows.push({ city: item.city, isp: item.isp, ip: item.ip.trim(), result });
  }
  return { rows };
}

function parseRoutes(value, targetsById) {
  if (!Array.isArray(value) || value.length < 1 || value.length > ISPS.length) return { error: "invalid_route" };
  const seen = new Set();
  const routes = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return { error: "invalid_route" };
    const target = targetsById.get(item.target_id);
    if (!target || seen.has(target.id)) return { error: "invalid_route" };
    if (!Array.isArray(item.hops) || item.hops.length > 40) return { error: "invalid_route" };
    const hops = [];
    for (const hop of item.hops) {
      if (!hop || typeof hop !== "object") return { error: "invalid_route" };
      if (!Number.isInteger(hop.hop) || hop.hop < 1 || hop.hop > 64) return { error: "invalid_route" };
      let ip = null;
      if (hop.ip != null && hop.ip !== "" && hop.ip !== "*") {
        if (typeof hop.ip !== "string" || !isIp(hop.ip.trim())) return { error: "invalid_route" };
        ip = hop.ip.trim();
      }
      let name = null;
      if (typeof hop.name === "string" && hop.name.trim()) name = hop.name.trim().slice(0, 120);
      let asn = null;
      if (hop.asn != null && String(hop.asn).trim()) asn = String(hop.asn).trim().slice(0, 24);
      let rtt = null;
      if (hop.rtt_ms != null) {
        if (typeof hop.rtt_ms !== "number" || !Number.isFinite(hop.rtt_ms) || hop.rtt_ms < 0 || hop.rtt_ms > 60000) {
          return { error: "invalid_route" };
        }
        rtt = hop.rtt_ms;
      }
      hops.push({ hop: hop.hop, ip, name, asn, rtt_ms: rtt });
    }
    let sampled = new Date();
    if (item.sampled_at != null) {
      if (typeof item.sampled_at !== "string") return { error: "invalid_route" };
      sampled = new Date(item.sampled_at);
      if (!Number.isFinite(sampled.getTime())) return { error: "invalid_route" };
    }
    seen.add(target.id);
    routes.push({
      target,
      hops,
      sampled_at: sampled.toISOString(),
      line: classifyLine(hops),
    });
  }
  return { routes };
}

function classifyLine(hops) {
  const found = new Set();
  for (const hop of hops) {
    const text = `${hop.name || ""} ${hop.asn || ""}`.toLowerCase();
    const asn = String(hop.asn || "").toUpperCase().replace(/^AS/, "");
    if (text.includes("cmin2")) found.add("CMIN2");
    if (text.includes("cn2") || asn === "4809") found.add("CN2");
    if (text.includes("9929") || asn === "9929") found.add("9929");
    if (text.includes("4837") || asn === "4837") found.add("4837");
    if (/\bcmi\b/.test(text) || asn === "58453") found.add("CMI");
    if (/\b163\b/.test(text)) found.add("163");
  }
  const order = ["CN2", "CMIN2", "9929", "CMI", "4837", "163"];
  const labels = order.filter((label) => found.has(label));
  return labels.length ? labels.join(",") : null;
}

function emptySeries() {
  return { telecom: [], unicom: [], mobile: [] };
}

function toPoint(row) {
  const total = row.total_count;
  const fail = row.fail_count;
  const success = total - fail;
  return {
    t: row.bucket_start,
    total,
    fail,
    min_ms: row.latency_min_ms,
    max_ms: row.latency_max_ms,
    avg_ms: success > 0 && row.latency_sum_ms != null ? row.latency_sum_ms / success : null,
    probed_ip: row.probed_ip,
  };
}

function mergePoint(target, extra) {
  const oldSuccess = target.total - target.fail;
  const extraSuccess = extra.total - extra.fail;
  const oldSum = target.avg_ms == null ? 0 : target.avg_ms * oldSuccess;
  const extraSum = extra.avg_ms == null ? 0 : extra.avg_ms * extraSuccess;
  target.total += extra.total;
  target.fail += extra.fail;
  target.min_ms = minDefined(target.min_ms, extra.min_ms);
  target.max_ms = maxDefined(target.max_ms, extra.max_ms);
  const success = oldSuccess + extraSuccess;
  target.avg_ms = success > 0 ? (oldSum + extraSum) / success : null;
  if (extra.probed_ip) target.probed_ip = extra.probed_ip;
}

function minDefined(a, b) {
  if (a == null) return b;
  if (b == null) return a;
  return Math.min(a, b);
}

function maxDefined(a, b) {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}

function isOffline(lastSeen, nowMs) {
  if (!lastSeen) return true;
  const seen = Date.parse(lastSeen);
  return !Number.isFinite(seen) || nowMs - seen > OFFLINE_AFTER_MS;
}

function latestSampledAt(rows) {
  let latest = null;
  for (const row of rows || []) {
    if (row.sampled_at && (!latest || row.sampled_at > latest)) latest = row.sampled_at;
  }
  return latest;
}

function parseTargets(value) {
  if (!Array.isArray(value) || value.length > ISPS.length) return { error: "invalid_targets" };
  const seen = new Set();
  const targets = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return { error: "invalid_targets" };
    if (!ISPS.includes(item.isp) || seen.has(item.isp)) return { error: "invalid_targets" };
    const label = cleanText(item.label, 40);
    const endpoint = parseTargetEndpoint(item);
    if (!label || endpoint.error) return { error: "invalid_targets" };
    seen.add(item.isp);
    targets.push({ isp: item.isp, label, host: endpoint.host, port: endpoint.port });
  }
  return { targets };
}

function parseTargetEndpoint(item) {
  if (!item || typeof item.host !== "string") return { error: "invalid_targets" };
  let host = item.host.trim();
  let port = item.port == null || item.port === "" ? null : item.port;
  const colon = host.lastIndexOf(":");
  if (colon > 0 && host.indexOf(":") === colon && /^\d{1,5}$/.test(host.slice(colon + 1))) {
    const embedded = Number(host.slice(colon + 1));
    host = host.slice(0, colon);
    if (port == null) port = embedded;
    else if (Number(port) !== embedded) return { error: "invalid_targets" };
  }
  if (port == null) port = 80;
  if (typeof port === "string" && /^\d+$/.test(port)) port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "invalid_targets" };
  const cleaned = cleanHost(host);
  if (!cleaned) return { error: "invalid_targets" };
  return { host: cleaned, port };
}

function parsePurity(value) {
  if (value == null) return { purity: null };
  if (typeof value !== "object" || Array.isArray(value)) return { error: "invalid_purity" };
  const scoreRaw = value.fraud_score ?? value.fraudScore;
  let fraud = null;
  if (scoreRaw != null) {
    if (typeof scoreRaw !== "number" || !Number.isFinite(scoreRaw) || scoreRaw < 0 || scoreRaw > 100) {
      return { error: "invalid_purity" };
    }
    fraud = scoreRaw;
  }
  const residential = boolish(value.is_residential ?? value.isResidential);
  const broadcast = boolish(value.is_broadcast ?? value.isBroadcast);
  if (residential.error || broadcast.error) return { error: "invalid_purity" };
  let ip = null;
  if (value.ip != null && value.ip !== "") {
    if (typeof value.ip !== "string" || !isIp(value.ip.trim())) return { error: "invalid_purity" };
    ip = value.ip.trim();
  }
  let asn = null;
  if (value.asn != null && value.asn !== "") {
    asn = String(value.asn).trim();
    if (!asn || asn.length > 40) return { error: "invalid_purity" };
  }
  const orgRaw = value.as_organization ?? value.asOrganization;
  let org = null;
  if (orgRaw != null && orgRaw !== "") {
    if (typeof orgRaw !== "string") return { error: "invalid_purity" };
    org = orgRaw.trim();
    if ([...org].length > 120) return { error: "invalid_purity" };
  }
  const snapshot = officialPuritySnapshot(value);
  if (
    fraud == null &&
    residential.value == null &&
    broadcast.value == null &&
    !ip &&
    !asn &&
    !org &&
    !snapshot
  ) {
    return { purity: null };
  }
  return {
    purity: {
      fraud,
      residential: residential.value,
      broadcast: broadcast.value,
      ip,
      asn,
      org,
      snapshot,
    },
  };
}

function officialPuritySnapshot(value) {
  const fields = [
    ["ip", "ip"],
    ["asn", "asn"],
    ["asOrganization", "as_organization"],
    ["country", "country"],
    ["countryCode", "country_code"],
    ["region", "region"],
    ["regionCode", "region_code"],
    ["city", "city"],
    ["timezone", "timezone"],
    ["longitude", "longitude"],
    ["latitude", "latitude"],
    ["postalCode", "postal_code"],
    ["fraudScore", "fraud_score"],
    ["isResidential", "is_residential"],
    ["isBroadcast", "is_broadcast"],
  ];
  const snapshot = {};
  for (const [camel, snake] of fields) {
    const raw = value[camel] ?? value[snake];
    if (raw == null || raw === "") continue;
    if (typeof raw === "string" && raw.length > 160) continue;
    if (typeof raw === "number" && !Number.isFinite(raw)) continue;
    if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") continue;
    snapshot[camel] = raw;
  }
  return Object.keys(snapshot).length ? snapshot : null;
}

function normalizeRouteStatus(value) {
  if (value == null || value === "") return null;
  if (value === "missing_tool" || value === "unsupported" || value === "permission" || value === "failed" || value === "empty" || value === "ok") return value;
  return { error: true };
}

function parseJsonObject(value) {
  if (!value || typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function boolish(value) {
  if (value == null) return { value: null };
  if (typeof value === "boolean") return { value };
  if (value === 0 || value === 1) return { value: Boolean(value) };
  return { error: "invalid_purity" };
}

function flagToInt(value) {
  if (value == null) return null;
  return value ? 1 : 0;
}

function parsePublicIpv4(value) {
  if (typeof value !== "string" || !isIpv4(value.trim())) return null;
  const ip = value.trim();
  return isPublicIpv4(ip) ? ip : null;
}

function isPublicIpv4(ip) {
  const [a, b] = ip.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  return true;
}

function parsePort(value, fallback) {
  if (value == null || value === "") return fallback;
  const port = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function parseResults(value, targetsById) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "invalid_results" };
  let at = new Date();
  if (value.reported_at != null) {
    if (typeof value.reported_at !== "string") return { error: "invalid_results" };
    at = new Date(value.reported_at);
  }
  if (!Number.isFinite(at.getTime())) return { error: "invalid_results" };
  const now = Date.now();
  if (at.getTime() > now + FUTURE_SKEW_MS || at.getTime() < now - RETENTION_MS) {
    return { error: "invalid_results" };
  }
  if (!Array.isArray(value.results) || value.results.length < 1 || value.results.length > ISPS.length) {
    return { error: "invalid_results" };
  }
  const seen = new Set();
  const results = [];
  for (const item of value.results) {
    if (!item || typeof item !== "object") return { error: "invalid_results" };
    const target = targetsById.get(item.target_id);
    if (!target) return { error: "target_not_found" };
    if (seen.has(target.id)) return { error: "invalid_results" };
    if (item.method != null && item.method !== "tcp") return { error: "invalid_results" };
    if (typeof item.ok !== "boolean") return { error: "invalid_results" };
    let latency = null;
    if (item.ok) {
      if (
        typeof item.latency_ms !== "number" ||
        !Number.isFinite(item.latency_ms) ||
        item.latency_ms < 0 ||
        item.latency_ms > 60000
      ) {
        return { error: "invalid_results" };
      }
      latency = item.latency_ms;
    } else if (item.latency_ms != null) {
      return { error: "invalid_results" };
    }
    let probed = null;
    if (item.probed_ip != null && item.probed_ip !== "") {
      if (typeof item.probed_ip !== "string" || !isIp(item.probed_ip.trim())) {
        return { error: "invalid_results" };
      }
      probed = item.probed_ip.trim();
    }
    seen.add(target.id);
    results.push({ target, ok: item.ok, latency, probed });
  }
  return { at, results };
}

function cleanText(value, max) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || [...text].length > max) return null;
  if (/[\u0000-\u001f\u007f]/.test(text)) return null;
  return text;
}

function cleanHost(value) {
  const text = cleanText(value, 253);
  if (!text || text.includes("://") || /[\s/@?#]/.test(text)) return null;
  if (!isHost(text)) return null;
  return text;
}

function isHost(value) {
  if (isIpv4(value) || isIp(value)) return true;
  if (value.length > 253 || value.endsWith(".")) return false;
  const labels = value.split(".");
  return labels.every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label) || /^[A-Za-z0-9]$/.test(label));
}

function isIp(value) {
  return isIpv4(value) || isIpv6(value);
}

function isIpv4(value) {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255 && String(Number(part)) === part);
}

function isIpv6(value) {
  if (!value.includes(":") || value.length > 45 || !/^[0-9a-fA-F:]+$/.test(value)) return false;
  return value.split("::").length <= 2;
}

function bucketStart(date) {
  const ms = date.getTime();
  return new Date(ms - (ms % BUCKET_MS)).toISOString();
}

function bearerToken(request) {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/.exec(header);
  if (!match) return null;
  const token = match[1];
  if (!/^j16_[A-Za-z0-9_-]{20,200}$/.test(token)) return null;
  return token;
}

function panelSecret(env) {
  const secret = env.PANEL_SECRET;
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) return null;
  return secret;
}

async function requirePanel(request, env) {
  const secret = panelSecret(env);
  if (!secret) return json({ error: "secret_not_configured" }, 503);
  const expected = await signSession(secret);
  const got = readCookie(request.headers.get("cookie"), COOKIE);
  if (!safeEqual(got, expected)) return json({ error: "unauthorized" }, 401);
  return null;
}

function readCookie(header, name) {
  if (!header) return "";
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function sessionCookie(value, request) {
  return `${COOKIE}=${value}; HttpOnly; Path=/; SameSite=Strict; Max-Age=43200${secureFlag(request)}`;
}

function clearCookie(request) {
  return `${COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secureFlag(request)}`;
}

function secureFlag(request) {
  return new URL(request.url).protocol === "https:" ? "; Secure" : "";
}

async function signSession(secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode("panel-v1"),
  );
  return base64url(new Uint8Array(signature));
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) {
    mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return mismatch === 0;
}

async function readJson(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > 65536) return { error: "body_too_large" };
  const text = await request.text();
  if (text.length > 65536) return { error: "body_too_large" };
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "invalid_json" };
    return { value };
  } catch {
    return { error: "invalid_json" };
  }
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}
