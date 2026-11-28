const ISPS = [
  { key: "telecom", name: "电信", suffix: "ct", color: "#1d6fbf" },
  { key: "unicom", name: "联通", suffix: "cu", color: "#d4522a" },
  { key: "mobile", name: "移动", suffix: "cm", color: "#1f8a4c" },
];

const REGION_GROUPS = [
  { name: "华南", items: [["广东", "gd"], ["广西", "gx"], ["海南", "hi"]] },
  { name: "华东", items: [["上海", "sh"], ["江苏", "js"], ["浙江", "zj"], ["安徽", "ah"], ["福建", "fj"], ["江西", "jx"], ["山东", "sd"]] },
  { name: "华北", items: [["北京", "bj"], ["天津", "tj"], ["河北", "he"], ["山西", "sx"], ["内蒙古", "nm"]] },
  { name: "华中", items: [["河南", "ha"], ["湖北", "hb"], ["湖南", "hn"]] },
  { name: "西南", items: [["重庆", "cq"], ["四川", "sc"], ["贵州", "gz"], ["云南", "yn"], ["西藏", "xz"]] },
  { name: "西北", items: [["陕西", "sn"], ["甘肃", "gs"], ["青海", "qh"], ["宁夏", "nx"], ["新疆", "xj"]] },
  { name: "东北", items: [["辽宁", "ln"], ["吉林", "jl"], ["黑龙江", "hl"]] },
  { name: "直辖市", items: [["北京", "bj"], ["天津", "tj"], ["上海", "sh"], ["重庆", "cq"]] },
];

const app = document.querySelector("#app");
let view = sessionStorage.getItem("j16-view") === "table" ? "table" : "chart";
let timer = 0;
let freshToken = null;
let formError = "";
let draft = null;
let skipCapture = false;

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
  } else if (button.dataset.preset) {
    applyPreset(button);
  } else if (button.dataset.delete) {
    removeMachine(button.dataset.delete, button.dataset.name || "");
  } else if (button.id === "copy-token") {
    copyToken(button);
  } else if (button.id === "dismiss-token") {
    freshToken = null;
    refresh();
  }
});

document.addEventListener("input", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.form || input.form.id !== "targets") return;
  if (input.name.endsWith("_host")) input.form.dataset.province = "";
});

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (form.id === "login") {
    event.preventDefault();
    login(new FormData(form).get("secret"));
  } else if (form.id === "add-machine") {
    event.preventDefault();
    addMachine(form);
  } else if (form.id === "targets") {
    event.preventDefault();
    saveTargets(form);
  }
});

refresh();

async function refresh() {
  if (!skipCapture) captureDraft();
  skipCapture = false;
  const result = await api("/api/panel");
  if (result.response.status === 401 || result.response.status === 503) {
    stopPolling();
    freshToken = null;
    renderLogin(result.data.error);
    return;
  }
  if (!result.response.ok) {
    renderMessage("暂时无法读取数据。");
    return;
  }
  renderPanel(result.data);
  if (!timer) timer = setInterval(() => {
    if (adminBusy()) return;
    refresh();
  }, 60000);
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
  freshToken = null;
  draft = null;
  await api("/api/logout", { method: "POST", body: "{}" });
  renderLogin("");
}

async function addMachine(form) {
  formError = "";
  const result = await api("/api/admin/machines", {
    method: "POST",
    body: JSON.stringify({
      name: form.name.value,
      public_ipv4: form.public_ipv4.value,
      check_port: form.check_port.value,
    }),
  });
  if (!result.response.ok) {
    formError = errorText(result.data.error);
    captureDraft();
    refresh();
    return;
  }
  freshToken = result.data.token;
  if (draft) draft.machine = { name: "", public_ipv4: "", check_port: "443" };
  formError = "";
  skipCapture = true;
  refresh();
}

async function saveTargets(form) {
  formError = "";
  const province = form.dataset.province || "";
  const targets = [];
  for (const isp of ISPS) {
    const parsed = splitHost(form.elements[`${isp.key}_host`].value, form.elements[`${isp.key}_port`].value);
    if (!parsed) {
      formError = "请填写电信、联通、移动三个目标。主机可以写成 host:port。";
      return;
    }
    targets.push({
      isp: isp.key,
      label: province ? `${province}${isp.name}` : isp.name,
      host: parsed.host,
      port: parsed.port,
    });
  }
  const result = await api("/api/admin/targets", {
    method: "PUT",
    body: JSON.stringify({ targets }),
  });
  if (!result.response.ok) {
    formError = errorText(result.data.error);
    return;
  }
  formError = "";
  draft = null;
  skipCapture = true;
  refresh();
}

async function removeMachine(id, name) {
  if (!window.confirm(`删除机器「${name}」？测量记录和上报令牌会一起删除。`)) return;
  const result = await api(`/api/admin/machines/${id}`, { method: "DELETE", body: "{}" });
  if (!result.response.ok) {
    formError = errorText(result.data.error);
  }
  skipCapture = true;
  refresh();
}

async function copyToken(button) {
  if (!freshToken) return;
  try {
    await navigator.clipboard.writeText(freshToken);
    button.textContent = "已复制";
  } catch {
    button.textContent = "复制失败，请手动选择";
  }
}

function applyPreset(button) {
  const form = document.querySelector("#targets");
  if (!form) return;
  const code = button.dataset.preset;
  const province = button.dataset.province;
  form.dataset.province = province;
  for (const isp of ISPS) {
    form.elements[`${isp.key}_host`].value = `${code}-${isp.suffix}-v4.ip.zstaticcdn.com`;
    form.elements[`${isp.key}_port`].value = "80";
  }
  const note = document.querySelector("#preset-note");
  if (note) note.textContent = `已填入${province}的三个 TCP 目标，端口 80。确认后点保存。`;
}

function stopPolling() {
  if (timer) clearInterval(timer);
  timer = 0;
}

function adminBusy() {
  const el = document.activeElement;
  return Boolean(el && el.closest && el.closest("#add-machine, #targets, .token-once"));
}

function captureDraft() {
  const machine = document.querySelector("#add-machine");
  const targets = document.querySelector("#targets");
  if (!machine && !targets) return;
  draft = {
    machine: machine
      ? {
          name: machine.name.value,
          public_ipv4: machine.public_ipv4.value,
          check_port: machine.check_port.value,
        }
      : null,
    targets: targets
      ? Object.fromEntries(ISPS.map((isp) => [isp.key, {
          host: targets.elements[`${isp.key}_host`].value,
          port: targets.elements[`${isp.key}_port`].value,
        }]))
      : null,
    province: targets?.dataset.province || "",
  };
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
    ? data.targets.map((target) => `${ispName(target.isp)} ${target.host}:${target.port ?? 80}`).join(" · ")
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
      <p class="hint">延迟是到目标主机端口的 TCP 连接耗时，不是 ICMP。时间按本机时区显示。没有采样的时段留空，不会画成 0 ms。探针超过 ${Math.round(data.offline_after_seconds / 60)} 分钟未上报记为离线。失败率由失败次数除以总次数。</p>
      ${adminHtml(data)}
      <div class="legend" style="margin: 0.75rem 0">
        ${ISPS.map((isp) => `<span style="--swatch:${isp.color}">${isp.name}</span>`).join("")}
        <span class="meta">${esc(targetLine)}</span>
      </div>
      ${body(data, yMax)}
    </div>`;
}

function adminHtml(data) {
  const machine = draft?.machine;
  const values = targetValues(data);
  return `
    <section class="card admin">
      <h2>机器和探测目标</h2>
      ${freshToken ? tokenHtml() : ""}
      <p class="error">${esc(formError)}</p>
      <form id="add-machine">
        <div class="grid-3">
          <div>
            <label for="machine-name">机器名称</label>
            <input id="machine-name" name="name" maxlength="40" required value="${esc(machine?.name || "")}" />
          </div>
          <div>
            <label for="machine-ip">公网 IPv4</label>
            <input id="machine-ip" name="public_ipv4" inputmode="decimal" required value="${esc(machine?.public_ipv4 || "")}" />
          </div>
          <div>
            <label for="machine-port">本机检测端口</label>
            <input id="machine-port" name="check_port" inputmode="numeric" value="${esc(machine?.check_port || "443")}" />
          </div>
        </div>
        <div class="actions"><button class="primary" type="submit">添加机器</button></div>
      </form>
      <form id="targets" data-province="${esc(draft?.province || "")}">
        <h3>共用 TCP 目标</h3>
        <p class="hint">三个运营商各一个。点省份会一次填入该省的电信、联通、移动主机，端口 80。也可以自己改主机和端口再保存。</p>
        <div class="grid-3">
          ${ISPS.map((isp) => `
            <div>
              <label for="${isp.key}-host">${isp.name}</label>
              <input id="${isp.key}-host" name="${isp.key}_host" value="${esc(values[isp.key].host)}" placeholder="${isp.suffix}-v4.ip.zstaticcdn.com" />
              <label for="${isp.key}-port">端口</label>
              <input id="${isp.key}-port" name="${isp.key}_port" inputmode="numeric" value="${esc(values[isp.key].port)}" />
            </div>`).join("")}
        </div>
        <div class="regions">
          ${REGION_GROUPS.map((group) => `
            <div class="region-row">
              <span class="region-name">${group.name}</span>
              ${group.items.map(([name, code]) => `<button type="button" class="tiny" data-preset="${code}" data-province="${name}">${name}</button>`).join("")}
            </div>`).join("")}
        </div>
        <p id="preset-note" class="hint"></p>
        <div class="actions"><button class="primary" type="submit">保存目标</button></div>
      </form>
    </section>`;
}

function tokenHtml() {
  return `
    <div class="token-once" role="status">
      <p>上报令牌只显示这一次。请立刻复制，面板不会再保存或显示明文。</p>
      <code class="token" id="fresh-token">${esc(freshToken)}</code>
      <div class="actions">
        <button type="button" id="copy-token">复制令牌</button>
        <button type="button" id="dismiss-token">我已保存</button>
      </div>
    </div>`;
}

function targetValues(data) {
  if (draft?.targets) return draft.targets;
  const values = {};
  for (const isp of ISPS) {
    const row = data.targets.find((target) => target.isp === isp.key);
    values[isp.key] = { host: row?.host || "", port: String(row?.port || 80) };
  }
  return values;
}

function body(data, yMax) {
  if (data.machines.length === 0) {
    return `<section class="empty"><h2>还没有机器</h2><p>在上面添加工名和公网 IPv4。没有采样时曲线留空，不会画成 0 ms。</p></section>`;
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
      <p class="meta">${machineMeta(machine)}</p>
      <p>${purityHtml(machine)}</p>
      <p class="row-actions">${itdogHtml(machine)} <button type="button" data-delete="${esc(machine.id)}" data-name="${esc(machine.name)}">删除</button></p>
      <p class="meta">${ISPS.map((isp) => `${isp.name} ${esc(latestText(machine.series[isp.key] || []))}`).join(" · ")}</p>
      ${hasCurve ? chartSvg(machine, data, yMax) : `<p class="hint">这台机器近 3 天没有可画的延迟。缺失时段不是 0 ms。</p>`}
    </article>`;
}

function overviewTable(data) {
  const rows = data.machines
    .map((machine) => {
      const cells = ISPS.map((isp) => `<td>${esc(latestText(machine.series[isp.key] || []))}</td>`).join("");
      return `<tr><td>${esc(machine.name)}</td><td>${esc(machine.public_ipv4 || "—")}<div>${itdogHtml(machine)}</div></td><td>${esc(purityText(machine))}</td><td>${esc(statusText(machine))}</td>${cells}<td>${esc(failRate(machine))}</td><td>${esc(localTime(machine.last_seen_at))}</td></tr>`;
    })
    .join("");
  return `
    <div class="card" style="overflow:auto">
      <table>
        <thead><tr><th>机器</th><th>公网 IP</th><th>纯净度</th><th>状态</th><th>电信</th><th>联通</th><th>移动</th><th>失败率</th><th>最后更新</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function machineMeta(machine) {
  const ip = machine.public_ipv4 ? `${machine.public_ipv4}:${machine.check_port ?? 443}` : "未记录公网 IPv4";
  return `公网 ${esc(ip)}`;
}

function itdogHtml(machine) {
  if (!machine.public_ipv4) return `<span class="meta">无 ITDOG 链接</span>`;
  const port = machine.check_port ?? 443;
  const href = `https://www.itdog.cn/tcping/${encodeURIComponent(machine.public_ipv4)}:${port}`;
  return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">ITDOG TCP Ping</a>`;
}

function purityHtml(machine) {
  return `<span class="meta">纯净度：${esc(purityText(machine))}</span>`;
}

function purityText(machine) {
  const purity = machine.purity || {};
  if (!purity.reported_at && purity.fraud_score == null) return "安装探针并上报后显示";
  const parts = [];
  if (purity.fraud_score == null) parts.push("已上报，暂无评分");
  else parts.push(`分数 ${formatScore(purity.fraud_score)}（${purityBand(purity.fraud_score)}，越低越干净）`);
  const residential = flag(purity.is_residential);
  const broadcast = flag(purity.is_broadcast);
  if (residential === true) parts.push("住宅");
  else if (residential === false) parts.push("非住宅");
  if (broadcast === true) parts.push("广播");
  else if (broadcast === false) parts.push("非广播");
  if (purity.asn) parts.push(`ASN ${purity.asn}`);
  if (purity.as_organization) parts.push(purity.as_organization);
  return parts.join(" · ");
}

function purityBand(score) {
  if (score <= 25) return "较干净";
  if (score <= 50) return "一般";
  if (score <= 75) return "偏高";
  return "高风险";
}

function formatScore(score) {
  return Number.isInteger(score) ? String(score) : String(Math.round(score * 10) / 10);
}

function flag(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return null;
}

function machineNotes(machine) {
  const notes = [];
  if (machine.offline) notes.push({ kind: "silent", text: "探针长时间未上报" });
  const points = allPoints(machine);
  if (points.length === 0) notes.push({ kind: "gap", text: "历史数据缺失" });
  if (points.some((point) => point.fail > 0)) {
    notes.push({ kind: "fail", text: "探针已上报，但目标 TCP 连接失败" });
  }
  if (!machine.offline && points.length > 0 && points.every((point) => point.fail === 0)) {
    notes.push({ kind: "ok", text: "上报正常" });
  }
  return notes;
}

function statusText(machine) {
  return machineNotes(machine).map((note) => note.text).join(" / ");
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
      const title = `${isp.name} ${localTime(point.t)} TCP 连接失败 ${point.fail}/${point.total}`;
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

function splitHost(hostValue, portValue) {
  let host = String(hostValue || "").trim();
  let portText = String(portValue || "").trim();
  if (!host) return null;
  const colon = host.lastIndexOf(":");
  if (colon > 0 && host.indexOf(":") === colon && /^\d{1,5}$/.test(host.slice(colon + 1))) {
    if (!portText) portText = host.slice(colon + 1);
    host = host.slice(0, colon);
  }
  if (!portText) portText = "80";
  if (!/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (!host || port < 1 || port > 65535) return null;
  return { host, port };
}

function ispName(key) {
  return ISPS.find((isp) => isp.key === key)?.name ?? key;
}

function errorText(code) {
  const messages = {
    invalid_name: "名称无效。",
    invalid_ipv4: "请填写可公网访问的 IPv4。",
    invalid_port: "端口需要在 1 到 65535 之间。",
    invalid_targets: "目标主机或端口无效。",
    unauthorized: "登录已失效，请重新进入。",
    not_found: "没有找到这台机器。",
    database_error: "数据库还没完成迁移，或写入失败。",
  };
  return messages[code] || "操作没有成功。";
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
