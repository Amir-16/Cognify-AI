import { describe, expect, it } from 'vitest';
import { formatBytes, guessMimeType, isInFlight, sha256Hex, toHex } from './documents';

describe('documents helpers', () => {
  it('formats sizes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(25 * 1024 * 1024)).toBe('25 MB');
  });

  it('falls back to the extension when the browser gives no type', () => {
    expect(guessMimeType('data.CSV', '')).toBe('text/csv');
    expect(guessMimeType('a.pdf', 'application/pdf')).toBe('application/pdf');
    expect(guessMimeType('x.bin', '')).toBe('application/octet-stream');
  });

  it('keeps polling only while work is outstanding', () => {
    expect(isInFlight('QUEUED')).toBe(true);
    expect(isInFlight('PROCESSING')).toBe(true);
    expect(isInFlight('READY')).toBe(false);
    expect(isInFlight('FAILED')).toBe(false);
  });

  it('hex-encodes and hashes', async () => {
    expect(toHex(new Uint8Array([0, 15, 255]).buffer)).toBe('000fff');
    // SHA-256("abc")
    expect(await sha256Hex(new Blob(['abc']))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
