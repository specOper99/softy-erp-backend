import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { PassThrough, Readable } from 'node:stream';
import { ExportService } from './export.service';

describe('ExportService', () => {
  let service: ExportService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ExportService],
    }).compile();

    service = module.get<ExportService>(ExportService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('streamFromStream', () => {
    let mockResponse: Response;
    let mockStream: Readable;
    let setHeaderSpy: jest.Mock;

    const buildMockResponse = (): Response => {
      const passthrough = new PassThrough();
      // Drain to /dev/null so pipeline can complete its writable end.
      passthrough.resume();
      const headers = new Map<string, string>();
      const res = passthrough as unknown as Response & { setHeader: jest.Mock };
      setHeaderSpy = jest.fn((name: string, value: string) => {
        headers.set(name, value);
        return res;
      });
      res.setHeader = setHeaderSpy;
      (res as { status: unknown }).status = jest.fn().mockReturnThis();
      res.headersSent = false as Response['headersSent'];
      return res;
    };

    beforeEach(() => {
      mockResponse = buildMockResponse();
      mockStream = Readable.from([{ col1: 'val1' }], { objectMode: true });
    });

    it('should set proper headers', async () => {
      await service.streamFromStream(mockResponse, mockStream, 'test.csv');

      expect(setHeaderSpy).toHaveBeenCalledWith('Content-Type', 'text/csv; charset=utf-8');
      expect(setHeaderSpy).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="test.csv"');
    });

    it('writes text, dates and signs the way a spreadsheet should read them', async () => {
      const chunks: Buffer[] = [];
      const res = Object.assign(new PassThrough(), { setHeader: jest.fn() });
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      const row = {
        name: 'زينب',
        date: new Date('2026-12-25T00:00:00Z'),
        phone: '+964 770 123-4567',
        amount: '-50.00',
        formula: '=HYPERLINK("x")',
        plus: '+cmd',
      };

      await service.streamFromStream(res as unknown as Response, Readable.from([row]), 'test.csv');

      expect(Buffer.concat(chunks).toString('utf8')).toBe(
        '\uFEFFname,date,phone,amount,formula,plus\n' +
          `زينب,2026-12-25T00:00:00.000Z,+964 770 123-4567,-50.00,"'=HYPERLINK(""x"")",'+cmd\n`,
      );
    });

    it('should sanitize filename', async () => {
      await service.streamFromStream(mockResponse, mockStream, 'bad/file:name.csv');

      expect(setHeaderSpy).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="bad_file_name.csv"');
    });
  });
});
