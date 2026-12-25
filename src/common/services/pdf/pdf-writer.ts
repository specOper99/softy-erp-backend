import type fontkit from '@pdf-lib/fontkit';
import { type Font } from '@pdf-lib/fontkit';
import {
  type Color,
  PDFDocument,
  type PDFFont,
  PDFHexString,
  type PDFName,
  PDFOperator,
  PDFOperatorNames,
  type PDFPage,
  beginText,
  endText,
  rgb,
  setFillingColor,
  setFontAndSize,
  setTextMatrix,
  showText,
} from 'pdf-lib';
import {
  type ShapedPiece,
  type TextDirection,
  lineWidth,
  loadPdfFont,
  shapeLine,
  textDirection,
  toPrintable,
} from './pdf-text';

const MARGIN = 50;
const TEXT_SIZE = 10;
const LINE_HEIGHT = 1.5;
const COLUMN_GAP = 10;
const ROW_GAP = 4;
const MAX_LINES = 3;
const BLACK = rgb(0, 0, 0);
const GREY = rgb(0.45, 0.45, 0.45);
const RTL_LANGUAGES = new Set(['ar', 'ku']);
/** The same locales as the frontend, so that amounts read the same on screen and on paper. */
const INTL_LOCALES: Record<string, string> = { en: 'en-US', ar: 'ar-IQ', ku: 'ku-Arab-IQ', fr: 'fr-FR' };

export const PDF_COLORS = { good: rgb(0, 0.5, 0), bad: rgb(0.8, 0, 0) };

export interface PdfText {
  text: string;
  size?: number;
  bold?: boolean;
  color?: Color;
}

export interface PdfColumn {
  header: string;
  /** Share of the page width, relative to the other columns. */
  width: number;
  /** Amounts and counts: aligned to the far side of the column. */
  numeric?: boolean;
}

type PdfCell = string | PdfText;
type PdfFace = { shaper: Font; embedded: PDFFont };
type PlacedCell = PdfText & { start: number; width: number; atEnd?: boolean };

/** Money as formatMoney in the frontend's packages/format shows it: Western digits, and no decimals on whole amounts. */
export function formatPdfMoney(amount: number, currency: string, language: string): string {
  return new Intl.NumberFormat(INTL_LOCALES[language] ?? INTL_LOCALES.en, {
    numberingSystem: 'latn',
    style: 'currency',
    currency,
    ...(Number.isInteger(amount) ? { minimumFractionDigits: 0 } : { maximumFractionDigits: 2 }),
  }).format(amount);
}

/**
 * Writes a PDF from top to bottom, adding pages as needed. Works for any text: Arabic, Kurdish and mixed text
 * is joined and ordered, long text is wrapped and then cut. In Arabic and Kurdish the whole layout is mirrored.
 */
export class PdfWriter {
  private readonly direction: TextDirection;
  private readonly fontKeys = new Map<string, PDFName>();
  private page: PDFPage;
  private y: number;

  private constructor(
    private readonly document: PDFDocument,
    private readonly regular: PdfFace,
    private readonly bold: PdfFace,
    language: string,
  ) {
    this.direction = RTL_LANGUAGES.has(language) ? 'rtl' : 'ltr';
    this.addPage();
  }

  static async create(options: { studioName: string; title: string; language: string }): Promise<PdfWriter> {
    const document = await PDFDocument.create();
    document.setTitle(options.title);
    document.setLanguage(options.language);

    const embed = async (weight: 'Regular' | 'Bold'): Promise<PdfFace> => {
      const shaper = loadPdfFont(weight);
      // pdf-lib would parse the font again for every document: give it the one that is already loaded.
      document.registerFontkit({ create: () => shaper } as unknown as typeof fontkit);
      return { shaper, embedded: await document.embedFont(new Uint8Array(), { subset: true }) };
    };

    const writer = new PdfWriter(document, await embed('Regular'), await embed('Bold'), options.language);
    writer.line({ text: options.studioName, size: 14, bold: true, color: GREY });
    writer.line({ text: options.title, size: 22, bold: true });
    writer.space(10);
    return writer;
  }

  space(height: number): void {
    this.y -= height;
  }

  line(text: PdfText): void {
    this.row([{ ...text, start: 0, width: this.contentWidth }]);
  }

  /** Label and value pairs. `summary` puts them in the far half of the page, with the values at the edge. */
  details(rows: [label: string, value: PdfCell][], options: { summary?: boolean } = {}): void {
    const half = this.contentWidth / 2;
    const labelWidth = options.summary ? half * 0.5 : 120;
    const start = options.summary ? half : 0;
    const valueStart = start + labelWidth + COLUMN_GAP;

    for (const [label, value] of rows) {
      const cell = toPdfText(value);
      const labelCell = options.summary ? { ...cell, text: label } : { text: label, bold: true };
      this.row([
        { ...labelCell, start, width: labelWidth },
        { ...cell, start: valueStart, width: this.contentWidth - valueStart, atEnd: options.summary },
      ]);
    }
  }

  /** The header row is repeated on every page. Without rows, `emptyText` is shown instead. */
  table(columns: PdfColumn[], rows: PdfCell[][], emptyText = '-'): void {
    const shares = columns.reduce((sum, column) => sum + column.width, 0);
    const usable = this.contentWidth - COLUMN_GAP * (columns.length - 1);
    let start = 0;
    const slots = columns.map((column) => {
      const slot = { start, width: (usable * column.width) / shares, atEnd: column.numeric };
      start += slot.width + COLUMN_GAP;
      return slot;
    });

    const header = columns.map((column, i) => ({ text: column.header, bold: true, ...slots[i]! }));
    const drawHeader = (): void => {
      this.row(header);
      this.rule();
    };

    // Room for one row under the header, so that a header never ends a page alone.
    this.ensureSpace(TEXT_SIZE * LINE_HEIGHT * 4);
    drawHeader();
    if (rows.length === 0) this.line({ text: emptyText, color: GREY });
    for (const row of rows) {
      this.row(
        row.map((cell, i) => ({ ...toPdfText(cell), ...slots[i]! })),
        drawHeader,
      );
    }
  }

  async save(): Promise<Uint8Array> {
    const pages = this.document.getPages();
    if (pages.length > 1) {
      pages.forEach((page, i) => {
        this.usePage(page);
        const face = this.regular;
        const text = `${i + 1} / ${pages.length}`;
        const pieces = shapeLine(text, face.shaper, 'ltr');
        const x = (page.getWidth() - lineWidth(pieces, face.shaper, 9)) / 2;
        this.drawPieces(pieces, face, { x, y: MARGIN / 2, size: 9, color: GREY }, text);
      });
    }
    return this.document.save();
  }

  private get contentWidth(): number {
    return this.page.getWidth() - 2 * MARGIN;
  }

  private addPage(): void {
    this.usePage(this.document.addPage());
    this.y = this.page.getHeight() - MARGIN;
  }

  private usePage(page: PDFPage): void {
    this.page = page;
    this.fontKeys.clear();
  }

  private ensureSpace(height: number, onNewPage?: () => void): void {
    if (this.y - height >= MARGIN) return;
    this.addPage();
    onNewPage?.();
  }

  private rule(): void {
    const y = this.y + ROW_GAP / 2;
    this.page.drawLine({ start: { x: MARGIN, y }, end: { x: MARGIN + this.contentWidth, y }, thickness: 0.75 });
    this.space(ROW_GAP);
  }

  private row(cells: PlacedCell[], onNewPage?: () => void): void {
    const wrapped = cells.map((cell) => {
      const face = cell.bold ? this.bold : this.regular;
      const size = cell.size ?? TEXT_SIZE;
      const text = toPrintable(cell.text, face.shaper);
      const direction = textDirection(text, this.direction);
      return { cell, face, size, direction, lines: this.wrap(text, face, size, direction, cell.width) };
    });
    const height = Math.max(...wrapped.map(({ lines, size }) => lines.length * size * LINE_HEIGHT));
    this.ensureSpace(height, onNewPage);

    for (const { cell, face, size, lines } of wrapped) {
      lines.forEach(({ text, pieces }, i) => {
        const free = cell.width - lineWidth(pieces, face.shaper, size);
        const fromStart = cell.start + (cell.atEnd ? free : 0);
        const x = this.direction === 'ltr' ? fromStart : this.contentWidth - fromStart - (cell.width - free);
        const y = this.y - (i * LINE_HEIGHT + face.shaper.ascent / face.shaper.unitsPerEm) * size;
        this.drawPieces(pieces, face, { x: MARGIN + x, y, size, color: cell.color ?? BLACK }, text);
      });
    }
    this.space(height + ROW_GAP);
  }

  /** At most MAX_LINES lines that fit `width`; what does not fit is cut and marked with "…". */
  private wrap(
    text: string,
    { shaper }: PdfFace,
    size: number,
    direction: TextDirection,
    width: number,
  ): { text: string; pieces: ShapedPiece[] }[] {
    const shape = (line: string): ShapedPiece[] => shapeLine(line, shaper, direction);
    const fits = (line: string): boolean => lineWidth(shape(line), shaper, size) <= width;
    const lines: string[] = [];
    let rest = text;

    while (rest && lines.length < MAX_LINES) {
      const ending = lines.length === MAX_LINES - 1 && !fits(rest) ? '…' : '';
      const fitsWithEnding = (part: string): boolean => fits(part.trimEnd() + ending);
      const line =
        longestFit(rest.split(/(?<= )/), fitsWithEnding) ||
        // A word wider than the column is broken between letters.
        longestFit([...rest], fitsWithEnding) ||
        [...rest][0]!;
      rest = rest.slice(line.length);
      lines.push(line.trimEnd() + ending);
    }
    return lines.map((line) => ({ text: line, pieces: shape(line) }));
  }

  private drawPieces(
    pieces: ShapedPiece[],
    { shaper, embedded }: PdfFace,
    at: { x: number; y: number; size: number; color: Color },
    text: string,
  ): void {
    const scale = at.size / shaper.unitsPerEm;
    const operators: PDFOperator[] = [
      // The glyphs are in drawing order: this is the text that readers search, copy and read aloud.
      PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [
        '/Span',
        `<</ActualText ${PDFHexString.fromText(text).toString()}>>`,
      ]),
      beginText(),
      setFillingColor(at.color),
      setFontAndSize(this.fontKey(embedded), at.size),
    ];

    let pen = 0;
    for (const { text: piece, glyphs } of pieces) {
      // pdf-lib lays the text out exactly as shapeLine did, so the codes and the glyphs pair up.
      const codes = embedded.encodeText(piece).asString().match(/.{4}/g) ?? [];
      glyphs.forEach((glyph, i) => {
        if (!glyph.hidden) {
          operators.push(
            setTextMatrix(1, 0, 0, 1, at.x + (pen + glyph.dx) * scale, at.y + glyph.dy * scale),
            showText(PDFHexString.of(codes[i]!)),
          );
        }
        pen += glyph.advance;
      });
    }
    this.page.pushOperators(...operators, endText(), PDFOperator.of(PDFOperatorNames.EndMarkedContent));
  }

  private fontKey(font: PDFFont): PDFName {
    let key = this.fontKeys.get(font.name);
    if (!key) {
      key = this.page.node.newFontDictionary(font.name, font.ref);
      this.fontKeys.set(font.name, key);
    }
    return key;
  }
}

function toPdfText(cell: PdfCell): PdfText {
  return typeof cell === 'string' ? { text: cell } : cell;
}

/** The longest start of `parts`, joined, that still `fits`. */
function longestFit(parts: string[], fits: (text: string) => boolean): string {
  let text = '';
  for (const part of parts) {
    if (!fits(text + part)) break;
    text += part;
  }
  return text;
}
