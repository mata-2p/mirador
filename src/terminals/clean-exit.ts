import { readFileSync } from 'node:fs';

/**
 * Asking an agent to exit before its terminal is hung up and its scope stopped (#133).
 *
 * An agent terminal's pty child is its bash (`agent.bashrc`), which `eval`s the agent command. Job
 * control is not on yet while bash reads its rcfile, so the agent runs in bash's own process group,
 * which stays the terminal's foreground group: signalling that group would reach bash and every tool
 * process of the agent at once. Mirador sends SIGTERM to bash's direct children instead (the agent,
 * or the wrapper that runs it, gentle-shell for pi), or to a child's own process group when it has one
 * (a ~/.bashrc that turns job control on). Only Linux has /proc: elsewhere no child is found and the
 * terminal closes as before.
 */

/**
 * How long a close waits for the agent to exit after the request, before the hangup and the scope stop.
 * 10 s: in a live check Claude Code took 4.5 s to exit, too near a 5 s bound.
 */
export const CLEAN_EXIT_WAIT_MS = 10_000;
/** How often the wait looks at whether the agent exited. */
const POLL_MS = 50;

interface ProcStat {
  state: string;
  pgrp: number;
  starttime: string;
}

function procStat(pid: number): ProcStat | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // After the command name: state (3), ppid, pgrp (5), session, tty_nr, tpgid … starttime (22).
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { state: fields[0], pgrp: Number(fields[2]), starttime: fields[19] };
  } catch {
    return undefined;
  }
}

/** Gone: no such process, a zombie, or another process that took its pid. */
function gone(pid: number, starttime: string): boolean {
  const stat = procStat(pid);
  return !stat || stat.state === 'Z' || stat.state === 'X' || stat.starttime !== starttime;
}

/** How an exit request ended: every asked process exited, or the bound ran out first. */
export interface ExitOutcome {
  /** The processes that got SIGTERM. */
  pids: number[];
  exited: boolean;
  elapsedMs: number;
}

/**
 * Sends SIGTERM to what `shellPid` (a terminal's bash) runs, and returns a promise that resolves once
 * each of those processes exited, or after `waitMs`, telling which. Returns undefined, sending nothing,
 * when bash runs nothing (the agent already ended) or /proc cannot tell (macOS, bash gone).
 */
export function askToExit(shellPid: number, waitMs: number): Promise<ExitOutcome> | undefined {
  const shell = procStat(shellPid);
  if (!shell) return undefined;
  let children: number[];
  try {
    children = readFileSync(`/proc/${shellPid}/task/${shellPid}/children`, 'utf8').split(' ').filter(Boolean).map(Number);
  } catch {
    return undefined;
  }
  const asked: Array<{ pid: number; starttime: string }> = [];
  for (const pid of children) {
    const stat = procStat(pid);
    if (!stat || stat.state === 'Z' || stat.state === 'X') continue;
    try {
      process.kill(stat.pgrp !== shell.pgrp && stat.pgrp === pid ? -pid : pid, 'SIGTERM');
      asked.push({ pid, starttime: stat.starttime });
    } catch {
      // Exited meanwhile.
    }
  }
  if (asked.length === 0) return undefined;
  const started = Date.now();
  const deadline = started + waitMs;
  const pids = asked.map(({ pid }) => pid);
  return new Promise((resolve) => {
    const check = () => {
      const exited = asked.every(({ pid, starttime }) => gone(pid, starttime));
      if (exited || Date.now() >= deadline) return resolve({ pids, exited, elapsedMs: Date.now() - started });
      setTimeout(check, Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
    };
    check();
  });
}
