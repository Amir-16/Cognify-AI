import { randomBytes } from 'node:crypto';

/**
 * URL-safe slug from a display name, plus a random suffix so two
 * organizations called "Acme" never collide (and slugs don't reveal
 * how many organizations exist).
 *   "Acme Corp!" -> "acme-corp-k3x9q2"
 */
export function slugify(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  const suffix = randomBytes(4).readUInt32BE(0).toString(36).padStart(6, '0').slice(-6);
  return `${base || 'org'}-${suffix}`;
}
