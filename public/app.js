const ISPS = [
  { key: "telecom", name: "电信", color: "#1d6fbf" },
  { key: "unicom", name: "联通", color: "#d4522a" },
  { key: "mobile", name: "移动", color: "#1f8a4c" },
];

const app = document.querySelector("#app");
let view = sessionStorage.getItem("j16-view") === "table" ? "table" : "chart";
let timer = 0;

document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.view) {
    view = button.dataset.view;
    sessionStorage.setItem("j16-view", view);
    refresh();
  } else if (button.id === "refresh") {
    refresh();
  } else if (button.id === "logout") {
    logout();
  }
});

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (form.id !== "login") return;
  event.preventDefault();
  login(new FormData(form).get("secret"));
});

refresh();

async function refresh() {
  const result = await api("/api/panel");
  if (result.response.status === 401 || result.response.status === 503) {
    stopPolling();
    renderLogin(result.data.error);
    return;
  }
  if (!result.response.ok) {
    renderMessage("暂时无法读取数据。");
    return;
  }
  renderPanel(result.data);
  if (!timer) timer = setInterval(refresh, 60000);
}

async function login(secret) {
  const result = await api("/api/session", {
    method: "POST",
    body: JSON.stringify({ secret }),
  });
  if (!result.response.ok) {
    renderLogin(result.data.error || "unauthorized");
    return;
  }
  refresh();
}

async function logout() {
  stopPolling();
  await api("/api/logout", { method: "POST", body: "{}" });
  renderLogin("");
}

function stopPolling() {
  if (timer) clearInterval(timer);
  timer = 0;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

function renderLogin(error) {
  const message =
    error === "secret_not_configured"
      ? "Worker 还没有设置 PANEL_SECRET。"
      : error
        ? "口令不正确。"
        : "";
  app.innerHTML = `
    <form class="login" id="login">
      <h1>三网延迟</h1>
      <p class="sub">这是单人面板。口令只用于查看和管理，不能当作探针上报令牌。</p>
      <label for="secret">面板口令</label>
      <input id="secret" name="secret" type="password" autocomplete="current-password" required />
      <p class="error">${esc(message)}</p>
      <div class="actions"><button class="primary" type="submit">进入</button></div>
    </form>`;
}

function renderMessage(text) {
  app.innerHTML = `<div class="wrap"><p>${esc(text)}</p></div>`;
}

function renderPanel(data) {
  const yMax = sharedMax(data.machines);
  const range = `${localTime(data.from)} – ${localTime(data.now)}`;
  const targetLine = data.targets.length
    ? data.targets.map((target) => `${ispName(target.isp)} ${target.host}`).join(" · ")
    : "还没有共用探测目标";
  app.innerHTML = `
    <div class="wrap">
      <header class="top">
        <div>
          <h1>三网延迟</h1>
          <p class="sub">固定近 3 天 · ${esc(range)}</p>
        </div>
        <div class="toolbar">
          <button type="button" data-view="chart" aria-pressed="${view === "chart"}">曲线</button>
          <button type="button" data-view="table" aria-pressed="${view === "table"}">总览表</button>
          <button type="button" id="refresh">刷新</button>
          <button type="button" id="logout">退出</button>
        </div>
      </header>
      <p class="hint">时间按本机时区显示。没有采样的时段留空，不会画成 0 ms。探针超过 ${Math.round(data.offline_after_seconds / 60)} 分钟未上报记为离线。失败率由失败次数除以总次数，不对百分比取平均。</p>
      <div class="legend" style="margin: 0.75rem 0">
        ${ISPS.map((isp) => `<span style="--swatch:${isp.color}">${isp.name}</span>`).join("")}
        <span class="meta">${esc(targetLine)}</span>
      </div>
      ${body(data, yMax)}
    </div>`;
}

function body(data, yMax) {
  if (data.machines.length === 0) {
    return `<section class="empty"><h2>还没有机器</h2><p>登记机器并写入共用探测目标后，探针上报才会出现曲线。登记接口需要面板登录，说明见仓库 README。当前不会画 0 ms 占位。</p></section>`;
  }
  if (view === "table") return overviewTable(data);
  return `<div class="stack">${data.machines.map((machine) => machineCard(machine, data, yMax)).join("")}</div>`;
}

function machineCard(machine, data, yMax) {
  const notes = machineNotes(machine);
  const hasCurve = ISPS.some((isp) => (machine.series[isp.key] || []).some((point) => point.avg_ms != null));
  return `
    <article class="card">
      <div class="card-head">
        <h2>${esc(machine.name)}</h2>
        <p class="meta">失败率 ${esc(failRate(machine))} · 最后更新 ${esc(localTime(machine.last_seen_at))}</p>
      </div>
      <div class="notes">${notes.map((note) => `<span class="note ${note.kind}">${esc(note.text)}</span>`).join("")}</div>
      <p class="meta">${ISPS.map((isp) => `${isp.name} ${esc(latestText(machine.series[isp.key] || []))}`).join(" · ")}</p>
      ${hasCurve ? chartSvg(machine, data, yMax) : `<p class="hint">这台机器近 3 天没有可画的延迟。缺失时段不是 0 ms。</p>`}
    </article>`;
}

function overviewTable(data) {
  const rows = data.machines
    .map((machine) => {
      const cells = ISPS.map((isp) => `<td>${esc(latestText(machine.series[isp.key] || []))}</td>`).join("");
      return `<tr><td>${esc(machine.name)}</td><td>${esc(statusText(machine))}</td>${cells}<td>${esc(failRate(machine))}</td><td>${esc(localTime(machine.last_seen_at))}</td></tr>`;
    })
    .join("");
  return `
    <div class="card" style="overflow:auto">
      <table>
        <thead><tr><th>机器</th><th>状态</th><th>电信</th><th>联通</th><th>移动</th><th>失败率</th><th>最后更新</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function machineNotes(machine) {
  const notes = [];
  if (machine.offline) notes.push({ kind: "silent", text: "探针长时间未上报" });
  const points = allPoints(machine);
  if (points.length === 0) notes.push({ kind: "gap", text: "历史数据缺失" });
  if (points.some((point) => point.fail > 0)) {
    notes.push({ kind: "fail", text: "探针已上报，但目标 ping 失败" });
  }
  if (!machine.offline && points.length > 0 && points.every((point) => point.fail === 0)) {
    notes.push({ kind: "ok", text: "上报正常" });
  }
  return notes;
}

function statusText(machine) {
  return machineNotes(machine)
    .map((note) => note.text)
    .join(" / ");
}

function failRate(machine) {
  let fail = 0;
  let total = 0;
  for (const point of allPoints(machine)) {
    fail += point.fail;
    total += point.total;
  }
  if (!total) return "—";
  return `${((fail / total) * 100).toFixed(1)}%`;
}

function latestText(points) {
  if (!points.length) return "无采样";
  const last = points[points.length - 1];
  if (last.total > 0 && last.fail === last.total) return "失败";
  if (last.avg_ms == null) return "无采样";
  const avg = Math.round(last.avg_ms);
  const max = last.max_ms == null ? avg : Math.round(last.max_ms);
  const ip = last.probed_ip ? ` ${last.probed_ip}` : "";
  if (max !== avg) return `${avg} ms，峰值 ${max} ms${ip}`;
  return `${avg} ms${ip}`;
}

function allPoints(machine) {
  return ISPS.flatMap((isp) => machine.series[isp.key] || []);
}

function sharedMax(machines) {
  let max = 0;
  for (const machine of machines) {
    for (const point of allPoints(machine)) {
      if (typeof point.max_ms === "number") max = Math.max(max, point.max_ms);
      else if (typeof point.avg_ms === "number") max = Math.max(max, point.avg_ms);
    }
  }
  return max > 0 ? max * 1.08 : 1;
}

function chartSvg(machine, data, yMax) {
  const width = 720;
  const height = 240;
  const pad = { l: 46, r: 12, t: 16, b: 46 };
  const from = Date.parse(data.from);
  const to = Date.parse(data.now);
  const bucketMs = data.bucket_seconds * 1000;
  const xOf = (iso) => pad.l + ((Date.parse(iso) - from) / (to - from)) * (width - pad.l - pad.r);
  const yOf = (ms) => pad.t + (1 - ms / yMax) * (height - pad.t - pad.b);
  const parts = [];
  parts.push(`<line x1="${pad.l}" y1="${yOf(0)}" x2="${width - pad.r}" y2="${yOf(0)}" stroke="#d7dee6"/>`);
  parts.push(`<text x="4" y="${yOf(yMax) + 4}">${Math.round(yMax)}</text>`);
  parts.push(`<text x="4" y="${yOf(0)}">0</text>`);
  for (const fraction of [0, 0.5, 1]) {
    const ms = from + (to - from) * fraction;
    const x = pad.l + fraction * (width - pad.l - pad.r);
    parts.push(`<text x="${x}" y="${height - 6}" text-anchor="${fraction === 1 ? "end" : fraction === 0 ? "start" : "middle"}">${esc(shortTime(ms))}</text>`);
  }
  for (const isp of ISPS) {
    const points = machine.series[isp.key] || [];
    const successes = points.filter((point) => point.avg_ms != null);
    for (const group of segments(successes, bucketMs)) {
      if (group.length < 2) continue;
      const avg = group.map((point) => `${xOf(point.t).toFixed(1)},${yOf(point.avg_ms).toFixed(1)}`).join(" ");
      parts.push(`<polyline fill="none" stroke="${isp.color}" stroke-width="1.6" points="${avg}"/>`);
    }
    for (const point of successes) {
      const x = xOf(point.t).toFixed(1);
      const title = `${isp.name} ${localTime(point.t)} 平均 ${Math.round(point.avg_ms)} ms，峰值 ${Math.round(point.max_ms ?? point.avg_ms)} ms，失败 ${point.fail}/${point.total}`;
      parts.push(`<line stroke="${isp.color}" stroke-width="1.4" x1="${x}" y1="${yOf(point.min_ms ?? point.avg_ms).toFixed(1)}" x2="${x}" y2="${yOf(point.max_ms ?? point.avg_ms).toFixed(1)}"><title>${esc(title)}</title></line>`);
      parts.push(`<circle fill="${isp.color}" cx="${x}" cy="${yOf(point.avg_ms).toFixed(1)}" r="2.4"><title>${esc(title)}</title></circle>`);
    }
    for (const point of points) {
      if (!(point.total > 0 && point.fail === point.total)) continue;
      const x = xOf(point.t);
      const title = `${isp.name} ${localTime(point.t)} 目标失败 ${point.fail}/${point.total}`;
      const failY = height - 28;
      parts.push(`<path class="fail-mark" stroke="${isp.color}" d="M${x.toFixed(1)} ${failY} l3.5 6 h-7 z"><title>${esc(title)}</title></path>`);
    }
  }
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(machine.name)} 近 3 天延迟">${parts.join("")}</svg>`;
}

function segments(points, bucketMs) {
  const sorted = points.slice().sort((a, b) => (a.t < b.t ? -1 : 1));
  const groups = [];
  let current = [];
  for (const point of sorted) {
    if (current.length > 0) {
      const previous = Date.parse(current[current.length - 1].t);
      if (Date.parse(point.t) - previous > bucketMs * 1.5) {
        groups.push(current);
        current = [];
      }
    }
    current.push(point);
  }
  if (current.length) groups.push(current);
  return groups;
}

function ispName(key) {
  return ISPS.find((isp) => isp.key === key)?.name ?? key;
}

function localTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, { hour12: false });
}

function shortTime(ms) {
  const date = new Date(ms);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hour}:${minute}`;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
}
