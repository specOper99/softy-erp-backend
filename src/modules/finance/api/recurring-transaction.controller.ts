import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CursorPaginationDto } from '../../../common/dto/cursor-pagination.dto';
import { CombinedPaginationDto } from '../../../common/dto/combined-pagination.dto';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { MfaRequired } from '../../auth/infrastructure/decorators/mfa-required.decorator';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { MfaRequiredGuard } from '../../auth/infrastructure/guards/mfa-required.guard';
import { Role } from '../../users/domain/enums/role.enum';
import { CreateRecurringTransactionDto, UpdateRecurringTransactionDto } from './dto/recurring-transaction.dto';
import { RecurringTransactionService } from '../application/recurring-transaction.service';

@ApiTags('Recurring Transactions')
@ApiBearerAuth()
@Controller('finance/recurring-transactions')
@UseGuards(JwtAuthGuard, MfaRequiredGuard, RolesGuard)
@MfaRequired()
export class RecurringTransactionController {
  constructor(private readonly recurringTransactionService: RecurringTransactionService) {}

  @Post()
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Create a recurring transaction' })
  create(@Body() dto: CreateRecurringTransactionDto) {
    return this.recurringTransactionService.create(dto);
  }

  @Get()
  @Roles(Role.ADMIN)
  @ApiOperation({
    summary: 'Get all recurring transactions (Offset Pagination)',
    deprecated: true,
    description: 'Use /finance/recurring-transactions/cursor for better performance with large datasets.',
  })
  findAll(@Query() query: CombinedPaginationDto) {
    return this.recurringTransactionService.findAll(query);
  }

  @Get('cursor')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Get all recurring transactions with cursor pagination' })
  findAllCursor(@Query() query: CursorPaginationDto) {
    return this.recurringTransactionService.findAllCursor(query);
  }

  @Get(':id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Get recurring transaction by ID' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.recurringTransactionService.findOne(id);
  }

  @Patch(':id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Update recurring transaction' })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateRecurringTransactionDto) {
    return this.recurringTransactionService.update(id, dto);
  }

  @Delete(':id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Delete recurring transaction' })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.recurringTransactionService.remove(id);
  }
}
