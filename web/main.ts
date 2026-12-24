// CapsuleOS web backend (Deno, no third-party dependencies).
// Serves the static UI, a JSON API, and a WebSocket that streams live disk stats.

const SHARE_PATH = Deno.env.get("TM_SHARE_PATH") ?? "/mnt/timemachine";
const TM_USER = Deno.env.get("TM_USER") ?? "timemachine";
const PORT = Number(Deno.env.get("WEB_PORT") ?? "8080");
const STATIC_DIR = new URL("./static/", import.meta.url);
const STARTED = Date.now();
const PUSH_INTERVAL_MS = 2000;

type DiskStats = {
  path: string;
  exists: boolean;
  writable: boolean;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPercent: number;
  fsType: string | null;
  mountPoint: string | null;
  isVolume: boolean;
  driveAttached: boolean;
  timestamp: string;
};

type BackupEntry = { name: string; kind: "sparsebundle" | "backupbundle" | "other"; bytes: number; modified: string | null };

async function exists(path: string): Promise<boolean> {
  try { await Deno.stat(path); return true; } catch { return false; }
}

async function runOut(cmd: string, args: string[]): Promise<string | null> {
  try {
    const { success, stdout } = await new Deno.Command(cmd, { args, stdout: "piped", stderr: "null" }).output();
    return success ? new TextDecoder().decode(stdout) : null;
  } catch { return null; }
}

// Deno refuses to read /proc even with --allow-read, so ask ps instead.
async function procAlive(name: string): Promise<boolean> {
  const out = await runOut("ps", ["-eo", "comm="]);
  if (out === null) return false;
  return out.split("\n").some((l) => l.trim() === name);
}

// Find the filesystem that backs SHARE_PATH via findmnt.
async function mountFor(path: string): Promise<{ mountPoint: string; fsType: string; fsRoot: string } | null> {
  const out = await runOut("findmnt", ["-n", "-o", "TARGET,FSTYPE,FSROOT", "--target", path]);
  if (!out) return null;
  const cols = out.trim().split(/\s+/);
  if (cols.length < 2) return null;
  return { mountPoint: cols[0], fsType: cols[1], fsRoot: cols[2] ?? "" };
}

async function diskStats(): Promise<DiskStats> {
  const shareExists = await exists(SHARE_PATH);
  const probe = shareExists ? SHARE_PATH : "/";
  let totalBytes = 0, freeBytes = 0;
  try {
    const { success, stdout } = await new Deno.Command("df", {
      args: ["-B1", "--output=size,avail", probe], stdout: "piped", stderr: "null",
    }).output();
    if (success) {
      const cols = new TextDecoder().decode(stdout).trim().split("\n").pop()!.trim().split(/\s+/);
      totalBytes = Number(cols[0]) || 0;
      freeBytes = Number(cols[1]) || 0;
    }
  } catch { /* leave zeros */ }
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  let writable = false;
  if (shareExists) {
    const marker = `${SHARE_PATH}/.ftc-write-test`;
    try { await Deno.writeTextFile(marker, ""); await Deno.remove(marker); writable = true; } catch { writable = false; }
  }
  const m = await mountFor(SHARE_PATH);
  return {
    path: SHARE_PATH,
    exists: shareExists,
    writable,
    totalBytes,
    freeBytes,
    usedBytes,
    usedPercent: totalBytes ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
    fsType: m?.fsType ?? null,
    mountPoint: m?.mountPoint ?? null,
    isVolume: !!m && m.mountPoint !== "/",
    // A drive counts as attached when the share is its own mount and that mount
    // is not an anonymous volume. Docker and Podman create an anonymous volume
    // (a 64-character hex name) when the image declares VOLUME and nothing is
    // attached, so that case is treated as "no drive attached".
    driveAttached: !!m && m.mountPoint !== "/" &&
      !/\/volumes\/[0-9a-f]{64}\/_data\/?$/.test(m.fsRoot),
    timestamp: new Date().toISOString(),
  };
}

async function dirSize(path: string, depth = 0): Promise<number> {
  let total = 0;
  if (depth > 12) return 0;
  try {
    for await (const e of Deno.readDir(path)) {
      const p = `${path}/${e.name}`;
      if (e.isSymlink) continue;
      if (e.isDirectory) total += await dirSize(p, depth + 1);
      else if (e.isFile) { try { total += (await Deno.stat(p)).size; } catch { /* raced */ } }
    }
  } catch { /* unreadable */ }
  return total;
}

// Top-level entries in the share. Time Machine over SMB stores backups as
// .sparsebundle directories (or .backupbundle on newer macOS).
async function listBackups(): Promise<BackupEntry[]> {
  const out: BackupEntry[] = [];
  try {
    for await (const e of Deno.readDir(SHARE_PATH)) {
      if (e.name.startsWith(".")) continue;
      const p = `${SHARE_PATH}/${e.name}`;
      const kind = e.name.endsWith(".sparsebundle") ? "sparsebundle" : e.name.endsWith(".backupbundle") ? "backupbundle" : "other";
      let modified: string | null = null;
      try { modified = (await Deno.stat(p)).mtime?.toISOString() ?? null; } catch { /* ignore */ }
      const bytes = e.isDirectory ? await dirSize(p) : (await Deno.stat(p).catch(() => ({ size: 0 }))).size;
      out.push({ name: e.name, kind, bytes, modified });
    }
  } catch { /* share missing */ }
  return out.sort((a, b) => b.bytes - a.bytes);
}

// Newest modification time anywhere inside a backup. The bundle folder's own
// time doesn't always change when Time Machine writes new bands inside it.
async function newestMtime(path: string, depth = 0): Promise<number> {
  let newest = 0;
  try { newest = (await Deno.stat(path)).mtime?.getTime() ?? 0; } catch { return 0; }
  if (depth > 6) return newest;
  try {
    for await (const e of Deno.readDir(path)) {
      if (e.isSymlink) continue;
      const p = `${path}/${e.name}`;
      if (e.isDirectory) newest = Math.max(newest, await newestMtime(p, depth + 1));
      else if (e.isFile) { try { newest = Math.max(newest, (await Deno.stat(p)).mtime?.getTime() ?? 0); } catch { /* raced */ } }
    }
  } catch { /* unreadable */ }
  return newest;
}

type LastBackup = { name: string; at: string } | null;
let lastBackupCache: { at: number; value: LastBackup } | null = null;
async function lastBackup(): Promise<LastBackup> {
  if (lastBackupCache && Date.now() - lastBackupCache.at < 15000) return lastBackupCache.value;
  let best: LastBackup = null;
  let bestTime = 0;
  try {
    for await (const e of Deno.readDir(SHARE_PATH)) {
      if (e.name.startsWith(".")) continue;
      if (!(e.name.endsWith(".sparsebundle") || e.name.endsWith(".backupbundle"))) continue;
      const t = await newestMtime(`${SHARE_PATH}/${e.name}`);
      if (t > bestTime) { bestTime = t; best = { name: e.name.replace(/\.(sparsebundle|backupbundle)$/, ""), at: new Date(t).toISOString() }; }
    }
  } catch { /* share missing */ }
  lastBackupCache = { at: Date.now(), value: best };
  return best;
}

async function hostname(): Promise<string> {
  const avahi = Deno.env.get("AVAHI_HOSTNAME");
  if (avahi) return avahi;
  try { return Deno.hostname(); } catch { return "timecapsule"; }
}

async function serviceStatus() {
  const [smbd, nmbd, avahi] = await Promise.all([procAlive("smbd"), procAlive("nmbd"), procAlive("avahi-daemon")]);
  return { smbd, nmbd, avahi };
}

type SmbClient = {
  sessionId: string;
  username: string;
  remoteMachine: string | null; // as Samba reports it, often the client IP
  hostname: string | null;      // client hostname, only if Samba has one
  clientIp: string | null;
  connectedAt: string | null;
  dialect: string | null;
  shares: string[];             // shares (tcons) this session has open
  backupsOpen: boolean;
};

type SmbState = { available: boolean; sessions: number; clients: SmbClient[] };

// Samba reports addresses like "ipv4:192.168.1.20:51234" or "ipv6:fe80::1:51234".
function parseAddr(addr: string | undefined | null): string | null {
  if (!addr) return null;
  const m = /^ipv[46]:(.+)$/.exec(addr);
  if (!m) return addr;
  let rest = m[1];
  const lastColon = rest.lastIndexOf(":");
  if (lastColon > 0 && /^\d+$/.test(rest.slice(lastColon + 1)) && (addr.startsWith("ipv4:") || rest.includes(":"))) {
    rest = rest.slice(0, lastColon);
  }
  return rest;
}

function looksLikeIp(v: string | null): boolean {
  return !!v && (/^\d{1,3}(\.\d{1,3}){3}$/.test(v) || v.includes(":"));
}

async function smbConnections(): Promise<SmbState> {
  try {
    const cmd = new Deno.Command("smbstatus", { args: ["--json"], stdout: "piped", stderr: "null" });
    const { success, stdout } = await cmd.output();
    if (!success) return { available: false, sessions: 0, clients: [] };
    const data = JSON.parse(new TextDecoder().decode(stdout));
    const sessions: Record<string, Record<string, unknown>> = data.sessions ?? {};
    const tcons: Record<string, { session_id?: string; service?: string }> = data.tcons ?? {};
    const clients: SmbClient[] = Object.values(sessions).map((sess) => {
      const sessionId = String(sess.session_id ?? "");
      const remoteMachine = (sess.remote_machine as string | undefined) ?? null;
      const rawHost = (sess.hostname as string | undefined) ?? null;
      const clientIp = parseAddr(rawHost) ?? (looksLikeIp(remoteMachine) ? remoteMachine : null);
      // "hostname" is usually the address string; treat it as a name only if it is not an address.
      const hostname = remoteMachine && !looksLikeIp(remoteMachine)
        ? remoteMachine
        : (rawHost && !/^(ipv[46]:)?[\d.:a-f]+$/i.test(rawHost) ? rawHost : null);
      const shares = Object.values(tcons)
        .filter((t) => String(t.session_id ?? "") === sessionId && t.service)
        .map((t) => String(t.service));
      return {
        sessionId,
        username: String(sess.username ?? ""),
        remoteMachine,
        hostname,
        clientIp,
        connectedAt: (sess.creation_time as string | undefined) ?? null,
        dialect: (sess.session_dialect as string | undefined) ?? null,
        shares: [...new Set(shares)],
        backupsOpen: shares.includes("backups"),
      };
    });
    clients.sort((a, b) => (a.connectedAt ?? "").localeCompare(b.connectedAt ?? ""));
    return { available: true, sessions: clients.length, clients };
  } catch { return { available: false, sessions: 0, clients: [] }; }
}

// --- connection monitor -----------------------------------------------------
type ConnEvent = { event: "connected" | "disconnected"; at: string; client: SmbClient };
const MONITOR_INTERVAL_MS = 1000;
const ACTIVITY_MAX = 20;
let previousClients: Map<string, SmbClient> | null = null;
const recentActivity: ConnEvent[] = [];

function sendAll(payload: unknown) {
  const text = JSON.stringify(payload);
  for (const sock of sockets) { if (sock.readyState === WebSocket.OPEN) sock.send(text); }
}

async function monitorConnections() {
  const smb = await smbConnections();
  if (!smb.available) return; // don't report mass disconnects if smbstatus failed
  const current = new Map(smb.clients.map((c) => [c.sessionId, c]));
  if (previousClients === null) { previousClients = current; return; }
  const events: ConnEvent[] = [];
  const at = new Date().toISOString();
  for (const [id, c] of current) if (!previousClients.has(id)) events.push({ event: "connected", at, client: c });
  for (const [id, c] of previousClients) if (!current.has(id)) events.push({ event: "disconnected", at, client: c });
  previousClients = current;
  if (!events.length) return;
  for (const e of events) {
    recentActivity.unshift(e);
    console.log(`[smb] ${e.event}: ${e.client.username}@${e.client.clientIp ?? e.client.remoteMachine ?? "?"} session ${e.client.sessionId}`);
  }
  recentActivity.splice(ACTIVITY_MAX);
  for (const e of events) sendAll({ type: "connection", data: e });
  await broadcast();
}
setInterval(() => { monitorConnections().catch(() => {}); }, MONITOR_INTERVAL_MS);

async function snapshot() {
  const [disk, services, host, smb, last] = await Promise.all([diskStats(), serviceStatus(), hostname(), smbConnections(), lastBackup()]);
  return {
    name: "CapsuleOS",
    hostname: host,
    share: "backups",
    smbUrl: `smb://${host}/${"backups"}`,
    user: TM_USER,
    advertisedModel: "TimeCapsule8,119",
    uptimeSeconds: Math.round((Date.now() - STARTED) / 1000),
    services,
    smb,
    disk,
    lastBackup: last,
    recentActivity,
  };
}

// One-click volume setup: make sure the share directory exists, is writable
// by the backup user, and carries a marker so the UI can show it is initialized.
async function setupVolume() {
  const steps: { step: string; ok: boolean; detail: string }[] = [];
  try {
    await Deno.mkdir(SHARE_PATH, { recursive: true });
    steps.push({ step: "directory", ok: true, detail: `${SHARE_PATH} exists` });
  } catch (e) {
    steps.push({ step: "directory", ok: false, detail: String(e) });
  }
  try {
    const marker = `${SHARE_PATH}/.capsuleos.json`;
    if (!(await exists(marker))) {
      await Deno.writeTextFile(marker, JSON.stringify({ created: new Date().toISOString(), share: "backups" }, null, 2) + "\n");
      steps.push({ step: "initialize", ok: true, detail: "volume initialized" });
    } else {
      steps.push({ step: "initialize", ok: true, detail: "volume was already initialized" });
    }
  } catch (e) {
    steps.push({ step: "initialize", ok: false, detail: String(e) });
  }
  const disk = await diskStats();
  steps.push({ step: "writable", ok: disk.writable, detail: disk.writable ? "share is writable" : "share is not writable by the web service" });
  if (!disk.driveAttached) {
    steps.push({
      step: "drive",
      ok: true,
      warning: true,
      detail: "No drive is attached. Setup is finished, but you won't be able to perform any backups until a drive is attached.",
    } as { step: string; ok: boolean; detail: string });
  }
  return { ok: steps.every((s) => s.ok), steps, disk, warning: !disk.driveAttached };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function serveStatic(pathname: string): Promise<Response> {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (rel.includes("..")) return new Response("Not found", { status: 404 });
  try {
    const file = await Deno.readFile(new URL(rel, STATIC_DIR));
    const ext = rel.slice(rel.lastIndexOf("."));
    return new Response(file, { headers: { "content-type": MIME[ext] ?? "application/octet-stream" } });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}

const sockets = new Set<WebSocket>();

async function broadcast() {
  if (!sockets.size) return;
  const payload = JSON.stringify({ type: "stats", data: await snapshot() });
  for (const sock of sockets) { if (sock.readyState === WebSocket.OPEN) sock.send(payload); }
}
setInterval(() => { broadcast().catch(() => {}); }, PUSH_INTERVAL_MS);

async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;

  if (p === "/ws") {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onopen = async () => {
      sockets.add(socket);
      const snap = await snapshot();
      socket.send(JSON.stringify({ type: "stats", data: snap }));
      socket.send(JSON.stringify({ type: "activity", data: recentActivity }));
    };
    socket.onclose = () => sockets.delete(socket);
    socket.onerror = () => sockets.delete(socket);
    return response;
  }

  if (p === "/api/health") {
    const s = await serviceStatus();
    return json({ ok: s.smbd, services: s }, s.smbd ? 200 : 503);
  }
  if (p === "/api/status" && req.method === "GET") return json(await snapshot());
  if (p === "/api/disk" && req.method === "GET") return json(await diskStats());
  if (p === "/api/backups" && req.method === "GET") return json(await listBackups());
  if (p === "/api/connections" && req.method === "GET") return json({ ...(await smbConnections()), recentActivity });
  if (p === "/api/setup" && req.method === "POST") {
    const result = await setupVolume();
    broadcast().catch(() => {});
    return json(result, result.ok ? 200 : 500);
  }
  if (p.startsWith("/api/")) return json({ error: "not found" }, 404);
  return serveStatic(p);
}

Deno.serve({ port: PORT, hostname: "0.0.0.0", onListen: ({ port }) => console.log(`[web] CapsuleOS UI on http://0.0.0.0:${port}`) }, handler);
