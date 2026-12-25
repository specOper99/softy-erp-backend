import { randomBytes } from 'node:crypto';

const MAX_BASE_LENGTH = 60;

/**
 * URL slug for a studio name. Accented Latin letters lose their accents. Letters a slug cannot
 * hold (Arabic, Kurdish) are dropped, and a random suffix then keeps two such studios apart:
 * "Studio Noor" and "Studio Layla" written in Arabic would otherwise both become "studio".
 */
export function createStudioSlug(name: string): string {
  const latin = name.normalize('NFKD').replaceAll(/\p{M}/gu, '').toLowerCase();
  const base = latin
    .replaceAll(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_BASE_LENGTH)
    .replaceAll(/^-|-$/g, '');
  const lostLetters = /[^a-z]/u.test(latin.replaceAll(/\P{L}/gu, ''));
  return base && !lostLetters ? base : `${base || 'studio'}-${randomBytes(4).toString('hex')}`;
}
