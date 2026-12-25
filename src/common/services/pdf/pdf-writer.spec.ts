import { PDFDocument } from 'pdf-lib';
import { readPdfLines, readPdfText } from '../../../../test/helpers/pdf-reader';
import { PdfWriter, formatPdfMoney } from './pdf-writer';

const COLUMNS = [
  { header: 'Name', width: 3 },
  { header: 'Total', width: 1, numeric: true },
];
const open = (language: string) => PdfWriter.create({ studioName: 'ستوديو Zaynab', title: 'Report', language });

describe('PdfWriter', () => {
  it('mirrors the layout in Arabic and Kurdish', async () => {
    const xOfColumns = async (language: string) => {
      const pdf = await open(language);
      pdf.table(COLUMNS, [['زينب', '5']]);
      const lines = await readPdfLines(await pdf.save());
      return [lines.find((line) => line.text === 'زينب')!.left, lines.find((line) => line.text === '5')!.left] as const;
    };
    for (const language of ['en', 'fr']) {
      const [name, total] = await xOfColumns(language);
      expect(name).toBeLessThan(total);
    }
    for (const language of ['ar', 'ku']) {
      const [name, total] = await xOfColumns(language);
      expect(name).toBeGreaterThan(total);
    }
  });

  it.each([
    ['words', 'باقة طويلة جدا Premium '.repeat(40)],
    ['one word', 'x'.repeat(3000)],
    ['one Arabic word', 'ب'.repeat(3000)],
  ])('wraps long text (%s) to three lines and keeps it inside its column', async (_kind, name) => {
    for (const language of ['en', 'ar']) {
      const pdf = await open(language);
      pdf.table(COLUMNS, [[name, '7,777']]);
      const lines = await readPdfLines(await pdf.save());
      const nameLines = lines.slice(lines.findIndex((line) => line.text === 'Total') + 1, -1);
      const total = lines.at(-1)!;

      expect(total.text).toBe('7,777');
      expect(nameLines).toHaveLength(3);
      expect(nameLines[2]!.text).toMatch(/…$/);
      for (const line of nameLines) {
        expect(line.left).toBeGreaterThanOrEqual(49);
        expect(line.right).toBeLessThanOrEqual(546);
        if (language === 'en') expect(line.right).toBeLessThan(total.left);
        else expect(line.left).toBeGreaterThan(total.right);
      }
    }
  });

  it('continues a long table on new pages, with the header and page numbers', async () => {
    const pdf = await open('ar');
    const names = Array.from({ length: 200 }, (_, i) => `باقة رقم ${i + 1}`);
    pdf.table(
      COLUMNS,
      names.map((name) => [name, '1']),
    );
    const bytes = await pdf.save();
    const lines = await readPdfLines(bytes);
    const pages = (await PDFDocument.load(bytes)).getPageCount();

    expect(pages).toBeGreaterThan(3);
    expect(lines.filter((line) => line.text.startsWith('باقة')).map((line) => line.text)).toEqual(names);
    expect(lines.filter((line) => line.text === 'Name').map((line) => line.page)).toEqual(
      Array.from({ length: pages }, (_, i) => i + 1),
    );
    expect(lines.map((line) => line.text)).toContain(`${pages} / ${pages}`);
  });

  it('says so when a table is empty', async () => {
    const pdf = await open('en');
    pdf.table(COLUMNS, [], 'Nothing here');
    expect(await readPdfText(await pdf.save())).toEqual(['ستوديو Zaynab', 'Report', 'Name', 'Total', 'Nothing here']);
  });
});

describe('formatPdfMoney', () => {
  const plain = (text: string) => text.replace(/[\u200E\u200F]/g, '').replace(/\s/g, ' ');

  it.each([
    [1500000, 'IQD', 'en', 'IQD 1,500,000'],
    [1500000, 'IQD', 'ar', '1,500,000 د.ع.'],
    [1500000, 'IQD', 'fr', '1 500 000 IQD'],
    [99.5, 'USD', 'en', '$99.50'],
    [-200, 'USD', 'en', '-$200'],
  ])('%d %s in %s', (amount, currency, language, expected) => {
    expect(plain(formatPdfMoney(amount, currency, language))).toBe(expected);
  });
});
