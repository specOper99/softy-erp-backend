import { Injectable } from '@nestjs/common';
import { stringify as createCsvStringifier } from 'csv-stringify';
import type { Response } from 'express';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CSV_CONTENT_TYPE, CSV_OPTIONS } from '../utils/csv.util';

@Injectable()
export class ExportService {
  private sanitizeFilename(filename: string): string {
    return filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  }

  async streamFromStream<T = unknown>(
    res: Response,
    dataStream: Readable,
    filename: string,
    fields?: string[],
    transformFn?: (row: T) => unknown,
  ): Promise<void> {
    res.setHeader('Content-Type', CSV_CONTENT_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="${this.sanitizeFilename(filename)}"`);

    const stringifier = createCsvStringifier({ header: true, columns: fields, ...CSV_OPTIONS });

    try {
      if (transformFn) {
        const mapRows = new Transform({
          objectMode: true,
          transform(chunk, _enc, cb) {
            try {
              cb(null, transformFn(chunk as T));
            } catch (err) {
              cb(err as Error);
            }
          },
        });
        // One pipeline, so an error or a cancelled download also closes the database side.
        await pipeline(dataStream, mapRows, stringifier, res);
      } else {
        await pipeline(dataStream, stringifier, res);
      }
    } catch (err) {
      if (res.headersSent) {
        // Never end normally: a cut-off file must not look like a complete one.
        res.destroy(err as Error);
      } else {
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Disposition');
      }
      throw err;
    }
  }
}
