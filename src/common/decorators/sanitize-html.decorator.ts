import type { TransformFnParams } from 'class-transformer';
import { Transform } from 'class-transformer';
import { toPlainText } from '../utils/plain-text.util';

/** For plain text fields: HTML tags are removed, everything else is kept as typed. */
export function SanitizeHtml(): PropertyDecorator {
  return Transform(({ value }: TransformFnParams): unknown => (typeof value === 'string' ? toPlainText(value) : value));
}
