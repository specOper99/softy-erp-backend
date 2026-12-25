import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { AuditService } from '../../audit/application/audit.service';
import { Role } from '../../users/domain/enums/role.enum';
import { UserRepository } from '../../users/infrastructure/user.repository';
import { PrivacyRequest, PrivacyRequestStatus, PrivacyRequestType } from '../domain/entities/privacy-request.entity';
import { PrivacyRequestRepository } from '../infrastructure/privacy-request.repository';
import { PrivacyService, type PrivacyActor } from './privacy.service';

describe('PrivacyService', () => {
  let service: PrivacyService;
  let repository: jest.Mocked<PrivacyRequestRepository>;
  const tenantId = '11111111-1111-1111-1111-111111111111';
  const admin: PrivacyActor = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', role: Role.ADMIN };
  const staff: PrivacyActor = { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', role: Role.FIELD_STAFF };

  const countApprovers = jest.fn();

  beforeEach(async () => {
    countApprovers.mockReset().mockResolvedValue(1);
    repository = {
      create: jest.fn((dto) => Object.assign(new PrivacyRequest(), dto, { id: 'req-1', tenantId })),
      save: jest.fn(async (entity) => entity),
      find: jest.fn(),
      findOne: jest.fn(),
    } as unknown as jest.Mocked<PrivacyRequestRepository>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrivacyService,
        { provide: PrivacyRequestRepository, useValue: repository },
        { provide: UserRepository, useValue: { count: countApprovers } },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();

    service = module.get(PrivacyService);
  });

  it('creates pending request for actor', async () => {
    repository.findOne.mockResolvedValue(null);
    const result = await TenantContextService.run(tenantId, () =>
      service.createRequest(staff, PrivacyRequestType.DATA_EXPORT, { reason: 'gdpr' }),
    );
    expect(result.status).toBe(PrivacyRequestStatus.PENDING);
    expect(result.userId).toBe(staff.id);
    expect(repository.save).toHaveBeenCalled();
  });

  it('blocks duplicate pending request of same type', async () => {
    repository.findOne.mockResolvedValue(
      Object.assign(new PrivacyRequest(), {
        id: 'existing',
        status: PrivacyRequestStatus.PENDING,
        type: PrivacyRequestType.DATA_EXPORT,
      }),
    );
    await expect(
      TenantContextService.run(tenantId, () => service.createRequest(staff, PrivacyRequestType.DATA_EXPORT)),
    ).rejects.toThrow(BadRequestException);
  });

  it('isolates list for non-admin to own userId', async () => {
    repository.find.mockResolvedValue([]);
    await TenantContextService.run(tenantId, () => service.listRequests(staff));
    expect(repository.find).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: staff.id } }));
  });

  it('denies cross-user view for non-admin', async () => {
    repository.findOne.mockResolvedValue(
      Object.assign(new PrivacyRequest(), {
        id: 'req-2',
        userId: admin.id,
        status: PrivacyRequestStatus.PENDING,
      }),
    );
    await expect(TenantContextService.run(tenantId, () => service.getRequest(staff, 'req-2'))).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('returns not found when missing', async () => {
    repository.findOne.mockResolvedValue(null);
    await expect(TenantContextService.run(tenantId, () => service.getRequest(admin, 'missing'))).rejects.toThrow(
      NotFoundException,
    );
  });

  it('admin reject moves pending → cancelled', async () => {
    repository.findOne.mockResolvedValue(
      Object.assign(new PrivacyRequest(), {
        id: 'req-3',
        userId: staff.id,
        tenantId,
        type: PrivacyRequestType.DATA_DELETION,
        status: PrivacyRequestStatus.PENDING,
        metadata: null,
      }),
    );
    const result = await TenantContextService.run(tenantId, () => service.rejectRequest(admin, 'req-3', 'no'));
    expect(result.status).toBe(PrivacyRequestStatus.CANCELLED);
    expect(result.metadata).toEqual(expect.objectContaining({ rejected: true }));
  });

  it('non-admin cannot approve', async () => {
    await expect(TenantContextService.run(tenantId, () => service.approveRequest(staff, 'req-1'))).rejects.toThrow(
      ForbiddenException,
    );
  });

  const stored = (values: Partial<PrivacyRequest>) => {
    const request = Object.assign(new PrivacyRequest(), {
      id: 'req-9',
      userId: staff.id,
      tenantId,
      type: PrivacyRequestType.DATA_DELETION,
      status: PrivacyRequestStatus.PENDING,
      completedAt: null,
      metadata: null,
      ...values,
    });
    repository.findOne.mockResolvedValue(request);
    return request;
  };
  const inTenant = <T>(run: () => Promise<T>) => TenantContextService.run(tenantId, run);

  it.each([PrivacyRequestType.DATA_DELETION, PrivacyRequestType.DATA_EXPORT])(
    'an approved %s stays open until someone records that it was done',
    async (type) => {
      stored({ type });
      const approved = await inTenant(() => service.approveRequest(admin, 'req-9'));
      expect(approved).toMatchObject({ status: PrivacyRequestStatus.PROCESSING, completedAt: null });
      expect(approved.downloadUrl).toBeUndefined();

      const completed = await inTenant(() => service.completeRequest(admin, 'req-9', 'Erased by hand on 3 May'));
      expect(completed.status).toBe(PrivacyRequestStatus.COMPLETED);
      expect(completed.completedAt).toBeInstanceOf(Date);
      expect(completed.metadata).toMatchObject({ completionNote: 'Erased by hand on 3 May', completedBy: admin.id });
    },
  );

  it('cannot complete a request that was never approved, and says so in a translatable way', async () => {
    stored({});
    await expect(inTenant(() => service.completeRequest(admin, 'req-9', 'done'))).rejects.toMatchObject({
      response: { code: 'privacy.invalid_transition' },
    });
  });

  it('non-admin cannot complete', async () => {
    stored({ status: PrivacyRequestStatus.PROCESSING });
    await expect(inTenant(() => service.completeRequest(staff, 'req-9', 'done'))).rejects.toThrow(ForbiddenException);
  });

  it.each([
    ['about themselves', { userId: admin.id }],
    ['they filed for someone else', { metadata: { requestedBy: admin.id } }],
  ])('an admin cannot approve a request %s while another admin can', async (_case, values) => {
    stored(values);
    await expect(inTenant(() => service.approveRequest(admin, 'req-9'))).rejects.toThrow(
      'privacy.self_approval_forbidden',
    );
    expect(repository.save).not.toHaveBeenCalled();

    countApprovers.mockResolvedValue(0);
    await expect(inTenant(() => service.approveRequest(admin, 'req-9'))).resolves.toMatchObject({
      status: PrivacyRequestStatus.PROCESSING,
    });
  });

  it('reports a missing export file as expired instead of failing', async () => {
    stored({
      type: PrivacyRequestType.DATA_EXPORT,
      status: PrivacyRequestStatus.COMPLETED,
      filePath: '/nonexistent/export.json',
    });
    await expect(inTenant(() => service.getExportPayload(admin, 'req-9'))).rejects.toThrow('privacy.export_expired');
  });
});
