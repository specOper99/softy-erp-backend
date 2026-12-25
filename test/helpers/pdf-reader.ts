import type { PDFRawStream } from 'pdf-lib';
import { PDFArray, PDFDocument, decodePDFRawStream } from 'pdf-lib';

export interface PdfLine {
  page: number;
  /** In reading order, as search and copy see it. */
  text: string;
  /** Where the leftmost and the rightmost glyph start, in points from the left edge of the page. */
  left: number;
  right: number;
  glyphs: number;
}

/** The lines of text that PdfWriter put in a PDF, in the order they were written. */
export async function readPdfLines(bytes: Uint8Array): Promise<PdfLine[]> {
  const document = await PDFDocument.load(bytes);
  return document.getPages().flatMap((page, pageIndex) => {
    const contents = page.node.Contents();
    const streams =
      contents instanceof PDFArray ? contents.asArray().map((ref) => document.context.lookup(ref)) : [contents];
    const operators = streams
      .map((stream) => Buffer.from(decodePDFRawStream(stream as PDFRawStream).decode()).toString('latin1'))
      .join('\n');

    return [...operators.matchAll(/ActualText <FEFF([0-9A-F]*)>>> BDC(.*?)EMC/gs)].map(([, hex, body]) => {
      const positions = [...body!.matchAll(/1 0 0 1 (\S+) \S+ Tm/g)].map((match) => Number(match[1]));
      return {
        page: pageIndex + 1,
        text: Buffer.from(hex!, 'hex').swap16().toString('utf16le'),
        left: Math.min(...positions),
        right: Math.max(...positions),
        glyphs: positions.length,
      };
    });
  });
}

export async function readPdfText(bytes: Uint8Array): Promise<string[]> {
  return (await readPdfLines(bytes)).map((line) => line.text);
}
