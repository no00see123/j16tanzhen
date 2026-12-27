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
let formError = "";
let draft = null;
let skipCapture = false;
let openInstalls = new Set();
let openInstallFor = null;
let openStops = new Set();
let openInvMore = new Set();
let openDanger = new Set();
let stopDone = new Set();
let deletedBanner = null;
let deletedBannerTimer = 0;
let openInventory = new Set();
// One-shot inline feedback for the inventory form, shown in the card
// where the user clicked 保存套餐 (consumed on the next render, so a
// later 5-minute poll does not keep showing a stale "已保存").
let inventoryMsg = {};
let adminOpen = false;
// Machine order (PR6): the last panel payload, so a drag / ↑ ↓ can
// reorder locally and re-render without a fetch; the id being dragged,
// so the 5-minute refresh never resets a drag in progress; and a one-shot
// sort status shown next to the cards.
let lastPanelData = null;
let draggingId = null;
let sortMsg = "";
let sortMsgError = false;
let sortSaving = false;
// Per-machine full collapse (2026-12-07): fold a whole card to just its
// header so many machines fit on screen while sorting. Display-only,
// kept in localStorage so a 5-minute refresh does not unfold it.
const COLLAPSED_KEY = "j16-collapsed";
let collapsedIds = new Set();
try {
  const saved = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || "[]");
  if (Array.isArray(saved)) collapsedIds = new Set(saved.filter((id) => typeof id === "string"));
} catch {
  collapsedIds = new Set();
}
function saveCollapsedIds() {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsedIds]));
  } catch {
    // A folded card is a display preference; losing it is harmless.
  }
}

document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) {
    // PR9: the whole purity module jumps to IPpure (its own link does the
    // same thing on its own, so it is excluded from the block click).
    if (event.target.closest(".purity-top") && !event.target.closest("a, summary, input")) {
      window.open("https://ippure.com/", "_blank", "noopener");
    }
    return;
  }
  if (button.dataset.view) {
    view = button.dataset.view;
    sessionStorage.setItem("j16-view", view);
    refresh();
  } else if (button.id === "add-machine-top") {
    adminOpen = true;
    const admin = document.querySelector(".admin");
    if (admin) {
      admin.open = true;
      admin.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    const name = document.querySelector("#machine-name");
    if (name) name.focus({ preventScroll: true });
  } else if (button.dataset.moveUp) {
    moveMachine(button.dataset.moveUp, -1);
  } else if (button.dataset.moveDown) {
    moveMachine(button.dataset.moveDown, 1);
  } else if (button.dataset.collapse) {
    // Full card collapse: fold to just the header, so many machines fit
    // on screen while sorting. Instant (no re-fetch); the id is kept in
    // localStorage so a 5-minute refresh does not unfold it.
    const id = button.dataset.collapse;
    if (collapsedIds.has(id)) collapsedIds.delete(id);
    else collapsedIds.add(id);
    saveCollapsedIds();
    const card = button.closest(".card");
    if (card) {
      card.classList.toggle("collapsed", collapsedIds.has(id));
      const folded = collapsedIds.has(id);
      button.textContent = folded ? "▸" : "▾";
      button.setAttribute("aria-label", folded ? "展开" : "折叠");
      button.setAttribute("title", folded ? "展开这台机器" : "折叠这台机器，只留一行");
    }
  } else if (button.id === "refresh") {
    refresh(true);
  } else if (button.id === "logout") {
    logout();
  } else if (button.dataset.delete) {
    removeMachine(button.dataset.delete, button.dataset.name || "");
  } else if (button.dataset.copyInstall) {
    copyInstall(button);
  } else if (button.dataset.copyStop) {
    copyStop(button);
  } else if (button.dataset.copyIp) {
    copyIp(button);
  } else if (button.dataset.stopToggle) {
    const id = button.dataset.stopToggle;
    if (openStops.has(id)) openStops.delete(id);
    else openStops.add(id);
    skipCapture = true;
    refresh();
  } else if (button.dataset.stopDone) {
    stopDone.add(button.dataset.stopDone);
    skipCapture = true;
    refresh();
  } else if (button.dataset.rotateToken) {
    rotateToken(button.dataset.rotateToken);
  } else if (button.dataset.pause) {
    toggleProbe(button.dataset.pause, button.dataset.paused === "1");
  }
});

// Drag sorting: only the ⠿ handle starts a drag, so chart panning and
// text selection are unaffected. Drop reorders locally, re-renders, and
// saves; a failed save reverts to the server order (see saveOrder).
document.addEventListener("dragstart", (event) => {
  const handle = event.target && event.target.closest ? event.target.closest(".drag-handle") : null;
  if (!handle) return;
  draggingId = handle.dataset.drag;
  event.dataTransfer.effectAllowed = "move";
  try { event.dataTransfer.setData("text/plain", draggingId); } catch { /* drag still works without data */ }
  document.querySelector(`.card[data-machine-id="${CSS.escape(draggingId)}"]`)?.classList.add("dragging");
});
document.addEventListener("dragend", () => {
  draggingId = null;
  document.querySelectorAll(".card.dragging, .card.drag-over").forEach((el) => el.classList.remove("dragging", "drag-over"));
});
document.addEventListener("dragover", (event) => {
  const card = event.target && event.target.closest ? event.target.closest(".card[data-machine-id]") : null;
  if (!draggingId || !card) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  document.querySelectorAll(".card.drag-over").forEach((el) => el.classList.remove("drag-over"));
  card.classList.add("drag-over");
});
document.addEventListener("drop", (event) => {
  const card = event.target && event.target.closest ? event.target.closest(".card[data-machine-id]") : null;
  if (!draggingId || !card) return;
  event.preventDefault();
  const targetId = card.dataset.machineId;
  const dragged = draggingId;
  draggingId = null;
  if (targetId !== dragged) reorderTo(dragged, targetId);
});

// Keep adminOpen in sync when the user opens/closes the admin <details>
// directly, so a 5-minute refresh does not reopen a panel they just closed.
document.addEventListener("toggle", (event) => {
  if (event.target && event.target.classList && event.target.classList.contains("admin")) {
    adminOpen = event.target.open;
  }
}, true);

document.addEventListener("change", (event) => {
  if (event.target.name !== "role") return;
  const hint = document.querySelector("#role-live-hint");
  if (hint) hint.textContent = roleHint(event.target.value);
});

document.addEventListener("change", (event) => {
  if (event.target.id !== "ingress") return;
  applyIngress(event.target.value);
});

// Per-machine ISP toggle (2026-12-09): a checkbox change saves at once.
document.addEventListener("change", (event) => {
  const box = event.target;
  if (!box.dataset || !box.dataset.ispToggle || !box.dataset.machine) return;
  toggleIsp(box.dataset.machine, box);
});

// Per-machine anomaly threshold (2026-12-28): saves on change.
document.addEventListener("change", (event) => {
  const input = event.target;
  if (!input.dataset || input.dataset.threshold === undefined || !input.dataset.machine) return;
  saveThreshold(input.dataset.machine, input);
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
  } else if (form.classList.contains("inventory-form")) {
    event.preventDefault();
    saveInventory(form);
  }
});

refresh();

async function refresh(fresh) {
  if (draggingId) return;
  if (!skipCapture) {
    captureDraft();
    openInstalls = new Set([...document.querySelectorAll(".install-box[open]")].map((el) => el.dataset.machine));
    openInvMore = new Set([...document.querySelectorAll(".inv-more[open]")].map((el) => el.dataset.machine));
    openDanger = new Set([...document.querySelectorAll(".danger-zone[open]")].map((el) => el.dataset.machine));
  }
  skipCapture = false;
  // Data only changes every 5 minutes (the server buckets are 5-minute),
  // so the auto poll runs at 5 minutes and shares the server's 60s cache.
  // Only an explicit refresh or a refresh after a mutation bypasses it.
  const result = await api(fresh ? "/api/panel?fresh=1" : "/api/panel");
  if (result.response.status === 401 || result.response.status === 503) {
    stopPolling();
    openInstallFor = null;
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
  }, 300000);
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
  openInstallFor = null;
  openInstalls = new Set();
  openStops = new Set();
  stopDone = new Set();
  deletedBanner = null;
  if (deletedBannerTimer) { clearTimeout(deletedBannerTimer); deletedBannerTimer = 0; }
  draft = null;
  await api("/api/logout", { method: "POST", body: "{}" });
  renderLogin("");
}

async function addMachine(form) {
  formError = "";
  captureDraft();
  const result = await api("/api/admin/machines", {
    method: "POST",
    body: JSON.stringify({
      name: form.name.value,
      public_ipv4: form.public_ipv4.value,
      check_port: form.check_port.value,
      role: form.role.value,
      ...inventoryPayload(form),
    }),
  });
  if (!result.response.ok) {
    formError = errorText(result.data.error);
    captureDraft();
    refresh(true);
    return;
  }
  openInstallFor = result.data.id;
  if (draft) draft.machine = blankMachineDraft();
  formError = "";
  skipCapture = true;
  refresh(true);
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
  refresh(true);
}

// PR9: the confirm dialog states what is deleted, that it cannot be
// undone, and that the probe does not stop by itself. On success the card
// disappears and a 5-second banner offers the stop-probe command.
async function removeMachine(id, name) {
  if (!window.confirm(`删除「${name}」？\n将从面板删除这台机器及其全部历史延迟记录。\n此操作不可恢复。\n探针不会自动停止，删除后请按第 ③ 步跑停探针命令。`)) return;
  const result = await api(`/api/admin/machines/${id}`, { method: "DELETE", body: "{}" });
  if (!result.response.ok) {
    formError = errorText(result.data.error);
  } else {
    deletedBanner = name;
  }
  skipCapture = true;
  refresh(true);
}

function deletedBannerHtml() {
  if (!deletedBanner) return "";
  return `<p class="deleted-banner" role="status">已删除「${esc(deletedBanner)}」 · 探针还没停，请在机器上跑停探针命令 <button type="button" data-copy-stop="banner">复制停探针命令</button></p>`;
}

// Purity module: the IP is a button — one tap copies it. The button
// text is the IP itself, so after a copy it briefly shows 已复制 ✓ and
// then goes back to the IP. A button inside .purity-top does not trigger
// the module's IPpure jump (the handler only fires when no button was hit).
async function copyIp(button) {
  const text = button.dataset.copyIp;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "已复制 ✓";
    setTimeout(() => { if (button.isConnected) button.textContent = text; }, 2000);
  } catch {
    button.textContent = "复制失败";
    setTimeout(() => { if (button.isConnected) button.textContent = text; }, 2000);
  }
}

async function copyInstall(button) {
  const input = button.closest(".install-box")?.querySelector(".install-cmd");
  if (!input || !input.value) return;
  try {
    await navigator.clipboard.writeText(input.value);
    button.textContent = "已复制 ✓";
    setTimeout(() => { if (button.isConnected) button.textContent = "复制"; }, 2000);
  } catch {
    input.focus();
    input.select();
    button.textContent = "请手动选择命令";
  }
}

// PR8: the stop-probe command shown in the card's delete module. It kills
// the nohup probe process (pid file under ~/.j16tanzhen) and removes the
// probe directory, so a deleted machine stops reporting for good.
const STOP_CMD = "pid=$(cat ~/.j16tanzhen/probe.pid 2>/dev/null); [ -n \"$pid\" ] && kill \"$pid\" 2>/dev/null; pkill -f j16probe.py 2>/dev/null; rm -rf ~/.j16tanzhen";

// PR9: the copy button is also visible while the stop box is folded, and
// on the deleted banner (which has no input — it copies STOP_CMD itself).
async function copyStop(button) {
  const input = button.closest(".stop-box, .deleted-banner")?.querySelector(".stop-cmd");
  const text = input?.value || STOP_CMD;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "已复制 ✓";
    setTimeout(() => {
      if (button.isConnected) button.textContent = button.dataset.copyStop === "banner" ? "复制停探针命令" : "复制";
    }, 2000);
  } catch {
    if (input) { input.focus(); input.select(); }
    button.textContent = "请手动选择命令";
  }
}

async function rotateToken(id) {
  if (!window.confirm("重新生成会换掉这台机器正在使用的令牌。旧探针会停止上报，需要再用新命令安装。")) return;
  const result = await api(`/api/admin/machines/${id}/token`, { method: "POST", body: "{}" });
  if (!result.response.ok) {
    formError = errorText(result.data.error);
    skipCapture = true;
    refresh(true);
    return;
  }
  openInstallFor = id;
  formError = "";
  skipCapture = true;
  refresh(true);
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
  if (draggingId || sortSaving) return true;
  const el = document.activeElement;
  return Boolean(el && el.closest && el.closest("#add-machine, #targets, .install-box, .stop-box, .inventory-form"));
}

// Reorder helpers: mutate the cached payload, re-render (charts remount),
// then persist. The server is the source of truth — a failed save
// refreshes from the server, which reverts the local move.
function currentOrder() {
  return (lastPanelData?.machines || []).map((machine) => machine.id);
}
function reorderTo(draggedId, targetId) {
  if (!lastPanelData) return;
  const machines = lastPanelData.machines.slice();
  const from = machines.findIndex((machine) => machine.id === draggedId);
  const to = machines.findIndex((machine) => machine.id === targetId);
  if (from < 0 || to < 0 || from === to) return;
  const [moved] = machines.splice(from, 1);
  machines.splice(to, 0, moved);
  lastPanelData = { ...lastPanelData, machines };
  renderPanel(lastPanelData);
  saveOrder(currentOrder());
}
function moveMachine(id, delta) {
  if (!lastPanelData) return;
  const machines = lastPanelData.machines.slice();
  const index = machines.findIndex((machine) => machine.id === id);
  const next = index + delta;
  if (index < 0 || next < 0 || next >= machines.length) return;
  [machines[index], machines[next]] = [machines[next], machines[index]];
  lastPanelData = { ...lastPanelData, machines };
  renderPanel(lastPanelData);
  saveOrder(currentOrder());
}
async function saveOrder(ids) {
  if (sortSaving) return;
  sortSaving = true;
  const result = await api("/api/admin/machines/order", {
    method: "PUT",
    body: JSON.stringify({ ids }),
  });
  sortSaving = false;
  if (!result.response.ok) {
    sortMsg = `排序没保存：${errorText(result.data.error)}`;
    sortMsgError = true;
    skipCapture = true;
    refresh(true);
    return;
  }
  sortMsg = "已保存排序";
  sortMsgError = false;
  skipCapture = true;
  refresh(true);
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
          role: machine.querySelector('input[name="role"]:checked')?.value || "direct",
          ...inventoryPayload(machine),
        }
      : null,
    targets: targets
      ? Object.fromEntries(ISPS.map((isp) => [isp.key, {
          host: targets.elements[`${isp.key}_host`].value,
          port: targets.elements[`${isp.key}_port`].value,
        }]))
      : null,
    ingress: targets?.dataset.ingress || "",
    inventoryEdits: Object.fromEntries(
      [...document.querySelectorAll(".inventory-form")].map((form) => [form.dataset.machine, inventoryPayload(form)]),
    ),
  };
  openInventory = new Set([...document.querySelectorAll(".inventory-edit[open]")].map((el) => el.dataset.machine));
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
  lastPanelData = data;
  const sortStatus = sortMsg;
  const sortStatusError = sortMsgError;
  sortMsg = "";
  sortMsgError = false;
  const targetLine = data.targets.length
    ? data.targets.map((target) => `${ispName(target.isp)} ${target.host}:${target.port ?? 80}`).join(" · ")
    : "还没有共用探测目标";
  app.innerHTML = `
    <div class="wrap">
      <header class="top">
        <div>
          <h1>三网延迟</h1>
          <p class="sub">最长显示近 24 小时</p>
        </div>
        <div class="toolbar">
          <button type="button" class="primary" id="add-machine-top">＋ 添加机器</button>
          <button type="button" data-view="chart" aria-pressed="${view === "chart"}">曲线</button>
          <button type="button" data-view="table" aria-pressed="${view === "table"}">总览表</button>
          <button type="button" id="refresh">刷新</button>
          <button type="button" id="logout">退出</button>
        </div>
      </header>
      <p class="hint">延迟是到目标主机端口的 TCP 连接耗时，不是 ICMP。时间按本机时区显示。没有采样的时段留空，不会画成 0 ms。探针超过 ${Math.round(data.offline_after_seconds / 60)} 分钟未上报记为离线。失败率由失败次数除以总次数。</p>
      <div class="legend" style="margin: 0.75rem 0">
        ${ISPS.map((isp) => `<span style="--swatch:${isp.color}">${isp.name}</span>`).join("")}
        <span class="meta">${esc(targetLine)}</span>
      </div>
      <details class="chart-guide">
        <summary>怎么看图</summary>
        <p class="hint">三条线在同一张图上。时间刻度在图下，横轴只覆盖已有采样，最长 24 小时。纵轴按常见延迟，尖峰标在顶边。点「完整纵轴」看全部高度。滚轮缩放，拖动平移，下方时间条选区间，双击回到全部。阴影是新加坡时间 19:00–23:00。</p>
        <p class="hint">把鼠标移到图上（手机上点一下图），会显示该时刻三网的真实数值；点顶边的尖峰标记，会显示该尖峰的时间、运营商和真实数值。曲线经过 3 点平均轻微平滑，便于看清趋势；鼠标悬停 / 点按显示的是该时刻三网的真实 5 分钟桶数值，尖峰标记显示真实尖峰值。</p>
      </details>
      <p class="hint sort-hint">拖动卡片左边的 ⠿，或点 ↑ ↓ 调整机器顺序，松手自动保存；总览表里也能点 ↑ ↓。</p>
      ${sortStatus ? `<p class="sort-msg${sortStatusError ? " error" : ""}" role="status">${esc(sortStatus)}</p>` : ""}
      ${deletedBannerHtml()}
      ${adminHtml(data)}
      ${body(data)}
    </div>`;
  if (deletedBanner && !deletedBannerTimer) {
    deletedBannerTimer = setTimeout(() => {
      deletedBanner = null;
      deletedBannerTimer = 0;
      refresh();
    }, 5000);
  }
  if (view !== "table") {
    for (const machine of data.machines) {
      const host = document.querySelector(`[data-chart="${CSS.escape(machine.id)}"]`);
      if (host && window.J16Chart) window.J16Chart.mount(host, machine, data);
    }
  }
  openInstallFor = null;
}

function adminHtml(data) {
  const machine = draft?.machine;
  const values = targetValues(data);
  return `
    <details class="card admin" ${adminOpen ? "open" : ""}>
      <summary>机器和探测目标</summary>
      <p class="error">${esc(formError)}</p>
      <form id="add-machine">
        <fieldset class="role-field">
          <legend>角色</legend>
          <div class="role-choices">
            ${ROLES.map((role) => `
              <label class="role-choice">
                <input type="radio" name="role" value="${role.value}" ${((machine?.role || "direct") === role.value) ? "checked" : ""} />
                <span>${role.name}</span>
              </label>`).join("")}
          </div>
          <p class="hint" id="role-live-hint">${esc(roleHint(machine?.role || "direct"))}</p>
        </fieldset>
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
        <p class="hint">套餐、配置、费用和到期日可以先留空，以后再填。留空不会影响延迟、回程或纯净度。</p>
        ${inventoryFields(machine, "add")}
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
    </details>`;
}

function installHtml(machine) {
  const open = openInstalls.has(machine.id) || openInstallFor === machine.id;
  if (!machine.ingest_token) {
    return `
      <details class="install-box" data-machine="${esc(machine.id)}" ${open ? "open" : ""}>
        <summary>安装命令</summary>
        <p class="hint">添加这台机器时没有留下命令。重新生成会换掉正在使用的令牌，旧探针需要再用新命令安装。</p>
        <div class="actions"><button type="button" data-rotate-token="${esc(machine.id)}">重新生成安装命令</button></div>
      </details>`;
  }
  return `
    <details class="install-box" data-machine="${esc(machine.id)}" ${open ? "open" : ""}>
      <summary>安装命令</summary>
      <input class="install-cmd" readonly value="${esc(installCommand(machine.ingest_token))}" />
      <div class="actions"><button type="button" data-copy-install="${esc(machine.id)}">复制</button></div>
    </details>`;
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
    return `<section class="empty"><h2>还没有机器</h2><p>点右上角「添加机器」，填名称、公网 IPv4 和角色。没有采样时曲线留空，不会画成 0 ms。</p></section>`;
  }
  if (view === "table") return overviewTable(data);
  return `<div class="stack">${data.machines.map((machine, index) => machineCard(machine, index, data.machines.length, data.targets)).join("")}</div>`;
}

function blankMachineDraft() {
  return {
    name: "",
    public_ipv4: "",
    check_port: "443",
    role: "direct",
    plan_name: "",
    cpu: "",
    memory: "",
    traffic: "",
    expires_on: "",
    fee_amount: "",
    fee_period: "",
    fee_currency: "",
  };
}

// Same rules as src/logic.js normalizeFeeAmount: strip currency symbols
// and unit suffixes ("7.99刀/月" -> "7.99"). Returns "" for empty, null
// for anything that is not a number with at most 2 decimals.
function normalizeFeeAmount(value) {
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

function inventoryPayload(source) {
  const read = (name) => {
    if (source?.elements?.[name]) return source.elements[name].value;
    return source?.[name] ?? "";
  };
  return {
    plan_name: read("plan_name"),
    cpu: read("cpu"),
    memory: read("memory"),
    traffic: read("traffic"),
    expires_on: read("expires_on"),
    fee_amount: (() => {
      const raw = read("fee_amount");
      const norm = normalizeFeeAmount(raw);
      return norm == null ? raw : norm;
    })(),
    fee_period: read("fee_period"),
    // Currency is all-or-nothing with the fee on the server: no fee,
    // no currency. The select always has a value (default USD), so only
    // send it when the fee box is not empty.
    fee_currency: (() => {
      const raw = read("fee_amount");
      if (raw == null || String(raw).trim() === "") return "";
      return read("fee_currency");
    })(),
  };
}

function inventoryFields(values, prefix) {
  const data = values || {};
  const id = (name) => `${prefix}-${name}`;
  const period = data.fee_period || "";
  const currency = data.fee_currency || "USD";
  return `
    <div class="grid-3 inventory-fields">
      <div>
        <label for="${id("plan")}">套餐名称</label>
        <input id="${id("plan")}" name="plan_name" maxlength="80" placeholder="例如 DMIT LAX.AS3.EB.TINY" value="${esc(data.plan_name || "")}" />
      </div>
      <div>
        <label for="${id("cpu")}">CPU 与核数</label>
        <input id="${id("cpu")}" name="cpu" maxlength="60" placeholder="例如 EPYC 2 核" value="${esc(data.cpu || "")}" />
      </div>
      <div>
        <label for="${id("memory")}">内存</label>
        <input id="${id("memory")}" name="memory" maxlength="40" placeholder="例如 1 GB" value="${esc(data.memory || "")}" />
      </div>
      <div>
        <label for="${id("traffic")}">每月流量</label>
        <input id="${id("traffic")}" name="traffic" maxlength="40" placeholder="例如 1000 GB" value="${esc(data.traffic || "")}" />
      </div>
      <div>
        <label for="${id("expires")}">到期日</label>
        <input id="${id("expires")}" name="expires_on" type="date" value="${esc(data.expires_on || "")}" />
      </div>
      <div>
        <label for="${id("fee")}">费用（只填数字，如 7.99）</label>
        <input id="${id("fee")}" name="fee_amount" inputmode="decimal" placeholder="7.99" value="${esc(data.fee_amount ?? "")}" />
        <p class="hint">只填数字；符号和单位会自动去掉，币种和计费周期按下面选的算。</p>
        <label for="${id("currency")}">币种</label>
        <select id="${id("currency")}" name="fee_currency">
          <option value="USD" ${currency === "USD" ? "selected" : ""}>美元 $</option>
          <option value="CNY" ${currency === "CNY" ? "selected" : ""}>人民币 ¥</option>
          <option value="CAD" ${currency === "CAD" ? "selected" : ""}>加拿大元 C$</option>
        </select>
        <label for="${id("period")}">计费周期</label>
        <select id="${id("period")}" name="fee_period">
          <option value="" ${period === "" ? "selected" : ""}>未填</option>
          <option value="month" ${period === "month" ? "selected" : ""}>每月</option>
          <option value="year" ${period === "year" ? "selected" : ""}>每年</option>
        </select>
      </div>
    </div>`;
}

// Days from today (SGT calendar day) to the expiry date. Same day basis as
// the server's expiryMark: negative = overdue.
function daysLeft(expiresOn) {
  if (!expiresOn) return null;
  const parts = String(expiresOn).split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const expiry = Date.UTC(parts[0], parts[1] - 1, parts[2]);
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((expiry - today) / 86400000);
}

function fmtFee(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  return String(Math.round(n * 100) / 100);
}

// Inventory as a visual (PR8: only the identity + the renewal stay
// visible — the full plan name and the days-left countdown with the date.
// Price and CPU/memory/traffic fold behind "套餐基础信息", so the card
// stays compact. Nothing is dropped; the edit form is unchanged.
function inventoryHtml(machine) {
  const saved = machine.inventory || {};
  const edited = draft?.inventoryEdits?.[machine.id];
  const values = edited || {
    plan_name: saved.plan_name || "",
    cpu: saved.cpu || "",
    memory: saved.memory || "",
    traffic: saved.traffic || "",
    expires_on: saved.expires_on || "",
    fee_amount: saved.fee_amount == null ? "" : String(saved.fee_amount),
    fee_period: saved.fee_period || "",
    fee_currency: saved.fee_currency || "",
  };
  const lines = Array.isArray(saved.lines) ? saved.lines : [];
  const open = openInventory.has(machine.id);
  // Inline feedback, consumed on this render: success ("已保存") or the
  // exact failure reason, shown in THIS card — never only in the admin
  // section at the top of the page, where the user cannot see it.
  const invMsg = inventoryMsg[machine.id];
  delete inventoryMsg[machine.id];
  const invMsgHtml = invMsg
    ? `<p class="inv-msg ${invMsg.kind}" role="status">${esc(invMsg.text)}</p>`
    : "";
  let visual = "";
  if (lines.length) {
    const days = daysLeft(saved.expires_on);
    const mark = saved.expiry_mark || null;
    let countdown = "";
    if (days != null) {
      const cls = mark === "expired" ? "expired" : mark === "soon" ? "soon" : "ok";
      const num = mark === "expired" ? String(-days) : String(days);
      const unit = mark === "expired" ? "天前过期" : days === 0 ? "今天到期" : "天后到期";
      countdown = `<div class="inv-countdown ${cls}"><span class="inv-days">${esc(num)}</span><span class="inv-days-unit">${unit}</span></div>`;
    }
    const expDate = saved.expires_on ? `<span class="inv-exp-date">到期 ${esc(saved.expires_on)}</span>` : "";
    // Price is row 2, 15px, next to the plan name — not a second big number.
    // With a currency, the server's display strings carry the symbol
    // ("$7.99/月", "¥10/月"); NULL currency falls back to the old
    // rendering with no symbol, exactly as before.
    let fee = "";
    if (saved.fee_amount != null && saved.fee_period) {
      if (saved.fee_currency && saved.fee_display) {
        if (saved.fee_period === "year" && saved.monthly_display != null) {
          fee = `<span class="inv-price"><span class="inv-price-num">${esc(saved.monthly_display)}</span><span class="inv-price-note">年付 ${esc(saved.fee_display)}</span></span>`;
        } else {
          fee = `<span class="inv-price"><span class="inv-price-num">${esc(saved.fee_display)}</span><span class="inv-price-note">每月付</span></span>`;
        }
      } else if (saved.fee_period === "year" && saved.monthly_equivalent != null) {
        fee = `<span class="inv-price"><span class="inv-price-num">${esc(fmtFee(saved.monthly_equivalent))}</span><span class="inv-price-unit">/月</span><span class="inv-price-note">年付 ${esc(fmtFee(saved.fee_amount))}</span></span>`;
      } else {
        fee = `<span class="inv-price"><span class="inv-price-num">${esc(fmtFee(saved.fee_amount))}</span><span class="inv-price-unit">/月</span><span class="inv-price-note">每月付</span></span>`;
      }
    }
    const specs = [];
    if (saved.cpu) specs.push(["CPU", saved.cpu]);
    if (saved.memory) specs.push(["内存", saved.memory]);
    if (saved.traffic) specs.push(["流量", saved.traffic]);
    const specsHtml = specs.length ? `<div class="inv-specs-row">${specs.map(([label, value]) => `<span class="inv-spec"><span class="inv-spec-label">${esc(label)}</span><span class="inv-spec-value">${esc(value)}</span></span>`).join("")}</div>` : "";
    // Expiry progress over a 365-day year: a full-width 4px bar, so the
    // countdown is visible as a shape as well as a number.
    const progress = days == null ? "" : (() => {
      const pct = Math.max(0, Math.min(100, Math.round((days / 365) * 100)));
      const cls = mark === "expired" ? "expired" : mark === "soon" ? "soon" : "ok";
      return `<div class="inv-progress ${cls}"><span style="width:${pct}%"></span></div>`;
    })();
    const caret = specsHtml ? `<span class="inv-caret">套餐详情 ▾</span>` : "";
    const inner = `<div class="inv-visual">
      <div class="inv-left">
        ${saved.plan_name ? `<span class="inv-plan">${esc(saved.plan_name)}</span>` : ""}
        <span class="inv-price-row">${fee || `<span class="inv-price-note">费用未填</span>`}</span>
      </div>
      <div class="inv-right">
        ${countdown}
        <span class="inv-date-row">${expDate}${caret}</span>
      </div>
    </div>
    ${progress}`;
    // The whole visual is the <summary>: row 2's right end carries the
    // "套餐详情 ▾" trigger and the whole row is clickable (DESIGN.md §2.2).
    // Only CPU/memory/traffic fold away; plan name, price and the renewal
    // countdown stay visible.
    if (specsHtml) {
      const moreOpen = openInvMore.has(machine.id);
      visual = `<details class="inv-more" data-machine="${esc(machine.id)}" ${moreOpen ? "open" : ""}>
        <summary class="inv-summary">${inner}</summary>
        ${specsHtml}
      </details>`;
    } else {
      visual = inner;
    }
  } else {
    visual = `<p class="hint">套餐信息还没填。不影响延迟、回程和纯净度。</p>`;
  }
  return `
    <section class="inventory">
      ${invMsgHtml}
      ${visual}
      <details class="inventory-edit" data-machine="${esc(machine.id)}" ${open ? "open" : ""}>
        <summary>${lines.length ? "修改套餐" : "填写套餐"}</summary>
        <form class="inventory-form" data-machine="${esc(machine.id)}">
          ${inventoryFields(values, `inv-${machine.id}`)}
          <div class="actions"><button class="primary" type="submit">保存套餐</button></div>
        </form>
      </details>
    </section>`;
}

async function saveInventory(form) {
  const id = form.dataset.machine;
  // Fail fast, in this card, before any server round-trip: a fee like
  // "7.99刀/月" normalises to 7.99, but "abc" / "7.999" cannot be saved.
  const rawFee = form.elements.fee_amount ? form.elements.fee_amount.value : "";
  if (rawFee.trim() !== "" && normalizeFeeAmount(rawFee) == null) {
    inventoryMsg[id] = { kind: "error", text: "费用只能填数字，如 7.99（“7.99刀/月”也可以，会自动去掉单位）" };
    openInventory.add(id);
    captureDraft();
    refresh();
    return;
  }
  formError = "";
  captureDraft();
  const result = await api(`/api/admin/machines/${id}`, {
    method: "PUT",
    body: JSON.stringify(inventoryPayload(form)),
  });
  if (!result.response.ok) {
    inventoryMsg[id] = {
      kind: "error",
      text: result.data.error === "invalid_inventory"
        ? "没保存：套餐信息无效，请检查费用（只填数字，如 7.99）、到期日和文字。"
        : errorText(result.data.error),
    };
    openInventory.add(id);
    captureDraft();
    refresh(true);
    return;
  }
  inventoryMsg[id] = { kind: "ok", text: "已保存" };
  if (draft?.inventoryEdits) delete draft.inventoryEdits[id];
  openInventory.delete(id);
  formError = "";
  skipCapture = true;
  refresh(true);
}

function interconnectSummary(machine) {
  if (!showsInterconnect(machine.role || "direct")) return "—";
  const info = machine.interconnect;
  if (!info || info.pending) return "等待第一次国际互联探测";
  return (info.regions || []).map((region) => `${region.label} ${region.text}`).join(" · ");
}

function latestMs(machine, key) {
  const series = machine.series[key] || [];
  if (!series.length) return null;
  const last = series[series.length - 1];
  if (last.total > 0 && last.fail === last.total) return "失败";
  if (last.avg_ms == null) return null;
  return `${Math.round(last.avg_ms)} ms`;
}

function latestPoint(machine, key) {
  const series = machine.series[key] || [];
  return series.length ? series[series.length - 1] : null;
}

// Per-machine ISP toggle (2026-12-09): the enabled ISPs for a machine.
// machine.enabled_isps is null = all ISPs, or an array like ["unicom"].
function enabledIsps(machine) {
  const enabled = machine.enabled_isps;
  if (enabled == null) return ISPS;
  const wanted = new Set(enabled);
  return ISPS.filter((isp) => wanted.has(isp.key));
}

// PR9: latency numbers are 36px/800 in the ISP colour, with a 13px peak
// sub-line. latestMs stays (tests + overview use it); the card uses the
// raw last bucket so the peak is the true bucket max, never an average.
// Only enabled ISPs are shown (2026-12-09 ISP toggle); a disabled ISP
// has no number at all, its line just stops in the chart.
function currentValuesHtml(machine) {
  const parts = enabledIsps(machine).map((isp) => {
    const last = latestPoint(machine, isp.key);
    if (!last || last.avg_ms == null) {
      return `<span class="current-value" style="--swatch:${isp.color}"><span class="cv-label">${isp.name}</span><span class="cv-num cv-num-text">无采样</span><span class="cv-sub">—</span></span>`;
    }
    if (last.total > 0 && last.fail === last.total) {
      return `<span class="current-value" style="--swatch:${isp.color}"><span class="cv-label">${isp.name}</span><span class="cv-num cv-num-text">失败</span><span class="cv-sub">目标 TCP 连接失败</span></span>`;
    }
    const avg = Math.round(last.avg_ms);
    const max = last.max_ms == null ? avg : Math.round(last.max_ms);
    return `<span class="current-value" style="--swatch:${isp.color}"><span class="cv-label">${isp.name}</span><span class="cv-num-row"><span class="cv-num">${avg}</span><span class="cv-unit"> ms</span></span><span class="cv-sub">峰值 ${max} ms</span></span>`;
  }).join("");
  return `<p class="current-values">${parts}</p>`;
}

// PR9: one status word (with a 12px dot), never a dot alone.
// Only enabled ISPs count (2026-12-09 ISP toggle); a disabled ISP
// failing (or having no data) must not flag the machine.
function statusWord(machine) {
  if (machine.probe_paused) return { text: "已暂停", kind: "silent" };
  if (machine.offline) return { text: "离线", kind: "bad" };
  const latestFailed = enabledIsps(machine).some((isp) => {
    const series = machine.series[isp.key] || [];
    const last = series[series.length - 1];
    return last && last.total > 0 && last.fail === last.total;
  });
  if (latestFailed) return { text: "上报失败", kind: "bad" };
  return { text: "上报正常", kind: "ok" };
}

function routeVerdict(machine) {
  const rows = machine.backtrace?.rows || [];
  if (rows.length) return backtraceSummary(rows);
  return lineSummary(machine);
}

function machineCard(machine, index = 0, total = 1, targets = []) {
  const role = machine.role || "direct";
  const identityLine = identityMeta(machine);
  // Role-based measurement (2026-12-02): only direct machines have a
  // latency series. Landing/relay cards have no latency module at all —
  // no numbers, no chart. Styling is untouched.
  const measuresLatency = machine.schedule?.measures_latency !== false;
  // Per-machine ISP toggle (2026-12-09): which ISPs this machine
  // measures. Unchecking one stops its probes (and its writes) within
  // 10 s; the chart line just stops. The checkboxes save on change.
  const ispToggle = measuresLatency
    ? `<div class="isp-toggle">${ISPS.map((isp) => {
        const on = enabledIsps(machine).some((item) => item.key === isp.key);
        return `<label><input type="checkbox" data-isp-toggle="${esc(isp.key)}" data-machine="${esc(machine.id)}"${on ? " checked" : ""}>${isp.name}</label>`;
      }).join("")}<label>异常阈值 <input type="number" data-threshold data-machine="${esc(machine.id)}" data-prev="${esc(machine.anomaly_threshold_ms ?? 600)}" min="100" max="10000" step="50" value="${esc(machine.anomaly_threshold_ms ?? 600)}"> ms</label></div>`
    : "";
  const latency = measuresLatency
    ? `
    <section class="latency">
      ${ispToggle}
      ${currentValuesHtml(machine)}
      <div class="chart-host" data-chart="${esc(machine.id)}"></div>
    </section>`
    : "";
  const purity = showsPurity(role) ? purityHtml(machine) : "";
  const health = showsHealth(role) ? healthHtml(machine) : "";
  const route = showsRoute(role) ? routeHtml(machine) : "";
  const interconnect = showsInterconnect(role) ? interconnectHtml(machine) : "";
  // PR8 module 5: interconnect + route are one panel with one heading.
  // Bars, daypart dots, evening badge, verdict + exception chips and the
  // collapsed 12-row table are all unchanged inside it.
  const netRoute = (interconnect || route)
    ? `<section class="net-route"><h3>国际互联 · 回程</h3>${interconnect}${route}</section>`
    : "";
  const inventory = inventoryHtml(machine);
  // PR9 module 1, three zones: vendor + role + targets | IP:port + ITDOG
  // (a relay shows the route verdict here instead of an IP) | status word.
  const status = statusWord(machine);
  const targetLine = measuresLatency
    ? (targets || []).length
      ? (targets || []).map((target) => `${ispName(target.isp)} ${target.host}:${target.port ?? 80}`).join(" · ")
      : "还没有共用探测目标"
    : "";
  const targetLineHtml = measuresLatency
    ? `<span class="target-line" title="${esc(targetLine)}">探测目标 ${esc(targetLine)}</span>`
    : `<span class="target-line">不测三网延迟</span>`;
  const midLine = showsIp(role) ? identityLine : `回程：${esc(routeVerdict(machine))}`;
  const head = `
      <div class="card-head">
        <div class="head-left">
          <div class="card-sort">
            <span class="drag-handle" draggable="true" data-drag="${esc(machine.id)}" title="拖动排序" aria-label="拖动排序" role="button" tabindex="0">⠿</span>
            <button type="button" class="move-btn" data-move-up="${esc(machine.id)}" aria-label="上移" ${index === 0 ? "disabled" : ""}>↑</button>
            <button type="button" class="move-btn" data-move-down="${esc(machine.id)}" aria-label="下移" ${index === total - 1 ? "disabled" : ""}>↓</button>
            <button type="button" class="collapse-btn" data-collapse="${esc(machine.id)}" aria-label="${collapsedIds.has(machine.id) ? "展开" : "折叠"}" title="${collapsedIds.has(machine.id) ? "展开这台机器" : "折叠这台机器，只留一行"}">${collapsedIds.has(machine.id) ? "▸" : "▾"}</button>
          </div>
          <div class="card-title">
            <h2>${esc(machine.name)}</h2>
            <p class="head-sub"><span class="role-chip">${esc(roleName(role))}</span>${targetLineHtml}</p>
          </div>
        </div>
        <div class="head-mid">${midLine ? `<p class="identity-meta">${midLine}</p>` : ""}</div>
        <div class="head-status"><span class="status-dot ${status.kind}"></span><span class="status-text">${esc(status.text)}</span></div>
      </div>`;
  // PR8 module 6: the supporting footer becomes an explicit danger zone.
  // The delete flow is written out in three steps, the stop-probe command
  // lives in the card (folded, with a copy button), and the install
  // command stays folded below it. IP/ITDOG moved up to the identity
  // module; failure rate + last update stay as one quiet line here.
  const footerMeta = `失败率 ${esc(failRate(machine))} · 最后更新 ${esc(localTime(machine.last_seen_at))}`;
  const paused = Boolean(machine.probe_paused);
  const stopOpen = openStops.has(machine.id);
  const stopDoneHere = stopDone.has(machine.id);
  // PR9 module 6: three numbered steps, one button per step (never two
  // buttons side by side, so a tap cannot hit the wrong one). Delete is
  // grey and disabled until the probe is paused; pausing re-enables it
  // and resuming re-disables it. The stop-probe command folds, but its
  // copy button stays visible while folded.
  // The danger zone folds by default (2026-12-07): it does not need to
  // stay open. The pause state stays visible in the card header, so
  // folding it hides nothing the user needs at a glance.
  const footer = `
      <footer class="card-foot">
      <details class="danger-zone" data-machine="${esc(machine.id)}" ${openDanger.has(machine.id) ? "open" : ""}>
        <summary>⚠ 删除这台机器（危险操作）</summary>
        <div class="danger-steps">
          <div class="danger-step"><span class="step-num">①</span><span class="step-text">先点「暂停探测」，让这台机器停止上报数据。${paused ? ` <span class="step-done">已暂停 ✓</span>` : ""}</span><button type="button" data-pause="${esc(machine.id)}" data-paused="${paused ? "1" : "0"}">${paused ? "恢复探测" : "暂停探测"}</button></div>
          <div class="danger-step"><span class="step-num">②</span><span class="step-text">再点「删除机器」，把这台机器从面板上移除。${paused ? "" : ` <span class="step-hint">请先暂停探测</span>`}</span><button type="button" data-delete="${esc(machine.id)}" data-name="${esc(machine.name)}" ${paused ? "" : "disabled"}>删除机器</button></div>
          <div class="danger-step"><span class="step-num">③</span><span class="step-text">最后在机器上跑下面的停探针命令，彻底停掉探针。${stopDoneHere ? ` <span class="step-done">已完成 ✓ 探针已停</span>` : ""}</span></div>
        </div>
        <div class="stop-box" data-machine="${esc(machine.id)}">
          <div class="stop-head">
            <button type="button" class="stop-toggle" data-stop-toggle="${esc(machine.id)}" aria-expanded="${stopOpen ? "true" : "false"}">③ 停探针命令：删机器后在机器上跑一次 <span class="caret">${stopOpen ? "▴" : "▾"}</span></button>
            <button type="button" data-copy-stop="${esc(machine.id)}">复制</button>
          </div>
          <div class="stop-body" ${stopOpen ? "" : "hidden"}>
            <p class="hint">在机器终端粘贴后按回车即可，不用改任何内容。</p>
            <input class="stop-cmd" readonly value="${esc(STOP_CMD)}" />
            <p class="hint">验证：再跑 ls ~/.j16tanzhen，显示“没有那个文件或目录”就是停干净了。</p>
            <div class="actions"><button type="button" data-stop-done="${esc(machine.id)}">${stopDoneHere ? "已完成 ✓ 探针已停" : "我已在机器上跑完"}</button></div>
          </div>
        </div>
      </details>
      ${installHtml(machine)}
      <p class="footer-meta">${footerMeta}</p>
      </footer>`;
  // Card order (PR9, user-confirmed, unchanged from PR8): identity
  // (vendor/role/status + IP) -> machine + package (name + expiry visible,
  // the rest folded) -> latency numbers + chart (direct only; landing
  // and relay have no latency module) -> purity (its own module)
  // -> health (direct only; status chip + 4 numbers, 24 h abnormals)
  // -> interconnect + route (one panel) -> delete/pause danger zone.
  // Latency numbers and chart styling are untouched.
  return `<article class="card${collapsedIds.has(machine.id) ? " collapsed" : ""}" data-machine-id="${esc(machine.id)}">${head}${inventory}${latency}${purity}${health}${netRoute}${footer}</article>`;
}

function showsHealth(role) {
  return role === "direct";
}

function showsIp(role) {
  return role !== "relay";
}

function showsPurity(role) {
  return role !== "relay";
}

function showsRoute(role) {
  return role !== "landing";
}

function showsInterconnect(role) {
  // Role-based measurement (2026-12-02): interconnect is measured for
  // every role on the weekly cadence, so it is shown for every role.
  return role === "direct" || role === "relay" || role === "landing";
}

// "上次测 / 下次" line for the purity and interconnect modules. No new
// styling: it reuses the existing .hint class and localTime format.
function scheduleLine(machine, kind) {
  const schedule = machine.schedule || {};
  if (kind === "purity") {
    if (schedule.measures_purity === false) return "";
    const last = schedule.purity_last ? localTime(schedule.purity_last) : "还没测过";
    const next = schedule.purity_next ? localTime(schedule.purity_next) : "待测";
    return `<p class="hint">纯净度每天测一次 · 上次测 ${esc(last)} · 下次 ${esc(next)}</p>`;
  }
  const last = schedule.interconnect_last ? localTime(schedule.interconnect_last) : "还没测过";
  const next = schedule.interconnect_next ? localTime(schedule.interconnect_next) : "待测";
  return `<p class="hint">国际互联每周测一次 · 上次测 ${esc(last)} · 下次 ${esc(next)}</p>`;
}

// Interconnect as a visual: 5 regions as horizontal bars, sorted fastest
// first, bar length (and the fastest region's colour) encoding the discrete
// point value — not a time series, so bars are appropriate here, unlike the
// latency chart. Dayparts are dots: filled = measured, hollow = not yet.
const DAYPART_LABELS = { morning: "早间", afternoon: "午间", evening: "晚高峰", late: "深夜" };

function interconnectHtml(machine) {
  const info = machine.interconnect;
  if (!info || info.pending) {
    return `<div class="interconnect"><p class="hint">等待第一次国际互联探测。</p><p class="hint ic-method">VPS → Vultr 测速点 TCP 443，每时段 12 次取平均；不是测网站/测速。</p>${scheduleLine(machine, "interconnect")}</div>`;
  }
  const regions = (info.regions || []).slice().sort((a, b) => {
    if (typeof a.avg_ms !== "number") return 1;
    if (typeof b.avg_ms !== "number") return -1;
    return a.avg_ms - b.avg_ms;
  });
  const max = Math.max(0, ...regions.map((r) => (typeof r.avg_ms === "number" ? r.avg_ms : 0)));
  // PR9: five regions side by side in five equal columns — label on top,
  // a 20px value with a coloured dot in the middle, the bar underneath.
  // (No min–max is in the payload, so the bar still encodes the value;
  // the backend would have to send min/max for a third line.)
  const bars = regions.map((region, index) => {
    const ok = typeof region.avg_ms === "number";
    const width = ok && max > 0 ? Math.max(4, Math.round((region.avg_ms / max) * 100)) : 0;
    const cls = !ok ? "failed" : index === 0 ? "fastest" : "";
    const dotCls = !ok ? "failed" : region.avg_ms < 150 ? "good" : region.avg_ms <= 250 ? "warn" : "bad";
    const val = ok ? `<span class="ic-val">${Math.round(region.avg_ms)}</span><span class="ic-unit"> ms</span>` : `<span class="ic-val">失败</span>`;
    return `<div class="ic-row ${cls}"><span class="ic-label">${esc(region.label)}</span><span class="ic-val-row"><span class="ic-dot ${dotCls}"></span>${val}</span><span class="ic-track"><span class="ic-fill" style="width:${width}%"></span></span></div>`;
  }).join("");
  const measured = new Set(info.dayparts || []);
  const dots = Object.entries(DAYPART_LABELS).map(([id, label]) => `<span class="daypart-dot${measured.has(id) ? " measured" : ""}"><span class="dot"></span>${esc(label)}</span>`).join("");
  const hint = info.hint ? `<span class="ic-hint-badge">⚠ ${esc(String(info.hint).replace(/。$/, ""))}</span>` : "";
  // Compact (2026-12-07): no h4 — the section heading already says
  // 国际互联 · 回程. The method line shares the daypart row instead of
  // taking its own line.
  return `<div class="interconnect">
    <div class="ic-bars">${bars}</div>
    <div class="ic-foot"><span class="daypart-dots">${dots}</span><span class="hint ic-method">VPS → Vultr 测速点 TCP 443，每时段 12 次取平均；不是测网站/测速。</span>${hint}</div>
    ${scheduleLine(machine, "interconnect")}
  </div>`;
}

function backtraceSummary(rows) {
  const good = rows.filter((row) => /优质线路/.test(row.result || "")).length;
  const exceptions = rows.filter((row) => /超时|失败|无结果/.test(row.result || ""));
  // Exception rows get their own chips on the summary line (see routeHtml),
  // so they are not double-reported here.
  const rest = !exceptions.length && good < rows.length
    ? `，其余 ${rows.length - good} 条见下表`
    : "";
  return `${good}/${rows.length} 优质${rest}`;
}

function backtraceExceptions(rows) {
  return rows.filter((row) => /超时|失败|无结果/.test(row.result || ""));
}

function routeHtml(machine) {
  const report = machine.backtrace;
  if (report && Array.isArray(report.rows) && report.rows.length) {
    const rows = orderedBacktrace(report.rows).map((row) => `
      <tr${/超时|失败|无结果/.test(row.result || "") ? ' class="exception-row"' : ""}><td>${esc(row.city)}</td><td>${esc(ispName(row.isp))}</td><td>${esc(row.ip)}</td><td>${esc(row.result)}</td></tr>`).join("");
    const exceptions = backtraceExceptions(report.rows);
    const exceptionChips = exceptions.map((row) => `<span class="chip exception-chip">⚠ ${esc(row.city)}${esc(ispName(row.isp))} ${esc(row.result)}</span>`).join("");
    // Compact (2026-12-07): no h4 — the section heading already says
    // 国际互联 · 回程. The verdict and the sample time share one line.
    return `<div class="route">
      <p class="route-verdict">${esc(backtraceSummary(report.rows))}<span class="route-time">${esc(localTime(report.sampled_at))}</span>${exceptionChips ? ` ${exceptionChips}` : ""}</p>
      <details class="backtrace-details"><summary>全部 ${report.rows.length} 行回程</summary>
      <table class="backtrace-table"><thead><tr><th>地区</th><th>运营商</th><th>目标</th><th>回程</th></tr></thead><tbody>${rows}</tbody></table>
      </details></div>`;
  }
  const routes = ISPS.map((isp) => ({ isp, sample: machine.routes?.[isp.key] })).filter((item) => item.sample);
  if (!routes.length) {
    return `<div class="route"><p class="hint">${esc(routeStatusText(machine.route_status))}</p></div>`;
  }
  return `<div class="route">${routes.map(({ isp, sample }) => `
    <p><strong>${isp.name}</strong> ${esc(lineQuality(sample.line_label))} · ${esc(localTime(sample.sampled_at))}</p>
    <details><summary>实测跳点</summary><ol>${(sample.hops || []).map((hop) => `<li>${esc(hopText(hop))}</li>`).join("")}</ol></details>`).join("")}</div>`;
}

function orderedBacktrace(rows) {
  const cities = ["北京", "上海", "广州", "成都"];
  const rank = new Map();
  cities.forEach((city, cityIndex) => {
    ISPS.forEach((isp, ispIndex) => rank.set(`${city}:${isp.key}`, cityIndex * 3 + ispIndex));
  });
  return rows.slice().sort((a, b) => (rank.get(`${a.city}:${a.isp}`) ?? 99) - (rank.get(`${b.city}:${b.isp}`) ?? 99));
}

function routeStatusText(status) {
  if (status === "missing_tool") return "没有 backtrace 程序，所以还没有回程结果。重新执行安装命令会下载官方 v1.0.8。延迟上报不受影响。";
  if (status === "permission") return "backtrace 没有权限发送 ICMP，通常需要 root 或 cap_net_raw。这不是缺少 traceroute。延迟上报不受影响。";
  if (status === "unsupported") return "这次回程探测方式不可用。重新执行安装命令后会改用 backtrace。延迟上报不受影响。";
  if (status === "failed") return "backtrace 已运行，但这次没有得到回程结果。延迟上报不受影响。";
  if (status === "empty") return "backtrace 已运行，没有解析到北京、上海、广州、成都的三网结果。";
  return "等待探针第一次回程探测。";
}

function lineQuality(label) {
  if (!label) return "未知";
  return label.split(",").map((part) => {
    if (part === "CN2" || part === "9929" || part === "CMIN2") return `${part} 优质`;
    if (part === "163" || part === "4837" || part === "CMI") return `${part} 普通`;
    return part;
  }).join("、");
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
  if (role === "relay") return "中转：不测延迟和 IP，只看回程和国际互联。";
  if (role === "landing") return "落地：不测延迟和回程，IP 每天测，国际互联每周测。";
  return "直连：延迟 60 秒测，IP 每天测，回程和国际互联照常。";
}

function overviewTable(data) {
  const rows = data.machines
    .map((machine, index) => {
      const cells = ISPS.map((isp) => `<td class="lat-cell" style="--swatch:${isp.color}">${esc(latestText(machine.series[isp.key] || []))}</td>`).join("");
      const role = machine.role || "direct";
      const purityCell = showsPurity(role) ? esc(purityText(machine)) : "—";
      const lineCell = showsRoute(role) ? esc(lineSummary(machine)) : "—";
      const interconnectCell = esc(interconnectSummary(machine));
      const ipCell = showsIp(role)
        ? `${esc(machine.public_ipv4 || "—")}<div>${itdogHtml(machine)}</div>`
        : "—";
      return `<tr><td>${esc(machine.name)} <span class="role-chip">${esc(roleName(role))}</span> <button type="button" class="move-btn" data-move-up="${esc(machine.id)}" aria-label="上移" ${index === 0 ? "disabled" : ""}>↑</button><button type="button" class="move-btn" data-move-down="${esc(machine.id)}" aria-label="下移" ${index === data.machines.length - 1 ? "disabled" : ""}>↓</button>${installHtml(machine)}</td>${cells}<td>${lineCell}</td><td>${interconnectCell}</td><td>${purityCell}</td><td>${esc(statusText(machine))}</td><td>${esc(failRate(machine))}</td><td>${esc(localTime(machine.last_seen_at))}</td><td>${ipCell}</td></tr>`;
    })
    .join("");
  return `
    <div class="card" style="overflow:auto">
      <table>
        <thead><tr><th>机器</th><th>电信</th><th>联通</th><th>移动</th><th>回程</th><th>国际互联</th><th>纯净度</th><th>状态</th><th>失败率</th><th>最后更新</th><th>公网 IP</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function machineMeta(machine) {
  const ip = machine.public_ipv4 ? `${machine.public_ipv4}:${machine.check_port ?? 443}` : "未记录公网 IPv4";
  return `公网 ${esc(ip)}`;
}

// PR8: the identity line under the vendor name — the machine's own public
// IP:port plus the ITDOG link (never for a relay, same rule as before).
// The shared TCP targets live in the page legend and in the
// "机器和探测目标" admin section at the top of the page.
function identityMeta(machine) {
  if (!showsIp(machine.role || "direct")) return "";
  return `<span class="identity-ip">${machineMeta(machine)}</span> · ${itdogHtml(machine)}`;
}

function itdogHtml(machine) {
  if (!machine.public_ipv4) return `<span class="meta">无 ITDOG 链接</span>`;
  const port = machine.check_port ?? 443;
  const href = `https://www.itdog.cn/tcping/${encodeURIComponent(machine.public_ipv4)}:${port}`;
  return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">ITDOG TCP Ping</a>`;
}

// Purity as a visual: a 0-100 score dial (a rating, so a gauge IS the right
// visual here — unlike latency, which must stay a chart), coloured by band,
// plus quiet fact chips. Every field from purityLines is kept.
function purityBandColor(score) {
  if (score <= 25) return "var(--ok)";
  if (score <= 50) return "var(--accent-strong)";
  if (score <= 75) return "var(--warn)";
  return "var(--bad)";
}

// PR9: purity is the card's focus module — a 104px dial (the 48px one
// was a decoration, and the 144px one was shrunk in the 2026-12-07
// compact pass), a 28px score, a 17px verdict word, and a right
// column with IP / ASN / location, tag chips (capped at 6, +N) and three
// small indicators. The whole module jumps to IPpure on click.
// NOTE on DESIGN.md §2.4: its ≥80-green / <50-red thresholds assume a
// score where high = clean, but this panel's fraud_score is the opposite
// (low = clean, "越低越干净"). The existing band mapping is kept
// (≤25 较干净 / ≤50 一般 / ≤75 偏高 / >75 高风险) so good and bad are
// never inverted; only the sizes and layout change here.
function purityHtml(machine) {
  const purity = machine.purity || {};
  const detail = purity.detail || {};
  const lines = purityLines(machine);
  const score = purity.fraud_score;
  if (score == null) {
    return `<section class="purity purity-top"><h3>纯净度</h3><div class="chips">${lines.map((line) => `<span class="chip">${esc(line)}</span>`).join("")}</div>${scheduleLine(machine, "purity")}<a class="purity-link" href="https://ippure.com/" target="_blank" rel="noopener noreferrer">在 IPpure 查看完整报告 ↗</a></section>`;
  }
  const ip = detail.ip || purity.ip || "";
  const residential = flag(detail.isResidential ?? purity.is_residential);
  const broadcast = flag(detail.isBroadcast ?? purity.is_broadcast);
  const asn = detail.asn || purity.asn;
  const org = detail.asOrganization || purity.as_organization;
  const geo = [detail.country || detail.countryCode, detail.city].filter(Boolean).join(" ");
  // Tags, not yes/no: each IP attribute is one tag. A non-residential IP
  // is a datacenter IP (机房); a non-broadcast IP is a native one (原生).
  // The score lives only in the dial — the old 欺诈分/住宅/广播 metric
  // row repeated it and is gone. ASN, schedule and the IPpure link fold.
  const tags = [];
  if (residential === true) tags.push("住宅");
  else if (residential === false) tags.push("机房");
  if (broadcast === true) tags.push("广播");
  else if (broadcast === false) tags.push("原生");
  const band = purityBand(score);
  const color = purityBandColor(score);
  const frac = Math.max(0, Math.min(100, Number(score))) / 100;
  const circ = 2 * Math.PI * 62;
  const dash = (frac * circ).toFixed(1);
  const asnLine = asn ? `<p class="purity-asn"><span class="purity-fact-label">ASN</span> ${esc([asn, org].filter(Boolean).join(" "))}</p>` : "";
  return `<section class="purity purity-top"><h3>纯净度</h3>
    <div class="purity-main">
      <div class="purity-left">
        <div class="purity-dial" style="--band:${color}" role="img" aria-label="纯净度分数 ${esc(formatScore(score))}，${esc(band)}">
          <svg viewBox="0 0 160 160" width="104" height="104" aria-hidden="true">
            <circle cx="80" cy="80" r="62" fill="none" stroke="var(--line)" stroke-width="10" />
            <circle cx="80" cy="80" r="62" fill="none" stroke="${color}" stroke-width="10" stroke-linecap="round"
              stroke-dasharray="${dash} ${circ.toFixed(1)}" transform="rotate(-90 80 80)" />
          </svg>
          <span class="purity-score">${esc(formatScore(score))}<span class="purity-per">/100</span></span>
        </div>
        <div class="purity-verdict"><span class="purity-band">${esc(band)}</span><span class="purity-note">越低越干净</span></div>
      </div>
      <div class="purity-right">
        <div class="purity-facts-top">
          <span class="purity-fact"><span class="purity-fact-label">IP</span><button type="button" class="purity-ip" data-copy-ip="${esc(ip)}" title="点一下复制 IP">${esc(ip || "—")}</button></span>
          <span class="purity-fact"><span class="purity-fact-label">位置</span><span class="purity-fact-value">${esc(geo || "—")}</span></span>
        </div>
        ${tags.length ? `<div class="purity-facts">${tags.map((tag) => `<span class="chip">${esc(tag)}</span>`).join("")}</div>` : ""}
        <details class="purity-more"><summary>更多信息</summary>
          ${asnLine}
          ${scheduleLine(machine, "purity")}
          <a class="purity-link" href="https://ippure.com/" target="_blank" rel="noopener noreferrer">在 IPpure 查看完整报告 ↗</a>
        </details>
      </div>
    </div>
  </section>`;
}

// Health (attack detection, 2026-12-07): direct machines only. One
// line when normal (status chip + 4 small numbers); the chip turns
// red/yellow/orange when abnormal and the offending number turns red.
// The 24 h abnormal record is a folded list — no load chart, load is
// an auxiliary signal, not the star.
const HEALTH_STATUS_TEXT = {
  normal: "正常",
  attack: "疑似被打",
  congested: "线路拥堵",
  scanning: "正在被扫",
  load: "负载异常",
};
const HEALTH_STATUS_KIND = {
  normal: "ok",
  attack: "bad",
  congested: "soon",
  scanning: "scan",
  load: "soon",
};

function formatBps(bps) {
  if (bps == null) return "—";
  if (bps >= 1_000_000_000) return `${(bps / 1_000_000_000).toFixed(1)} Gbps`;
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  if (bps >= 1_000) return `${(bps / 1_000).toFixed(0)} Kbps`;
  return `${bps} bps`;
}

function healthHtml(machine) {
  const health = machine.health;
  if (!health || !health.detail) return "";
  const detail = health.detail;
  const status = health.status || "normal";
  const statusText = HEALTH_STATUS_TEXT[status] || "正常";
  const kind = HEALTH_STATUS_KIND[status] || "ok";
  const cpu = detail.peak_cpu;
  const netPeak = Math.max(detail.peak_net_in_bps || 0, detail.peak_net_out_bps || 0);
  const conns = detail.peak_tcp_conns;
  const failed = detail.failed_logins_5min;
  const num = (label, value, over) =>
    `<span class="purity-metric"><span class="purity-fact-label">${esc(label)}</span><span class="purity-metric-value${over ? " health-bad" : ""}">${esc(value)}</span></span>`;
  const numbers = [
    num("CPU", cpu == null ? "—" : `${Math.round(cpu)}%`, cpu != null && cpu > 90),
    num("带宽", formatBps(netPeak), netPeak > 100_000_000),
    num("连接数", conns == null ? "—" : String(conns), conns != null && conns > 1000),
    num("失败登录", failed == null ? "—" : `${failed} / 5分`, failed != null && failed > 50),
  ].join("");
  let summary = "";
  if (status !== "normal") {
    const parts = [];
    if (cpu != null && cpu > 90) parts.push(`CPU 峰值 ${Math.round(cpu)}%`);
    if (netPeak > 100_000_000) parts.push(`带宽峰值 ${formatBps(netPeak)}`);
    if (conns != null && conns > 1000) parts.push(`连接数 ${conns}`);
    if (failed != null && failed > 50) parts.push(`5 分钟失败登录 ${failed} 次`);
    const started = detail.first_crossing_ts
      ? localTime(new Date(detail.first_crossing_ts * 1000).toISOString())
      : null;
    summary = `<p class="health-summary">${esc(parts.join("，") || statusText)}${started ? ` · 自 ${esc(started)}` : ""}</p>`;
  }
  const events = machine.health_events || [];
  // Split (2026-12-08): line congestion and machine over-threshold are
  // two different causes, so they get two separate 24 h lists. Congested
  // is a pure line event (latency bad, machine fine). Attack and scanning
  // are machine events (the machine is over threshold or being hit).
  const lineEvents = events.filter((event) => event.status === "congested");
  const machineEvents = events.filter((event) => event.status === "attack" || event.status === "scanning" || event.status === "load");
  // Cap the rendered list (2026-12-28): a badly congested machine can
  // produce 1500+ episodes a day; rendering them all is unreadable and
  // heavy. Totals in the header still cover the full 24 h.
  const EVENT_LIST_CAP = 50;
  const eventLines = (list) => list.slice(0, EVENT_LIST_CAP).map((event) => {
    const peak = event.peak || {};
    const peakText = [];
    if (peak.peak_cpu != null) peakText.push(`CPU ${Math.round(peak.peak_cpu)}%`);
    const peakNet = Math.max(peak.peak_net_in_bps || 0, peak.peak_net_out_bps || 0);
    if (peakNet) peakText.push(`带宽 ${formatBps(peakNet)}`);
    if (peak.peak_tcp_conns != null) peakText.push(`连接 ${peak.peak_tcp_conns}`);
    if (peak.failed_logins_5min != null) peakText.push(`失败登录 ${peak.failed_logins_5min}`);
    const dur = event.ended_at
      ? Math.max(0, Math.round((new Date(event.ended_at).getTime() - new Date(event.started_at).getTime()) / 1000))
      : null;
    const durText = dur == null ? "进行中" : dur >= 60 ? `持续 ${Math.round(dur / 60)} 分钟` : `持续 ${dur} 秒`;
    const roundsText = event.exceed_rounds ? ` · 超阈值 ${event.exceed_rounds} 轮` : "";
    return `<li>${esc(localTime(event.started_at))} · ${esc(HEALTH_STATUS_TEXT[event.status] || event.status)} · ${esc(peakText.join("，") || "—")} · ${esc(durText)}${esc(roundsText)}</li>`;
  }).join("") + (list.length > EVENT_LIST_CAP ? `<li>仅显示最近 ${EVENT_LIST_CAP} 条，共 ${list.length} 次</li>` : "");
  // Headline stability number (2026-12-26): total over-threshold
  // samples in 24 h (each 10 s round over 600 ms is +1), with the
  // episode count beside it for detail.
  const lineExceedRounds = lineEvents.reduce((sum, event) => sum + (event.exceed_rounds || 0), 0);
  const eventsHtml = lineEvents.length || machineEvents.length
    ? `${lineEvents.length ? `<details class="health-events"><summary>24 小时异常线路记录（超阈值 ${lineExceedRounds} 轮 · ${lineEvents.length} 次）</summary><ul>${eventLines(lineEvents)}</ul></details>` : ""}${machineEvents.length ? `<details class="health-events"><summary>24 小时机器异常记录（${machineEvents.length}）</summary><ul>${eventLines(machineEvents)}</ul></details>` : ""}`
    : `<p class="health-events-empty">24 小时内无异常</p>`;
  return `<section class="health"><h3>机器状态</h3>
    <div class="health-main">
      <span class="note ${kind}">${esc(statusText)}</span>
      <div class="health-nums">${numbers}</div>
    </div>
    ${summary}
    ${eventsHtml}
  </section>`;
}

function purityText(machine) {
  return purityLines(machine).join(" · ");
}

function purityLines(machine) {
  const purity = machine.purity || {};
  const detail = purity.detail || {};
  if (!purity.reported_at && purity.fraud_score == null && !detail.ip) return ["等待第一次纯净度结果"];
  const lines = [];
  const ip = detail.ip || purity.ip;
  if (ip) lines.push(`IP ${ip}`);
  if (purity.fraud_score != null) lines.push(`分数 ${formatScore(purity.fraud_score)}（${purityBand(purity.fraud_score)}，越低越干净）`);
  const residential = flag(detail.isResidential ?? purity.is_residential);
  const broadcast = flag(detail.isBroadcast ?? purity.is_broadcast);
  if (residential === true) lines.push("住宅");
  else if (residential === false) lines.push("机房");
  if (broadcast === true) lines.push("广播");
  else if (broadcast === false) lines.push("原生");
  const asn = detail.asn || purity.asn;
  const org = detail.asOrganization || purity.as_organization;
  if (asn || org) lines.push(`ASN ${[asn, org].filter(Boolean).join(" ")}`);
  const geo = [detail.country || detail.countryCode, detail.city].filter(Boolean).join(" ");
  if (geo) lines.push(geo);
  if (!lines.length) lines.push("已收到上报，官方接口没有可显示的字段");
  return lines;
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
  if (machine.probe_paused) notes.push({ kind: "silent", text: "探测已暂停" });
  else if (machine.offline) notes.push({ kind: "silent", text: "探针长时间未上报" });
  const points = allPoints(machine);
  if (points.length === 0) notes.push({ kind: "gap", text: "历史数据缺失" });
  const latestFailed = ISPS.some((isp) => {
    const series = machine.series[isp.key] || [];
    const last = series[series.length - 1];
    return last && last.total > 0 && last.fail === last.total;
  });
  if (latestFailed) notes.push({ kind: "fail", text: "探针已上报，但目标 TCP 连接失败" });
  if (machine.inventory?.expiry_mark === "expired") notes.push({ kind: "expired", text: "已经到期" });
  else if (machine.inventory?.expiry_mark === "soon") notes.push({ kind: "soon", text: "30 天内到期" });
  if (!machine.probe_paused && !machine.offline && points.length > 0 && !latestFailed) {
    notes.push({ kind: "ok", text: "上报正常" });
  }
  return notes;
}

async function toggleProbe(id, paused) {
  const result = await api(`/api/admin/machines/${id}/probe`, {
    method: "POST",
    body: JSON.stringify({ paused: !paused }),
  });
  if (!result.response.ok) formError = errorText(result.data.error);
  skipCapture = true;
  refresh(true);
}

// Per-machine ISP toggle (2026-12-09): collect the checked ISPs on this
// card and save them. All checked saves null (= all ISPs); none checked
// saves an empty array (= measure no latency). On failure the checkbox
// is flipped back at once so the failure is visible where it happened,
// instead of the toggle looking saved until a refresh reverts it.
async function toggleIsp(machineId, box) {
  const card = document.querySelector(`.card[data-machine-id="${machineId}"]`);
  const boxes = card ? [...card.querySelectorAll("input[data-isp-toggle]")] : [];
  const enabled = boxes.filter((item) => item.checked).map((item) => item.dataset.ispToggle);
  const result = await api(`/api/admin/machines/${machineId}/isps`, {
    method: "PUT",
    body: JSON.stringify({ enabled_isps: enabled.length === ISPS.length ? null : enabled }),
  });
  if (!result.response.ok) {
    if (box) box.checked = !box.checked;
    formError = errorText(result.data.error);
  }
  skipCapture = true;
  refresh(true);
}

// Per-machine anomaly threshold (2026-12-28): save the typed value;
// on failure restore the previous value at once, like the ISP toggle.
async function saveThreshold(machineId, input) {
  const value = Number(input.value);
  if (!Number.isInteger(value) || value < 100 || value > 10000) {
    input.value = input.dataset.prev;
    formError = "异常阈值需为 100–10000 的整数毫秒";
    skipCapture = true;
    refresh(true);
    return;
  }
  const result = await api(`/api/admin/machines/${machineId}/threshold`, {
    method: "PUT",
    body: JSON.stringify({ anomaly_threshold_ms: value }),
  });
  if (!result.response.ok) {
    input.value = input.dataset.prev;
    formError = errorText(result.data.error);
  }
  skipCapture = true;
  refresh(true);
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
  const rows = machine.backtrace?.rows || [];
  if (rows.length) return orderedBacktrace(rows).map((row) => `${row.city}${ispName(row.isp)} ${row.result}`).join(" · ");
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
    invalid_inventory: "套餐信息无效。请检查日期、费用和文字。",
    invalid_route: "线路跳点无效。",
    invalid_order: "排序无效：机器列表不完整或有未知机器。",
    invalid_pause: "暂停状态无效。",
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
