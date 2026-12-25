import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ApiErrorResponses, CurrentUser, Roles } from '../../../common/decorators';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { Role } from '../../users/domain/enums/role.enum';
import { User } from '../../users/domain/entities/user.entity';
import { ReviewsService } from '../application/reviews.service';
import { ReviewStatus, type Review } from '../domain/entities/review.entity';
import { CreateReviewDto } from './dto/create-review.dto';
import { ReviewResponseDto } from './dto/review-response.dto';
import { UpdateReviewStatusDto } from './dto/update-review-status.dto';

@ApiTags('Reviews')
@ApiBearerAuth()
@ApiErrorResponses('BAD_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND')
@Controller('reviews')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.OPS_MANAGER)
export class ReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @Get()
  @ApiOperation({ summary: 'List booking-linked reviews for the current tenant' })
  @ApiQuery({ name: 'status', required: false, enum: ReviewStatus })
  @ApiOkResponse({ type: ReviewResponseDto, isArray: true })
  async list(@Query('status') status?: ReviewStatus) {
    return this.reviewsService.toResponses(await this.reviewsService.list(status));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a review by ID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: ReviewResponseDto })
  async getOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.respond(await this.reviewsService.getOne(id));
  }

  @Post()
  @Roles(Role.ADMIN, Role.OPS_MANAGER, Role.FIELD_STAFF)
  @ApiOperation({ summary: 'Create a booking-linked review (starts PENDING)' })
  @ApiOkResponse({ type: ReviewResponseDto })
  async create(@CurrentUser() user: User, @Body() dto: CreateReviewDto) {
    const review = await this.reviewsService.create(this.reviewsService.toActor(user), dto);
    return this.respond(review);
  }

  @Patch(':id/status')
  @ApiOperation({ summary: 'Moderate a review (approve / reject)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: ReviewResponseDto })
  async updateStatus(
    @CurrentUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateReviewStatusDto,
  ) {
    const review = await this.reviewsService.updateStatus(this.reviewsService.toActor(user), id, dto);
    return this.respond(review, dto.note);
  }

  private async respond(review: Review, moderationNote?: string): Promise<ReviewResponseDto> {
    const [response] = await this.reviewsService.toResponses([review], moderationNote);
    return response!;
  }
}
