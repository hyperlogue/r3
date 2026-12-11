// Server configuration + discovery. Dependency-light and free of *mutating* side
// effects at import (config.json is read-only here), so the CLI can import path/IO
// helpers without pulling in the server.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { R3_VERSION } from "../shared/version.ts";
import { resolveRuntimeDirectory } from "./runtime-directory.ts";

export { R3_VERSION };

const DEFAULT_PORT = 8791;
// The persisted exposure config (config.json), read once at import. It sits
// *below env* in every resolution below (`env ?? PERSISTED ?? default`), so it's
// the durable memory of how the server was last configured to serve — surviving a
// restart / lazy-spawn from a shell that never exported the R3_* vars — while a
// one-off `R3_X=… r3 …` still wins for that run. `readConfig`/`writeConfig` are
// defined with the other XDG helpers below (hoisted, so callable here).
const PERSISTED: PersistedConfig = readConfig();
// A *usable* env port wins; an empty/blank/non-numeric R3_PORT — common in shell
// profiles / CI — falls THROUGH to the persisted port, then DEFAULT_PORT (rather
// than jumping straight to the default, which would skip the file layer and break
// the env→file→default precedence). Mirrors how REQUIRE_LOGIN treats an invalid
// R3_REQUIRE_LOGIN as "unset". `|| DEFAULT` also catches a hand-edited port of 0.
const ENV_PORT = Number(process.env.R3_PORT?.trim());
export const PORT =
  (Number.isInteger(ENV_PORT) && ENV_PORT > 0 ? ENV_PORT : PERSISTED.port) || DEFAULT_PORT;
// Bind address. Default loopback; a non-loopback bind (e.g. a tailnet addr) is
// an explicit opt-in that also requires a Host allowlist.
export const BIND = process.env.R3_BIND?.trim() || PERSISTED.bind || "127.0.0.1";

// The on-box URL the server advertises to the local CLI + uses for self-health.
// Loopback for a loopback/all-interfaces bind (also what an `ssh -L
// <PORT>:localhost:<PORT>` forward targets); the bind address itself when bound
// to a specific non-loopback interface (still local to the box, so reachable).
// An IPv6 literal needs brackets to form a URL.
const HEALTH_HOST =
  BIND === "0.0.0.0" || BIND === "::"
    ? "127.0.0.1"
    : BIND.includes(":") && !BIND.startsWith("[")
      ? `[${BIND}]`
      : BIND;
export const LOCAL_URL = `http://${HEALTH_HOST}:${PORT}`;
// The URL surfaced in agent-printed artifact links + the served page. Defaults to
// loopback (works through an SSH forward that maps the same port); override with
// `R3_PUBLIC_URL` for a tailnet/MagicDNS address (e.g. a `tailscale serve` name).
export const PUBLIC_URL =
  (process.env.R3_PUBLIC_URL?.trim() || PERSISTED.publicUrl || "").replace(/\/+$/, "") || LOCAL_URL;

// The hostname a URL advertises, or null if it can't be parsed (a malformed
// R3_PUBLIC_URL contributes no host rather than throwing at import).
function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

// Loopback host names seed the Host allowlist and bound where login may be disabled.
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}

// Host allowlist for the DNS-rebinding + CSRF defenses. Loopback names are always
// allowed; `R3_ALLOWED_HOSTS` adds exact extra names (e.g. a MagicDNS name — never
// `*`, which would gut the rebinding defense). A non-loopback bind address is
// allowed too, so reaching the bound IP works. The **public origin's host is
// allowed implicitly**: we hand that URL out (in artifact links + the served page),
// so it must resolve — which makes a single `R3_PUBLIC_URL=https://<name>` enough
// for the common `tailscale serve` case, with no separate R3_ALLOWED_HOSTS.
const PUBLIC_HOST = hostnameOf(PUBLIC_URL);
// Extra allowed Host names: env if present (even empty — an explicit
// `R3_ALLOWED_HOSTS=""` overrides to clear), else the persisted list, else none.
const EXTRA_HOSTS: string[] =
  process.env.R3_ALLOWED_HOSTS != null
    ? process.env.R3_ALLOWED_HOSTS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : (PERSISTED.allowedHosts ?? []);
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  ...LOOPBACK_HOSTS,
  ...EXTRA_HOSTS,
  // A specific non-loopback bind address is allowed (so reaching the bound IP
  // works); the all-interfaces wildcards (v4 `0.0.0.0`, v6 `::`) are not — they
  // aren't a Host a client sends, and r3's model is never-all-interfaces.
  ...(!["127.0.0.1", "localhost", "0.0.0.0", "::"].includes(BIND) ? [BIND] : []),
  // The advertised public host (skipping loopback — already covered — and the
  // all-interfaces wildcards, which are never a real Host). `new URL().hostname`
  // brackets an IPv6 literal, so `::` arrives as `[::]` — exclude both forms.
  ...(PUBLIC_HOST &&
  !isLoopbackHost(PUBLIC_HOST) &&
  !["0.0.0.0", "::", "[::]"].includes(PUBLIC_HOST)
    ? [PUBLIC_HOST]
    : []),
]);

export function isAllowedHost(hostname: string): boolean {
  return ALLOWED_HOSTS.has(hostname);
}

// Parse a boolean-ish flag (1/true/yes → true, 0/false/no → false, else null).
// Shared with `r3 config set requireLogin` so env and persisted paths agree.
export function parseBoolFlag(v: string | undefined): boolean | null {
  const t = v?.trim().toLowerCase();
  if (t === "1" || t === "true" || t === "yes") return true;
  if (t === "0" || t === "false" || t === "no") return false;
  return null;
}
// Any non-loopback bind, Host name, or public URL, or any trusted proxy, serves
// clients beyond this computer. A trusted proxy counts even over loopback.
export function configurationExposed(
  settings: Pick<PersistedConfig, "bind" | "publicUrl" | "allowedHosts" | "trustedProxies">,
): boolean {
  const publicHost = settings.publicUrl ? hostnameOf(settings.publicUrl) : null;
  return (
    !isLoopbackHost(settings.bind || "127.0.0.1") ||
    (!!settings.publicUrl && (publicHost === null || !isLoopbackHost(publicHost))) ||
    (settings.allowedHosts ?? []).some((host) => !isLoopbackHost(host)) ||
    (settings.trustedProxies?.length ?? 0) > 0
  );
}

export const LOGIN_EXPOSURE_ERROR =
  "requireLogin=false is allowed only when r3 serves this computer alone. Run r3 config unset requireLogin (and unset R3_REQUIRE_LOGIN), or remove the external bind, publicUrl, allowedHosts, and trustedProxies settings.";

// A loopback-only server needs no login unless requireLogin opts in. An exposed
// server always requires login: the daemon refuses an explicit opt-out, and this
// value stays true even if that check is bypassed.
const LOGIN_SETTING = parseBoolFlag(process.env.R3_REQUIRE_LOGIN) ?? PERSISTED.requireLogin ?? null;
const EXPOSED = configurationExposed({
  bind: BIND,
  publicUrl: PUBLIC_URL,
  allowedHosts: EXTRA_HOSTS,
  trustedProxies: PERSISTED.trustedProxies,
});
export const LOGIN_POLICY_ERROR = LOGIN_SETTING === false && EXPOSED ? LOGIN_EXPOSURE_ERROR : null;
export const REQUIRE_LOGIN = EXPOSED || LOGIN_SETTING === true;
// No-login mode serves direct local clients only. A forwarded request means an
// undeclared proxy, so it fails closed.
export const REFUSE_PROXIED = !REQUIRE_LOGIN;
// The owner may silence the browser's one-time no-login notice; it is display only.
export const DISABLE_LOGIN_NOTICE =
  parseBoolFlag(process.env.R3_DISABLE_LOGIN_NOTICE) ?? PERSISTED.disableLoginNotice ?? false;

// $XDG_STATE_HOME/r3 (default ~/.local/state/r3): the persistent home for the
// artifact database and content, private server token, worker state, and fallback
// runtime discovery files.
export function stateDir(): string {
  const base = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(base, "r3");
}

// ---- persisted exposure config (config.json) ----
// Written only by `r3 config set` (never auto-persisted from env). No secrets.
export interface PersistedConfig {
  backendUrl?: string;
  trustedProxies?: string[];
  bind?: string;
  port?: number;
  publicUrl?: string;
  allowedHosts?: string[];
  requireLogin?: boolean;
  isolation?: boolean;
  disableLoginNotice?: boolean;
  authTokenIdleDays?: number;
  archiveTtlDays?: number;
  projectGrouping?: "remote" | "manual";
  projectMappings?: Record<string, string>;
}

// $XDG_CONFIG_HOME/r3 (default ~/.config/r3): the home for config.json. Separate
// from the state dir (data) and the runtime dir (volatile daemon.json/lock).
export function configDir(): string {
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "r3");
}

export function configPath(): string {
  return join(configDir(), "config.json");
}

// Keep only correctly-typed fields. config.json is hand-editable, so a wrong-typed
// value must fail SAFE — dropped, so the setting falls to env/derived default —
// rather than corrupt security state: a bare-string `allowedHosts` would otherwise
// spread into the Host allowlist *character by character* (single-letter Hosts
// allowed, the intended host silently not), and a non-boolean `requireLogin` (a
// string, or the number 0) would slip past a `??` check and flip the login gate.
function sanitizeConfig(o: Record<string, unknown>): PersistedConfig {
  const out: PersistedConfig = {};
  if (typeof o.backendUrl === "string") out.backendUrl = o.backendUrl;
  if (
    Array.isArray(o.trustedProxies) &&
    o.trustedProxies.every((value) => typeof value === "string")
  )
    out.trustedProxies = o.trustedProxies;
  if (typeof o.bind === "string") out.bind = o.bind;
  if (typeof o.port === "number" && Number.isInteger(o.port)) out.port = o.port;
  if (typeof o.publicUrl === "string") out.publicUrl = o.publicUrl;
  if (Array.isArray(o.allowedHosts) && o.allowedHosts.every((h) => typeof h === "string")) {
    out.allowedHosts = o.allowedHosts as string[];
  }
  if (typeof o.isolation === "boolean") out.isolation = o.isolation;
  if (typeof o.requireLogin === "boolean") out.requireLogin = o.requireLogin;
  if (typeof o.disableLoginNotice === "boolean") out.disableLoginNotice = o.disableLoginNotice;
  if (
    typeof o.authTokenIdleDays === "number" &&
    Number.isSafeInteger(o.authTokenIdleDays) &&
    o.authTokenIdleDays > 0
  )
    out.authTokenIdleDays = o.authTokenIdleDays;
  if (
    typeof o.archiveTtlDays === "number" &&
    Number.isInteger(o.archiveTtlDays) &&
    o.archiveTtlDays >= 1 &&
    o.archiveTtlDays <= 36500
  )
    out.archiveTtlDays = o.archiveTtlDays;
  if (o.projectGrouping === "remote" || o.projectGrouping === "manual")
    out.projectGrouping = o.projectGrouping;
  if (
    o.projectMappings &&
    typeof o.projectMappings === "object" &&
    !Array.isArray(o.projectMappings) &&
    Object.values(o.projectMappings).every((id) => typeof id === "string")
  )
    out.projectMappings = o.projectMappings as Record<string, string>;
  return out;
}

// Parse config JSON text into a validated PersistedConfig. THROWS on invalid JSON
// (the caller decides tolerate-vs-error); a parseable non-object (array, number,
// null) and wrong-typed fields are normalized away by sanitizeConfig.
function parseConfig(text: string): PersistedConfig {
  const raw = JSON.parse(text) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return sanitizeConfig(raw as Record<string, unknown>);
}

// Read the persisted config, tolerating an absent or malformed file (→ {}), so a
// bad file can never wedge daemon startup or the CLI's import of this module.
export function readConfig(): PersistedConfig {
  try {
    return parseConfig(readFileSync(configPath(), "utf8"));
  } catch {
    return {};
  }
}

// Like readConfig, but for the MUTATING CLI path (`config set`/`unset`): it
// distinguishes "absent" (fresh {}) from "present but unparseable" (throws), so a
// merge-then-write never silently discards the other keys of a file we couldn't
// read. Wrong-typed but parseable fields are still tolerated (sanitized away).
export function readConfigForWrite(): PersistedConfig {
  let text: string;
  try {
    text = readFileSync(configPath(), "utf8");
  } catch (error) {
    // Only a missing file means "start fresh"; any other read failure (EACCES,
    // EISDIR, …) must propagate so the merge-then-write can't clobber the file.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; // absent → start fresh
    throw error;
  }
  return parseConfig(text); // a JSON syntax error propagates to the caller
}

// Persist the config (the whole object; callers merge). Pretty-printed and
// trailing-newline'd so it's hand-editable. No secret, so no 0600 dance. Written
// to a temp file then renamed so a daemon reading config.json mid-write never sees
// a truncated file (rename is atomic on the same filesystem).
export function writeConfig(next: PersistedConfig): void {
  const p = configPath();
  ensureDir(dirname(p));
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, p);
}

// Pin discovery for this process, including stop/start after legacy records are
// removed. Spawned servers/workers receive the exact choice through
// R3_RUNTIME_DIR; XDG_RUNTIME_DIR stays untouched for their own children.
const RUNTIME_DIR = resolve(
  resolveRuntimeDirectory({
    state: stateDir(),
    pinned: process.env.R3_RUNTIME_DIR,
    runtime: process.env.XDG_RUNTIME_DIR,
    system:
      process.platform === "linux" && process.getuid ? `/run/user/${process.getuid()}` : undefined,
    uid: process.getuid?.(),
  }),
);
// Consume the pin: listener commands and other descendants must not inherit it.
delete process.env.R3_RUNTIME_DIR;
export function runtimeDir(): string {
  return RUNTIME_DIR;
}

// daemon.json: runtime dir if available (volatile, matches the daemon's
// lifetime), including the owned Linux system directory when XDG is missing;
// otherwise preserve legacy/portable state discovery.
export function daemonJsonPath(): string {
  return join(RUNTIME_DIR, "daemon.json");
}

// The per-user artifact store. `R3_DB` overrides for tests.
export function stateDbPath(): string {
  return process.env.R3_DB?.trim() || join(stateDir(), "r3.sqlite");
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export interface DaemonInfo {
  agentSocket?: string;
  bootstrapSocket?: string;
  url: string;
  port: number;
  pid: number;
  token?: string;
  version: string;
  protocol?: "artifacts-v3";
  // How this server was launched, recorded by the serving process itself:
  // `exec` is its binary/interpreter (process.execPath — the compiled r3 binary,
  // or the bun that ran the script), `argv` the full command line
  // (process.argv). Used to identify the process before stopping it. Older
  // announcements may omit these fields.
  exec?: string;
  argv?: string[];
  // The URL and login policy resolved from the serving process's own
  // env+config.json. Older announcements may omit these fields.
  publicUrl?: string;
  requireLogin?: boolean;
}

export function readDaemonJson(): DaemonInfo | null {
  try {
    const info = JSON.parse(readFileSync(daemonJsonPath(), "utf8")) as DaemonInfo;
    return info?.url ? info : null;
  } catch {
    return null;
  }
}

export function writeDaemonJson(info: DaemonInfo): void {
  const p = daemonJsonPath();
  ensureDir(dirname(p));
  // Create with mode 0o600 atomically: a plain write leaves the file briefly
  // world-readable (umask 022 → 0644) before the chmod lands — a TOCTOU window
  // in which the token it carries is exposed. `mode` applies only when the file
  // is created, so the chmod stays as belt-and-suspenders to tighten a
  // pre-existing file. (0o600 & ~umask keeps owner rw, no group/other.)
  writeFileSync(p, JSON.stringify(info, null, 2), { mode: 0o600 });
  try {
    chmodSync(p, 0o600); // carries the token — a local secret
  } catch {}
}

export function removeDaemonJson(): void {
  try {
    rmSync(daemonJsonPath());
  } catch {}
}

// ---- daemon start lock ----
//
// Bun's listener enables SO_REUSEPORT, so two daemons can bind the same port —
// the port alone is NOT a mutual-exclusion lock. An O_EXCL pidfile is: only one
// concurrent spawn creates it, and a crashed daemon's stale lock (dead pid) is
// stolen on the next start. Combined with `reusePort:false` on the listener as
// defense-in-depth.
//
// The one state this can't resolve by itself is a lock held by a pid that is
// ALIVE but no longer serving (a wedged event loop). Liveness says "held", so
// every spawn steps aside forever. Nothing here can tell the difference — it's
// sync and can't probe — so `r3 server stop` owns that recovery: it kills the process
// and clears the lock (see stopProcess in cli/daemon-client.ts).

// Colocate the lock with daemon.json (same volatile dir) so their lifetimes
// match: after a reboot $XDG_RUNTIME_DIR is cleared, dropping BOTH. A lock left
// in the persistent state dir would outlive daemon.json and — if its recorded
// pid got reused — wedge every lazy-spawn until manually removed.
function lockPath(): string {
  return join(RUNTIME_DIR, "daemon.lock");
}

export function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0); // signal 0 = existence check, doesn't kill
    return true;
  } catch (e) {
    // EPERM means it exists but isn't ours (shouldn't happen, single-user); ESRCH = gone.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Who holds the start lock, or null if it's free/unreadable. This is the SECOND
// record of who is serving, and it outlives daemon.json — a daemon that stopped
// answering can have its announcement cleared while it keeps the lock. `r3 server stop`
// reads it to find such a process, which daemon.json alone can no longer name.
export function readDaemonLockOwner(): number | null {
  try {
    const pid = Number(readFileSync(lockPath(), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// Drop the lock regardless of owner. Only for `r3 server stop` after it has killed the
// owning process: a killed daemon never runs releaseDaemonLock(), and while the
// lock names a pid the OS may later recycle, every spawn risks losing to a
// stranger. (acquireDaemonLock steals a dead owner's lock on its own, so this is
// belt-and-braces — it just closes the reuse window immediately.)
export function forceReleaseDaemonLock(): void {
  try {
    rmSync(lockPath());
  } catch {}
}

// Try to become the sole starting daemon. Returns true if we hold the lock.
export function acquireDaemonLock(): boolean {
  const lock = lockPath();
  ensureDir(dirname(lock));
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = openSync(lock, "wx"); // O_CREAT | O_EXCL — atomic create-or-fail
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // Held — by a live daemon, or stale from a crash?
      const owner = readDaemonLockOwner() ?? 0;
      if (owner !== process.pid && isPidAlive(owner)) return false; // someone else holds it
      try {
        rmSync(lock); // stale (dead/empty owner) — steal and retry
      } catch {}
    }
  }
  return false;
}

export function releaseDaemonLock(): void {
  try {
    if (Number(readFileSync(lockPath(), "utf8").trim()) === process.pid) rmSync(lockPath());
  } catch {}
}

// The server's master API token, persisted privately (mode 0600) across restarts.
// Automatic local CLI setup obtains it through private Unix IPC. Browser access
// uses session cookies; reusable credentials never enter browser boot or links.
// R3_TOKEN overrides it. Generation is lazy, with no import-time writes.
export function getToken(): string {
  if (process.env.R3_TOKEN) return process.env.R3_TOKEN;
  const f = join(stateDir(), "token");
  try {
    const existing = readFileSync(f, "utf8").trim();
    if (existing) return existing;
  } catch {}
  const tok = randomBytes(24).toString("hex");
  ensureDir(stateDir());
  // Create with mode 0o600 atomically so the secret is never briefly world-
  // readable (umask 022 → 0644) between the write and the chmod — closing the
  // TOCTOU window. The chmod stays as belt-and-suspenders for the (unlikely)
  // pre-existing-file case, where `mode` on writeFileSync isn't applied.
  writeFileSync(f, tok, { mode: 0o600 });
  try {
    chmodSync(f, 0o600);
  } catch {}
  return tok;
}
