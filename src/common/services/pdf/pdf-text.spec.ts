import { lineWidth, loadPdfFont, shapeLine, textDirection, toPrintable } from './pdf-text';

const font = loadPdfFont('Regular');
const pieces = (text: string, direction: 'ltr' | 'rtl' = 'rtl') =>
  shapeLine(text, font, direction).map((piece) => piece.text);
const glyphNames = (text: string) => font.layout(text).glyphs.map((glyph) => glyph.name);

describe('toPrintable', () => {
  it.each([
    ['زينب عبد الله', 'زينب عبد الله'],
    ['ە ێ ۆ ڕ ڵ ڤ گ چ پ ژ', 'ە ێ ۆ ڕ ڵ ڤ گ چ پ ژ'],
    [' two\nlines\tand\u0000 control ', 'two lines and control'],
    ['Şêrîn Çağ', 'Sêrîn Çag'],
    ['Party 🎉 👨‍👩‍👧 李雷', 'Party \uFFFD \uFFFD \uFFFD\uFFFD'],
    ['\uD800', '\uFFFD'],
    ['zero\u200Bwidth\uFE0F', 'zerowidth'],
    ['\uFEFB \uFEE3\uFEEC\uFEE2', 'لا مهم'],
    ['', ''],
  ])('%j becomes %j', (text, expected) => {
    expect(toPrintable(text, font)).toBe(expected);
  });

  it('has a glyph in both weights for everything it lets through', () => {
    const text =
      'ABC xyz 0123 éèçœ ()[]{}«»–—…% €$ ابتثجحخدذرزسشصضطظعغفقكلمنهويىةءآأإؤئ ەێۆڕڵڤگچپژیک ٠١٢٣ ۰۱۲۳ ،؛؟ \uFFFD';
    for (const weight of ['Regular', 'Bold'] as const) {
      const weightFont = loadPdfFont(weight);
      expect(toPrintable(text, weightFont)).toBe(text);
      expect(
        shapeLine(text, weightFont, 'rtl').flatMap((piece) => weightFont.layout(piece.text).glyphs.map((g) => g.id)),
      ).not.toContain(0);
    }
  });
});

describe('textDirection', () => {
  it('follows the first letter, and the document when there is none', () => {
    expect(textDirection('(1) باقة VIP', 'ltr')).toBe('rtl');
    expect(textDirection('1. Premium باقة', 'rtl')).toBe('ltr');
    expect(textDirection('2026-01-01', 'rtl')).toBe('rtl');
  });
});

describe('shapeLine', () => {
  it('keeps an Arabic word together and draws its last letter first, in joined forms', () => {
    expect(pieces('زينب')).toEqual(['زينب']);
    // From left to right: final ب, medial ن, initial ي, and ز, which never joins to the left.
    expect(glyphNames('زينب')).toEqual(['uniFE90', 'uniFEE8', 'uniFEF3', 'uni0632']);
  });

  it('orders mixed text: Arabic from the right, Latin and digits from the left', () => {
    expect(pieces('باقة الزفاف Premium 2026 (VIP)').join('')).toBe('Premium 2026 (VIP) الزفاف باقة');
    expect(pieces('باقة الزفاف Premium 2026 (VIP)').slice(-3)).toEqual(['الزفاف', ' ', 'باقة']);
  });

  it('mirrors brackets around right-to-left text only', () => {
    expect(pieces('زفاف (ذهبي)').join('')).toBe('(ذهبي) زفاف');
    expect(pieces('Gold (VIP)', 'ltr').join('')).toBe('Gold (VIP)');
  });

  it('reads Arabic and Persian digits from left to right', () => {
    expect(pieces('هاتف ٠٧٧').join('')).toBe('٠٧٧ هاتف');
    expect(pieces('هاتف ۱۲۳').join('')).toBe('۱۲۳ هاتف');
  });

  it('breaks the joining at a zero-width non-joiner, which takes no space itself', () => {
    const width = (text: string, on = font) => lineWidth(shapeLine(text, on, 'rtl'), on, 10);
    expect(width('نامه\u200Cکم')).toBeCloseTo(width('نامه') + width('کم'));
    expect(width('نامه\u200Cکم')).not.toBeCloseTo(width('نامهکم'));

    // Drawing a document makes fontkit remember its "missing" glyph, after which it no longer hides joiners.
    const bold = loadPdfFont('Bold');
    bold.getGlyph(0);
    expect(width('نامه\u200Cکم', bold)).toBeCloseTo(width('نامه', bold) + width('کم', bold));
  });

  it('survives letter and mark pairs that the font cannot place', () => {
    expect(() => font.layout('\u06E6\u0651')).toThrow();
    expect(pieces('\u06E6\u0651')).toEqual(['\u06E6']);
  });
});
