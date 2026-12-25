import { IsNotEmpty, IsOptional, IsString, Length } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PII } from '../../../../common/decorators';

export class EnableMfaDto {
  @ApiProperty({ example: '123456', description: 'The TOTP code from the app' })
  @IsNotEmpty()
  @IsString()
  @Length(6, 6)
  code: string;
}

export class VerifyMfaDto {
  @ApiProperty({ example: '123456', description: 'The TOTP code from the app' })
  @IsNotEmpty()
  @IsString()
  @Length(6, 6)
  code: string;
}

/** Proof that the person at the keyboard owns the account. Needed while MFA is enabled. */
export class MfaProofDto {
  @ApiPropertyOptional({ description: 'Current account password' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @PII()
  password?: string;

  @ApiPropertyOptional({ example: '123456', description: 'Current TOTP code, as an alternative to the password' })
  @IsOptional()
  @IsString()
  @Length(6, 6)
  code?: string;
}

export class MfaResponseDto {
  @ApiProperty()
  secret: string;

  @ApiProperty()
  qrCodeUrl: string;
}
