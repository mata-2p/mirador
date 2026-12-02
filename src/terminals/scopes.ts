import { execFile } from 'node:child_process';

/**
 * Transient systemd user scopes for terminals. systemd-oomd kills a whole cgroup on a
 * swap kill, so each pty gets its own: an OOM kill takes one terminal, not the server
 * and every agent with it.
 *
 * `systemd-run --scope` execs the command in place: the pty child keeps its pid, signals,
 * environment, folder and exit code or signal. `--expand-environment=no` keeps a `$` in the
 * command as written (systemd-run expands `$VAR` and `$$` by default).
 */
export const SCOPE_FLAGS = ['--user', '--scope', '--collect', '--quiet', '--expand-environment=no'];

/** The scope unit (without `.scope`) of terminal `id`: `mirador-agent-<id>` or `mirador-shell-<id>`. */
export function scopeUnit(kind: string, id: string): string {
  return `mirador-${kind}-${id}`;
}

/** `file args…` run inside the transient scope `<unit>.scope`. */
export function scopeCommand(unit: string, file: string, args: string[]): { file: string; args: string[] } {
  return { file: 'systemd-run', args: [...SCOPE_FLAGS, `--unit=${unit}`, '--', file, ...args] };
}

/**
 * How long one `systemctl --user stop` may take. systemd itself sends SIGTERM to every
 * process of the scope and SIGKILL after its TimeoutStopSec (DefaultTimeoutStopSec, 90 s
 * unless the user manager sets less); a stop still pending when this runs out goes on.
 */
export const STOP_TIMEOUT_MS = 20_000;

/** How long one query may take: `systemctl show` and each journalctl read. */
const QUERY_TIMEOUT_MS = 2000;
/** systemd's own DefaultTimeoutStopSec, for a user manager that does not say its own. */
const SYSTEMD_STOP_TIMEOUT_MS = 90_000;
/** A stop that took at least systemd's stop timeout minus this ended at that timeout. */
const AT_TIMEOUT_SLACK_MS = 1000;
/** The journal may write a unit's result after its stop returns: this many reads, this far apart. */
const JOURNAL_TRIES = 3;
const JOURNAL_RETRY_MS = 300;

/** What `command --user …args` printed, and why it failed: null when it exited 0, `timeout` when it ran out of time. */
function systemctl(command: string, args: string[], timeoutMs: number): Promise<{ stdout: string; failure: string | null }> {
  return new Promise((resolve) =>
    execFile(command, ['--user', ...args], { timeout: timeoutMs }, (error, stdout, stderr) =>
      resolve({ stdout: String(stdout), failure: !error ? null : error.killed ? 'timeout' : String(stderr).trim().split('\n')[0] || error.message }),
    ),
  );
}

const SPAN_MS: Record<string, number> = { us: 0.001, ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000, M: 2_629_800_000, y: 31_557_600_000 };

/** A systemd time span as `systemctl show` prints it (`10s`, `1min 30s`, `infinity`) in ms; null when it is not one. */
export function parseTimespan(text: string): number | null {
  const value = text.trim();
  if (value === 'infinity') return Infinity;
  if (value === '') return null;
  let total = 0;
  for (const part of value.split(/\s+/)) {
    const match = /^(\d+(?:\.\d+)?)(us|ms|s|min|h|d|w|M|y)$/.exec(part);
    if (!match) return null;
    total += Number(match[1]) * SPAN_MS[match[2]];
  }
  return total;
}

const stopTimeouts = new Map<string, Promise<number>>();

/** The user manager's stop timeout (DefaultTimeoutStopUSec), read once per process; 90 s when it does not say. */
function userStopTimeout(command: string): Promise<number> {
  let timeout = stopTimeouts.get(command);
  if (!timeout) {
    timeout = systemctl(command, ['show', '-p', 'DefaultTimeoutStopUSec'], QUERY_TIMEOUT_MS).then(
      ({ stdout }) => parseTimespan(stdout.replace(/^DefaultTimeoutStopUSec=/, '')) ?? SYSTEMD_STOP_TIMEOUT_MS,
    );
    stopTimeouts.set(command, timeout);
  }
  return timeout;
}

interface Stop {
  failure: string | null;
  /** How long `systemctl stop` took. */
  ms: number;
}

/** Why the stop of one unit did not finish cleanly, or null when it did. */
function stopProblem(stop: Stop, state: string | undefined, timedOut: boolean, atTimeout: boolean, timeoutMs: number): string | null {
  // The surest cause wins: the journal's own result, then what systemctl said, then the unit's state, last the duration alone.
  if (timedOut) return "systemd's stop timed out, so it killed what was left (result timeout)";
  if (stop.failure === 'timeout') return `systemctl stop gave no answer within ${timeoutMs} ms`;
  if (stop.failure !== null && !/not loaded/.test(stop.failure)) return `systemctl stop failed: ${stop.failure}`;
  if (isRunning(state)) return `still ${state} after systemctl stop`;
  if (atTimeout) return `the stop took ${stop.ms} ms, at systemd's stop timeout, so it likely killed what was left`;
  return null;
}

const isRunning = (state: string | undefined) => state !== undefined && state !== '' && state !== 'inactive' && state !== 'failed';

/**
 * Stops the scopes `units` (names without `.scope`) and everything still running in them,
 * then resolves with the ones that still run. Each unit gets its own `systemctl stop`: one
 * that is already gone fails only its own call (systemctl refuses the whole job list when
 * one unit is not loaded). Never rejects; a state systemctl does not answer counts as gone.
 *
 * With `log`, a stop that did not finish writes one line per unit (#129): systemctl stop failed or gave no
 * answer in time, the unit still runs, or systemd's own stop timed out and it sent SIGKILL. That last one
 * leaves no trace in systemctl: the stop job still ends "done" (exit 0), and `--collect` unloads the unit at
 * once. So each stop is timed, and only one that took the user manager's stop timeout (DefaultTimeoutStopUSec,
 * read once) is looked up in the user journal, where the user manager logs "Unit failed" with
 * `UNIT_RESULT=timeout` (as scopeOomKilled reads `oom-kill`). Without that line yet, the duration alone says
 * so. When every stop was fast, no journalctl runs. A unit already gone ("not loaded") is no failure.
 */
export async function stopScopes(
  units: string[],
  options: { command?: string; timeoutMs?: number; journal?: string; log?: (line: string) => void } = {},
): Promise<string[]> {
  if (units.length === 0) return [];
  const command = options.command ?? 'systemctl';
  const timeoutMs = options.timeoutMs ?? STOP_TIMEOUT_MS;
  const { log } = options;
  const since = Math.floor(Date.now() / 1000);
  const limit = log ? userStopTimeout(command) : undefined;
  const stops: Stop[] = await Promise.all(
    units.map(async (unit) => {
      const started = Date.now();
      const { failure } = await systemctl(command, ['stop', '--', `${unit}.scope`], timeoutMs);
      return { failure, ms: Date.now() - started };
    }),
  );
  const states = (await systemctl(command, ['is-active', '--', ...units.map((unit) => `${unit}.scope`)], 5000)).stdout.split('\n');
  if (log && limit) {
    const atTimeoutMs = (await limit) - AT_TIMEOUT_SLACK_MS;
    const slow = units.filter((_, i) => stops[i].failure === null && stops[i].ms >= atTimeoutMs);
    const timedOut = slow.length > 0 ? await journalTimeouts(options.journal ?? 'journalctl', slow, since) : new Set<string>();
    units.forEach((unit, i) => {
      const why = stopProblem(stops[i], states[i], timedOut.has(`${unit}.scope`), slow.includes(unit), timeoutMs);
      if (why) log(`mirador: scope ${unit}.scope did not stop cleanly: ${why}`);
    });
  }
  return units.filter((_, i) => isRunning(states[i]));
}

/**
 * The scopes of `units` the user journal says ended with result 'timeout' since `since` (Unix seconds); none when it
 * cannot tell. It asks up to JOURNAL_TRIES times, for the units not found yet.
 */
async function journalTimeouts(command: string, units: string[], since: number): Promise<Set<string>> {
  const found = new Set<string>();
  for (let attempt = 1; attempt <= JOURNAL_TRIES; attempt++) {
    const left = units.filter((unit) => !found.has(`${unit}.scope`));
    if (left.length === 0) break;
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, JOURNAL_RETRY_MS));
    const args = ['UNIT_RESULT=timeout', ...left.map((unit) => `USER_UNIT=${unit}.scope`), `--since=@${since}`, '-o', 'cat', '--output-fields=USER_UNIT', '-q', '--no-pager'];
    const { stdout } = await systemctl(command, args, QUERY_TIMEOUT_MS);
    // `-o cat` with --output-fields prints each value alone; a `USER_UNIT=` prefix is dropped too, should one come.
    for (const unit of stdout.split('\n')) if (unit.trim()) found.add(unit.trim().replace(/^USER_UNIT=/, ''));
  }
  return found;
}

/**
 * Whether the scope `unit` (without `.scope`) ended because memory ran out: systemd-oomd or
 * the kernel killed it, and the user manager logged its result 'oom-kill' to the user journal
 * (`USER_UNIT=<unit>.scope UNIT_RESULT=oom-kill`). The pty can report the kill before that
 * line is written, so it asks `attempts` times, `delayMs` apart. Without the line (no journal,
 * no journalctl, another reason), false: it never guesses from the signal alone.
 */
export async function scopeOomKilled(unit: string, options: { command?: string; attempts?: number; delayMs?: number } = {}): Promise<boolean> {
  const args = ['--user', `USER_UNIT=${unit}.scope`, 'UNIT_RESULT=oom-kill', '-o', 'cat', '-n', '1', '-q', '--no-pager'];
  const attempts = options.attempts ?? 4;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const found = await new Promise<boolean>((resolve) =>
      execFile(options.command ?? 'journalctl', args, { timeout: QUERY_TIMEOUT_MS }, (error, stdout) => resolve(!error && String(stdout).trim() !== '')),
    );
    if (found) return true;
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 500));
  }
  return false;
}

/** Whether a scope can be created here: resolves with why not, or null when it can. */
export type ScopeProbe = () => Promise<string | null>;

/**
 * Runs `systemd-run <SCOPE_FLAGS> -- true` once (missing user manager or bus, an old
 * systemd without one of the flags, or no systemd at all all fail it).
 */
export function probeScopes(command = 'systemd-run', timeoutMs = 2000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(command, [...SCOPE_FLAGS, '--', 'true'], { timeout: timeoutMs }, (error, _stdout, stderr) => {
      if (!error) return resolve(null);
      if (error.killed) return resolve(`no answer within ${timeoutMs} ms`);
      resolve(String(stderr).trim().split('\n')[0] || error.message);
    });
  });
}

/**
 * Decides once, at startup, whether terminals run in their own scopes: on unless the
 * config says `scopes: false` or MIRADOR_SCOPES=0, and only when the probe works.
 * macOS has no systemd: there scopes are off without probing.
 * `message` is the one line Mirador logs about it.
 */
export async function decideScopes(options: {
  config: { scopes?: unknown };
  env: Record<string, string | undefined>;
  probe: ScopeProbe;
  /** `process.platform` unless given. */
  platform?: NodeJS.Platform;
}): Promise<{ enabled: boolean; message: string }> {
  if (options.env.MIRADOR_SCOPES === '0') return { enabled: false, message: 'mirador: terminal scopes off (MIRADOR_SCOPES=0)' };
  if (options.config.scopes === false) return { enabled: false, message: 'mirador: terminal scopes off (config scopes: false)' };
  if ((options.platform ?? process.platform) === 'darwin') {
    return { enabled: false, message: 'mirador: terminal scopes off: macOS has no systemd, so terminals run without memory limits (limits not available on macOS)' };
  }
  const problem = await options.probe();
  if (problem !== null) return { enabled: false, message: `mirador: terminal scopes off: systemd-run --user --scope failed (${problem})` };
  return { enabled: true, message: 'mirador: terminal scopes on: each terminal runs in its own systemd user scope (mirador-<kind>-<id>.scope)' };
}
