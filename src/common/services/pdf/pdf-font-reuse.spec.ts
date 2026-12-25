import { loadPdfFont } from './pdf-text';
import { PdfWriter } from './pdf-writer';

// A file of its own, because this only shows when nothing has loaded the font before.
it('still joins a letter that an earlier document used only as a part of another one', async () => {
  const pdf = await PdfWriter.create({ studioName: 'باقة', title: 'ة ۀ', language: 'ar' });
  await pdf.save();

  const names = loadPdfFont('Bold')
    .layout('الشهر')
    .glyphs.map((glyph) => glyph.name);
  expect(names).toEqual(['uniFEAE', 'uniFEEC', 'uniFEB8', 'uniFEDF', 'uni0627']);
});
