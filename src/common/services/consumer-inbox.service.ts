import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';

@Injectable()
export class ConsumerInboxService {
  /**
   * Claims the event for this consumer. Returns false when it was already processed.
   * The claim is an insert in the caller's transaction, so a concurrent delivery waits for this one
   * and a rollback releases the claim.
   */
  async tryClaim(consumerName: string, eventId: string, manager: EntityManager): Promise<boolean> {
    return this.insertIfAbsent(consumerName, eventId, manager);
  }

  /** The claim already stored the row; kept so that consumers can state it explicitly. */
  async recordProcessed(consumerName: string, eventId: string, manager: EntityManager): Promise<void> {
    await this.insertIfAbsent(consumerName, eventId, manager);
  }

  private async insertIfAbsent(consumerName: string, eventId: string, manager: EntityManager): Promise<boolean> {
    const inserted: unknown = await manager.query(
      `INSERT INTO "consumer_inbox" ("consumerName", "eventId") VALUES ($1, $2)
       ON CONFLICT ("consumerName", "eventId") DO NOTHING
       RETURNING "id"`,
      [consumerName, eventId],
    );
    return Array.isArray(inserted) && inserted.length > 0;
  }
}
