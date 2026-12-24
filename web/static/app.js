const $ = (id) => document.getElementById(id);
const CIRC = 2 * Math.PI * 52;
const TABS = ["overview", "devices", "backups", "setup"];

let authState = { setupCompleted: false, authenticated: false };
let ws = null;
let reconnectTimer = null;
let wizStep = 1;
let wizState = null;

function fmtBytes(n) {
  if (!Number.isFinite(n)) return "–";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0, v = n;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return (i === 0 ? v.toFixed(0) : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)) + " " + units[i];
}
function fmtCapMB(mb) {
  if (!mb || mb <= 0) return "Unlimited";
  const gb = mb / 1024;
  if (gb >= 1000) return (gb / 1024).toFixed(2) + " TB";
  return Math.round(gb) + " GB";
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
  $("disk-path").textContent = d.path;
  $("used-pct").textContent = d.totalBytes ? Math.round(d.usedPercent) + "%" : "–";
  $("used-bytes").textContent = fmtBytes(d.usedBytes);
  $("free-bytes").textContent = fmtBytes(d.freeBytes);
  $("total-bytes").textContent = fmtBytes(d.totalBytes);
  $("backup-cap").textContent = fmtCapMB(s.maxSizeMB);
  $("fs-type").textContent = d.fsType || "–";
  const frac = d.totalBytes ? d.usedBytes / d.totalBytes : 0;
  $("ring-fg").style.strokeDashoffset = String(CIRC * (1 - frac));
  $("ring-fg").style.stroke = frac > 0.9 ? "var(--bad)" : frac > 0.75 ? "var(--warn)" : "var(--accent)";
  $("bar-fill").style.width = (frac * 100).toFixed(1) + "%";
  $("disk-note").textContent = !d.exists
    ? "Share folder is missing. Run setup."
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
  $("svc-share-name").textContent = s.share || "backups";
  renderClients(s.smb.available, clients);
  if (Array.isArray(s.recentActivity)) renderActivity(s.recentActivity);
  $("smb-url").textContent = s.smbUrl;
  $("smb-share").textContent = s.share || "backups";
  $("tm-user").textContent = s.user;

  const badge = $("volume-badge");
  const ready = d.exists && d.writable && s.setupCompleted;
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
  if (!s.setupCompleted) {
    badge.textContent = "Needs setup";
    badge.classList.remove("ok");
    badge.classList.add("warn");
  } else if (noDrive) {
    badge.textContent = "No drive attached";
    badge.classList.remove("ok");
    badge.classList.add("warn");
  } else {
    badge.textContent = ready ? "Configured" : "Needs setup";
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
  const tc = $("tab-devices-count");
  if (tc) tc.textContent = available ? String(clients.length) : "–";
  if (!available) {
    list.hidden = true; empty.hidden = false; empty.textContent = "Could not query Samba sessions.";
    return;
  }
  if (!clients.length) {
    list.hidden = true; empty.hidden = false; empty.textContent = "No devices connected.";
    return;
  }
  empty.hidden = true; list.hidden = false;
  list.innerHTML = "";
  for (const c of clients) {
    const li = document.createElement("li");
    const sub = [c.username, c.clientIp && c.clientIp !== clientLabel(c) ? c.clientIp : null, c.dialect]
      .filter(Boolean).join(" · ");
    const shareTag = c.backupsOpen
      ? '<span class="tag ok">backup share open</span>'
      : c.shares.length ? '<span class="tag">' + c.shares.join(", ") + "</span>" : '<span class="tag">idle</span>';
    li.innerHTML =
      '<div class="client-icon" aria-hidden="true">💻</div>' +
      '<div class="client-main"><strong></strong><span class="muted small"></span></div>' +
      '<div class="client-meta">' + shareTag + '<span class="muted small"></span></div>';
    li.querySelector("strong").textContent = clientLabel(c);
    li.querySelector(".client-main .muted").textContent = sub;
    li.querySelector(".client-meta .muted").textContent = c.connectedAt ? "connected " + fmtSince(c.connectedAt) : "";
    list.appendChild(li);
  }
}

function renderActivity(events, flashFirst = false) {
  const list = $("activity-list"), empty = $("activity-empty");
  if (!events || !events.length) { list.hidden = true; empty.hidden = false; return; }
  empty.hidden = true; list.hidden = false;
  list.innerHTML = "";
  events.forEach((e, i) => {
    const li = document.createElement("li");
    if (flashFirst && i === 0) li.className = "flash";
    const t = new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const who = clientLabel(e.client) + (e.client.username ? " (" + e.client.username + ")" : "");
    li.innerHTML = '<span class="ev ' + e.event + '">' + e.event + '</span><span class="who"></span><span class="muted small">' + t + "</span>";
    li.querySelector(".who").textContent = who;
    list.appendChild(li);
  });
}

let activityLog = [];

async function loadBackups() {
  const tbody = $("backups-table").querySelector("tbody");
  try {
    const res = await fetch("/api/backups");
    if (res.status === 401) { showLogin(); return; }
    const rows = await res.json();
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="muted">No backups on this volume yet.</td></tr>';
      return;
    }
    tbody.innerHTML = "";
    for (const r of rows) {
      const tr = document.createElement("tr");
      const mod = r.modified ? new Date(r.modified).toLocaleString() : "–";
      tr.innerHTML = "<td><code></code></td><td></td><td></td><td class=\"muted\"></td>";
      tr.children[0].firstChild.textContent = r.name;
      tr.children[1].textContent = r.kind;
      tr.children[2].textContent = fmtBytes(r.bytes);
      tr.children[3].textContent = mod;
      tbody.appendChild(tr);
    }
  } catch {
    tbody.innerHTML = '<tr><td colspan="4" class="muted">Could not load backups.</td></tr>';
  }
}

function disconnectWs() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
}

function connect() {
  disconnectWs();
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const sock = new WebSocket(proto + "//" + location.host + "/ws");
  ws = sock;
  setLive("connecting");
  sock.onopen = () => { if (ws === sock) setLive("live"); };
  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    const msg = JSON.parse(ev.data);
    if (msg.type === "stats") render(msg.data);
    else if (msg.type === "activity") { activityLog = msg.data; renderActivity(activityLog); }
    else if (msg.type === "connection") {
      activityLog.unshift(msg.data);
      activityLog.splice(20);
      renderActivity(activityLog, true);
    }
  };
  sock.onclose = async (ev) => {
    if (ws !== sock) return;
    setLive("down");
    const st = await fetch("/api/auth/status").then((r) => r.json()).catch(() => null);
    if (st && st.setupCompleted && !st.authenticated) { showLogin(); return; }
    reconnectTimer = setTimeout(connect, 2000);
  };
  sock.onerror = () => { try { sock.close(); } catch { /* ignore */ } };
}

// --- Tabs -------------------------------------------------------------------
function showTab(name) {
  if (!authState.setupCompleted) name = "setup";
  if (!TABS.includes(name)) name = "overview";
  for (const b of document.querySelectorAll(".tab")) {
    const on = b.dataset.tab === name;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  }
  for (const p of document.querySelectorAll(".tab-panel")) p.hidden = p.dataset.panel !== name;
  if (name === "backups") loadBackups();
  if (name === "setup") loadWizardState();
  $("connect-btn").hidden = name !== "overview" || !authState.setupCompleted;
}

for (const b of document.querySelectorAll(".tab")) {
  b.addEventListener("click", () => {
    showTab(b.dataset.tab);
    history.replaceState(null, "", "#" + b.dataset.tab);
  });
}
window.addEventListener("hashchange", () => {
  if (authState.setupCompleted && authState.authenticated) showTab(location.hash.slice(1));
});

// --- Wizard -----------------------------------------------------------------
function safeMaxGBFromDisk(disk) {
  if (!disk || !disk.freeBytes) return 100;
  const gb = Math.floor((disk.freeBytes * 0.9) / (1024 * 1024 * 1024));
  return Math.max(1, gb);
}

function updateSliderUI() {
  const enabled = $("wiz-cap-enabled").checked;
  const slider = $("wiz-cap-slider");
  slider.disabled = !enabled;
  $("wiz-slider-box").style.opacity = enabled ? "1" : "0.55";
  const valGB = Number(slider.value);
  const maxGB = Number(slider.max);
  if (!enabled) {
    $("wiz-cap-label").textContent = "Unlimited";
  } else {
    const pct = maxGB > 0 ? Math.round((valGB / maxGB) * 100) : 0;
    $("wiz-cap-label").textContent = valGB + " GB (" + pct + "% of safe limit)";
  }
}

function renderSummary() {
  const adv = $("wiz-advertised").value.trim() || "Time Capsule";
  const share = $("wiz-share").value.trim() || "backups";
  const user = $("wiz-tm-user").value.trim() || "timemachine";
  const cap = $("wiz-cap-enabled").checked ? $("wiz-cap-slider").value + " GB" : "Unlimited";
  const box = $("wiz-summary");
  box.innerHTML = "";
  const lines = [
    ["Finder name", adv],
    ["Share & user", share + " · " + user],
    ["Backup size cap", cap + " (enforced by Samba)"],
    ["Web UI login", "Locked with your dashboard password"],
  ];
  for (const [k, v] of lines) {
    const row = document.createElement("div");
    row.innerHTML = "<span></span>: <strong></strong>";
    row.children[0].textContent = k;
    row.children[1].textContent = v;
    box.appendChild(row);
  }
}

function setWizardStep(step) {
  wizStep = step;
  $("wiz-error").hidden = true;
  for (const el of document.querySelectorAll(".step-item")) {
    const s = Number(el.dataset.step);
    el.classList.toggle("active", s === step);
    el.classList.toggle("done", s < step);
  }
  for (const pane of document.querySelectorAll(".wizard-pane")) {
    pane.hidden = Number(pane.dataset.pane) !== step;
  }
  $("wiz-back").hidden = step === 1;
  $("wiz-next").hidden = step === 3;
  $("wiz-finish").hidden = step !== 3;
  if (step === 3) renderSummary();
}

function validateStep(step) {
  const err = $("wiz-error");
  err.hidden = true;
  if (step === 1) {
    const adv = $("wiz-advertised").value.trim();
    const share = $("wiz-share").value.trim();
    const user = $("wiz-tm-user").value.trim();
    const pw = $("wiz-tm-pass").value;
    if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,47}$/.test(adv)) {
      err.textContent = "Enter a valid network name (letters, numbers, spaces, dots, hyphens).";
      err.hidden = false; return false;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(share)) {
      err.textContent = "Enter a valid share name (letters, numbers, spaces, hyphens, underscores).";
      err.hidden = false; return false;
    }
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) {
      err.textContent = "Backup username must be lowercase letters, numbers, hyphens, or underscores.";
      err.hidden = false; return false;
    }
    const hasExisting = wizState && wizState.hasSmbPassword && user === wizState.tmUser;
    if (!pw && !hasExisting) {
      err.textContent = "Set a password for the Time Capsule backup user.";
      err.hidden = false; return false;
    }
  }
  if (step === 3) {
    const wp = $("wiz-web-pass").value;
    const wp2 = $("wiz-web-pass2").value;
    const mustSet = !authState.setupCompleted || wp.length > 0 || wp2.length > 0;
    if (mustSet) {
      if (wp.length < 6) {
        err.textContent = "Web UI password must be at least 6 characters.";
        err.hidden = false; return false;
      }
      if (wp !== wp2) {
        err.textContent = "Web UI passwords do not match.";
        err.hidden = false; return false;
      }
    }
  }
  return true;
}

async function loadWizardState() {
  try {
    const res = await fetch("/api/wizard/state");
    if (res.status === 401) { showLogin(); return; }
    wizState = await res.json();
    $("wiz-advertised").value = wizState.advertisedName || "Time Capsule";
    $("wiz-share").value = wizState.shareName || "backups";
    $("wiz-tm-user").value = wizState.tmUser || "timemachine";
    $("wiz-tm-pass").value = "";
    $("wiz-tm-pass").placeholder = wizState.hasSmbPassword
      ? "Leave blank to keep current password"
      : "Choose a password for Macs";
    $("wiz-tm-pass-hint").textContent = wizState.hasSmbPassword
      ? "A Samba password is already configured; enter a new one only if you want to change it."
      : "Sets the Samba password your Mac uses to mount the share.";

    const d = wizState.disk;
    const safeGB = safeMaxGBFromDisk(d);
    const minGB = safeGB >= 20 ? 10 : 1;
    $("wiz-nodrive-warn").hidden = d.driveAttached !== false;
    $("wiz-disk-total").textContent = fmtBytes(d.totalBytes);
    $("wiz-disk-free").textContent = fmtBytes(d.freeBytes);
    $("wiz-disk-safe").textContent = safeGB + " GB";

    const slider = $("wiz-cap-slider");
    slider.min = String(minGB);
    slider.max = String(Math.max(minGB, safeGB));
    if (wizState.maxSizeMB > 0) {
      $("wiz-cap-enabled").checked = true;
      slider.value = String(Math.min(Number(slider.max), Math.max(minGB, Math.round(wizState.maxSizeMB / 1024))));
    } else if (!wizState.setupCompleted) {
      $("wiz-cap-enabled").checked = true;
      slider.value = String(Math.max(minGB, Math.round(safeGB * 0.8)));
    } else {
      $("wiz-cap-enabled").checked = false;
      slider.value = String(Math.max(minGB, Math.round(safeGB * 0.8)));
    }
    $("wiz-tick-min").textContent = minGB + " GB";
    $("wiz-tick-mid").textContent = Math.round((minGB + Number(slider.max)) / 2) + " GB";
    $("wiz-tick-max").textContent = slider.max + " GB (safe max)";
    updateSliderUI();

    $("wiz-web-pass").value = "";
    $("wiz-web-pass2").value = "";
    if (wizState.setupCompleted) {
      $("wizard-heading").textContent = "Reconfigure CapsuleOS";
      $("wiz-web-pass").placeholder = "Leave blank to keep current password";
      $("wiz-web-pass2").placeholder = "Leave blank to keep current password";
      $("wiz-finish").textContent = "Save changes";
    } else {
      $("wizard-heading").textContent = "Welcome to CapsuleOS";
      $("wiz-web-pass").placeholder = "At least 6 characters";
      $("wiz-web-pass2").placeholder = "Re-enter password";
      $("wiz-finish").textContent = "Finish setup";
    }
    setWizardStep(1);
  } catch { /* ignore */ }
}

$("wiz-cap-enabled").addEventListener("change", updateSliderUI);
$("wiz-cap-slider").addEventListener("input", updateSliderUI);
$("wiz-back").addEventListener("click", () => setWizardStep(Math.max(1, wizStep - 1)));
$("wiz-next").addEventListener("click", () => {
  if (!validateStep(wizStep)) return;
  setWizardStep(Math.min(3, wizStep + 1));
});

$("wizard-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!validateStep(3)) return;
  const finishBtn = $("wiz-finish");
  const err = $("wiz-error");
  const stepsEl = $("setup-steps");
  finishBtn.disabled = true;
  finishBtn.textContent = "Applying…";
  err.hidden = true;
  stepsEl.hidden = true;
  $("wiz-done-bar").hidden = true;
  disconnectWs();

  try {
    const maxSizeMB = $("wiz-cap-enabled").checked ? Number($("wiz-cap-slider").value) * 1024 : 0;
    const res = await fetch("/api/wizard/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        advertisedName: $("wiz-advertised").value.trim(),
        shareName: $("wiz-share").value.trim(),
        tmUser: $("wiz-tm-user").value.trim(),
        tmPassword: $("wiz-tm-pass").value,
        maxSizeMB,
        webPassword: $("wiz-web-pass").value,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      err.textContent = data.error || "Setup failed";
      err.hidden = false;
      connect();
      return;
    }
    stepsEl.innerHTML = "";
    stepsEl.hidden = false;
    for (const s of data.steps || []) {
      const li = document.createElement("li");
      li.className = s.warning ? "warn" : s.ok ? "ok" : "bad";
      li.textContent = s.detail;
      stepsEl.appendChild(li);
    }
    authState = { setupCompleted: true, authenticated: true };
    $("main-tabs").hidden = false;
    $("logout-btn").hidden = false;
    $("volume-quick-card").hidden = false;
    $("wiz-done-bar").hidden = false;
    connect();
    loadBackups();
  } catch {
    err.textContent = "Setup request failed.";
    err.hidden = false;
    connect();
  } finally {
    finishBtn.disabled = false;
    finishBtn.textContent = authState.setupCompleted ? "Save changes" : "Finish setup";
  }
});

$("wiz-go-overview").addEventListener("click", () => {
  showTab("overview");
  history.replaceState(null, "", "#overview");
});

// Quick volume preparation button (post-setup maintenance)
$("setup-btn").addEventListener("click", async () => {
  const btn = $("setup-btn"), steps = $("vol-steps");
  btn.disabled = true; btn.textContent = "Preparing…";
  try {
    const res = await fetch("/api/setup", { method: "POST" });
    if (res.status === 401) { showLogin(); return; }
    const data = await res.json();
    steps.hidden = false; steps.innerHTML = "";
    for (const s of data.steps) {
      const li = document.createElement("li");
      li.className = s.warning ? "warn" : s.ok ? "ok" : "bad";
      li.textContent = s.detail;
      steps.appendChild(li);
    }
    loadBackups();
  } catch {
    steps.hidden = false;
    steps.innerHTML = '<li class="bad">Volume setup failed</li>';
  } finally {
    btn.disabled = false;
    btn.textContent = "Prepare volume";
  }
});

$("refresh-backups").addEventListener("click", loadBackups);

// --- Auth views -------------------------------------------------------------
function showLogin() {
  disconnectWs();
  authState.authenticated = false;
  $("app-shell").hidden = true;
  $("login-screen").hidden = false;
  $("login-error").hidden = true;
  $("login-password").value = "";
  setTimeout(() => $("login-password").focus(), 20);
}

function showApp() {
  $("login-screen").hidden = true;
  $("app-shell").hidden = false;
  $("main-tabs").hidden = !authState.setupCompleted;
  $("logout-btn").hidden = !authState.setupCompleted;
  $("volume-quick-card").hidden = !authState.setupCompleted;
  connect();
  if (authState.setupCompleted) {
    loadBackups();
    showTab(location.hash.slice(1) || "overview");
  } else {
    showTab("setup");
  }
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("login-btn"), err = $("login-error");
  btn.disabled = true; btn.textContent = "Signing in…";
  err.hidden = true;
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: $("login-password").value }),
    });
    const data = await res.json();
    if (!res.ok) {
      err.textContent = data.error || "Incorrect password";
      err.hidden = false;
      return;
    }
    authState = { setupCompleted: true, authenticated: true };
    showApp();
  } catch {
    err.textContent = "Could not reach CapsuleOS.";
    err.hidden = false;
  } finally {
    btn.disabled = false; btn.textContent = "Sign in";
  }
});

$("logout-btn").addEventListener("click", async () => {
  await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
  showLogin();
});

// --- Theme & Connect dialog -------------------------------------------------
const savedTheme = localStorage.getItem("capsuleos-theme");
if (savedTheme) document.documentElement.dataset.theme = savedTheme;
$("theme-toggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("capsuleos-theme", next);
});

const connectDialog = $("connect-dialog");
$("connect-btn").addEventListener("click", () => connectDialog.showModal());
$("connect-close").addEventListener("click", () => connectDialog.close());
connectDialog.addEventListener("click", (e) => { if (e.target === connectDialog) connectDialog.close(); });

// --- Boot -------------------------------------------------------------------
(async () => {
  try {
    const res = await fetch("/api/auth/status");
    authState = await res.json();
    if (authState.setupCompleted && !authState.authenticated) {
      showLogin();
    } else {
      showApp();
    }
  } catch {
    showApp();
  }
})();
