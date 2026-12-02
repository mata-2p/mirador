/**
 * The server log (`server.log`: the server's stdout and stderr, #129). Every line starts with the local date
 * and time, ISO 8601 with milliseconds and the offset (`2026-12-02T15:04:05.123-03:00 `), then the text as
 * written. And the lines for a terminal close or a scope stop Mirador requests, with the reason.
 */

import { StringDecoder } from 'node:string_decoder';
import type { CloseReason } from './terminals/registry.ts';

/** Why Mirador closes a terminal or stops a scope, as the log says it. */
export type StopReason = 'window' | 'api' | 'idle-sleep' | 'restore' | 'shutdown';

/** The log reason of each registry close reason (src/terminals/registry.ts). */
export const LOG_REASON: Record<CloseReason, StopReason> = { window: 'window', api: 'api', sleep: 'idle-sleep', shutdown: 'shutdown' };

const pad = (value: number, width = 2) => String(value).padStart(width, '0');

/** `date` in local time, ISO 8601 with milliseconds and the offset: `2026-12-02T15:04:05.123-03:00`. */
export function localTimestamp(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
  return `${day}T${time}${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

/**
 * Stamps every line written to `stream` (console.log, console.error and direct writes) with the local time
 * it was written. A write that ends mid-line leaves the rest of that line unstamped, so it is stamped once.
 */
export function stampLines(stream: NodeJS.WriteStream, now: () => Date = () => new Date()): void {
  const write = stream.write.bind(stream) as (chunk: string | Uint8Array, ...rest: unknown[]) => boolean;
  // Both are per stream: stdout and stderr each have their own line start and their own pending bytes.
  let lineStart = true;
  // Bytes (a Buffer, or a string in another encoding) are decoded here, so a character split across writes stays whole.
  const decoder = new StringDecoder('utf8');
  stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const encoding = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : 'utf8';
    const callback = typeof rest[0] === 'function' ? rest[0] : rest[1];
    const text =
      typeof chunk === 'string' && /^utf-?8$/i.test(encoding)
        ? chunk
        : decoder.write(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    if (text === '') return write('', 'utf8', callback);
    const stamp = `${localTimestamp(now())} `;
    const stamped = (lineStart ? stamp : '') + text.replace(/\n(?=[^])/g, `\n${stamp}`);
    lineStart = text.endsWith('\n');
    return write(stamped, 'utf8', callback);
  }) as typeof stream.write;
}

/** A terminal or a previous run's agent, as a close or stop line names it. */
interface Named {
  workspaceId: string;
  rel: string;
}

/** The line for a terminal Mirador closes: `mirador: close agent <id> of workspace "<ws>" folder "<rel>", reason: window`. */
export function closeLine(terminal: Named & { kind: string; id: string }, reason: StopReason): string {
  return `mirador: close ${terminal.kind} ${terminal.id} of workspace ${JSON.stringify(terminal.workspaceId)} folder ${JSON.stringify(terminal.rel)}, reason: ${reason}`;
}

/** The line for a scope stopped with no terminal (a previous run's agent at restore): its unit instead of an id. */
export function scopeStopLine(unit: string, agent: Named, reason: StopReason): string {
  return `mirador: stop scope ${unit}.scope of workspace ${JSON.stringify(agent.workspaceId)} folder ${JSON.stringify(agent.rel)}, reason: ${reason}`;
}
