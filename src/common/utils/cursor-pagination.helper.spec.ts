import type { SelectQueryBuilder } from 'typeorm';
import { CursorPaginationHelper } from './cursor-pagination.helper';
import { encodeCursor } from './cursor.utils';

describe('CursorPaginationHelper', () => {
  describe('paginate', () => {
    let qb: SelectQueryBuilder<TestEntity>;

    beforeEach(() => {
      qb = {
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn(),
      } as unknown as SelectQueryBuilder<TestEntity>;
    });

    interface TestEntity {
      id: string;
      createdAt: Date;
    }

    it('should cap limit at 100 (defense-in-depth)', async () => {
      (qb.getMany as jest.Mock).mockResolvedValue([]);

      await CursorPaginationHelper.paginate<TestEntity>(qb, { alias: 'e', limit: 1000 });

      // helper uses take(limit + 1) to determine nextCursor
      expect(qb.take).toHaveBeenCalledWith(101);
    });

    it('should enforce minimum limit of 1 (defense-in-depth)', async () => {
      (qb.getMany as jest.Mock).mockResolvedValue([]);

      await CursorPaginationHelper.paginate<TestEntity>(qb, { alias: 'e', limit: 0 });

      expect(qb.take).toHaveBeenCalledWith(2);
    });

    // Paging over real microsecond timestamps is covered in booking-data-integrity.integration.spec.ts.
    it("resumes from the cursor row's exact timestamp, not the cursor's milliseconds", async () => {
      (qb.getMany as jest.Mock).mockResolvedValue([]);
      Object.assign(qb, {
        expressionMap: {
          mainAlias: {
            metadata: { tablePath: 'tasks', findColumnWithPropertyName: () => ({ databaseName: 'created_at' }) },
          },
        },
      });
      const date = new Date('2032-01-01T00:00:00.456Z');

      await CursorPaginationHelper.paginate<TestEntity>(qb, { alias: 'e', cursor: encodeCursor(date, 'id-1') });

      const [sql, params] = (qb.andWhere as jest.Mock).mock.calls[0];
      expect(sql).toContain('SELECT "cursor_row"."created_at" FROM "tasks" "cursor_row"');
      expect(params).toEqual({ date, id: 'id-1' });
    });
  });

  describe('paginateWithCustomDateField', () => {
    let qb: SelectQueryBuilder<TestEntity>;

    beforeEach(() => {
      qb = {
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn(),
      } as unknown as SelectQueryBuilder<TestEntity>;
    });

    interface TestEntity {
      id: string;
      createdAt: Date;
      customDate: Date;
    }

    it('should allow valid keys of T', async () => {
      (qb.getMany as jest.Mock).mockResolvedValue([]);

      // Should compile fine
      await CursorPaginationHelper.paginateWithCustomDateField<TestEntity>(qb, { alias: 'e' }, 'customDate');

      expect(qb.orderBy).toHaveBeenCalledWith('e.customDate', 'DESC');
    });

    // Note: We cannot easily test compile-time errors in runtime tests,
    // but the type-check step in CI will catch invalid keys.
  });
});
