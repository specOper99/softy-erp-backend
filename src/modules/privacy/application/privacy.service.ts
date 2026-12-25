import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { In, Not } from 'typeorm';
import { toErrorMessage } from '../../../common/utils/error.util';
import { AuditService } from '../../audit/application/audit.service';
import { Role } from '../../users/domain/enums/role.enum';
import { User } from '../../users/domain/entities/user.entity';
import { UserRepository } from '../../users/infrastructure/user.repository';
import { PrivacyRequest, PrivacyRequestStatus, PrivacyRequestType } from '../domain/entities/privacy-request.entity';
import { PrivacyInvalidTransitionError } from '../domain/errors/privacy-invalid-transition.error';
import { assertTransition } from '../domain/privacy-request.state-machine';
import { PrivacyRequestRepository } from '../infrastructure/privacy-request.repository';

export interface PrivacyActor {
  id: string;
  role: Role;
}

@Injectable()
export class PrivacyService {
  private readonly logger = new Logger(PrivacyService.name);

  constructor(
    private readonly privacyRequestRepository: PrivacyRequestRepository,
    private readonly userRepository: UserRepository,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  async createRequest(
    actor: PrivacyActor,
    type: PrivacyRequestType,
    options?: { reason?: string; userId?: string },
  ): Promise<PrivacyRequest> {
    const targetUserId = this.resolveTargetUserId(actor, options?.userId);

    const pending = await this.privacyRequestRepository.findOne({
      where: {
        userId: targetUserId,
        type,
        status: In([PrivacyRequestStatus.PENDING, PrivacyRequestStatus.PROCESSING]),
      },
    });
    if (pending) {
      throw new BadRequestException({
        code: 'privacy.pending_request_exists',
        args: { type },
      });
    }

    const request = this.privacyRequestRepository.create({
      userId: targetUserId,
      type,
      status: PrivacyRequestStatus.PENDING,
      requestedAt: new Date(),
      metadata: { ...(options?.reason ? { reason: options.reason } : {}), requestedBy: actor.id },
    });

    const saved = await this.privacyRequestRepository.save(request);
    await this.auditSafe({
      userId: actor.id,
      action: 'PRIVACY_REQUEST_CREATED',
      entityName: 'PrivacyRequest',
      entityId: saved.id,
      newValues: { type, userId: targetUserId },
    });
    return saved;
  }

  async listRequests(actor: PrivacyActor): Promise<PrivacyRequest[]> {
    if (this.isAdmin(actor)) {
      return this.privacyRequestRepository.find({
        order: { requestedAt: 'DESC' },
      });
    }
    return this.privacyRequestRepository.find({
      where: { userId: actor.id },
      order: { requestedAt: 'DESC' },
    });
  }

  async getRequest(actor: PrivacyActor, id: string): Promise<PrivacyRequest> {
    const request = await this.privacyRequestRepository.findOne({ where: { id } });
    if (!request) {
      throw new NotFoundException('privacy.request_not_found');
    }
    this.assertCanView(actor, request);
    return request;
  }

  /**
   * Accepts the request. Nothing is exported or erased automatically, so it stays open
   * until someone does the work and records it with completeRequest().
   */
  async approveRequest(actor: PrivacyActor, id: string): Promise<PrivacyRequest> {
    this.assertAdmin(actor);
    const request = await this.getRequest(actor, id);
    this.assertPrivacyTransition(request.status, PrivacyRequestStatus.PROCESSING);
    if (request.type === PrivacyRequestType.DATA_DELETION && request.metadata?.legalHold) {
      throw new BadRequestException('privacy.legal_hold_blocks_deletion');
    }
    await this.assertNotSelfApproval(actor, request);

    request.status = PrivacyRequestStatus.PROCESSING;
    request.processedAt = new Date();
    request.processedBy = actor.id;
    const saved = await this.privacyRequestRepository.save(request);
    await this.auditSafe({
      userId: actor.id,
      action: 'PRIVACY_REQUEST_APPROVED',
      entityName: 'PrivacyRequest',
      entityId: saved.id,
      newValues: { type: saved.type },
    });
    return saved;
  }

  /** Records that an approved request was carried out, and how. */
  async completeRequest(actor: PrivacyActor, id: string, note: string): Promise<PrivacyRequest> {
    this.assertAdmin(actor);
    const request = await this.getRequest(actor, id);
    this.assertPrivacyTransition(request.status, PrivacyRequestStatus.COMPLETED);

    request.status = PrivacyRequestStatus.COMPLETED;
    request.completedAt = new Date();
    request.metadata = { ...request.metadata, completionNote: note, completedBy: actor.id };
    const saved = await this.privacyRequestRepository.save(request);
    await this.auditSafe({
      userId: actor.id,
      action: 'PRIVACY_REQUEST_COMPLETED',
      entityName: 'PrivacyRequest',
      entityId: saved.id,
      newValues: { type: saved.type, note },
    });
    return saved;
  }

  async rejectRequest(actor: PrivacyActor, id: string, reason?: string): Promise<PrivacyRequest> {
    this.assertAdmin(actor);
    const request = await this.getRequest(actor, id);
    this.assertPrivacyTransition(request.status, PrivacyRequestStatus.CANCELLED);

    request.status = PrivacyRequestStatus.CANCELLED;
    request.processedAt = new Date();
    request.processedBy = actor.id;
    request.completedAt = new Date();
    request.metadata = {
      ...request.metadata,
      rejected: true,
      rejectReason: reason ?? null,
    };
    const saved = await this.privacyRequestRepository.save(request);
    await this.auditSafe({
      userId: actor.id,
      action: 'PRIVACY_REQUEST_REJECTED',
      entityName: 'PrivacyRequest',
      entityId: saved.id,
      newValues: { reason: reason ?? null },
    });
    return saved;
  }

  async cancelRequest(actor: PrivacyActor, id: string): Promise<PrivacyRequest> {
    const request = await this.getRequest(actor, id);
    if (request.userId !== actor.id && !this.isAdmin(actor)) {
      throw new ForbiddenException('privacy.request_not_found');
    }
    if (request.status !== PrivacyRequestStatus.PENDING) {
      throw new BadRequestException('privacy.cancel_pending_only');
    }
    this.assertPrivacyTransition(request.status, PrivacyRequestStatus.CANCELLED);
    request.status = PrivacyRequestStatus.CANCELLED;
    request.completedAt = new Date();
    return this.privacyRequestRepository.save(request);
  }

  /**
   * Returns an export file written by an earlier version. New exports are delivered outside
   * the app and recorded with completeRequest(), so they have no file.
   */
  async getExportPayload(
    actor: PrivacyActor,
    id: string,
  ): Promise<{
    filename: string;
    body: Buffer;
    contentType: string;
  }> {
    const request = await this.getRequest(actor, id);
    if (request.type !== PrivacyRequestType.DATA_EXPORT) {
      throw new BadRequestException('privacy.invalid_request_type');
    }
    if (request.status !== PrivacyRequestStatus.COMPLETED || !request.filePath) {
      throw new BadRequestException('privacy.export_not_ready');
    }
    if (request.expiresAt != null && request.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException('privacy.export_expired');
    }

    let body: Buffer;
    try {
      body = await readFile(request.filePath);
    } catch (error) {
      // The file was on the local disk of a server that has since been replaced.
      this.logger.warn(`Export file for privacy request ${request.id} is gone: ${toErrorMessage(error)}`);
      throw new BadRequestException('privacy.export_expired');
    }
    return {
      filename: `privacy-export-${request.id}.json`,
      body,
      contentType: 'application/json',
    };
  }

  private resolveTargetUserId(actor: PrivacyActor, requestedUserId?: string): string {
    if (!requestedUserId || requestedUserId === actor.id) {
      return actor.id;
    }
    if (!this.isAdmin(actor)) {
      throw new ForbiddenException('privacy.admin_required');
    }
    return requestedUserId;
  }

  /** A second admin must approve, unless the studio has nobody else who can. */
  private async assertNotSelfApproval(actor: PrivacyActor, request: PrivacyRequest): Promise<void> {
    if (request.userId !== actor.id && request.metadata?.requestedBy !== actor.id) return;

    const otherApprovers = await this.userRepository.count({
      where: { id: Not(actor.id), role: In([Role.ADMIN, Role.OPS_MANAGER]), isActive: true },
    });
    if (otherApprovers > 0) {
      throw new ForbiddenException('privacy.self_approval_forbidden');
    }
  }

  private assertCanView(actor: PrivacyActor, request: PrivacyRequest): void {
    if (request.userId === actor.id || this.isAdmin(actor)) {
      return;
    }
    throw new ForbiddenException('privacy.request_not_found');
  }

  private assertPrivacyTransition(from: PrivacyRequestStatus, to: PrivacyRequestStatus): void {
    try {
      assertTransition(from, to);
    } catch (error) {
      if (error instanceof PrivacyInvalidTransitionError) {
        throw new BadRequestException({
          code: error.key,
          args: { from: error.from, to: error.to },
        });
      }
      throw error;
    }
  }

  private assertAdmin(actor: PrivacyActor): void {
    if (!this.isAdmin(actor)) {
      throw new ForbiddenException('privacy.admin_required');
    }
  }

  private isAdmin(actor: PrivacyActor): boolean {
    return actor.role === Role.ADMIN || actor.role === Role.OPS_MANAGER;
  }

  private async auditSafe(data: {
    userId: string;
    action: string;
    entityName: string;
    entityId: string;
    newValues?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.auditService) return;
    try {
      await this.auditService.log(data);
    } catch (error) {
      this.logger.warn(`Privacy audit write failed: ${toErrorMessage(error)}`);
    }
  }

  toResponse(request: PrivacyRequest) {
    return {
      id: request.id,
      tenantId: request.tenantId,
      userId: request.userId,
      type: request.type,
      status: request.status,
      requestedAt: request.requestedAt,
      processedAt: request.processedAt,
      completedAt: request.completedAt,
      expiresAt: request.expiresAt,
      downloadUrl: request.downloadUrl,
      errorMessage: request.errorMessage,
      processedBy: request.processedBy,
      metadata: request.metadata,
    };
  }

  toActor(user: User): PrivacyActor {
    return { id: user.id, role: user.role };
  }
}
