/** The local date and time each server.log line starts with (#129, src/log.ts): ISO 8601 with milliseconds and the offset. */
export const STAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}`;

const STAMPED = new RegExp(`^${STAMP} `, 'gm');

/** The server's output with each line's stamp taken off: the text after it, as the tests that quote a line read it. */
export function unstamped(output: string): string {
  return output.replace(STAMPED, '');
}
