import { createStudioSlug } from './studio-slug';

describe('createStudioSlug', () => {
  it.each([
    ['Noor Studio', 'noor-studio'],
    ['  Élan & Co. ', 'elan-co'],
    ['Studio 54!', 'studio-54'],
  ])('turns %s into %s', (name, slug) => {
    expect(createStudioSlug(name)).toBe(slug);
  });

  it.each(['استوديو نور', 'ستۆدیۆی ڕۆژ', '!!!'])('gives %s a usable slug', (name) => {
    expect(createStudioSlug(name)).toMatch(/^studio-[0-9a-f]{8}$/);
  });

  it('keeps partly Arabic names apart', () => {
    const first = createStudioSlug('Studio نور');
    expect(first).toMatch(/^studio-[0-9a-f]{8}$/);
    expect(createStudioSlug('Studio ليلى')).not.toBe(first);
  });
});
