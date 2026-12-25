import { slugify } from './slug';

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/; // same rule as the DB CHECK constraint

describe('slugify', () => {
  it.each([
    ['Acme Corp!', /^acme-corp-[a-z0-9]{6}$/],
    ['Café Ünïcode', /^cafe-unicode-[a-z0-9]{6}$/],
    ['  --  ', /^org-[a-z0-9]{6}$/],
    ['日本語', /^org-[a-z0-9]{6}$/],
  ])('%s', (name, expected) => {
    const slug = slugify(name);
    expect(slug).toMatch(expected);
    expect(slug).toMatch(SLUG);
  });

  it('caps the length and never ends the base with a dash', () => {
    const slug = slugify(`${'a'.repeat(39)} b c d e f`);
    expect(slug.length).toBeLessThanOrEqual(47);
    expect(slug).toMatch(SLUG);
  });
});
