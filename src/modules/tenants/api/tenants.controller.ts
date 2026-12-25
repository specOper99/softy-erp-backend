import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ApiErrorResponses, Roles } from '../../../common/decorators';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { MfaRequired } from '../../auth/infrastructure/decorators/mfa-required.decorator';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { MfaRequiredGuard } from '../../auth/infrastructure/guards/mfa-required.guard';
import { Role } from '../../users/domain/enums/role.enum';
import { CreateTenantDto } from './dto/create-tenant.dto';
import { StudioSettingsResponseDto, UpdateStudioSettingsDto } from './dto/studio-settings.dto';
import { StudioTenantResponseDto } from './dto/studio-tenant-response.dto';
import { UpdateStudioTenantDto } from './dto/update-tenant.dto';
import { TenantsService } from '../application/tenants.service';

@ApiTags('Tenants')
@ApiBearerAuth()
@ApiErrorResponses(
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'UNPROCESSABLE_ENTITY',
  'TOO_MANY_REQUESTS',
)
@Controller('tenants')
@UseGuards(JwtAuthGuard, MfaRequiredGuard, RolesGuard)
@Roles(Role.ADMIN)
export class TenantsController {
  constructor(private readonly tenantsService: TenantsService) {}

  @Post()
  @ApiOperation({
    summary: 'Create tenant (disabled for studio API)',
    description: 'Tenant creation is platform-managed and not available for studio-side tenant admin users.',
  })
  @ApiResponse({ status: 403, description: 'tenants.creation_not_supported' })
  create(@Body() _createTenantDto: CreateTenantDto) {
    throw new ForbiddenException('tenants.creation_not_supported');
  }

  @Get()
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @ApiOperation({
    summary: 'Get current tenant',
    description: 'Returns only the current tenant (studio) resolved from authenticated tenant context.',
  })
  @ApiResponse({ status: 200, description: 'Current tenant returned', type: StudioTenantResponseDto, isArray: true })
  async findAll(): Promise<StudioTenantResponseDto[]> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    return [StudioTenantResponseDto.from(await this.tenantsService.findOne(tenantId))];
  }

  @Get(':id')
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @ApiOperation({
    summary: 'Get tenant by ID (current tenant only)',
    description: 'Cross-tenant access is forbidden. You can only access your own tenant ID.',
  })
  @ApiParam({ name: 'id', description: 'Tenant UUID' })
  @ApiResponse({ status: 200, description: 'Tenant returned', type: StudioTenantResponseDto })
  @ApiResponse({ status: 403, description: 'tenants.cross_tenant_forbidden' })
  async findOne(@Param('id', ParseUUIDPipe) id: string): Promise<StudioTenantResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    if (id !== tenantId) {
      throw new ForbiddenException('tenants.cross_tenant_forbidden');
    }
    return StudioTenantResponseDto.from(await this.tenantsService.findOne(id));
  }

  @Patch(':id')
  @MfaRequired()
  @ApiOperation({
    summary: 'Update tenant (current tenant only)',
    description: 'Studio tenant admin can update only the current tenant settings. Cross-tenant updates are forbidden.',
  })
  @ApiParam({ name: 'id', description: 'Tenant UUID' })
  @ApiResponse({ status: 200, description: 'Tenant updated', type: StudioTenantResponseDto })
  @ApiResponse({ status: 403, description: 'tenants.cross_tenant_forbidden' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateTenantDto: UpdateStudioTenantDto,
  ): Promise<StudioTenantResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    if (id !== tenantId) {
      throw new ForbiddenException('tenants.cross_tenant_forbidden');
    }
    return StudioTenantResponseDto.from(await this.tenantsService.update(id, updateTenantDto));
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Delete tenant (disabled for studio API)',
    description: 'Tenant deletion is platform-managed and not available for studio-side tenant admin users.',
  })
  @ApiParam({ name: 'id', description: 'Tenant UUID' })
  @ApiResponse({ status: 403, description: 'tenants.deletion_not_supported' })
  remove(@Param('id', ParseUUIDPipe) _id: string) {
    throw new ForbiddenException('tenants.deletion_not_supported');
  }

  // Studio Settings Endpoints
  @Get('studio/settings')
  @Roles(Role.ADMIN, Role.OPS_MANAGER)
  @ApiOperation({ summary: 'Get studio settings' })
  @ApiResponse({ status: 200, description: 'Studio settings retrieved', type: StudioSettingsResponseDto })
  @ApiResponse({ status: 401, description: 'common.unauthorized_plain' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  async getStudioSettings(): Promise<StudioSettingsResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    return this.tenantsService.getStudioSettings(tenantId);
  }

  @Put('studio/settings')
  @MfaRequired()
  @ApiOperation({ summary: 'Update studio settings' })
  @ApiResponse({ status: 200, description: 'Studio settings updated', type: StudioSettingsResponseDto })
  @ApiResponse({ status: 400, description: 'Validation failed' })
  @ApiResponse({ status: 401, description: 'common.unauthorized_plain' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  async updateStudioSettings(@Body() dto: UpdateStudioSettingsDto): Promise<StudioSettingsResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    return this.tenantsService.updateStudioSettings(tenantId, dto);
  }
}
