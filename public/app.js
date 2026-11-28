const ISPS = [
  { key: "telecom", name: "电信", suffix: "ct", color: "#1d6fbf" },
  { key: "unicom", name: "联通", suffix: "cu", color: "#d4522a" },
  { key: "mobile", name: "移动", suffix: "cm", color: "#1f8a4c" },
];

const INGRESS = [
  { code: "gd", name: "华南 · 广东入口", short: "华南" },
  { code: "sh", name: "华东 · 上海入口", short: "华东" },
  { code: "bj", name: "华北 · 北京入口", short: "华北" },
];
const ROLES = [
  { value: "direct", name: "直连" },
  { value: "relay", name: "中转" },
  { value: "landing", name: "落地" },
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
  } else if (button.dataset.delete) {
    removeMachine(button.dataset.delete, button.dataset.name || "");
  } else if (button.id === "copy-install") {
    copyInstall(button);
  }
});

document.addEventListener("change", (event) => {
  if (event.target.id !== "ingress") return;
  applyIngress(event.target.value);
});

document.addEventListener("input", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.form || input.form.id !== "targets") return;
  if (!input.name.endsWith("_host") && !input.name.endsWith("_port")) return;
  const select = document.querySelector("#ingress");
  if (select) select.value = "custom";
  input.form.dataset.ingress = "";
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
      role: form.role.value,
    }),
  });
  if (!result.response.ok) {
    formError = errorText(result.data.error);
    captureDraft();
    refresh();
    return;
  }
  freshToken = result.data.token;
  if (draft) draft.machine = { name: "", public_ipv4: "", check_port: "443", role: "direct" };
  formError = "";
  skipCapture = true;
  refresh();
}

async function saveTargets(form) {
  formError = "";
  const ingress = INGRESS.find((item) => item.code === form.dataset.ingress);
  const targets = [];
  for (const isp of ISPS) {
    const parsed = splitHost(form.elements[`${isp.key}_host`].value, form.elements[`${isp.key}_port`].value);
    if (!parsed) {
      formError = "请填写电信、联通、移动三个目标。主机可以写成 host:port。";
      return;
    }
    targets.push({
      isp: isp.key,
      label: ingress ? `${ingress.short}${isp.name}` : isp.name,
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

async function copyInstall(button) {
  if (!freshToken) return;
  const command = installCommand(freshToken);
  try {
    await navigator.clipboard.writeText(command);
    button.textContent = "已复制";
  } catch {
    button.textContent = "请手动选择命令";
  }
}

function installCommand(token) {
  return `curl -fsSL https://raw.githubusercontent.com/no00see123/j16tanzhen/main/probe/install.sh | bash -s -- --panel ${location.origin} --token '${token}'`;
}

function applyIngress(code) {
  const form = document.querySelector("#targets");
  const ingress = INGRESS.find((item) => item.code === code);
  if (!form || !ingress) {
    if (form) form.dataset.ingress = "";
    return;
  }
  form.dataset.ingress = code;
  for (const isp of ISPS) {
    form.elements[`${isp.key}_host`].value = `${code}-${isp.suffix}-v4.ip.zstaticcdn.com`;
    form.elements[`${isp.key}_port`].value = "80";
  }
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
          role: machine.role.value,
        }
      : null,
    targets: targets
      ? Object.fromEntries(ISPS.map((isp) => [isp.key, {
          host: targets.elements[`${isp.key}_host`].value,
          port: targets.elements[`${isp.key}_port`].value,
        }]))
      : null,
    ingress: targets?.dataset.ingress || "",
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
      ${body(data)}
    </div>`;
  if (view !== "table") {
    for (const machine of data.machines) {
      const host = document.querySelector(`[data-chart="${CSS.escape(machine.id)}"]`);
      if (host && window.J16Chart) window.J16Chart.mount(host, machine, data);
    }
  }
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
          <div>
            <label for="machine-role">角色</label>
            <select id="machine-role" name="role">
              ${ROLES.map((role) => `<option value="${role.value}" ${((machine?.role || "direct") === role.value) ? "selected" : ""}>${role.name}</option>`).join("")}
            </select>
          </div>
        </div>
        <div class="actions"><button class="primary" type="submit">添加机器</button></div>
      </form>
      <form id="targets" data-ingress="${esc(draft?.ingress || detectIngress(values))}">
        <h3>共用 TCP 目标</h3>
        <p class="hint">国际入口只有少数几个。华南走广东，华东走上海，华北走北京。也可以自己改主机和端口。</p>
        <label for="ingress">入口</label>
        <select id="ingress" name="ingress">
          ${INGRESS.map((item) => `<option value="${item.code}" ${(draft?.ingress || detectIngress(values)) === item.code ? "selected" : ""}>${item.name}</option>`).join("")}
          <option value="custom" ${(draft?.ingress || detectIngress(values)) === "custom" ? "selected" : ""}>自定义</option>
        </select>
        <div class="grid-3">
          ${ISPS.map((isp) => `
            <div>
              <label for="${isp.key}-host">${isp.name}</label>
              <input id="${isp.key}-host" name="${isp.key}_host" value="${esc(values[isp.key].host)}" />
              <label for="${isp.key}-port">端口</label>
              <input id="${isp.key}-port" name="${isp.key}_port" inputmode="numeric" value="${esc(values[isp.key].port)}" />
            </div>`).join("")}
        </div>
        <div class="actions"><button class="primary" type="submit">保存目标</button></div>
      </form>
    </section>`;
}

function tokenHtml() {
  return `
    <div class="token-once">
      <label for="install-cmd">安装命令</label>
      <input id="install-cmd" class="install-cmd" readonly value="${esc(installCommand(freshToken))}" />
      <div class="actions"><button type="button" id="copy-install">复制安装命令</button></div>
    </div>`;
}

function detectIngress(values) {
  if (draft?.ingress) return draft.ingress;
  for (const ingress of INGRESS) {
    const matched = ISPS.every((isp) => values[isp.key].host === `${ingress.code}-${isp.suffix}-v4.ip.zstaticcdn.com` && String(values[isp.key].port) === "80");
    if (matched) return ingress.code;
  }
  return "custom";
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

function body(data) {
  if (data.machines.length === 0) {
    return `<section class="empty"><h2>还没有机器</h2><p>在上面添加名称、公网 IPv4 和角色。没有采样时曲线留空，不会画成 0 ms。</p></section>`;
  }
  if (view === "table") return overviewTable(data);
  return `<div class="stack">${data.machines.map((machine) => machineCard(machine)).join("")}</div>`;
}

function machineCard(machine) {
  const notes = machineNotes(machine);
  const chart = `
    <p class="hint">每条线用自己的常见延迟做纵轴。尖峰单独标出，不把别的机器或别的运营商拉开。滚轮缩放，拖动平移，下方时间条选择区间，双击回到近 3 天。阴影是新加坡时间 19:00–23:00。</p>
    <div class="chart-host" data-chart="${esc(machine.id)}"></div>`;
  const route = routeHtml(machine);
  const purity = `<p>${purityHtml(machine)}</p>${machine.role === "landing" ? `<p class="hint">智能 ASN 判断尚未接入，这里只显示探针上报的原始 ASN。</p>` : ""}`;
  const head = `
      <div class="card-head">
        <h2>${esc(machine.name)} <span class="meta">${esc(roleName(machine.role))}</span></h2>
        <p class="meta">失败率 ${esc(failRate(machine))} · 最后更新 ${esc(localTime(machine.last_seen_at))}</p>
      </div>
      <p class="hint">${esc(roleHint(machine.role))}</p>
      <div class="notes">${notes.map((note) => `<span class="note ${note.kind}">${esc(note.text)}</span>`).join("")}</div>
      <p class="meta">${machineMeta(machine)}</p>
      <p class="row-actions">${itdogHtml(machine)} <button type="button" data-delete="${esc(machine.id)}" data-name="${esc(machine.name)}">删除</button></p>`;
  const bodyOrder = machine.role === "landing" ? `${purity}${chart}${route}` : machine.role === "relay" ? `${chart}${route}${purity}` : `${chart}${purity}${route}`;
  return `<article class="card">${head}${bodyOrder}</article>`;
}

function routeHtml(machine) {
  const routes = ISPS.map((isp) => ({ isp, sample: machine.routes?.[isp.key] })).filter((item) => item.sample);
  if (!routes.length) {
    return `<section class="route"><h3>回程线路</h3><p class="hint">还没有实测跳点。探针如果装了 TCP traceroute，会大约每 30 分钟上报一次；没有这个工具时，延迟上报不受影响。未识别的跳点显示未知，不会猜线路。</p></section>`;
  }
  return `<section class="route"><h3>回程线路</h3>${routes.map(({ isp, sample }) => `
    <p><strong>${isp.name}</strong> · ${esc(sample.line_label || "未知")} · ${esc(localTime(sample.sampled_at))}</p>
    <ol>${(sample.hops || []).map((hop) => `<li>${esc(hopText(hop))}</li>`).join("")}</ol>`).join("")}</section>`;
}

function hopText(hop) {
  const bits = [`#${hop.hop}`];
  if (hop.ip) bits.push(hop.ip);
  if (hop.name) bits.push(hop.name);
  if (hop.asn) bits.push(hop.asn);
  if (hop.rtt_ms != null) bits.push(`${Math.round(hop.rtt_ms)} ms`);
  if (bits.length === 1) bits.push("*");
  return bits.join(" ");
}

function roleName(role) {
  return ROLES.find((item) => item.value === role)?.name || "直连";
}

function roleHint(role) {
  if (role === "relay") return "中转：先看三网是否稳定，再看实测回程线路。";
  if (role === "landing") return "落地：先看纯净度、ASN 和国际互联，再看延迟。";
  return "直连：看三网延迟是否稳、抖动多大，以及新加坡晚间。";
}

function overviewTable(data) {
  const rows = data.machines
    .map((machine) => {
      const cells = ISPS.map((isp) => `<td>${esc(latestText(machine.series[isp.key] || []))}</td>`).join("");
      return `<tr><td>${esc(machine.name)}</td><td>${esc(roleName(machine.role))}</td><td>${esc(machine.public_ipv4 || "—")}<div>${itdogHtml(machine)}</div></td><td>${esc(purityText(machine))}</td><td>${esc(lineSummary(machine))}</td><td>${esc(statusText(machine))}</td>${cells}<td>${esc(failRate(machine))}</td><td>${esc(localTime(machine.last_seen_at))}</td></tr>`;
    })
    .join("");
  return `
    <div class="card" style="overflow:auto">
      <table>
        <thead><tr><th>机器</th><th>角色</th><th>公网 IP</th><th>纯净度</th><th>线路</th><th>状态</th><th>电信</th><th>联通</th><th>移动</th><th>失败率</th><th>最后更新</th></tr></thead>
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

function lineSummary(machine) {
  const labels = ISPS.map((isp) => machine.routes?.[isp.key]?.line_label).filter(Boolean);
  return labels.length ? labels.join(" / ") : "未知";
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
    invalid_role: "角色无效。",
    invalid_route: "线路跳点无效。",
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
