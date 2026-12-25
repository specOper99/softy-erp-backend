import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { ApiErrorResponses, CurrentUser, Roles } from '../../../common/decorators';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { Role } from '../../users/domain/enums/role.enum';
import { User } from '../../users/domain/entities/user.entity';
import { IncentivesService } from '../application/incentives.service';
import { CreateIncentiveDto, IncentiveResponseDto, UpdateIncentiveDto } from './dto/incentive.dto';

@ApiTags('Incentives')
@ApiBearerAuth()
@ApiErrorResponses('BAD_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND')
@Controller('incentives')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.OPS_MANAGER)
export class IncentivesController {
  constructor(private readonly incentivesService: IncentivesService) {}

  @Get()
  @ApiOperation({ summary: 'List incentive programs (settings)' })
  @ApiOkResponse({ type: IncentiveResponseDto, isArray: true })
  async list() {
    const items = await this.incentivesService.list();
    return items.map((i) => this.incentivesService.toResponse(i));
  }

  @Post()
  @ApiOperation({ summary: 'Create an incentive program' })
  @ApiOkResponse({ type: IncentiveResponseDto })
  async create(@CurrentUser() user: User, @Body() dto: CreateIncentiveDto) {
    const item = await this.incentivesService.create(this.incentivesService.toActor(user), dto);
    return this.incentivesService.toResponse(item);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update an incentive program' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: IncentiveResponseDto })
  async update(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateIncentiveDto) {
    const item = await this.incentivesService.update(this.incentivesService.toActor(user), id, dto);
    return this.incentivesService.toResponse(item);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Delete an incentive program' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async remove(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    await this.incentivesService.remove(this.incentivesService.toActor(user), id);
  }
}
