// #133: closing an agent terminal asks the agent to exit (SIGTERM) and waits a bounded time for it
// before hanging up its pty and stopping its scope. A real `bash --rcfile <agent.bashrc> -i` in a real
// pty (node-pty) runs a fake agent script; the scope is a recorder (no test reaches systemd).
// Needs /proc (Linux): elsewhere Mirador finds no agent process to ask and closes as before.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_RC } from '../src/terminals/agent-rc.ts';
import { askToExit, CLEAN_EXIT_WAIT_MS } from '../src/terminals/clean-exit.ts';
import { TerminalRegistry, type PtyProcess, type SpawnFn, type TerminalEvent } from '../src/terminals/registry.ts';
import { waitFor } from './helpers/wait.ts';

const pty = createRequire(import.meta.url)('node-pty') as { spawn: (...args: Parameters<SpawnFn>) => PtyProcess & { pid: number } };
const linuxOnly = { skip: process.platform !== 'linux' && 'reads /proc to find the agent process' };

const scratch: string[] = [];
/** Every process a test started, with its start time, so cleanup never kills a process that reused the pid. */
const leftovers = new Map<number, string | undefined>();
const startTime = (pid: number): string | undefined => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
};
const track = (pid: number): void => void leftovers.set(pid, startTime(pid));
after(async () => {
  for (const [pid, started] of leftovers) {
    if (started === undefined || startTime(pid) !== started) continue; // gone, or another process now
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
});

/** A fake agent that writes its pid to `pid-<n>` and, on SIGTERM, runs `onTerm` (sh). */
const agentScript = (onTerm: string) => `#!/bin/sh
d=$(dirname "$0")
trap '${onTerm}' TERM
echo $$ > "$d/pid-$1"
while :; do sleep 0.05; done
`;
/** Exits on SIGTERM after a short cleanup, writing `gone-<n>` just before it does. */
const POLITE = 'sleep 0.2; echo gone > "$d/gone-$1"; exit 0';
/** Ignores SIGTERM. */
const STUBBORN = 'echo term > "$d/term-$1"';

interface Setup {
  dir: string;
  registry: TerminalRegistry;
  /** Per terminal (spawn order): when the registry hung up its pty, ms after `t0`, and which agents had exited then. */
  hangups: Array<{ at: number; gone: boolean } | undefined>;
  stops: Array<{ units: string[]; at: number }>;
  events: TerminalEvent[];
  t0: () => number;
  open(n: number): Promise<{ id: string; pid: number }>;
}

async function setup(onTerm: string, options: { scopes: boolean; exitWaitMs?: number }): Promise<Setup> {
  const dir = await mkdtemp(join(tmpdir(), 'mirador-clean-exit-'));
  scratch.push(dir);
  const rc = join(dir, 'agent.bashrc');
  await writeFile(rc, AGENT_RC);
  const script = join(dir, 'agent.sh');
  await writeFile(script, agentScript(onTerm), { mode: 0o755 });
  let start = 0;
  const t0 = () => Date.now() - start;
  const hangups: Setup['hangups'] = [];
  const stops: Setup['stops'] = [];
  const events: TerminalEvent[] = [];
  let spawned = 0;
  // With scopes the registry asks for `systemd-run … -- bash …`: run the command after `--` in place, as systemd-run does.
  const spawn: SpawnFn = (file, args, opts) => {
    const command = file === 'systemd-run' ? args.slice(args.indexOf('--') + 1) : [file, ...args];
    const real = pty.spawn(command[0], command.slice(1), opts);
    track(real.pid);
    const index = spawned++;
    return {
      get pid() {
        return real.pid;
      },
      onData: (listener) => real.onData(listener),
      onExit: (listener) => real.onExit(listener),
      write: (data) => real.write(data),
      resize: (cols, rows) => real.resize(cols, rows),
      kill: () => {
        hangups[index] = { at: t0(), gone: existsSync(join(dir, `gone-${index}`)) };
        real.kill();
      },
    };
  };
  const registry = new TerminalRegistry(spawn, {
    shell: '/bin/bash',
    agentCommand: script,
    agentRcFile: rc,
    env: { HOME: dir, PATH: process.env.PATH ?? '/usr/bin:/bin', HISTFILE: join(dir, '.bash_history') },
    scrollbackLimit: 10_000,
    scopes: options.scopes,
    stopScopes: async (units) => (stops.push({ units, at: t0() }), []),
    askToExit: (pid) => askToExit(pid, options.exitWaitMs ?? CLEAN_EXIT_WAIT_MS),
  });
  registry.subscribe((event) => events.push(event));
  return {
    dir,
    registry,
    hangups,
    stops,
    events,
    t0,
    open: async (n) => {
      const info = registry.create({ cwd: dir, kind: 'agent', cols: 80, rows: 24, workspaceId: 'dev', rel: '', agentArgs: [String(n)] });
      const pid = await waitFor(() => Number(readFileSync(join(dir, `pid-${n}`), 'utf8')) || undefined, `fake agent ${n} to start`);
      track(pid);
      start = Date.now();
      return { id: info.id, pid };
    },
  };
}

const alive = (pid: number) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return !/^[ZX]$/.test(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]);
  } catch {
    return false;
  }
};

test('#133: a closing agent gets 10 s to exit: Claude Code took 4.5 s in a live check, too near a 5 s bound', () => {
  assert.equal(CLEAN_EXIT_WAIT_MS, 10_000);
});

test('#133: an agent that exits on the request is gone before its pty is hung up and its scope stopped, without waiting the bound; close() returns and "closed" is told at once', linuxOnly, async () => {
  const s = await setup(POLITE, { scopes: true, exitWaitMs: 4000 });
  const { id, pid } = await s.open(0);
  const status: string[] = [];
  s.registry.onStatus((terminal) => void status.push(terminal));

  s.registry.close(id, 'api');
  const returnedAt = s.t0();

  assert.ok(returnedAt < 100, `close() took ${returnedAt} ms`);
  assert.deepEqual(s.events.map((e) => [e.type, e.info.id]).slice(-1), [['closed', id]], '"closed" is told before close() returns');
  assert.deepEqual(s.registry.list(), []);
  const stop = await waitFor(() => s.stops[0], 'the scope stop', 6000);
  assert.equal(alive(pid), false, 'the agent had exited');
  assert.equal(s.hangups[0]?.gone, true, 'the pty was hung up only after the agent exited');
  assert.ok(s.hangups[0]!.at < 2000, `hung up after ${s.hangups[0]!.at} ms: it waited for the bound`);
  assert.deepEqual(stop.units, [`mirador-agent-${id}`]);
  assert.ok(stop.at >= s.hangups[0]!.at, 'the scope is stopped after the hangup');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(status, [], 'what bash prints after the close (its prompt mark) reaches no listener');
});

test('#133: an agent that ignores the request is still hung up and its scope stopped once the bound passes', linuxOnly, async () => {
  const s = await setup(STUBBORN, { scopes: true, exitWaitMs: 500 });
  const { id } = await s.open(0);

  s.registry.close(id, 'api');

  const stop = await waitFor(() => s.stops[0], 'the scope stop', 5000);
  assert.ok(existsSync(join(s.dir, 'term-0')), 'the agent got SIGTERM');
  assert.ok(s.hangups[0]!.at >= 450, `hung up after ${s.hangups[0]!.at} ms, before the 500 ms bound`);
  assert.deepEqual(stop.units, [`mirador-agent-${id}`]);
  assert.ok(stop.at >= s.hangups[0]!.at);
});

test('#133: without scopes, an agent that exits on the request is gone before its pty is hung up, and no scope is stopped', linuxOnly, async () => {
  const s = await setup(POLITE, { scopes: false, exitWaitMs: 4000 });
  const { id } = await s.open(0);

  s.registry.close(id, 'api');

  await waitFor(() => s.hangups[0], 'the hangup', 6000);
  assert.equal(s.hangups[0]!.gone, true);
  assert.ok(s.hangups[0]!.at < 2000, `hung up after ${s.hangups[0]!.at} ms`);
  assert.deepEqual(s.stops, []);
});

test('#133: closeAll asks every agent at once and waits about one bound in all, not one per agent, before the hangups and the scope stop', linuxOnly, async () => {
  const s = await setup(STUBBORN, { scopes: true, exitWaitMs: 800 });
  const a = await s.open(0);
  const b = await s.open(1);
  const startedAt = Date.now();

  await s.registry.closeAll();
  const took = Date.now() - startedAt;

  assert.ok(took >= 750 && took < 1500, `closeAll took ${took} ms for two agents and an 800 ms bound`);
  assert.ok(existsSync(join(s.dir, 'term-0')) && existsSync(join(s.dir, 'term-1')), 'both agents got SIGTERM');
  assert.equal(s.hangups.filter(Boolean).length, 2);
  assert.deepEqual(s.stops.map((stop) => stop.units), [[`mirador-agent-${a.id}`, `mirador-agent-${b.id}`]], 'one stop for every scope, as before');
});

test('#133: an agent terminal whose agent already ended (bash at its prompt) is hung up at once, as before', linuxOnly, async () => {
  const s = await setup(POLITE, { scopes: true, exitWaitMs: 4000 });
  const prompts: string[] = [];
  s.registry.onStatus((terminal, event) => void (event.type === 'prompt' && prompts.push(terminal)));
  const info = s.registry.create({ cwd: s.dir, kind: 'agent', cols: 80, rows: 24, workspaceId: 'dev', rel: '', agentCommand: 'true' });
  await waitFor(() => (prompts.includes(info.id) ? true : undefined), 'bash to draw its prompt');

  s.registry.close(info.id, 'api');

  assert.ok(s.hangups[0], 'hung up before close() returned');
  assert.deepEqual(s.stops.map((stop) => stop.units), [[`mirador-agent-${info.id}`]]);
});

test('#133: a shell terminal is hung up at once, with no request', linuxOnly, async () => {
  const s = await setup(POLITE, { scopes: true, exitWaitMs: 4000 });
  const info = s.registry.create({ cwd: s.dir, kind: 'shell', cols: 80, rows: 24, workspaceId: 'dev', rel: '' });
  s.registry.write(info.id, `${join(s.dir, 'agent.sh')} 0\n`);
  const pid = await waitFor(() => Number(readFileSync(join(s.dir, 'pid-0'), 'utf8')) || undefined, 'the shell job to start');
  track(pid);

  s.registry.close(info.id, 'api');

  assert.ok(s.hangups[0], 'hung up before close() returned');
  assert.deepEqual(s.stops.map((stop) => stop.units), [[`mirador-shell-${info.id}`]]);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(existsSync(join(s.dir, 'gone-0')), false, 'its program got no SIGTERM from Mirador');
});
