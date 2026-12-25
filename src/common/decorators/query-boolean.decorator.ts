import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional } from 'class-validator';

type RawQuery = { obj: Record<string, unknown>; key: string };

/**
 * An optional true/false query parameter. It reads the raw query, because implicit conversion has already turned the
 * text "false" into true in `value`. Anything else than true or false is refused.
 */
export function QueryBoolean(): PropertyDecorator {
  return applyDecorators(
    IsOptional(),
    Transform(({ obj, key }: RawQuery) => {
      const raw = obj[key];
      if (raw === 'true') return true;
      return raw === 'false' ? false : raw;
    }),
    IsBoolean(),
  );
}
