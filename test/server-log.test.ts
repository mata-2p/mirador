// server.log (#129): every line the server writes starts with the local date and time (ISO 8601 with its
// offset) and keeps its text after it; every terminal close and every scope stop Mirador requests writes one
// line with the terminal and the reason; a scope stop that does not finish writes one more.
// The real server, with fake systemd-run, systemctl and journalctl first in PATH: no test reaches the real
// systemd or journal. The agent is a stand-in that says it runs, then sleeps.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scratchBase } from './helpers/scratch.ts';
import { STAMP } from './helpers/server-log.ts';
import { parseTimespan, stopScopes } from '../src/terminals/scopes.ts';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
/** One whole line of the output: the stamp, a space, then `text` (a regular expression source). */
const line = (text: string) => new RegExp(`^${STAMP} ${text}$`, 'm');
const SCOPES = { skip: process.platform === 'darwin' && 'needs terminal scopes (systemd-run, systemctl): on macOS the server turns them off without probing' };

let scratch: string;
let bin: string;
let server: ChildProcess | undefined;
let output = '';
let api: (method: string, path: string, body?: unknown) => Promise<Response>;

/** Polls `check` until it gives a value; the deadline is generous for a loaded runner. */
async function waitFor<T>(check: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check().catch(() => undefined);
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out; server output:\n${output}`);
}

const logged = (pattern: RegExp) => waitFor(async () => pattern.exec(output) ?? undefined);

/** A port free right now (the server checks the Host header against its configured port, so not 0). */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return typeof address === 'object' && address ? address.port : 0;
}

/** Starts the server and logs in. `TZ=Etc/GMT+3` is UTC-03:00 all year. */
async function start(): Promise<void> {
  output = '';
  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.ts'], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: join(scratch, 'home'),
      GENTLE_SHELL_HOME: join(scratch, 'no-gentle-shell'),
      XDG_RUNTIME_DIR: join(scratch, 'run'),
      XDG_CONFIG_HOME: join(scratch, 'cfg'),
      XDG_STATE_HOME: join(scratch, 'state'),
      MIRADOR_PORT: String(port),
      MIRADOR_SCOPES: '',
      TZ: 'Etc/GMT+3',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server = child;
  child.stdout?.on('data', (d) => (output += d));
  child.stderr?.on('data', (d) => (output += d));
  await logged(/Mirador listening on /);
  const base = `http://127.0.0.1:${port}`;
  const state = await waitFor(async () => JSON.parse(await readFile(join(scratch, 'run', 'mirador', 'state.json'), 'utf8')));
  const boot = await fetch(`${base}/bootstrap`, { method: 'POST', headers: { authorization: `Bearer ${state.launchSecret}` } });
  const nonce = new URL(((await boot.json()) as { url: string }).url).hash.replace('#launch=', '');
  const session = await fetch(`${base}/api/session`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ nonce }) });
  const token = ((await session.json()) as { token: string }).token;
  api = (method, path, body) =>
    fetch(`${base}${path}`, { method, headers: { origin: base, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function stop(): Promise<void> {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const closed = new Promise((resolve) => server!.once('close', resolve));
  server.kill('SIGTERM');
  await closed;
}

/** Opens an agent in folder `rel` and resolves with its id once the stand-in agent runs. */
async function openAgent(rel: string): Promise<string> {
  const response = await api('POST', '/api/terminals', { ws: 'dev', rel, kind: 'agent', cols: 80, rows: 24 });
  assert.equal(response.status, 201);
  const { id } = (await response.json()) as { id: string };
  await waitFor(async () => (await readFile(join(scratch, 'home', `ready-${id}`), 'utf8'), true));
  return id;
}

before(async () => {
  scratch = await realpath(await mkdtemp(join(scratchBase(), 'mirador-server-log-')));
  bin = join(scratch, 'bin');
  const root = join(scratch, 'root');
  for (const rel of ['alpha', 'beta', 'gamma', 'delta']) await mkdir(join(root, rel), { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(join(scratch, 'home'), { recursive: true });
  await mkdir(join(scratch, 'cfg', 'mirador'), { recursive: true });
  // Like `systemd-run --scope`, the fake runs the command after `--` in place.
  await writeFile(join(bin, 'systemd-run'), '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  // `show` says systemd's stop timeout is 3 s. `stop` succeeds, unless stop/<unit> says: not-loaded and denied fail
  // as the real one does, hang never answers, slow takes 2.3 s (at that timeout). `is-active` prints states/<unit>
  // (default inactive). Each call is logged with the pid that ran it.
  await mkdir(join(scratch, 'states'), { recursive: true });
  await mkdir(join(scratch, 'stop'), { recursive: true });
  await writeFile(join(bin, 'systemctl'), [
    '#!/bin/sh',
    `printf '%s %s\\n' "$PPID" "$*" >> '${join(scratch, 'systemctl.log')}'`,
    'what="$2"; shift 3',
    'if [ "$what" = show ]; then echo DefaultTimeoutStopUSec=3s; exit 0; fi',
    'if [ "$what" = stop ]; then',
    `  case "$(cat '${join(scratch, 'stop')}'/"$1" 2>/dev/null)" in`,
    '    not-loaded) echo "Failed to stop $1: Unit $1 not loaded." >&2; exit 5 ;;',
    '    denied) echo "Failed to stop $1: Access denied" >&2; exit 1 ;;',
    '    hang) exec sleep 10 ;;',
    '    slow) sleep 2.3 ;;',
    '  esac',
    '  exit 0',
    'fi',
    `if [ "$what" = is-active ]; then for unit in "$@"; do if [ -f '${join(scratch, 'states')}'/"$unit" ]; then cat '${join(scratch, 'states')}'/"$unit"; else echo inactive; fi; done; exit 0; fi`,
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  // The user journal: a unit listed in timed-out has the result 'timeout' (systemd's stop timed out and it sent SIGKILL).
  await writeFile(join(bin, 'journalctl'), [
    '#!/bin/sh',
    `printf '%s %s\\n' "$PPID" "$*" >> '${join(scratch, 'journalctl.log')}'`,
    'case " $* " in *" UNIT_RESULT=timeout "*) ;; *) exit 0 ;; esac',
    'for arg in "$@"; do',
    '  case "$arg" in USER_UNIT=*)',
    `    unit="\${arg#USER_UNIT=}"; if grep -qx "$unit" '${join(scratch, 'timed-out')}' 2>/dev/null; then echo "$unit"; fi ;;`,
    '  esac',
    'done',
    '',
  ].join('\n'), { mode: 0o755 });
  // The agent: says it runs (ready-<terminal id>), then waits; SIGTERM ends it at once.
  await writeFile(join(bin, 'agent'), '#!/bin/sh\n: > "$HOME/ready-$HERDR_PANE_ID"\nexec sleep 600\n', { mode: 0o755 });
  await writeFile(join(scratch, 'cfg', 'mirador', 'config.json'), JSON.stringify({ root, engramUrl: 'http://127.0.0.1:9', agentCommand: join(bin, 'agent'), launches: { reserveMb: 0 } }));
  await start();
});

after(async () => {
  await stop();
  if (server && server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
  await rm(scratch, { recursive: true, force: true });
});

test('every line the server writes starts with the local date and time with its offset, and keeps its text after it', SCOPES, async () => {
  const lines = output.split('\n').filter((text) => text !== '');
  assert.ok(lines.length >= 2, output);
  for (const text of lines) assert.match(text, new RegExp(`^${STAMP} `), 'every line is stamped');
  // TZ=Etc/GMT+3: the local time, 3 h behind UTC, within a minute of now.
  const stamp = lines[0].split(' ')[0];
  assert.match(stamp, /-03:00$/);
  assert.ok(Math.abs(Date.parse(stamp) - Date.now()) < 60_000, stamp);
  // Existing lines keep their text after the stamp, so the docs and greps that quote them still match.
  assert.match(output, line(String.raw`mirador: terminal scopes on: each terminal runs in its own systemd user scope \(mirador-<kind>-<id>\.scope\)`));
  assert.match(output, line(String.raw`Mirador listening on http://127\.0\.0\.1:\d+ \(1 workspaces\); open it with bin/mirador`));
});

test('× in a window: the close is logged with the terminal and reason window, and the clean-exit line keeps its text', SCOPES, async () => {
  const id = await openAgent('alpha');
  assert.equal((await api('DELETE', `/api/terminals/${id}?from=window`)).status, 204);
  await logged(line(`mirador: close agent ${id} of workspace "dev" folder "alpha", reason: window`));
  await logged(line(String.raw`mirador: agent \d+ exited \d+ ms after SIGTERM`));
});

test('any other DELETE /api/terminals/:id: the close is logged with reason api', SCOPES, async () => {
  const id = await openAgent('beta');
  assert.equal((await api('DELETE', `/api/terminals/${id}`)).status, 204);
  await logged(line(`mirador: close agent ${id} of workspace "dev" folder "beta", reason: api`));
  assert.doesNotMatch(output, new RegExp(`close agent ${id} .*reason: window`));
});

test('a scope stop that does not finish is logged: systemd timed out and killed it, or it still runs', SCOPES, async () => {
  const late = await openAgent('delta');
  await writeFile(join(scratch, 'timed-out'), `mirador-agent-${late}.scope\n`);
  await writeFile(join(scratch, 'stop', `mirador-agent-${late}.scope`), 'slow');
  assert.equal((await api('DELETE', `/api/terminals/${late}`)).status, 204);
  await logged(line(`mirador: scope mirador-agent-${late}\\.scope did not stop cleanly: systemd's stop timed out, so it killed what was left \\(result timeout\\)`));
  const journal = await readFile(join(scratch, 'journalctl.log'), 'utf8');
  assert.match(journal, new RegExp(`^\\d+ --user .*UNIT_RESULT=timeout.* USER_UNIT=mirador-agent-${late}\\.scope`, 'm'), 'it asks the user journal for that unit\'s result');

  const stuck = await openAgent('delta');
  await writeFile(join(scratch, 'states', `mirador-agent-${stuck}.scope`), 'deactivating\n');
  assert.equal((await api('DELETE', `/api/terminals/${stuck}`)).status, 204);
  await logged(line(`mirador: scope mirador-agent-${stuck}\\.scope did not stop cleanly: still deactivating after systemctl stop`));
  for (const id of [late, stuck]) assert.equal(output.split(`mirador-agent-${id}.scope did not stop cleanly`).length, 2, 'one line per stop');
});

test('shutdown: closeAll logs each terminal it closes with reason shutdown', SCOPES, async () => {
  const id = await openAgent('gamma');
  await waitFor(async () => (JSON.parse(await readFile(join(scratch, 'state', 'mirador', 'open-agents.json'), 'utf8')).agents.some((r: { id: string }) => r.id === id) ? true : undefined));
  await stop();
  assert.match(output, line(`mirador: close agent ${id} of workspace "dev" folder "gamma", reason: shutdown`));
});

test('restore at startup: the previous agent\'s scope stop is logged with its unit, workspace, folder and reason restore', SCOPES, async () => {
  const records = JSON.parse(await readFile(join(scratch, 'state', 'mirador', 'open-agents.json'), 'utf8')) as { agents: Array<{ id: string; rel: string }> };
  const [gamma] = records.agents.filter((r) => r.rel === 'gamma');
  assert.ok(gamma, 'the agent open at shutdown is kept for the next start');
  await start();
  await logged(line(`mirador: stop scope mirador-agent-${gamma.id}\\.scope of workspace "dev" folder "gamma", reason: restore`));
  await logged(line(String.raw`mirador: reopened 1 agent\(s\), dropped 0`));
});

/** stopScopes as the server runs it, with the fakes above; resolves with the lines it logged and the calls this process made. */
async function stopLogged(units: Record<string, string>, timeoutMs?: number) {
  for (const [unit, how] of Object.entries(units)) await writeFile(join(scratch, 'stop', `${unit}.scope`), how);
  const lines: string[] = [];
  const running = await stopScopes(Object.keys(units), { command: join(bin, 'systemctl'), journal: join(bin, 'journalctl'), timeoutMs, log: (text) => lines.push(text) });
  const mine = async (file: string) => (await readFile(join(scratch, file), 'utf8').catch(() => '')).split('\n').filter((call) => call.startsWith(`${process.pid} `));
  return { lines, running, journal: await mine('journalctl.log'), systemctl: await mine('systemctl.log') };
}

test('a stop systemctl answers "not loaded" logs nothing; one failing with another error logs it', SCOPES, async () => {
  const { lines } = await stopLogged({ 'mirador-agent-gone': 'not-loaded', 'mirador-agent-denied': 'denied' });
  assert.deepEqual(lines, ['mirador: scope mirador-agent-denied.scope did not stop cleanly: systemctl stop failed: Failed to stop mirador-agent-denied.scope: Access denied']);
});

test('a stop that outlasts its timeout logs that systemctl gave no answer', SCOPES, async () => {
  const { lines } = await stopLogged({ 'mirador-agent-hung': 'hang' }, 300);
  assert.deepEqual(lines, ['mirador: scope mirador-agent-hung.scope did not stop cleanly: systemctl stop gave no answer within 300 ms']);
});

test('a stop that took systemd\'s stop timeout: the journal\'s result timeout when it has one, else the duration', SCOPES, async () => {
  await writeFile(join(scratch, 'timed-out'), 'mirador-agent-killed.scope\n');
  const { lines, journal } = await stopLogged({ 'mirador-agent-killed': 'slow', 'mirador-agent-late': 'slow', 'mirador-agent-quick': '' });
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.ok(lines.includes("mirador: scope mirador-agent-killed.scope did not stop cleanly: systemd's stop timed out, so it killed what was left (result timeout)"), lines.join('\n'));
  assert.match(lines.find((text) => text.includes('mirador-agent-late')) ?? '', /^mirador: scope mirador-agent-late\.scope did not stop cleanly: the stop took \d+ ms, at systemd's stop timeout, so it likely killed what was left$/);
  assert.equal(journal.filter((call) => call.includes('USER_UNIT=mirador-agent-late.scope')).length, 3, 'the journal is asked 3 times for a unit it has nothing on');
  assert.ok(journal.every((call) => !call.includes('mirador-agent-quick')), 'a fast stop is never looked up');
});

test('when every stop was fast, no journalctl runs; systemd\'s stop timeout is read once per process', SCOPES, async () => {
  const before = await stopLogged({});
  const { lines, journal, systemctl } = await stopLogged({ 'mirador-agent-fast1': '', 'mirador-agent-fast2': '' });
  assert.deepEqual(lines, []);
  assert.deepEqual(journal, before.journal, 'no journalctl');
  assert.equal(systemctl.filter((call) => call.includes(' show ')).length, 1, systemctl.join('\n'));
});

test('systemd\'s stop timeout as systemctl show prints it', () => {
  assert.deepEqual(['10s', '1min 30s', '1.500000s', '500ms', 'infinity', '', 'soon'].map(parseTimespan), [10_000, 90_000, 1500, 500, Infinity, null, null]);
});
