import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiProperty, ApiTags } from '@nestjs/swagger';
import { ApiErrorResponses, CurrentUser, Roles } from '../../../common/decorators';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { Role } from '../../users/domain/enums/role.enum';
import { User } from '../../users/domain/entities/user.entity';
import { PortalService } from '../application/portal.service';

class PortalBookingStatusResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  status: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  eventDate: Date | null;

  @ApiProperty({ format: 'uuid' })
  clientId: string;
}

class PortalProfilePrefsResponseDto {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ nullable: true })
  locale: string | null;

  @ApiProperty()
  notifyEmail: boolean;

  @ApiProperty()
  notifySms: boolean;

  @ApiProperty({ description: 'True until dedicated portal prefs persist' })
  stub: boolean;
}

@ApiTags('Portal')
@ApiBearerAuth()
@ApiErrorResponses('UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND')
@Controller('portal')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.OPS_MANAGER, Role.FIELD_STAFF)
export class PortalController {
  constructor(private readonly portalService: PortalService) {}

  @Get('bookings/:id')
  @ApiOperation({
    summary: 'Portal kickoff: booking status read path',
    description: 'Preview surface for client portal. Studio JWT accepted until dedicated portal auth (ADR-0004).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: PortalBookingStatusResponseDto })
  async getBookingStatus(@Param('id', ParseUUIDPipe) id: string) {
    return this.portalService.getBookingStatus(id);
  }

  @Get('profile/prefs')
  @ApiOperation({ summary: 'Portal kickoff: profile preferences stub' })
  @ApiOkResponse({ type: PortalProfilePrefsResponseDto })
  getProfilePrefs(@CurrentUser() user: User) {
    return this.portalService.getProfilePrefsStub(user.id);
  }
}
