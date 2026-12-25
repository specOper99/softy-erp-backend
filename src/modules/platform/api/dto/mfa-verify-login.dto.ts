import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, Matches } from 'class-validator';

export class MFAVerifyLoginDto {
  @ApiProperty({ description: '6-digit code from the authenticator app, or one of the 10-character backup codes' })
  @IsString()
  @IsNotEmpty()
  @Matches(/^(\d{6}|[\dA-Fa-f]{10})$/, { message: 'MFA code must be 6 digits or a 10-character backup code' })
  code: string;

  @ApiProperty({ description: 'Temporary MFA token from login response' })
  @IsString()
  @IsNotEmpty()
  tempToken: string;
}
