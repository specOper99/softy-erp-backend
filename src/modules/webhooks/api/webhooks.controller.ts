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
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ApiErrorResponses, Roles } from '../../../common/decorators';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { Role } from '../../users/domain/enums/role.enum';
import { WebhookService } from '../application/webhooks.service';
import {
  CreateWebhookDto,
  CreateWebhookResponseDto,
  UpdateWebhookDto,
  WebhookDeliveryResponseDto,
  WebhookResponseDto,
} from './dto/webhook.dto';

@ApiTags('Webhooks')
@ApiBearerAuth()
@ApiErrorResponses('BAD_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'TOO_MANY_REQUESTS')
@Controller('webhooks')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.OPS_MANAGER)
export class WebhooksController {
  constructor(private readonly webhookService: WebhookService) {}

  @Get()
  @ApiOperation({ summary: 'List webhook endpoints for the current tenant' })
  @ApiOkResponse({ type: WebhookResponseDto, isArray: true })
  async list(): Promise<WebhookResponseDto[]> {
    const webhooks = await this.webhookService.listWebhooks();
    return webhooks.map((w) => this.webhookService.toPublicWebhook(w));
  }

  @Post()
  @ApiOperation({
    summary: 'Create a webhook endpoint',
    description: 'Registers an HTTPS endpoint. Payload signing uses Standard Webhooks (HMAC). Secret is returned once.',
  })
  @ApiOkResponse({ type: CreateWebhookResponseDto })
  async create(@Body() dto: CreateWebhookDto): Promise<CreateWebhookResponseDto> {
    const { webhook, secret } = await this.webhookService.createWebhook(dto);
    return { ...this.webhookService.toPublicWebhook(webhook), secret };
  }

  @Get('deliveries')
  @ApiOperation({ summary: 'List recent webhook deliveries' })
  @ApiQuery({ name: 'webhookId', required: false, format: 'uuid' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOkResponse({ type: WebhookDeliveryResponseDto, isArray: true })
  async listDeliveries(
    @Query('webhookId') webhookId?: string,
    @Query('limit') limit?: string,
  ): Promise<WebhookDeliveryResponseDto[]> {
    const deliveries = await this.webhookService.listDeliveries({
      webhookId: webhookId || undefined,
      limit: limit ? Number(limit) : undefined,
    });
    return deliveries.map((d) => ({
      id: d.id,
      webhookId: d.webhookId,
      eventType: d.eventType,
      status: d.status,
      responseStatus: d.responseStatus,
      errorMessage: d.errorMessage,
      deliveredAt: d.deliveredAt,
      attemptNumber: d.attemptNumber,
      createdAt: d.createdAt,
    }));
  }

  @Post('deliveries/:deliveryId/replay')
  @ApiOperation({ summary: 'Replay a failed webhook delivery' })
  @ApiParam({ name: 'deliveryId', format: 'uuid' })
  @ApiOkResponse({ type: WebhookDeliveryResponseDto })
  async replay(@Param('deliveryId', ParseUUIDPipe) deliveryId: string): Promise<WebhookDeliveryResponseDto> {
    const d = await this.webhookService.replayDelivery(deliveryId);
    return {
      id: d.id,
      webhookId: d.webhookId,
      eventType: d.eventType,
      status: d.status,
      responseStatus: d.responseStatus,
      errorMessage: d.errorMessage,
      deliveredAt: d.deliveredAt,
      attemptNumber: d.attemptNumber,
      createdAt: d.createdAt,
    };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a webhook endpoint by ID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: WebhookResponseDto })
  async getOne(@Param('id', ParseUUIDPipe) id: string): Promise<WebhookResponseDto> {
    const webhook = await this.webhookService.getWebhook(id);
    return this.webhookService.toPublicWebhook(webhook);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a webhook endpoint' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: WebhookResponseDto })
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateWebhookDto): Promise<WebhookResponseDto> {
    const webhook = await this.webhookService.updateWebhook(id, dto);
    return this.webhookService.toPublicWebhook(webhook);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a webhook endpoint' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async remove(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.webhookService.deleteWebhook(id);
  }

  @Post(':id/rotate-secret')
  @ApiOperation({ summary: 'Rotate webhook signing secret (returned once)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: CreateWebhookResponseDto })
  async rotateSecret(@Param('id', ParseUUIDPipe) id: string): Promise<CreateWebhookResponseDto> {
    const { webhook, secret } = await this.webhookService.rotateSecret(id);
    return { ...this.webhookService.toPublicWebhook(webhook), secret };
  }
}
