import { applyDecorators } from '@nestjs/common';
import { IsTimeZone, Matches } from 'class-validator';

/** A named zone such as "Asia/Baghdad". Offsets such as "+03:00" are refused: Postgres reads their sign the other way round. */
export const IsIanaTimeZone = () => applyDecorators(IsTimeZone(), Matches(/^[A-Za-z]/));
