// stampLines (src/log.ts, #129): every line written to a stream starts with the local time, and the bytes
// after the stamp are the ones written: a Buffer split mid-character and a string in another encoding included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { localTimestamp, stampLines } from '../src/log.ts';

const AT = new Date(2026, 11, 2, 15, 4, 5, 123);
const S = localTimestamp(AT);

/** A stream that keeps what reaches it, stamped by stampLines at the fixed time AT. */
function stamped() {
  const chunks: Buffer[] = [];
  const stream = new Writable({ write: (chunk: Buffer, _encoding, done) => (chunks.push(chunk), done()) });
  stampLines(stream as unknown as NodeJS.WriteStream, () => AT);
  return { stream, text: () => Buffer.concat(chunks).toString('utf8') };
}

test('a multi-byte character split across two Buffer writes reaches the stream whole', () => {
  const { stream, text } = stamped();
  stream.write(Buffer.from([0x68, 0xc3])); // "h" and the first byte of "é"
  stream.write(Buffer.from([0xa9, 0x0a])); // the second byte of "é" and the newline
  assert.equal(text(), `${S} hé\n`);
});

test('a string written with another encoding is converted before it is stamped', () => {
  const { stream, text } = stamped();
  stream.write('68c3a90a', 'hex');
  assert.equal(text(), `${S} hé\n`);
});

test('a partial line is stamped once, and the line after its end gets its own stamp', () => {
  const { stream, text } = stamped();
  stream.write('abc');
  stream.write('def\nghi\n');
  assert.equal(text(), `${S} abcdef\n${S} ghi\n`);
});

test('write(chunk, callback) stamps the chunk and calls the callback', async () => {
  const { stream, text } = stamped();
  await new Promise<void>((resolve, reject) => stream.write('one\n', (error) => (error ? reject(error) : resolve())));
  assert.equal(text(), `${S} one\n`);
});
