// CapsuleOS web backend (Deno, no third-party dependencies).
// Serves the static UI, an authenticated JSON API, a 3-step setup wizard,
// and a WebSocket that streams live disk stats.

const SHARE_PATH = Deno.env.get("TM_SHARE_PATH") ?? "/mnt/timemachine";
const ENV_TM_USER = Deno.env.get("TM_USER") ?? "timemachine";
const ENV_TM_PASSWORD_SET = (Deno.env.get("TM_PASSWORD") ?? "").length > 0;
const ENV_AVAHI_HOSTNAME = Deno.env.get("AVAHI_HOSTNAME") ?? "";
const PORT = Number(Deno.env.get("WEB_PORT") ?? "8080");
const STATIC_DIR = new URL("./static/", import.meta.url);
const CONFIG_PATH = `${SHARE_PATH}/.capsuleos-config.json`;
const SMB_CONF_PATH = "/etc/samba/smb.conf";
const AVAHI_SVC_PATH = "/etc/avahi/services/timecapsule.service";
const AVAHI_CONF_PATH = "/etc/avahi/avahi-daemon.conf";
const PASSDB_PATH = "/var/lib/samba/private/passdb.tdb";
const PASSDB_BACKUP_PATH = `${SHARE_PATH}/.capsuleos-passdb.tdb`;
const SESSION_COOKIE = "capsuleos_session";
const SESSION_TTL_SEC = 60 * 60 * 24 * 7; // 7 days
const STARTED = Date.now();
const PUSH_INTERVAL_MS = 2000;

type PasswordHash = {
  alg: "pbkdf2-sha256";
  iterations: number;
  salt: string;
  hash: string;
};

type AppConfig = {
  setupCompleted: boolean;
  shareName: string;
  advertisedName: string;
  tmUser: string;
  maxSizeMB: number;
  webPasswordHash: PasswordHash | null;
  sessionSecret: string;
  updatedAt: string;
};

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

type BackupEntry = {
  name: string;
  kind: "sparsebundle" | "backupbundle" | "other";
  bytes: number;
  modified: string | null;
};

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function randomHex(byteLen: number): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(password: string): Promise<PasswordHash> {
  const iterations = 100_000;
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations },
    key,
    256,
  );
  return {
    alg: "pbkdf2-sha256",
    iterations,
    salt: toHex(saltBytes),
    hash: toHex(new Uint8Array(bits)),
  };
}

async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  if (!stored || stored.alg !== "pbkdf2-sha256") return false;
  const saltBytes = fromHex(stored.salt);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations: stored.iterations },
    key,
    256,
  );
  return constantTimeEqual(toHex(new Uint8Array(bits)), stored.hash);
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return toHex(new Uint8Array(sig));
}

async function createSessionToken(secret: string): Promise<string> {
  const exp = Date.now() + SESSION_TTL_SEC * 1000;
  const nonce = randomHex(16);
  const payload = `${exp}.${nonce}`;
  const sig = await hmacHex(secret, payload);
  return `${payload}.${sig}`;
}

function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

async function isAuthenticated(req: Request): Promise<boolean> {
  if (!config.setupCompleted || !config.webPasswordHash) return false;
  const token = parseCookie(req.headers.get("cookie"), SESSION_COOKIE);
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = await hmacHex(config.sessionSecret, `${expStr}.${nonce}`);
  return constantTimeEqual(sig, expected);
}

function sessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}`;
}

function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

function defaultHost(): string {
  if (ENV_AVAHI_HOSTNAME) return ENV_AVAHI_HOSTNAME;
  return "Time Capsule";
}

// The Finder name is a Bonjour service name and may contain spaces ("Time Capsule"),
// but the .local host name a Mac connects to must be a DNS label: letters, digits
// and hyphens only. A host name with a space is published by Avahi but does not
// resolve through normal name lookups, so map the display name to a safe host name.
function mdnsHostLabel(name: string): string {
  const label = name
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 63)
    .replace(/-$/, "");
  return label || "Time-Capsule";
}

let config: AppConfig = {
  setupCompleted: false,
  shareName: "backups",
  advertisedName: defaultHost(),
  tmUser: ENV_TM_USER,
  maxSizeMB: 0,
  webPasswordHash: null,
  sessionSecret: randomHex(32),
  updatedAt: new Date().toISOString(),
};

async function exists(path: string): Promise<boolean> {
  try { await Deno.stat(path); return true; } catch { return false; }
}

async function loadConfig(): Promise<void> {
  try {
    const raw = await Deno.readTextFile(CONFIG_PATH);
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    config = {
      setupCompleted: Boolean(parsed.setupCompleted && parsed.webPasswordHash),
      shareName: typeof parsed.shareName === "string" && parsed.shareName ? parsed.shareName : "backups",
      advertisedName: typeof parsed.advertisedName === "string" && parsed.advertisedName ? parsed.advertisedName : defaultHost(),
      tmUser: typeof parsed.tmUser === "string" && parsed.tmUser ? parsed.tmUser : ENV_TM_USER,
      maxSizeMB: typeof parsed.maxSizeMB === "number" && parsed.maxSizeMB >= 0 ? Math.round(parsed.maxSizeMB) : 0,
      webPasswordHash: parsed.webPasswordHash ?? null,
      sessionSecret: typeof parsed.sessionSecret === "string" && parsed.sessionSecret.length >= 32 ? parsed.sessionSecret : randomHex(32),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
    console.log(`[config] loaded (${config.setupCompleted ? "configured" : "pending setup"}, share=${config.shareName}, cap=${config.maxSizeMB}MB)`);
  } catch {
    // First boot: no config yet.
  }
}

async function saveConfig(): Promise<void> {
  config.updatedAt = new Date().toISOString();
  await Deno.mkdir(SHARE_PATH, { recursive: true });
  await Deno.writeTextFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");
  try { await Deno.chmod(CONFIG_PATH, 0o600); } catch { /* ignore on non-posix fs */ }
}

async function runCmd(cmd: string, args: string[], stdinText?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const command = new Deno.Command(cmd, {
      args,
      stdin: stdinText !== undefined ? "piped" : "null",
      stdout: "piped",
      stderr: "piped",
    });
    if (stdinText !== undefined) {
      const child = command.spawn();
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode(stdinText));
      await writer.close();
      const { success, stdout, stderr } = await child.output();
      return {
        ok: success,
        stdout: new TextDecoder().decode(stdout),
        stderr: new TextDecoder().decode(stderr),
      };
    }
    const { success, stdout, stderr } = await command.output();
    return {
      ok: success,
      stdout: new TextDecoder().decode(stdout),
      stderr: new TextDecoder().decode(stderr),
    };
  } catch (e) {
    return { ok: false, stdout: "", stderr: String(e) };
  }
}

async function runOut(cmd: string, args: string[]): Promise<string | null> {
  const res = await runCmd(cmd, args);
  return res.ok ? res.stdout : null;
}

// Deno refuses to read /proc even with --allow-read, so ask ps instead.
async function procAlive(name: string): Promise<boolean> {
  const out = await runOut("ps", ["-eo", "comm="]);
  if (out === null) return false;
  return out.split("\n").some((l) => l.trim() === name);
}

async function hasSmbPassword(user: string): Promise<boolean> {
  const out = await runOut("pdbedit", ["-L"]);
  if (!out) return false;
  return out.split("\n").some((l) => l.startsWith(`${user}:`));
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
      if (t > bestTime) {
        bestTime = t;
        best = { name: e.name.replace(/\.(sparsebundle|backupbundle)$/, ""), at: new Date(t).toISOString() };
      }
    }
  } catch { /* share missing */ }
  lastBackupCache = { at: Date.now(), value: best };
  return best;
}

async function serviceStatus() {
  const [smbd, nmbd, avahi] = await Promise.all([procAlive("smbd"), procAlive("nmbd"), procAlive("avahi-daemon")]);
  return { smbd, nmbd, avahi };
}

type SmbClient = {
  sessionId: string;
  username: string;
  remoteMachine: string | null;
  hostname: string | null;
  clientIp: string | null;
  connectedAt: string | null;
  dialect: string | null;
  shares: string[];
  backupsOpen: boolean;
};

type SmbState = { available: boolean; sessions: number; clients: SmbClient[] };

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
        backupsOpen: shares.includes(config.shareName),
      };
    });
    clients.sort((a, b) => (a.connectedAt ?? "").localeCompare(b.connectedAt ?? ""));
    return { available: true, sessions: clients.length, clients };
  } catch { return { available: false, sessions: 0, clients: [] }; }
}

// --- Samba & Avahi config writers -------------------------------------------

function xmlEscape(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function buildSmbConf(cfg: AppConfig): string {
  const netbios = cfg.advertisedName.replace(/[^A-Za-z0-9-]/g, "").slice(0, 15).toUpperCase() || "TIMECAPSULE";
  const maxSizeVal = cfg.maxSizeMB > 0 ? `${cfg.maxSizeMB}M` : "0";
  return `# CapsuleOS - Samba configuration (managed by CapsuleOS setup wizard)

[global]
   workgroup = WORKGROUP
   server string = ${cfg.advertisedName}
   netbios name = ${netbios}
   server role = standalone server
   security = user
   map to guest = never
   server min protocol = SMB2

   vfs objects = catia fruit streams_xattr
   fruit:metadata = stream
   fruit:model = MacSamba
   fruit:posix_rename = yes
   fruit:veto_appledouble = no
   fruit:wipe_intentionally_left_blank_rfork = yes
   fruit:delete_empty_adfiles = yes

   logging = syslog@0
   log level = 1
   disable spoolss = yes
   multicast dns register = no

[${cfg.shareName}]
   comment = Time Machine Backups
   path = ${SHARE_PATH}
   valid users = @timemachine
   read only = no
   browseable = yes
   veto files = /.capsuleos*/
   delete veto files = no
   vfs objects = catia fruit streams_xattr
   fruit:time machine = yes
   fruit:time machine max size = ${maxSizeVal}
`;
}

function buildAvahiService(cfg: AppConfig): string {
  return `<?xml version="1.0" standalone='no'?><!--*-nxml-*-->
<!DOCTYPE service-group SYSTEM "avahi-service.dtd">
<!-- Managed by CapsuleOS setup wizard -->
<service-group>
  <name>${xmlEscape(cfg.advertisedName)}</name>
  <service>
    <type>_smb._tcp</type>
    <port>445</port>
  </service>
  <service>
    <type>_device-info._tcp</type>
    <port>9</port>
    <txt-record>model=TimeCapsule8,119</txt-record>
  </service>
  <service>
    <type>_adisk._tcp</type>
    <port>9</port>
    <txt-record>dk0=adVN=${xmlEscape(cfg.shareName)},adVF=0x82</txt-record>
    <txt-record>sys=adVF=0x100</txt-record>
  </service>
</service-group>
`;
}

type StepResult = { step: string; ok: boolean; warning?: boolean; detail: string };

async function currentAvahiHostname(): Promise<string | null> {
  try {
    const conf = await Deno.readTextFile(AVAHI_CONF_PATH);
    const m = /^\s*host-name\s*=\s*(.*)$/m.exec(conf);
    return m ? m[1].trim() : null;
  } catch { return null; }
}

async function avahiRunningName(): Promise<string | null> {
  const out = await runOut("ps", ["-eo", "args="]);
  if (!out) return null;
  const line = out.split("\n").find((l) => l.includes("avahi-daemon: running ["));
  const mm = line ? /running \[([^\]]+)\]/.exec(line) : null;
  return mm ? mm[1] : null;
}

// Sets Avahi's host-name so <label>.local resolves to this machine. Changing the
// host name needs an Avahi restart (--reload only re-reads service files).
// Returns null when nothing had to change.
async function applyMdnsHostname(label: string): Promise<StepResult | null> {
  const configured = await currentAvahiHostname();
  const running = await avahiRunningName();
  const runningLabel = running ? running.replace(/\.local$/i, "").replace(/\\032/g, " ") : null;
  if (configured === label && runningLabel !== null && runningLabel.toLowerCase() === label.toLowerCase()) return null;
  try {
    let conf = await Deno.readTextFile(AVAHI_CONF_PATH);
    if (/^\s*#?\s*host-name\s*=.*$/m.test(conf)) {
      conf = conf.replace(/^\s*#?\s*host-name\s*=.*$/m, `host-name=${label}`);
    } else if (/^\[server\]\s*$/m.test(conf)) {
      conf = conf.replace(/^\[server\]\s*$/m, `[server]\nhost-name=${label}`);
    } else {
      conf = `[server]\nhost-name=${label}\n` + conf;
    }
    await Deno.writeTextFile(AVAHI_CONF_PATH, conf);
    await runCmd("avahi-daemon", ["-k"]);
    for (let i = 0; i < 20 && (await runCmd("avahi-daemon", ["-c"])).ok; i++) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const start = await runCmd("avahi-daemon", ["--daemonize", "--no-chroot"]);
    let now: string | null = null;
    for (let i = 0; i < 20; i++) {
      now = await avahiRunningName();
      if (now) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const ok = start.ok && !!now;
    return {
      step: "hostname",
      ok,
      detail: ok
        ? `Network address set to ${label}.local`
        : `Could not restart Avahi to set ${label}.local: ${start.stderr.trim()}`,
    };
  } catch (e) {
    return { step: "hostname", ok: false, detail: `Failed to set ${label}.local: ${String(e)}` };
  }
}

async function applySystemConfig(cfg: AppConfig, newTmPassword?: string): Promise<StepResult[]> {
  const steps: StepResult[] = [];

  // 1. Ensure backup user & Samba password
  const idCheck = await runCmd("id", [cfg.tmUser]);
  if (!idCheck.ok) {
    const addRes = await runCmd("useradd", [
      "--system", "--no-create-home", "--shell", "/usr/sbin/nologin", "-g", "timemachine", cfg.tmUser,
    ]);
    if (!addRes.ok) {
      steps.push({ step: "user", ok: false, detail: `Could not create user ${cfg.tmUser}: ${addRes.stderr.trim()}` });
      return steps;
    }
  } else {
    await runCmd("usermod", ["-aG", "timemachine", cfg.tmUser]);
  }

  if (newTmPassword && newTmPassword.length > 0) {
    const pwRes = await runCmd("smbpasswd", ["-s", "-a", cfg.tmUser], `${newTmPassword}\n${newTmPassword}\n`);
    const enRes = pwRes.ok ? await runCmd("smbpasswd", ["-e", cfg.tmUser]) : pwRes;
    steps.push({
      step: "smbpasswd",
      ok: pwRes.ok && enRes.ok,
      detail: pwRes.ok && enRes.ok
        ? `Samba password updated for ${cfg.tmUser}`
        : `Failed to update Samba password: ${(pwRes.stderr || enRes.stderr).trim()}`,
    });
  } else {
    const existsPw = await hasSmbPassword(cfg.tmUser);
    steps.push({
      step: "smbpasswd",
      ok: existsPw,
      detail: existsPw
        ? `Kept existing Samba password for ${cfg.tmUser}`
        : `No Samba password is set for ${cfg.tmUser}`,
    });
  }

  // 2. Write & validate smb.conf, then reload Samba
  let prevSmb: string | null = null;
  try { prevSmb = await Deno.readTextFile(SMB_CONF_PATH); } catch { /* ignore */ }
  try {
    await Deno.writeTextFile(SMB_CONF_PATH, buildSmbConf(cfg));
    const check = await runCmd("testparm", ["-s", SMB_CONF_PATH]);
    if (!check.ok) {
      if (prevSmb !== null) await Deno.writeTextFile(SMB_CONF_PATH, prevSmb);
      steps.push({ step: "samba", ok: false, detail: `Invalid Samba config: ${check.stderr.trim()}` });
    } else {
      const reload = await runCmd("smbcontrol", ["all", "reload-config"]);
      const capLabel = cfg.maxSizeMB > 0 ? `${Math.round(cfg.maxSizeMB / 1024)} GB cap` : "unlimited";
      steps.push({
        step: "samba",
        ok: true,
        detail: reload.ok
          ? `Share "${cfg.shareName}" applied (${capLabel}) and Samba reloaded`
          : `Share "${cfg.shareName}" saved (${capLabel}); reload Samba on restart`,
      });
    }
  } catch (e) {
    steps.push({ step: "samba", ok: false, detail: `Failed to write smb.conf: ${String(e)}` });
  }

  // 2b. Keep a copy of the Samba password database on the backup volume so a
  // password set in the wizard survives the container being recreated.
  if (cfg.setupCompleted && await exists(PASSDB_PATH)) {
    try {
      await Deno.copyFile(PASSDB_PATH, PASSDB_BACKUP_PATH);
      await Deno.chmod(PASSDB_BACKUP_PATH, 0o600).catch(() => {});
    } catch (e) {
      console.error("[config] could not save Samba password database:", e);
    }
  }

  // 3. Write Avahi service advertisement, set the matching .local host name, reload
  const hostStep = await applyMdnsHostname(mdnsHostLabel(cfg.advertisedName));
  if (hostStep) steps.push(hostStep);
  try {
    await Deno.writeTextFile(AVAHI_SVC_PATH, buildAvahiService(cfg));
    await runCmd("avahi-daemon", ["--reload"]);
    steps.push({
      step: "avahi",
      ok: true,
      detail: `Finder advertisement updated to "${cfg.advertisedName}" (share "${cfg.shareName}")`,
    });
  } catch (e) {
    steps.push({ step: "avahi", ok: false, detail: `Failed to update Avahi service: ${String(e)}` });
  }

  return steps;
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
  if (!smb.available) return;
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
  const [disk, services, smb, last] = await Promise.all([diskStats(), serviceStatus(), smbConnections(), lastBackup()]);
  const host = config.advertisedName || defaultHost();
  const share = config.shareName || "backups";
  const mdnsHost = mdnsHostLabel(host);
  return {
    name: "CapsuleOS",
    hostname: host,
    mdnsHost: `${mdnsHost}.local`,
    share,
    smbUrl: `smb://${mdnsHost}.local/${encodeURIComponent(share)}`,
    user: config.tmUser,
    maxSizeMB: config.maxSizeMB,
    setupCompleted: config.setupCompleted,
    advertisedModel: "Time Capsule",
    uptimeSeconds: Math.round((Date.now() - STARTED) / 1000),
    services,
    smb,
    disk,
    lastBackup: last,
    recentActivity,
  };
}

async function setupVolume(): Promise<{ ok: boolean; steps: StepResult[]; disk: DiskStats; warning: boolean }> {
  const steps: StepResult[] = [];
  try {
    await Deno.mkdir(SHARE_PATH, { recursive: true });
    await runCmd("chown", [`${config.tmUser}:timemachine`, SHARE_PATH]);
    await runCmd("chmod", ["2770", SHARE_PATH]);
    steps.push({ step: "directory", ok: true, detail: `${SHARE_PATH} ready for ${config.tmUser}` });
  } catch (e) {
    steps.push({ step: "directory", ok: false, detail: String(e) });
  }
  try {
    const marker = `${SHARE_PATH}/.capsuleos.json`;
    const existed = await exists(marker);
    await Deno.writeTextFile(
      marker,
      JSON.stringify({ created: new Date().toISOString(), share: config.shareName }, null, 2) + "\n",
    );
    steps.push({
      step: "initialize",
      ok: true,
      detail: existed ? "volume marker updated" : "volume initialized",
    });
  } catch (e) {
    steps.push({ step: "initialize", ok: false, detail: String(e) });
  }
  const disk = await diskStats();
  steps.push({
    step: "writable",
    ok: disk.writable,
    detail: disk.writable ? "share is writable" : "share is not writable by the web service",
  });
  if (!disk.driveAttached) {
    steps.push({
      step: "drive",
      ok: true,
      warning: true,
      detail: "No drive is attached. Setup is finished, but you won't be able to perform any backups until a drive is attached.",
    });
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

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...(extraHeaders ?? {}) },
  });
}

async function serveStatic(pathname: string): Promise<Response> {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (rel.includes("..")) return new Response("Not found", { status: 404 });
  try {
    const file = await Deno.readFile(new URL(rel, STATIC_DIR));
    const ext = rel.slice(rel.lastIndexOf("."));
    return new Response(file, { headers: { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": "no-cache" } });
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

function closeAllSockets() {
  for (const sock of sockets) {
    try { sock.close(4001, "auth required"); } catch { /* ignore */ }
  }
  sockets.clear();
}

async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;

  // --- Public health endpoint (Docker HEALTHCHECK) ---
  if (p === "/api/health") {
    const s = await serviceStatus();
    return json({ ok: s.smbd, services: s }, s.smbd ? 200 : 503);
  }

  // --- Auth endpoints ---
  if (p === "/api/auth/status" && req.method === "GET") {
    const authenticated = await isAuthenticated(req);
    return json({
      setupCompleted: config.setupCompleted,
      authenticated,
    });
  }

  if (p === "/api/auth/login" && req.method === "POST") {
    if (!config.setupCompleted || !config.webPasswordHash) {
      return json({ error: "setup not completed" }, 400);
    }
    let body: { password?: string };
    try { body = await req.json(); } catch { return json({ error: "invalid json" }, 400); }
    const pw = typeof body.password === "string" ? body.password : "";
    if (!pw || !(await verifyPassword(pw, config.webPasswordHash))) {
      return json({ error: "Incorrect password" }, 401);
    }
    const token = await createSessionToken(config.sessionSecret);
    return json({ ok: true }, 200, { "set-cookie": sessionCookieHeader(token) });
  }

  if (p === "/api/auth/logout" && req.method === "POST") {
    return json({ ok: true }, 200, { "set-cookie": clearSessionCookieHeader() });
  }

  // --- Auth gate for WebSocket and protected APIs ---
  const authed = await isAuthenticated(req);
  const locked = config.setupCompleted && !authed;

  if (p === "/ws") {
    if (locked) return new Response("Unauthorized", { status: 401 });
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

  // --- Setup wizard endpoints ---
  if (p === "/api/wizard/state" && req.method === "GET") {
    if (locked) return json({ error: "unauthorized" }, 401);
    const [disk, smbPwReady] = await Promise.all([diskStats(), hasSmbPassword(config.tmUser)]);
    return json({
      setupCompleted: config.setupCompleted,
      shareName: config.shareName,
      advertisedName: config.advertisedName,
      tmUser: config.tmUser,
      hasEnvPassword: ENV_TM_PASSWORD_SET,
      hasSmbPassword: smbPwReady,
      maxSizeMB: config.maxSizeMB,
      disk,
    });
  }

  if (p === "/api/wizard/complete" && req.method === "POST") {
    if (locked) return json({ error: "unauthorized" }, 401);
    let body: {
      shareName?: string;
      advertisedName?: string;
      tmUser?: string;
      tmPassword?: string;
      maxSizeMB?: number;
      webPassword?: string;
    };
    try { body = await req.json(); } catch { return json({ error: "Invalid request body" }, 400); }

    const shareName = (body.shareName ?? "").trim();
    const advertisedName = (body.advertisedName ?? "").trim();
    const tmUser = (body.tmUser ?? "").trim();
    const tmPassword = typeof body.tmPassword === "string" ? body.tmPassword : "";
    const webPassword = typeof body.webPassword === "string" ? body.webPassword : "";
    const requestedMaxMB = typeof body.maxSizeMB === "number" && Number.isFinite(body.maxSizeMB)
      ? Math.max(0, Math.round(body.maxSizeMB))
      : 0;

    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(shareName)) {
      return json({ error: "Share name must be 1–32 characters (letters, numbers, spaces, hyphens, underscores)." }, 400);
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,47}$/.test(advertisedName)) {
      return json({ error: "Network name must be 1–48 characters (letters, numbers, spaces, dots, hyphens, underscores)." }, 400);
    }
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(tmUser)) {
      return json({ error: "Backup username must be lowercase letters, numbers, hyphens, or underscores." }, 400);
    }

    const existingSmbPw = await hasSmbPassword(tmUser);
    if (!tmPassword && !existingSmbPw) {
      return json({ error: "Please set a password for the Time Capsule backup user." }, 400);
    }

    if (!config.setupCompleted || webPassword.length > 0) {
      if (webPassword.length < 6) {
        return json({ error: "Web UI password must be at least 6 characters." }, 400);
      }
    }

    // Clamp maxSizeMB to the 90% safety guardrail if a drive has measurable space
    const currentDisk = await diskStats();
    let maxSizeMB = requestedMaxMB;
    if (maxSizeMB > 0 && currentDisk.freeBytes > 0) {
      const safeCapMB = Math.max(1, Math.floor((currentDisk.freeBytes * 0.9) / (1024 * 1024)));
      if (maxSizeMB > safeCapMB) maxSizeMB = safeCapMB;
    }

    const nextConfig: AppConfig = {
      ...config,
      shareName,
      advertisedName,
      tmUser,
      maxSizeMB,
      webPasswordHash: webPassword.length > 0 ? await hashPassword(webPassword) : config.webPasswordHash,
      setupCompleted: true,
      updatedAt: new Date().toISOString(),
    };

    const sysSteps = await applySystemConfig(nextConfig, tmPassword || undefined);
    if (!sysSteps.every((s) => s.ok)) {
      return json({ ok: false, error: sysSteps.find((s) => !s.ok)?.detail ?? "Configuration failed", steps: sysSteps }, 500);
    }

    const prevCompleted = config.setupCompleted;
    config = nextConfig;
    await saveConfig();

    const vol = await setupVolume();
    const allSteps = [...sysSteps, ...vol.steps];
    if (!prevCompleted) closeAllSockets();
    const token = await createSessionToken(config.sessionSecret);
    broadcast().catch(() => {});

    return json(
      {
        ok: allSteps.every((s) => s.ok),
        steps: allSteps,
        disk: vol.disk,
        warning: vol.warning,
      },
      200,
      { "set-cookie": sessionCookieHeader(token) },
    );
  }

  // --- Protected dashboard APIs ---
  if (p.startsWith("/api/")) {
    if (locked) return json({ error: "unauthorized" }, 401);
    if (p === "/api/status" && req.method === "GET") return json(await snapshot());
    if (p === "/api/disk" && req.method === "GET") return json(await diskStats());
    if (p === "/api/backups" && req.method === "GET") return json(await listBackups());
    if (p === "/api/connections" && req.method === "GET") return json({ ...(await smbConnections()), recentActivity });
    if (p === "/api/setup" && req.method === "POST") {
      const result = await setupVolume();
      broadcast().catch(() => {});
      return json(result, result.ok ? 200 : 500);
    }
    return json({ error: "not found" }, 404);
  }

  return serveStatic(p);
}

await loadConfig();
await applySystemConfig(config).catch((e) => console.error("[config] startup apply error:", e));

Deno.serve(
  { port: PORT, hostname: "0.0.0.0", onListen: ({ port }) => console.log(`[web] CapsuleOS UI on http://0.0.0.0:${port}`) },
  handler,
);
