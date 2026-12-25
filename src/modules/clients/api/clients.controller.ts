import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseArrayPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { CheckAbility } from '../../../common/authorization/check-ability.decorator';
import { CurrentUser, Roles } from '../../../common/decorators';
import { RolesGuard } from '../../../common/guards';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { User } from '../../users/domain/entities/user.entity';
import { Role } from '../../users/domain/enums/role.enum';
import { ClientsService } from '../application/clients.service';
import { ClientFilterDto } from './dto/client-filter.dto';
import { ClientResponseDto, CreateClientDto, UpdateClientDto, UpdateClientTagsDto } from './dto/client.dto';

@ApiTags('Clients')
@ApiBearerAuth()
@ApiExtraModels(ClientResponseDto)
@Controller('clients')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ClientsController {
  constructor(private readonly clientsService: ClientsService) {}

  @Post()
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @CheckAbility('create', 'Client')
  @ApiOperation({ summary: 'Create a new client' })
  @ApiBody({ type: CreateClientDto })
  @ApiCreatedResponse({ description: 'Client created', type: ClientResponseDto })
  create(@Body() dto: CreateClientDto) {
    return this.clientsService.create(dto);
  }

  @Get()
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @CheckAbility('read', 'Client')
  @ApiOperation({ summary: 'Get all clients with optional tag and search filtering' })
  @ApiQuery({ name: 'search', required: false, type: String, description: 'Search by client name, email, or phone' })
  @ApiQuery({ name: 'tags', required: false, type: String, description: 'Comma-separated tag filter' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'includeDeleted', required: false, type: Boolean })
  @ApiOkResponse({ description: 'Return all clients', type: ClientResponseDto, isArray: true })
  findAll(
    @Query() query: ClientFilterDto,
    @Query('tags', new ParseArrayPipe({ items: String, separator: ',', optional: true }))
    tags?: string[],
    @CurrentUser() user?: User,
  ) {
    // Preserve DTO prototype methods (getSkip/getTake); do not object-spread.
    query.includeDeleted = Boolean(query.includeDeleted) && user?.role === Role.ADMIN;
    return this.clientsService.findAll(query, tags);
  }

  @Get('deleted')
  @Roles(Role.ADMIN)
  @CheckAbility('read', 'Client')
  @ApiOperation({ summary: 'List recently soft-deleted clients (admin trash)' })
  @ApiOkResponse({ description: 'Soft-deleted clients', type: ClientResponseDto, isArray: true })
  findDeleted() {
    return this.clientsService.findDeleted();
  }

  @Get('export')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Export clients to CSV' })
  @ApiProduces('text/csv')
  @ApiOkResponse({ description: 'CSV file download', schema: { type: 'string', format: 'binary' } })
  exportClients(@Res() res: Response) {
    return this.clientsService.exportToCSV(res);
  }

  @Get(':id')
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @CheckAbility('read', 'Client')
  @ApiOperation({ summary: 'Get client by ID' })
  @ApiOkResponse({ description: 'Client details', type: ClientResponseDto })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.clientsService.findById(id);
  }

  @Patch(':id')
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @CheckAbility('update', 'Client')
  @ApiOperation({ summary: 'Update client details' })
  @ApiBody({ type: UpdateClientDto })
  @ApiOkResponse({ description: 'Client updated', type: ClientResponseDto })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateClientDto) {
    return this.clientsService.update(id, dto);
  }

  @Delete(':id')
  @Roles(Role.ADMIN)
  @CheckAbility('delete', 'Client')
  @ApiOperation({ summary: 'Soft-delete client (recoverable; no bookings allowed)' })
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    return this.clientsService.delete(id, user.id);
  }

  @Post(':id/restore')
  @Roles(Role.ADMIN)
  @CheckAbility('update', 'Client')
  @ApiOperation({ summary: 'Restore a soft-deleted client (Admin only)' })
  @ApiOkResponse({ description: 'Client restored', type: ClientResponseDto })
  restore(@Param('id', ParseUUIDPipe) id: string) {
    return this.clientsService.restore(id);
  }

  @Patch(':id/tags')
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @CheckAbility('update', 'Client')
  @ApiOperation({ summary: 'Update client tags' })
  @ApiBody({ type: UpdateClientTagsDto })
  @ApiOkResponse({ description: 'Client tags updated', type: ClientResponseDto })
  updateTags(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateClientTagsDto) {
    return this.clientsService.updateTags(id, dto.tags);
  }
}
