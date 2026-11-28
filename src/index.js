const ISPS = ["telecom", "unicom", "mobile"];
const BUCKET_MS = 5 * 60 * 1000;
const RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const OFFLINE_AFTER_MS = 15 * 60 * 1000;
const FUTURE_SKEW_MS = 2 * 60 * 1000;
const COOKIE = "j16_panel";
const MIN_SECRET_LENGTH = 16;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(_event, env) {
    await purgeOldMeasurements(env);
  },
};

async function handleApi(request, env, url) {
  try {
    const route = `${request.method} ${url.pathname}`;
    if (route === "POST /api/session") return login(request, env);
    if (route === "POST /api/logout") return logout(request);
    if (route === "GET /api/panel") return panel(request, env);
    if (route === "POST /api/admin/machines") return createMachine(request, env);
    if (route === "PUT /api/admin/targets") return replaceTargets(request, env);
    if (route === "POST /api/ingest") return ingest(request, env);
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

async function panel(request, env) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const now = new Date();
  const from = new Date(now.getTime() - RETENTION_MS);
  const [machineRows, targetRows, measurementRows] = await Promise.all([
    env.DB.prepare(
      "SELECT id, name, created_at, last_seen_at FROM machines ORDER BY name, id",
    ).all(),
    env.DB.prepare("SELECT id, isp, label, host, created_at FROM targets").all(),
    env.DB.prepare(
      `SELECT machine_id, isp, bucket_start, total_count, fail_count,
              latency_min_ms, latency_max_ms, latency_sum_ms, probed_ip
       FROM measurements
       WHERE bucket_start >= ?
       ORDER BY machine_id, isp, bucket_start`,
    )
      .bind(from.toISOString())
      .all(),
  ]);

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

  const machines = machineRows.results.map((machine) => ({
    id: machine.id,
    name: machine.name,
    created_at: machine.created_at,
    last_seen_at: machine.last_seen_at,
    offline: isOffline(machine.last_seen_at, now.getTime()),
    series: seriesByMachine.get(machine.id) ?? emptySeries(),
  }));

  const order = new Map(ISPS.map((isp, index) => [isp, index]));
  const targets = targetRows.results
    .slice()
    .sort((a, b) => order.get(a.isp) - order.get(b.isp));

  return json({
    now: now.toISOString(),
    from: from.toISOString(),
    bucket_seconds: BUCKET_MS / 1000,
    offline_after_seconds: OFFLINE_AFTER_MS / 1000,
    targets,
    machines,
  });
}

async function createMachine(request, env) {
  const auth = await requirePanel(request, env);
  if (auth) return auth;
  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  const name = cleanText(body.value?.name, 40);
  if (!name) return json({ error: "invalid_name" }, 400);
  const id = crypto.randomUUID();
  const token = `j16_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const createdAt = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO machines (id, name, created_at, last_seen_at) VALUES (?, ?, ?, NULL)",
    ).bind(id, name, createdAt),
    env.DB.prepare(
      "INSERT INTO ingest_tokens (machine_id, token_hash, created_at) VALUES (?, ?, ?)",
    ).bind(id, await sha256Hex(token), createdAt),
  ]);
  return json({ id, name, created_at: createdAt, token }, 201);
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
        env.DB.prepare("UPDATE targets SET label = ?, host = ? WHERE id = ?").bind(
          target.label,
          target.host,
          currentId,
        ),
      );
      saved.push({ id: currentId, ...target });
    } else {
      const id = crypto.randomUUID();
      statements.push(
        env.DB.prepare(
          "INSERT INTO targets (id, isp, label, host, created_at) VALUES (?, ?, ?, ?, ?)",
        ).bind(id, target.isp, target.label, target.host, now),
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

async function ingest(request, env) {
  const token = bearerToken(request);
  if (!token) return json({ error: "unauthorized" }, 401);
  const machine = await env.DB.prepare(
    "SELECT machine_id FROM ingest_tokens WHERE token_hash = ?",
  )
    .bind(await sha256Hex(token))
    .first();
  if (!machine) return json({ error: "unauthorized" }, 401);

  const body = await readJson(request);
  if (body.error) return json({ error: body.error }, 400);
  const targetRows = await env.DB.prepare("SELECT id, isp FROM targets").all();
  const targetsById = new Map(targetRows.results.map((row) => [row.id, row]));
  const parsed = parseResults(body.value, targetsById);
  if (parsed.error) return json({ error: parsed.error }, 400);

  const bucket = bucketStart(parsed.at);
  const statements = parsed.results.map((result) =>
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
      machine.machine_id,
      result.target.id,
      result.target.isp,
      bucket,
      result.ok ? 0 : 1,
      result.latency,
      result.latency,
      result.latency,
      result.probed,
    ),
  );
  statements.push(
    env.DB.prepare("UPDATE machines SET last_seen_at = ? WHERE id = ?").bind(
      new Date().toISOString(),
      machine.machine_id,
    ),
  );
  await env.DB.batch(statements);
  return json({ ok: true, accepted: parsed.results.length, bucket_start: bucket });
}

async function purgeOldMeasurements(env) {
  const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
  await env.DB.prepare("DELETE FROM measurements WHERE bucket_start < ?").bind(cutoff).run();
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

function parseTargets(value) {
  if (!Array.isArray(value) || value.length > ISPS.length) return { error: "invalid_targets" };
  const seen = new Set();
  const targets = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return { error: "invalid_targets" };
    if (!ISPS.includes(item.isp) || seen.has(item.isp)) return { error: "invalid_targets" };
    const label = cleanText(item.label, 40);
    const host = cleanHost(item.host);
    if (!label || !host) return { error: "invalid_targets" };
    seen.add(item.isp);
    targets.push({ isp: item.isp, label, host });
  }
  return { targets };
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
