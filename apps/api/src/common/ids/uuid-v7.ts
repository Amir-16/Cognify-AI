import { randomBytes } from 'node:crypto';

/**
 * RFC 9562 UUID version 7: 48-bit Unix-millisecond timestamp, then random bits.
 * Time-ordered ids keep B-tree inserts at the "right edge" of the index, which
 * is much cheaper than random UUIDv4 inserts at scale.
 *
 * We generate organization ids in the app (not the DB) because the id must be
 * known before the INSERT: it becomes `app.tenant_id`, which the RLS policy
 * checks on that very INSERT. (Postgres 18 has uuidv7(); we run 16.)
 */
export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6); // 48-bit big-endian timestamp
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f); // version 7
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f); // RFC 4122 variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
