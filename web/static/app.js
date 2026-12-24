const $ = (id) => document.getElementById(id);
const CIRC = 2 * Math.PI * 52;

function fmtBytes(n) {
  if (!Number.isFinite(n)) return "–";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0, v = n;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return (i === 0 ? v.toFixed(0) : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)) + " " + units[i];
}
function fmtUptime(s) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return "UI up " + (d ? d + "d " : "") + (h ? h + "h " : "") + m + "m";
}
function setLive(state) {
  const pill = $("live-pill");
  pill.classList.toggle("live", state === "live");
  pill.classList.toggle("down", state === "down");
  $("live-text").textContent = state === "live" ? "Live" : state === "down" ? "Disconnected" : "Connecting";
}

function render(s) {
  const d = s.disk;
  $("subtitle").textContent = s.hostname + " · advertised as " + s.advertisedModel;
  $("disk-path").textContent = d.path;
  $("used-pct").textContent = d.totalBytes ? Math.round(d.usedPercent) + "%" : "–";
  $("used-bytes").textContent = fmtBytes(d.usedBytes);
  $("free-bytes").textContent = fmtBytes(d.freeBytes);
  $("total-bytes").textContent = fmtBytes(d.totalBytes);
  $("fs-type").textContent = d.fsType || "–";
  const frac = d.totalBytes ? d.usedBytes / d.totalBytes : 0;
  $("ring-fg").style.strokeDashoffset = String(CIRC * (1 - frac));
  $("ring-fg").style.stroke = frac > 0.9 ? "var(--bad)" : frac > 0.75 ? "var(--warn)" : "var(--accent)";
  $("bar-fill").style.width = (frac * 100).toFixed(1) + "%";
  $("disk-note").textContent = !d.exists
    ? "Share folder is missing. Run volume setup."
    : d.isVolume
      ? "Mounted from " + d.mountPoint + (d.writable ? "" : " · not writable")
      : "Using the container filesystem (no separate volume detected)" + (d.writable ? "" : " · not writable");

  for (const k of ["smbd", "nmbd", "avahi"]) {
    const el = $("svc-" + k);
    el.classList.toggle("ok", !!s.services[k]);
    el.classList.toggle("bad", !s.services[k]);
  }
  $("uptime").textContent = fmtUptime(s.uptimeSeconds);
  $("smb-sessions").textContent = s.smb.available ? String(s.smb.sessions) : "n/a";
  const clients = s.smb.clients || [];
  $("smb-backups").textContent = s.smb.available ? String(clients.filter((c) => c.backupsOpen).length) : "n/a";
  renderClients(s.smb.available, clients);
  if (Array.isArray(s.recentActivity)) renderActivity(s.recentActivity);
  $("smb-url").textContent = s.smbUrl;
  $("tm-user").textContent = s.user;

  const badge = $("volume-badge");
  const ready = d.exists && d.writable;
  const noDrive = d.driveAttached === false;
  const lb = $("last-backup");
  lb.hidden = noDrive;
  if (!noDrive) {
    const b = s.lastBackup;
    $("last-backup-value").textContent = b
      ? new Date(b.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) + " · " + b.name
      : "No backups yet";
  }
  $("drive-warning").hidden = !noDrive;
  if (noDrive && ready) {
    badge.textContent = "No drive attached";
    badge.classList.remove("ok");
    badge.classList.add("warn");
  } else {
    badge.textContent = ready ? "Ready" : "Needs setup";
    badge.classList.toggle("ok", ready);
    badge.classList.toggle("warn", !ready);
  }
}

function clientLabel(c) {
  return c.hostname || c.clientIp || c.remoteMachine || "unknown device";
}
function fmtSince(iso) {
  if (!iso) return "";
  const secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (secs < 60) return secs + "s";
  if (secs < 3600) return Math.floor(secs / 60) + "m";
  return Math.floor(secs / 3600) + "h " + Math.floor((secs % 3600) / 60) + "m";
}
function renderClients(available, clients) {
  const list = $("clients-list"), empty = $("clients-empty"), badge = $("clients-badge");
  badge.textContent = available ? clients.length + " connected" : "unavailable";
  badge.classList.toggle("ok", available && clients.length > 0);
  $("tab-devices-count").textContent = available ? String(clients.length) : "–";
  if (!available || !clients.length) {
    list.hidden = true;
    empty.hidden = false;
    empty.textContent = available ? "No devices connected." : "Connection status is unavailable.";
    return;
  }
  empty.hidden = true;
  list.hidden = false;
  list.innerHTML = "";
  for (const c of clients) {
    const li = document.createElement("li");
    const icon = document.createElement("div");
    icon.className = "client-icon";
    icon.textContent = "💻";
    const main = document.createElement("div");
    main.className = "client-main";
    const title = document.createElement("strong");
    title.textContent = clientLabel(c);
    const sub = document.createElement("span");
    sub.className = "muted small";
    sub.textContent = [c.clientIp && c.clientIp !== clientLabel(c) ? c.clientIp : null, "user " + c.username, c.dialect, "session " + c.sessionId].filter(Boolean).join(" · ");
    main.append(title, sub);
    const meta = document.createElement("div");
    meta.className = "client-meta";
    const tag = document.createElement("span");
    tag.className = "tag" + (c.backupsOpen ? " ok" : "");
    tag.textContent = c.backupsOpen ? "backups open" : (c.shares.length ? c.shares.join(", ") : "no share open");
    const since = document.createElement("span");
    since.className = "muted small";
    since.textContent = c.connectedAt ? "connected " + fmtSince(c.connectedAt) + " · " + new Date(c.connectedAt).toLocaleTimeString() : "";
    meta.append(tag, since);
    li.append(icon, main, meta);
    list.appendChild(li);
  }
}
let activityCache = [];
function renderActivity(items, flashFirst) {
  activityCache = items;
  const list = $("activity-list"), empty = $("activity-empty");
  if (!items.length) { list.hidden = true; empty.hidden = false; return; }
  empty.hidden = true;
  list.hidden = false;
  list.innerHTML = "";
  items.slice(0, 10).forEach((e, i) => {
    const li = document.createElement("li");
    if (flashFirst && i === 0) li.className = "flash";
    const ev = document.createElement("span");
    ev.className = "ev " + e.event;
    ev.textContent = e.event === "connected" ? "Connected" : "Disconnected";
    const who = document.createElement("span");
    who.textContent = clientLabel(e.client) + " (" + e.client.username + ")";
    const when = document.createElement("span");
    when.className = "muted small";
    when.textContent = new Date(e.at).toLocaleTimeString();
    li.append(ev, who, when);
    list.appendChild(li);
  });
}

async function loadBackups() {
  const tbody = document.querySelector("#backups-table tbody");
  try {
    const list = await (await fetch("/api/backups")).json();
    if (!list.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="muted">No backups yet.</td></tr>';
      return;
    }
    tbody.innerHTML = "";
    for (const b of list) {
      const tr = document.createElement("tr");
      const mod = b.modified ? new Date(b.modified).toLocaleString() : "–";
      for (const v of [b.name, b.kind === "other" ? "file/folder" : b.kind, fmtBytes(b.bytes), mod]) {
        const td = document.createElement("td");
        td.textContent = v;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
  } catch {
    tbody.innerHTML = '<tr><td colspan="4" class="muted">Could not load backups.</td></tr>';
  }
}

let ws, retry = 1000, backupTick = 0;
function connect() {
  setLive("connecting");
  ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws");
  ws.onopen = () => { retry = 1000; setLive("live"); };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "stats") {
      render(msg.data);
      if (backupTick++ % 15 === 0) loadBackups();
    } else if (msg.type === "activity") {
      renderActivity(msg.data || []);
    } else if (msg.type === "connection") {
      renderActivity([msg.data, ...activityCache.filter((e) => !(e.at === msg.data.at && e.event === msg.data.event && e.client.sessionId === msg.data.client.sessionId))], true);
    }
  };
  ws.onclose = () => { setLive("down"); setTimeout(connect, retry); retry = Math.min(retry * 2, 15000); };
  ws.onerror = () => ws.close();
}

$("setup-btn").addEventListener("click", async () => {
  const btn = $("setup-btn");
  btn.disabled = true;
  btn.textContent = "Setting up…";
  const steps = $("setup-steps");
  try {
    const res = await fetch("/api/setup", { method: "POST" });
    const data = await res.json();
    steps.hidden = false;
    steps.innerHTML = "";
    for (const s of data.steps) {
      const li = document.createElement("li");
      li.className = s.warning ? "warn" : s.ok ? "ok" : "bad";
      li.textContent = s.step + ": " + s.detail;
      steps.appendChild(li);
    }
    loadBackups();
  } catch {
    steps.hidden = false;
    steps.innerHTML = '<li class="bad">Setup request failed</li>';
  } finally {
    btn.disabled = false;
    btn.textContent = "Set up volume";
  }
});
$("refresh-backups").addEventListener("click", loadBackups);

const savedTheme = localStorage.getItem("capsuleos-theme");
if (savedTheme) document.documentElement.dataset.theme = savedTheme;
$("theme-toggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("capsuleos-theme", next);
});

connect();
loadBackups();

// Tabs: one section visible at a time. The chosen tab is kept in the address (#devices, etc.).
const TABS = ["overview", "devices", "backups", "setup"];
function showTab(name) {
  if (!TABS.includes(name)) name = "overview";
  for (const b of document.querySelectorAll(".tab")) {
    const on = b.dataset.tab === name;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  }
  for (const p of document.querySelectorAll(".tab-panel")) p.hidden = p.dataset.panel !== name;
  if (name === "backups") loadBackups();
  $("connect-btn").hidden = name !== "overview";
}
for (const b of document.querySelectorAll(".tab")) {
  b.addEventListener("click", () => {
    showTab(b.dataset.tab);
    history.replaceState(null, "", "#" + b.dataset.tab);
  });
}
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));
showTab(location.hash.slice(1));

// "Connect a Mac" helper button on the tab row opens the connection details.
const connectDialog = $("connect-dialog");
$("connect-btn").addEventListener("click", () => connectDialog.showModal());
$("connect-close").addEventListener("click", () => connectDialog.close());
connectDialog.addEventListener("click", (e) => { if (e.target === connectDialog) connectDialog.close(); });
