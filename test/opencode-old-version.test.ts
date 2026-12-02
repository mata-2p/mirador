// An opencode older than 2.0.0 (opencode 1.x has no `--standalone` and another plugin API, #124) starts
// without Mirador's bridge, like Codex: no `--standalone`, no OPENCODE_CONFIG_CONTENT, no `--session` on a
// restore or wake, so no attention, no resume and no idle sleep. The server reads `opencode --version` once per
// server life, never at start: the first time an opencode terminal is about to start (opened, batch, restored, woken),
// from the opencode agent terminals run (the configured path, else the `opencode` on the server's own PATH; ~/.bashrc
// is never run for it), says in one log line per launch kind which opencode and version it found and which one is
// needed, and GET /api/agents then offers it with no attention and no resume (before the read, with the bridge). A
// version it cannot read keeps the bridge, with one log line. Only opencode terminals wait for the version; every
// other terminal, and GET /api/agents, goes on at once. The real server runs with a
// scratch HOME, runtime, state and config dir and a PATH of stand-ins: the fake `opencode` answers `--version`
// and otherwise records its argv and OPENCODE_CONFIG_CONTENT, then idles. No real agent binary ever runs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scratchBase } from './helpers/scratch.ts';
import { unstamped } from './helpers/server-log.ts';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const S1 = 'ses_7f3e2d1c0b9aXyZwVuTsRqPoNm';
const S2 = 'ses_7f3e2d1c0b97QwErTyUiOpAsDf';
/** The log lines for an opencode 1.19.6 at `file`. */
const OLD_START = (file: string) => `mirador: opencode 1.19.6 (${file}) is older than 2.0.0, the first opencode with --standalone and the plugin API Mirador's bridge needs: opencode agents start without it (no attention, no resume, no idle sleep); update opencode to 2.0.0 or newer`;
const OLD_RESUME = (file: string) => `mirador: opencode 1.19.6 (${file}) is older than 2.0.0, which resuming an opencode session from Mirador needs: a reopened or woken opencode agent starts a fresh session (no --session)`;

type Info = { id: string; rel: string; agent?: string };
type Api = (method: string, path: string, body?: unknown) => Promise<Response>;

interface Mirador {
  scratch: string;
  output: () => string;
  api: Api;
  stop(): Promise<void>;
}

const scratches: string[] = [];
const servers: ChildProcess[] = [];
after(async () => {
  for (const server of servers) if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
  for (const dir of scratches) await rm(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return typeof address === 'object' && address ? address.port : 0;
}

async function waitFor<T>(check: () => Promise<T | undefined>, ms = 8000, why = () => ''): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check().catch(() => undefined);
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out${why()}`);
}

/** A fake opencode whose `--version` runs `version` (shell), and otherwise records how it was started and idles. */
const fakeOpencode = (version: string) => [
  '#!/bin/sh',
  `if [ "$1" = --version ]; then printf 'run\\n' >> "$HOME/version-runs"; ${version}; fi`,
  '{ printf \'%s\\n\' "${0##*/}"; for word in "$@"; do printf \'%s\\n\' "$word"; done; printf \'config=%s\\n\' "${OPENCODE_CONFIG_CONTENT-<unset>}"; } > "$HOME/args-$HERDR_PANE_ID.tmp"',
  '/bin/mv -f "$HOME/args-$HERDR_PANE_ID.tmp" "$HOME/args-$HERDR_PANE_ID"',
  'exec /bin/sleep 600',
  '',
].join('\n');

/**
 * A scratch Mirador home whose PATH holds gentle-shell and a fake opencode with `version`, config `extra`.
 * `agentVersion` adds a second fake opencode in `<scratch>/agent-bin`, which only the agent bash's PATH has (its
 * ~/.bashrc puts it first, and leaves `<home>/bashrc-ran` behind).
 */
async function place(name: string, version: string, extra: object = {}, agentVersion?: string): Promise<string> {
  const scratch = await realpath(await mkdtemp(join(scratchBase(), `mirador-opencode-old-${name}-`)));
  scratches.push(scratch);
  for (const rel of ['alpha', 'beta', 'gamma', 'delta']) await mkdir(join(scratch, 'root', rel), { recursive: true });
  await mkdir(join(scratch, 'home'), { recursive: true });
  await mkdir(join(scratch, 'bin'), { recursive: true });
  await writeFile(join(scratch, 'bin', 'opencode'), fakeOpencode(version), { mode: 0o755 });
  if (agentVersion) {
    await mkdir(join(scratch, 'agent-bin'), { recursive: true });
    await writeFile(join(scratch, 'agent-bin', 'opencode'), fakeOpencode(agentVersion), { mode: 0o755 });
    await writeFile(join(scratch, 'home', '.bashrc'), `: > "$HOME/bashrc-ran"; PATH="${join(scratch, 'agent-bin')}:$PATH"\n`);
  }
  await writeFile(join(scratch, 'bin', 'gentle-shell'), '#!/bin/sh\nexec /bin/sleep 600\n', { mode: 0o755 });
  await mkdir(join(scratch, 'gentle-ai'), { recursive: true });
  await writeFile(join(scratch, 'gentle-ai', 'state.json'), JSON.stringify({ installed_agents: ['pi', 'opencode'] }));
  await mkdir(join(scratch, 'cfg', 'mirador'), { recursive: true });
  await writeFile(join(scratch, 'cfg', 'mirador', 'config.json'), JSON.stringify({ root: join(scratch, 'root'), engramUrl: 'http://127.0.0.1:9', launches: { batchSize: 10, settleMs: 0, reserveMb: 0 }, ...extra }));
  return scratch;
}

async function start(scratch: string): Promise<Mirador> {
  let output = '';
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['src/server.ts'], {
    cwd: APP_DIR,
    env: {
      PATH: join(scratch, 'bin'),
      HOME: join(scratch, 'home'),
      GENTLE_AI_HOME: join(scratch, 'gentle-ai'),
      GENTLE_SHELL_HOME: join(scratch, 'no-gentle-shell'),
      MIRADOR_SCOPES: '0',
      XDG_RUNTIME_DIR: join(scratch, 'run'),
      XDG_CONFIG_HOME: join(scratch, 'cfg'),
      XDG_STATE_HOME: join(scratch, 'state'),
      MIRADOR_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(server);
  server.stdout?.on('data', (d) => (output += d));
  server.stderr?.on('data', (d) => (output += d));
  const why = () => `; server output:\n${output}`;
  const statePath = join(scratch, 'run', 'mirador', 'state.json');
  const state = await waitFor(async () => {
    const value = JSON.parse(await readFile(statePath, 'utf8')) as { pid: number; launchSecret: string };
    return value.pid === server.pid ? value : undefined;
  }, 15_000, why);
  const boot = await fetch(`${base}/bootstrap`, { method: 'POST', headers: { authorization: `Bearer ${state.launchSecret}` } });
  const nonce = new URL(((await boot.json()) as { url: string }).url).hash.replace('#launch=', '');
  const session = await fetch(`${base}/api/session`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ nonce }) });
  const token = ((await session.json()) as { token: string }).token;
  const api: Api = (method, path, body) =>
    fetch(`${base}${path}`, { method, headers: { origin: base, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return {
    scratch,
    output: () => unstamped(output),
    api,
    stop: async () => {
      if (server.exitCode !== null || server.signalCode !== null) return;
      const exited = new Promise((resolve) => server.once('exit', resolve));
      server.kill('SIGTERM');
      await exited;
    },
  };
}

/** The argv and OPENCODE_CONFIG_CONTENT (`<unset>` when absent) the stand-in of terminal `id` was started with. */
async function started(m: Mirador, id: string): Promise<{ argv: string[]; config: string }> {
  const lines = await waitFor(async () => (await readFile(join(m.scratch, 'home', `args-${id}`), 'utf8')).split('\n').slice(0, -1), 8000, () => `; server output:\n${m.output()}`);
  return { argv: lines.slice(0, -1), config: lines.at(-1)!.replace(/^config=/, '') };
}

async function open(m: Mirador, rel: string, agent?: string): Promise<Info> {
  const response = await m.api('POST', '/api/terminals', { ws: 'dev', rel, kind: 'agent', cols: 90, rows: 33, ...(agent ? { agent } : {}) });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()) as Info;
}

const count = (output: string, line: string) => output.split('\n').filter((row) => row === line).length;
const offered = async (m: Mirador) => ((await (await m.api('GET', '/api/agents')).json()) as { agents: Array<{ id: string | null; attention: string; resume: boolean }> }).agents;
const restoreDone = (m: Mirador) => waitFor(async () => (/^mirador: reopened \d+ agent\(s\), dropped \d+$/m.test(m.output()) ? true : undefined), 15_000, () => `; server output:\n${m.output()}`);

test('an opencode older than 2.0.0, chosen beside another agent, starts without --standalone or its plugin, offered with no attention or resume, and the log names both versions once', async () => {
  const m = await start(await place('chosen', 'echo 1.19.6; exit 0'));
  try {
    const alpha = await open(m, 'alpha', 'opencode');
    const agents = ((await (await m.api('GET', '/api/agents')).json()) as { agents: Array<{ id: string; attention: string; resume: boolean }> }).agents;
    assert.deepEqual(agents.find((agent) => agent.id === 'opencode'), { id: 'opencode', label: 'opencode', command: 'opencode', configured: false, attention: 'none', resume: false });
    assert.deepEqual(await started(m, alpha.id), { argv: ['opencode'], config: '<unset>' });
    const beta = await open(m, 'beta', 'opencode');
    assert.deepEqual(await started(m, beta.id), { argv: ['opencode'], config: '<unset>' });
    assert.equal(count(m.output(), OLD_START(join(m.scratch, 'bin', 'opencode'))), 1, `one log line for every opencode started; server output:\n${m.output()}`);
    assert.equal(m.output().includes('--standalone'), true, 'the log line says what the old opencode lacks');
  } finally {
    await m.stop();
  }
});

test('a configured opencode older than 2.0.0 starts exactly as configured, without --standalone or its plugin, offered with no attention or resume', async () => {
  const m = await start(await place('configured', 'echo 1.19.6; exit 0', { agentCommand: 'opencode' }));
  try {
    const alpha = await open(m, 'alpha');
    assert.deepEqual((await offered(m))[0], { id: 'opencode', label: 'opencode', command: 'opencode', configured: true, attention: 'none', resume: false });
    assert.deepEqual(await started(m, alpha.id), { argv: ['opencode'], config: '<unset>' });
    assert.equal(count(m.output(), OLD_START(join(m.scratch, 'bin', 'opencode'))), 1, m.output());
  } finally {
    await m.stop();
  }
});

test('with an opencode older than 2.0.0, a restore and a wake of opencode records start a fresh session: no --session, no --standalone, not resumable', async () => {
  const scratch = await place('restore', 'echo 1.19.6; exit 0');
  const record = (id: string, rel: string, extra: object) => ({ id, workspaceId: 'dev', rel, cwd: join(scratch, 'root', rel), cols: 90, rows: 33, sessionFile: null, createdAt: '2026-11-20T00:00:00.000Z', agent: 'opencode', ...extra });
  await mkdir(join(scratch, 'state', 'mirador'), { recursive: true });
  await writeFile(join(scratch, 'state', 'mirador', 'open-agents.json'), JSON.stringify({
    owner: join(scratch, 'cfg', 'mirador', 'config.json'),
    // Records an opencode 2 left: one still working (reopened at the restore), one finished (left asleep).
    agents: [record('r-working', 'gamma', { session: S1, lastState: 'working' }), record('r-finished', 'delta', { session: S2, lastState: 'finished' })],
  }), { mode: 0o600 });
  const m = await start(scratch);
  try {
    await restoreDone(m);
    const gamma = await waitFor(async () => ((await (await m.api('GET', '/api/terminals')).json()) as Info[]).find((info) => info.rel === 'gamma'));
    assert.deepEqual(await started(m, gamma.id), { argv: ['opencode'], config: '<unset>' }, 'restore: no --session and no --standalone');
    const sleeping = ((await (await m.api('GET', '/api/terminals/sleeping')).json()) as { agents: Array<{ id: string; agent: string | null; resumable: boolean }> }).agents;
    assert.deepEqual(sleeping.map((a) => [a.id, a.agent, a.resumable]), [['r-finished', 'opencode', false]]);
    assert.equal((await m.api('POST', '/api/terminals/sleeping/r-finished/wake')).status, 202);
    const delta = await waitFor(async () => ((await (await m.api('GET', '/api/terminals')).json()) as Info[]).find((info) => info.rel === 'delta'), 15_000);
    assert.deepEqual(await started(m, delta.id), { argv: ['opencode'], config: '<unset>' }, 'wake: no --session and no --standalone');
    assert.equal(count(m.output(), OLD_RESUME(join(m.scratch, 'bin', 'opencode'))), 1, `one log line for the opencode sessions not resumed; server output:\n${m.output()}`);
    assert.equal(count(m.output(), OLD_START(join(m.scratch, 'bin', 'opencode'))), 1, m.output());
  } finally {
    await m.stop();
  }
});

test('an opencode whose version cannot be read keeps the bridge as before, with one log line', async () => {
  const m = await start(await place('unreadable', 'echo "not a version"; exit 3'));
  try {
    const agents = ((await (await m.api('GET', '/api/agents')).json()) as { agents: Array<{ id: string; attention: string; resume: boolean }> }).agents;
    assert.deepEqual(agents.find((agent) => agent.id === 'opencode'), { id: 'opencode', label: 'opencode', command: 'opencode', configured: false, attention: 'hooks', resume: true });
    const alpha = await open(m, 'alpha', 'opencode');
    const herdr = join(m.scratch, 'run', 'mirador', 'herdr', 'opencode-plugin');
    assert.deepEqual(await started(m, alpha.id), { argv: ['opencode', '--standalone'], config: JSON.stringify({ plugins: [herdr] }) });
    await open(m, 'beta', 'opencode');
    const unreadable = m.output().split('\n').filter((row) => row.startsWith('mirador: could not read the version of'));
    assert.deepEqual(unreadable, [`mirador: could not read the version of ${join(m.scratch, 'bin', 'opencode')} (opencode --version exited with code 3); opencode agents start with Mirador's bridge as before, which needs opencode 2.0.0 or newer`]);
    assert.equal(m.output().includes('is older than'), false);
  } finally {
    await m.stop();
  }
});

test('a 0.0.0-… development build of opencode keeps the bridge, with one log line', async () => {
  const m = await start(await place('dev-build', 'echo 0.0.0-dev-202611271200; exit 0'));
  try {
    const alpha = await open(m, 'alpha', 'opencode');
    assert.deepEqual((await started(m, alpha.id)).argv, ['opencode', '--standalone']);
    const unreadable = m.output().split('\n').filter((row) => row.startsWith('mirador: could not read the version of'));
    assert.deepEqual(unreadable, [`mirador: could not read the version of ${join(m.scratch, 'bin', 'opencode')} (opencode --version printed a development build (0.0.0-dev-202611271200), not a release); opencode agents start with Mirador's bridge as before, which needs opencode 2.0.0 or newer`]);
  } finally {
    await m.stop();
  }
});

test('Mirador reads the opencode on its own PATH, never running ~/.bashrc for it: a 2.x that ~/.bashrc puts first does not count', async () => {
  const m = await start(await place('own-path', 'echo 1.19.6; exit 0', {}, 'echo 2.1.0; exit 0'));
  try {
    // The first opencode open reads the version; ~/.bashrc runs only in that terminal's bash, after the read.
    const alpha = await open(m, 'alpha', 'opencode');
    // GET /api/agents reports the version read: an old opencode, the server's.
    assert.deepEqual((await offered(m)).find((agent) => agent.id === 'opencode'), { id: 'opencode', label: 'opencode', command: 'opencode', configured: false, attention: 'none', resume: false });
    assert.deepEqual(await started(m, alpha.id), { argv: ['opencode'], config: '<unset>' });
    assert.equal(count(m.output(), OLD_START(join(m.scratch, 'bin', 'opencode'))), 1, m.output());
  } finally {
    await m.stop();
  }
});

test('a configured agentCommand naming an old opencode by path is the one read, over a 2.x on PATH, and the log names it', async () => {
  const scratch = await place('configured-path', 'echo 2.1.0; exit 0');
  const old = join(scratch, 'old', 'opencode');
  await mkdir(join(scratch, 'old'), { recursive: true });
  await writeFile(old, fakeOpencode('echo 1.19.6; exit 0'), { mode: 0o755 });
  const config = join(scratch, 'cfg', 'mirador', 'config.json');
  await writeFile(config, JSON.stringify({ ...JSON.parse(await readFile(config, 'utf8')), agentCommand: old }));
  const m = await start(scratch);
  try {
    const alpha = await open(m, 'alpha');
    assert.deepEqual((await offered(m))[0], { id: 'opencode', label: 'opencode', command: old, configured: true, attention: 'none', resume: false });
    assert.deepEqual(await started(m, alpha.id), { argv: ['opencode'], config: '<unset>' });
    assert.equal(count(m.output(), OLD_START(old)), 1, m.output());
  } finally {
    await m.stop();
  }
});

// A fake whose `--version` answers only once the test lets it (a slow pnpm-dlx wrapper on a cold cache), at most ~10 s.
const SLOW = 'i=0; : > "$HOME/version-began"; while [ ! -e "$HOME/release" ] && [ $i -lt 200 ]; do /bin/sleep 0.05; i=$((i+1)); done; echo 2.1.0; exit 0';
const versionBegan = (m: Mirador) => waitFor(async () => (await access(join(m.scratch, 'home', 'version-began')).then(() => true)));
const release = (m: Mirador) => writeFile(join(m.scratch, 'home', 'release'), '');

test('a terminal opened while a slow `opencode --version` is pending waits for it, then gets the bridge', async () => {
  const m = await start(await place('slow-open', SLOW));
  try {
    let answered = false;
    const opening = open(m, 'alpha', 'opencode').finally(() => (answered = true));
    await versionBegan(m);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(answered, false, 'POST /api/terminals waits for the version');
    assert.deepEqual(await (await m.api('GET', '/api/terminals')).json(), [], 'no terminal before the version');
    await release(m);
    const alpha = await opening;
    const herdr = join(m.scratch, 'run', 'mirador', 'herdr', 'opencode-plugin');
    assert.deepEqual(await started(m, alpha.id), { argv: ['opencode', '--standalone'], config: JSON.stringify({ plugins: [herdr] }) });
  } finally {
    await m.stop();
  }
});

test('while a slow `opencode --version` is pending, a shell terminal and a non-opencode agent open at once, and GET /api/agents answers at once', async () => {
  const m = await start(await place('slow-others', SLOW));
  try {
    const opening = open(m, 'gamma', 'opencode');
    await versionBegan(m);
    const began = Date.now();
    const shell = await m.api('POST', '/api/terminals', { ws: 'dev', rel: 'alpha', kind: 'shell', cols: 90, rows: 33 });
    assert.equal(shell.status, 201, await shell.clone().text());
    const agent = await open(m, 'beta');
    assert.ok(Date.now() - began < 2000, `opened in ${Date.now() - began} ms`);
    await assert.rejects(access(join(m.scratch, 'home', 'release')), { code: 'ENOENT' }, 'the version is still pending');
    assert.deepEqual(((await (await m.api('GET', '/api/terminals')).json()) as Info[]).map((info) => info.rel).sort(), ['alpha', 'beta']);
    assert.equal(agent.agent, undefined, 'the configured gentle-shell');
    assert.deepEqual((await offered(m)).find((offer) => offer.id === 'opencode'), { id: 'opencode', label: 'opencode', command: 'opencode', configured: false, attention: 'hooks', resume: true });
    assert.ok(Date.now() - began < 2000, `GET /api/agents answered ${Date.now() - began} ms after the opens began`);
    await release(m);
    assert.equal((await started(m, (await opening).id)).argv[1], '--standalone');
  } finally {
    await m.stop();
  }
});

test('a batch of the configured opencode waits for a slow `opencode --version`, then opens with the bridge', async () => {
  const m = await start(await place('slow-batch', SLOW, { agentCommand: 'opencode' }));
  try {
    let answered = false;
    const batch = m.api('POST', '/api/terminals/batch', { ws: 'dev', rels: ['alpha'], cols: 90, rows: 33 }).finally(() => (answered = true));
    await versionBegan(m);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(answered, false, 'the batch waits for the version');
    assert.deepEqual(await (await m.api('GET', '/api/terminals')).json(), []);
    await release(m);
    assert.equal((await batch).status, 200);
    const alpha = await waitFor(async () => ((await (await m.api('GET', '/api/terminals')).json()) as Info[]).find((info) => info.rel === 'alpha'));
    assert.equal((await started(m, alpha.id)).argv[1], '--standalone');
  } finally {
    await m.stop();
  }
});

test('the restore opens other agents at once and waits for a slow `opencode --version` for opencode records, restored and woken, which then resume with the bridge', async () => {
  const scratch = await place('slow-restore', SLOW);
  const record = (id: string, rel: string, extra: object) => ({ id, workspaceId: 'dev', rel, cwd: join(scratch, 'root', rel), cols: 90, rows: 33, sessionFile: null, createdAt: '2026-11-20T00:00:00.000Z', ...extra });
  await mkdir(join(scratch, 'state', 'mirador'), { recursive: true });
  await writeFile(join(scratch, 'state', 'mirador', 'open-agents.json'), JSON.stringify({
    owner: join(scratch, 'cfg', 'mirador', 'config.json'),
    agents: [
      record('r-working', 'gamma', { agent: 'opencode', session: S1, lastState: 'working' }),
      record('r-gentle', 'alpha', { lastState: 'working' }),
      record('r-finished', 'delta', { agent: 'opencode', session: S2, lastState: 'finished' }),
    ],
  }), { mode: 0o600 });
  const m = await start(scratch);
  try {
    await versionBegan(m);
    const terminals = async () => ((await (await m.api('GET', '/api/terminals')).json()) as Info[]).map((info) => info.rel).sort();
    await waitFor(async () => ((await terminals()).includes('alpha') ? true : undefined));
    assert.equal((await m.api('POST', '/api/terminals/sleeping/r-finished/wake')).status, 202, 'a wake answers at once');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(await terminals(), ['alpha'], 'the gentle-shell record reopened; the opencode ones wait for the version');
    await release(m);
    await restoreDone(m);
    const herdr = join(m.scratch, 'run', 'mirador', 'herdr', 'opencode-plugin');
    const byRel = async (rel: string) => waitFor(async () => ((await (await m.api('GET', '/api/terminals')).json()) as Info[]).find((info) => info.rel === rel), 15_000);
    assert.deepEqual(await started(m, (await byRel('gamma')).id), { argv: ['opencode', '--standalone', '--session', S1], config: JSON.stringify({ plugins: [herdr] }) });
    assert.deepEqual(await started(m, (await byRel('delta')).id), { argv: ['opencode', '--standalone', '--session', S2], config: JSON.stringify({ plugins: [herdr] }) });
  } finally {
    await m.stop();
  }
});

test('a server stopped while `opencode --version` is pending ends it and its children, so nothing outlives the server', async () => {
  const hang = '/bin/sleep 60 & echo $! > "$HOME/version-child.tmp"; /bin/mv "$HOME/version-child.tmp" "$HOME/version-child"; wait';
  const m = await start(await place('stop-pending', hang));
  // An opencode open begins the read; its answer does not matter once the server stops.
  void m.api('POST', '/api/terminals', { ws: 'dev', rel: 'alpha', kind: 'agent', agent: 'opencode', cols: 90, rows: 33 }).catch(() => undefined);
  const pidFile = join(m.scratch, 'home', 'version-child');
  const child = await waitFor(async () => {
    const text = await readFile(pidFile, 'utf8');
    return text.endsWith('\n') ? Number(text.trim()) : undefined;
  });
  const alive = () => { try { process.kill(child, 0); return true; } catch { return false; } };
  assert.equal(alive(), true, 'the version read is pending');
  await m.stop();
  for (let i = 0; i < 40 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  const left = alive();
  if (left) process.kill(child, 'SIGKILL');
  assert.equal(left, false, 'the pending `opencode --version` ended with the server');
});

test('an opencode open sent while a slow `opencode --version` is pending is refused with 409 once the restore\'s second launch run for opencode records is active', async () => {
  const scratch = await place('slow-open-restore', SLOW);
  const record = (id: string, rel: string) => ({ id, workspaceId: 'dev', rel, cwd: join(scratch, 'root', rel), cols: 90, rows: 33, sessionFile: null, createdAt: '2026-11-20T00:00:00.000Z', agent: 'opencode', session: S1, lastState: 'working' });
  await mkdir(join(scratch, 'state', 'mirador'), { recursive: true });
  await writeFile(join(scratch, 'state', 'mirador', 'open-agents.json'), JSON.stringify({ owner: join(scratch, 'cfg', 'mirador', 'config.json'), agents: [record('r-gamma', 'gamma')] }), { mode: 0o600 });
  const m = await start(scratch);
  try {
    await versionBegan(m);
    const opening = m.api('POST', '/api/terminals', { ws: 'dev', rel: 'alpha', kind: 'agent', agent: 'opencode', cols: 90, rows: 33 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    await release(m);
    const response = await opening;
    assert.deepEqual([response.status, await response.json()], [409, { error: 'Mirador is opening agents; open this one once they are open, or after Pausar', code: 'launches_running' }]);
    await restoreDone(m);
    assert.deepEqual(((await (await m.api('GET', '/api/terminals')).json()) as Info[]).map((info) => info.rel), ['gamma'], 'only the restored record opened');
  } finally {
    await m.stop();
  }
});

test('an opencode open or batch waiting for a slow `opencode --version` when the server\'s stop begins starts no terminal', async () => {
  const m = await start(await place('slow-stop', SLOW, { agentCommand: 'opencode' }));
  const answer = (request: Promise<Response>) => request.then(async (response) => ({ status: response.status, body: await response.json() }), () => 'connection closed');
  const opening = answer(m.api('POST', '/api/terminals', { ws: 'dev', rel: 'alpha', kind: 'agent', cols: 90, rows: 33 }));
  const batch = answer(m.api('POST', '/api/terminals/batch', { ws: 'dev', rels: ['beta'], cols: 90, rows: 33 }));
  await versionBegan(m);
  await new Promise((resolve) => setTimeout(resolve, 400));
  await m.stop();
  const stopped = { status: 503, body: { error: 'Mirador is stopping; open this agent once it has started again', code: 'server_stopping' } };
  for (const [what, got] of [['open', await opening], ['batch', await batch]] as const) {
    assert.ok(got === 'connection closed' || JSON.stringify(got) === JSON.stringify(stopped), `${what}: ${JSON.stringify(got)}; server output:\n${m.output()}`);
  }
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual((await readdir(join(m.scratch, 'home'))).filter((name) => name.startsWith('args-')), [], 'no opencode started');
});

// The version is read lazily (#124): the first time an action of the owner needs it (opening, waking or restoring an
// opencode agent, or `mirador doctor`), once per server life, never at start. The fake opencode appends one line to
// `$HOME/version-runs` per `--version`.
const versionRuns = async (m: Mirador) => (await readFile(join(m.scratch, 'home', 'version-runs'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
const settle = (ms = 800) => new Promise((resolve) => setTimeout(resolve, ms));
const opencodeOffer = async (m: Mirador) => (await offered(m)).find((agent) => agent.id === 'opencode');
const BRIDGED = { id: 'opencode', label: 'opencode', command: 'opencode', configured: false, attention: 'hooks', resume: true };
const BRIDGELESS = { ...BRIDGED, attention: 'none', resume: false };

test('a server with no opencode agent to open never runs `opencode --version`, and GET /api/agents answers at once without running it', async () => {
  // `--version` would take 5 s: an answer well below that did not wait for it.
  const m = await start(await place('lazy-start', '/bin/sleep 5; echo 1.19.6; exit 0'));
  try {
    await settle();
    assert.equal(await versionRuns(m), 0, `the start ran opencode; server output:\n${m.output()}`);
    const began = Date.now();
    const offer = await opencodeOffer(m);
    const took = Date.now() - began;
    assert.ok(took < 1500, `GET /api/agents took ${took} ms`);
    assert.deepEqual(offer, BRIDGED, 'before the version is known: the bridge, as for a version not read');
    await settle(300);
    assert.equal(await versionRuns(m), 0, 'GET /api/agents started no read');
  } finally {
    await m.stop();
  }
});

test('the first opencode open runs `opencode --version` once, two concurrent opens share that run, and GET /api/agents then reports what it read', async () => {
  const m = await start(await place('lazy-open', 'echo 1.19.6; exit 0'));
  try {
    await settle();
    assert.equal(await versionRuns(m), 0, 'nothing ran before the first open');
    const [alpha, beta] = await Promise.all([open(m, 'alpha', 'opencode'), open(m, 'beta', 'opencode')]);
    assert.equal(await versionRuns(m), 1, 'two concurrent opens ran it once');
    assert.deepEqual((await started(m, alpha.id)).argv, ['opencode']);
    assert.deepEqual((await started(m, beta.id)).argv, ['opencode']);
    await open(m, 'gamma', 'opencode');
    assert.equal(await versionRuns(m), 1, 'once per server life');
    assert.deepEqual(await opencodeOffer(m), BRIDGELESS, 'once known: the version read');
  } finally {
    await m.stop();
  }
});

test('the startup restore runs `opencode --version` only when it has opencode records to reopen', async () => {
  const record = (scratch: string, id: string, rel: string, extra: object) => ({ id, workspaceId: 'dev', rel, cwd: join(scratch, 'root', rel), cols: 90, rows: 33, sessionFile: null, createdAt: '2026-11-20T00:00:00.000Z', ...extra });
  const withRecords = async (name: string, agents: (scratch: string) => object[]) => {
    const scratch = await place(name, 'echo 2.1.0; exit 0');
    await mkdir(join(scratch, 'state', 'mirador'), { recursive: true });
    await writeFile(join(scratch, 'state', 'mirador', 'open-agents.json'), JSON.stringify({ owner: join(scratch, 'cfg', 'mirador', 'config.json'), agents: agents(scratch) }), { mode: 0o600 });
    return scratch;
  };
  // A gentle-shell record reopened, and an opencode one that had finished its turn: it sleeps, nothing reopens it.
  const none = await start(await withRecords('restore-none', (s) => [record(s, 'r-gentle', 'alpha', { lastState: 'working' }), record(s, 'r-finished', 'delta', { agent: 'opencode', session: S2, lastState: 'finished' })]));
  try {
    await restoreDone(none);
    await settle();
    assert.equal(await versionRuns(none), 0, `no opencode record to reopen; server output:\n${none.output()}`);
  } finally {
    await none.stop();
  }
  const some = await start(await withRecords('restore-some', (s) => [record(s, 'r-working', 'gamma', { agent: 'opencode', session: S1, lastState: 'working' })]));
  try {
    await restoreDone(some);
    assert.equal(await versionRuns(some), 1, 'the opencode record needed it');
    const gamma = await waitFor(async () => ((await (await some.api('GET', '/api/terminals')).json()) as Info[]).find((info) => info.rel === 'gamma'));
    assert.deepEqual((await started(some, gamma.id)).argv, ['opencode', '--standalone', '--session', S1]);
  } finally {
    await some.stop();
  }
});

test('while a wake of an opencode record waits for a slow `opencode --version`, an agent and a shell opened by hand get 201 at once; an opencode open waiting with it is refused once the wake opens', async () => {
  const scratch = await place('wake-no-409', SLOW);
  await mkdir(join(scratch, 'state', 'mirador'), { recursive: true });
  await writeFile(join(scratch, 'state', 'mirador', 'open-agents.json'), JSON.stringify({
    owner: join(scratch, 'cfg', 'mirador', 'config.json'),
    agents: [{ id: 'r-finished', workspaceId: 'dev', rel: 'delta', cwd: join(scratch, 'root', 'delta'), cols: 90, rows: 33, sessionFile: null, createdAt: '2026-11-20T00:00:00.000Z', agent: 'opencode', session: S2, lastState: 'finished' }],
  }), { mode: 0o600 });
  const m = await start(scratch);
  try {
    await waitFor(async () => (((await (await m.api('GET', '/api/terminals/sleeping')).json()) as { agents: Array<{ id: string }> }).agents.some((a) => a.id === 'r-finished') ? true : undefined));
    assert.equal((await m.api('POST', '/api/terminals/sleeping/r-finished/wake')).status, 202);
    await versionBegan(m);
    const opencode = m.api('POST', '/api/terminals', { ws: 'dev', rel: 'gamma', kind: 'agent', agent: 'opencode', cols: 90, rows: 33 });
    const began = Date.now();
    const agent = await m.api('POST', '/api/terminals', { ws: 'dev', rel: 'alpha', kind: 'agent', cols: 90, rows: 33 });
    assert.equal(agent.status, 201, await agent.clone().text());
    const shell = await m.api('POST', '/api/terminals', { ws: 'dev', rel: 'beta', kind: 'shell', cols: 90, rows: 33 });
    assert.equal(shell.status, 201, await shell.clone().text());
    assert.ok(Date.now() - began < 2000, `opened in ${Date.now() - began} ms`);
    assert.equal(((await (await m.api('GET', '/api/terminals/launches')).json()) as { active: boolean }).active, false, 'the wake\'s run waiting for the version is not active');
    await assert.rejects(access(join(m.scratch, 'home', 'release')), { code: 'ENOENT' }, 'the version is still pending');
    await release(m);
    const refused = await opencode;
    assert.deepEqual([refused.status, await refused.json()], [409, { error: 'Mirador is opening agents; open this one once they are open, or after Pausar', code: 'launches_running' }]);
    const delta = await waitFor(async () => ((await (await m.api('GET', '/api/terminals')).json()) as Info[]).find((info) => info.rel === 'delta'), 15_000);
    assert.deepEqual((await started(m, delta.id)).argv, ['opencode', '--standalone', '--session', S2]);
  } finally {
    await m.stop();
  }
});

// A wake waiting for opencode's version (#124, Pausar): its launch run is in GET /api/terminals/launches from the start,
// waiting for the version (`wait.reason: 'version'`) and not `active` (nothing opened by hand is refused meanwhile);
// Pausar (POST /api/terminals/launches/:id/cancel) cancels it, so once the version is read nothing opens and the
// records sleep on.
type Run = { id: string; kind: string; state: string; total: number; queued: number; opened: number; cancelled: number; wait: { reason: string } | null; notOpened?: Array<{ workspaceId: string; rel: string }> };
const launches = async (m: Mirador) => (await (await m.api('GET', '/api/terminals/launches')).json()) as { active: boolean; runs: Run[] };
async function sleepingOpencode(name: string): Promise<Mirador> {
  const scratch = await place(name, SLOW);
  await mkdir(join(scratch, 'state', 'mirador'), { recursive: true });
  await writeFile(join(scratch, 'state', 'mirador', 'open-agents.json'), JSON.stringify({
    owner: join(scratch, 'cfg', 'mirador', 'config.json'),
    agents: [{ id: 'r-finished', workspaceId: 'dev', rel: 'delta', cwd: join(scratch, 'root', 'delta'), cols: 90, rows: 33, sessionFile: null, createdAt: '2026-11-20T00:00:00.000Z', agent: 'opencode', session: S2, lastState: 'finished' }],
  }), { mode: 0o600 });
  const m = await start(scratch);
  await waitFor(async () => (((await (await m.api('GET', '/api/terminals/sleeping')).json()) as { agents: Array<{ id: string }> }).agents.some((a) => a.id === 'r-finished') ? true : undefined));
  return m;
}

test('while a wake of an opencode record waits for a slow `opencode --version`, GET /api/terminals/launches lists its run as waiting for the version, not active', async () => {
  const m = await sleepingOpencode('wake-waiting');
  try {
    const woken = (await (await m.api('POST', '/api/terminals/sleeping/r-finished/wake')).json()) as { runId: string; count: number };
    await versionBegan(m);
    const status = await launches(m);
    assert.equal(status.active, false, 'a run waiting for the version is not active');
    assert.deepEqual(status.runs.map(({ id, kind, state, total, queued, opened, wait }) => ({ id, kind, state, total, queued, opened, wait: wait?.reason })), [
      { id: woken.runId, kind: 'wake', state: 'running', total: 1, queued: 1, opened: 0, wait: 'version' },
    ]);
    await release(m);
    const delta = await waitFor(async () => ((await (await m.api('GET', '/api/terminals')).json()) as Info[]).find((info) => info.rel === 'delta'), 15_000);
    assert.deepEqual((await started(m, delta.id)).argv, ['opencode', '--standalone', '--session', S2]);
    const ended = await waitFor(async () => (await launches(m)).runs.find((run) => run.id === woken.runId && run.state === 'done'));
    assert.deepEqual([ended.opened, ended.cancelled], [1, 0]);
  } finally {
    await m.stop();
  }
});

test('Pausar on a wake waiting for a slow `opencode --version` cancels it: once the version answers, nothing opens and the record sleeps on', async () => {
  const m = await sleepingOpencode('wake-pause');
  try {
    const woken = (await (await m.api('POST', '/api/terminals/sleeping/r-finished/wake')).json()) as { runId: string; count: number };
    await versionBegan(m);
    const cancel = await m.api('POST', `/api/terminals/launches/${encodeURIComponent(woken.runId)}/cancel`);
    assert.deepEqual([cancel.status, await cancel.json()], [200, { id: woken.runId, cancelled: true }]);
    await release(m);
    const ended = await waitFor(async () => (await launches(m)).runs.find((run) => run.id === woken.runId && run.state === 'done'), 15_000, () => `; server output:\n${m.output()}`);
    assert.deepEqual([ended.opened, ended.cancelled, ended.notOpened], [0, 1, [{ workspaceId: 'dev', rel: 'delta' }]]);
    await settle(600);
    assert.deepEqual(await (await m.api('GET', '/api/terminals')).json(), [], 'no terminal started');
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual((await readdir(join(m.scratch, 'home'))).filter((name) => name.startsWith('args-')), [], 'no opencode started');
    const sleeping = ((await (await m.api('GET', '/api/terminals/sleeping')).json()) as { agents: Array<{ id: string }> }).agents;
    assert.deepEqual(sleeping.map((agent) => agent.id), ['r-finished'], 'the record sleeps on');
  } finally {
    await m.stop();
  }
});
