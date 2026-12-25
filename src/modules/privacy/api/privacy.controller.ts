import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { ApiErrorResponses, CurrentUser, Roles } from '../../../common/decorators';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { Role } from '../../users/domain/enums/role.enum';
import { User } from '../../users/domain/entities/user.entity';
import { PrivacyService } from '../application/privacy.service';
import {
  CompletePrivacyRequestDto,
  CreatePrivacyRequestDto,
  RejectPrivacyRequestDto,
} from './dto/create-privacy-request.dto';
import { PrivacyRequestResponseDto } from './dto/privacy-request-response.dto';

@ApiTags('Privacy')
@ApiBearerAuth()
@ApiErrorResponses('BAD_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'TOO_MANY_REQUESTS')
@Controller('privacy/requests')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.OPS_MANAGER, Role.FIELD_STAFF)
export class PrivacyController {
  constructor(private readonly privacyService: PrivacyService) {}

  @Post()
  @ApiOperation({ summary: 'Create a privacy export or deletion request' })
  @ApiOkResponse({ type: PrivacyRequestResponseDto })
  async create(@CurrentUser() user: User, @Body() dto: CreatePrivacyRequestDto) {
    const request = await this.privacyService.createRequest(this.privacyService.toActor(user), dto.type, {
      reason: dto.reason,
      userId: dto.userId,
    });
    return this.privacyService.toResponse(request);
  }

  @Get()
  @ApiOperation({ summary: 'List privacy requests for the current tenant' })
  @ApiOkResponse({ type: PrivacyRequestResponseDto, isArray: true })
  async list(@CurrentUser() user: User) {
    const requests = await this.privacyService.listRequests(this.privacyService.toActor(user));
    return requests.map((r) => this.privacyService.toResponse(r));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a privacy request by ID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: PrivacyRequestResponseDto })
  async getOne(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    const request = await this.privacyService.getRequest(this.privacyService.toActor(user), id);
    return this.privacyService.toResponse(request);
  }

  @Post(':id/approve')
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @ApiOperation({
    summary: 'Approve a pending privacy request (dual-control)',
    description:
      'Moves the request to PROCESSING. It stays open until the work is recorded with /complete. ' +
      'Your own request needs another admin, unless you are the only one.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: PrivacyRequestResponseDto })
  async approve(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    const request = await this.privacyService.approveRequest(this.privacyService.toActor(user), id);
    return this.privacyService.toResponse(request);
  }

  @Post(':id/complete')
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @ApiOperation({ summary: 'Record that an approved privacy request was carried out' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: PrivacyRequestResponseDto })
  async complete(
    @CurrentUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompletePrivacyRequestDto,
  ) {
    const request = await this.privacyService.completeRequest(this.privacyService.toActor(user), id, dto.note);
    return this.privacyService.toResponse(request);
  }

  @Post(':id/reject')
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @ApiOperation({ summary: 'Reject a pending privacy request (dual-control)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: PrivacyRequestResponseDto })
  async reject(
    @CurrentUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectPrivacyRequestDto,
  ) {
    const request = await this.privacyService.rejectRequest(this.privacyService.toActor(user), id, dto.reason);
    return this.privacyService.toResponse(request);
  }

  @Post(':id/cancel')
  @ApiOperation({ summary: 'Cancel a pending privacy request (requester or admin)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: PrivacyRequestResponseDto })
  async cancel(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    const request = await this.privacyService.cancelRequest(this.privacyService.toActor(user), id);
    return this.privacyService.toResponse(request);
  }

  @Get(':id/download')
  @ApiOperation({ summary: 'Download completed privacy export JSON' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiProduces('application/json')
  @ApiResponse({ status: 200, description: 'Export JSON file' })
  @Header('Content-Type', 'application/json')
  async download(
    @CurrentUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const exportFile = await this.privacyService.getExportPayload(this.privacyService.toActor(user), id);
    res.setHeader('Content-Disposition', `attachment; filename="${exportFile.filename}"`);
    return new StreamableFile(exportFile.body);
  }
}
