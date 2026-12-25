// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- ts-node loads only the files it is pointed to
/// <reference path="./bidi-js.d.ts" />
import fontkit, { type Font, type GlyphRun } from '@pdf-lib/fontkit';
import bidiFactory from 'bidi-js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type TextDirection = 'ltr' | 'rtl';

/** Connected letters or one character. Measures are in font units, glyphs from left to right. */
export interface ShapedPiece {
  /** The characters in reading order. */
  text: string;
  glyphs: { advance: number; dx: number; dy: number; hidden: boolean }[];
}

const bidi = bidiFactory();
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });

/** An empty box in our fonts. */
const MISSING = '\uFFFD';
const JOINERS = /[\u200C\u200D]/;
const DIRECTION_MARKS = /[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/;
/** Letters, marks and joiners that must be shaped together to come out connected. */
const CURSIVE = /[\p{Script_Extensions=Arabic}\p{Mark}\u200C\u200D]/u;

const fonts = new Map<'Regular' | 'Bold', Font>();

/**
 * IBM Plex Sans Arabic: the `arabic`, `latin` and `latin-ext` files of @fontsource merged into one font per weight
 * (fontTools merge), with its box for missing characters also under U+FFFD.
 */
export function loadPdfFont(weight: 'Regular' | 'Bold'): Font {
  let font = fonts.get(weight);
  if (!font) {
    font = fontkit.create(readFileSync(join(__dirname, 'fonts', `IBMPlexSansArabic-${weight}.ttf`)));
    // fontkit keeps, for each glyph, the characters it first met it with, and joins letters by them. A glyph first met
    // as a part of another one has none and would stop joining in later documents, so give all of them theirs now.
    for (const codePoint of font.characterSet) {
      const letters = toBaseLetters(String.fromCodePoint(codePoint));
      font.glyphForCodePoint(codePoint).codePoints = [...letters].map((letter) => letter.codePointAt(0)!);
    }
    fonts.set(weight, font);
  }
  return font;
}

/** Old "presentation form" characters, one per letter shape, as the ordinary letters that the font joins itself. */
function toBaseLetters(text: string): string {
  return text.replace(/[\uFB50-\uFBFF\uFC00-\uFD3D\uFD40-\uFDFF\uFE70-\uFEFC]/g, (form) => form.normalize('NFKC'));
}

/** `text` on one line, using only characters the font has: the nearest plain letter, or a box, replaces the others. */
export function toPrintable(text: string, font: Font): string {
  const has = (char: string): boolean => font.hasGlyphForCodePoint(char.codePointAt(0)!);
  const clean = toBaseLetters(text)
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Zl}\p{Zp} ]+/gu, ' ')
    .replace(/\p{Zs}/gu, (space) => (space === ' ' ? space : '\u00A0'))
    .trim();

  let printable = '';
  for (const { segment } of graphemes.segment(clean)) {
    const chars = [...segment];
    const keep = (char: string): boolean => has(char) || JOINERS.test(char) || DIRECTION_MARKS.test(char);
    if (keep(chars[0]!)) {
      printable += chars.filter(keep).join('');
    } else if (!/^\p{Default_Ignorable_Code_Point}+$/u.test(segment)) {
      printable += [...segment.normalize('NFKD')].filter(has).join('') || MISSING;
    }
  }
  return printable;
}

/** The direction of the first letter, as HTML's dir="auto" does. */
export function textDirection(text: string, fallback: TextDirection): TextDirection {
  const first = /[\u200E\u200F\u061C]|\p{L}/u.exec(text)?.[0];
  if (!first) return fallback;
  return /[\u200F\u061C\p{Script=Arabic}\p{Script=Hebrew}]/u.test(first) ? 'rtl' : 'ltr';
}

/** Splits one printable line into pieces from left to right, with Arabic letters joined and brackets mirrored. */
export function shapeLine(line: string, font: Font, direction: TextDirection): ShapedPiece[] {
  const embedding = bidi.getEmbeddingLevels(line, direction);
  const pieces: string[] = [];
  let word = '';
  const endWord = (): void => {
    if (word) pieces.push(word);
    word = '';
  };

  for (const index of bidi.getReorderedIndices(line, embedding)) {
    const char = line[index]!;
    if (DIRECTION_MARKS.test(char)) continue;
    const isRtl = embedding.levels[index]! % 2 === 1;
    if (isRtl && CURSIVE.test(char)) {
      // Back to reading order: fontkit needs it to join the letters, and turns the glyphs around itself.
      word = char + word;
      continue;
    }
    endWord();
    // One by one, because fontkit would also turn around Persian digits, which are read from left to right.
    if (!JOINERS.test(char)) pieces.push((isRtl && bidi.getMirroredCharacter(char)) || char);
  }
  endWord();

  return pieces.map((piece) => {
    const { text, run } = layOut(piece, font);
    return {
      text,
      glyphs: run.glyphs.map((glyph, i) => {
        const { xAdvance, xOffset, yOffset } = run.positions[i]!;
        // The joiners, the only characters let through without a glyph. fontkit sometimes hides them itself.
        const hidden = glyph.id === 0;
        return { advance: hidden ? 0 : xAdvance, dx: xOffset, dy: yOffset, hidden };
      }),
    };
  });
}

/** fontkit throws on the few rare letter and mark pairs that the font has no position for: there the marks are left out. */
function layOut(piece: string, font: Font): { text: string; run: GlyphRun } {
  try {
    return { text: piece, run: font.layout(piece) };
  } catch {
    const text = piece.replace(/\p{Mark}/gu, '');
    return { text, run: font.layout(text) };
  }
}

export function lineWidth(pieces: ShapedPiece[], font: Font, size: number): number {
  const units = pieces.reduce((sum, piece) => piece.glyphs.reduce((total, glyph) => total + glyph.advance, sum), 0);
  return (units * size) / font.unitsPerEm;
}
