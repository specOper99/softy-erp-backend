import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEnum, IsOptional } from 'class-validator';
import { NotificationFrequency, NotificationType, OFFERED_FREQUENCIES } from '../../domain/enums/notification.enum';

export class UpdateNotificationPreferenceDto {
  @ApiProperty({ enum: NotificationType, description: 'Notification type to configure' })
  @IsEnum(NotificationType)
  notificationType: NotificationType;

  @ApiPropertyOptional({ description: 'Enable or disable email delivery for this type' })
  @IsBoolean()
  @IsOptional()
  emailEnabled?: boolean;

  @ApiPropertyOptional({ description: 'Enable or disable in-app delivery for this type' })
  @IsBoolean()
  @IsOptional()
  inAppEnabled?: boolean;

  @ApiPropertyOptional({ enum: OFFERED_FREQUENCIES, description: 'Whether email is sent at once or not at all' })
  @IsEnum(OFFERED_FREQUENCIES)
  @IsOptional()
  frequency?: NotificationFrequency;
}
