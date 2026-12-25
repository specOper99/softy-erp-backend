import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';
import { SanitizeHtml } from '../../../../common/decorators';

export class ConfirmManualBankTransferDto {
  @ApiProperty({
    description: 'Bank transfer reference recorded by ops after the transfer is executed',
    example: 'BANK-REF-2026-07-19-001',
    minLength: 3,
    maxLength: 128,
  })
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(128)
  @SanitizeHtml()
  bankReference: string;
}
