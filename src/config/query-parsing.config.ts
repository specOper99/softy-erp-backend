import { Injectable } from '@nestjs/common';
import type { ArgumentMetadata, PipeTransform } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

const BOOLEAN_WORDS = new Map([
  ['true', true],
  ['1', true],
  ['false', false],
  ['0', false],
]);

/**
 * Query values arrive as text, and the validation pipe's implicit conversion runs Boolean(text),
 * which turns "false" into true. This reads the words properly first, for every query DTO
 * property declared as boolean. It must run before the ValidationPipe.
 */
@Injectable()
class QueryBooleanPipe implements PipeTransform {
  transform(value: unknown, { type, metatype }: ArgumentMetadata): unknown {
    if (type !== 'query' || !metatype || typeof value !== 'object' || value === null) {
      return value;
    }
    const prototype = metatype.prototype as object;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]: [string, unknown]) => {
        const isBoolean = Reflect.getMetadata('design:type', prototype, key) === Boolean;
        return [key, isBoolean && typeof entry === 'string' ? (BOOLEAN_WORDS.get(entry) ?? entry) : entry];
      }),
    );
  }
}

/** Call before registering the ValidationPipe. */
export function configureQueryParsing(app: NestExpressApplication): void {
  // Express 5 defaults to a parser that does not understand the lists the web app sends (status[]=X).
  app.set('query parser', 'extended');
  app.useGlobalPipes(new QueryBooleanPipe());
}
