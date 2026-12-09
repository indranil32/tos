import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DatabaseService } from './database.service';

/** Tables partitioned by month (migration 009). Partitions are created ahead so inserts never land in DEFAULT. */
export const PARTITIONED = ['outbox_events', 'edi_messages', 'equipment_status_log'];

/**
 * Database housekeeping run by every API instance (idempotent, so several instances are fine):
 * creates next months' partitions at start-up and twice a day.
 */
@Injectable()
export class MaintenanceService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('DbMaintenance');
  private timer?: NodeJS.Timeout;

  constructor(private readonly db: DatabaseService) {}

  async onModuleInit() {
    await this.ensurePartitions();
    this.timer = setInterval(() => void this.ensurePartitions(), 12 * 3600_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async ensurePartitions(): Promise<number> {
    let made = 0;
    try {
      await this.db.platformTx(async (tx) => {
        for (const t of PARTITIONED) made += (await tx.one<{ n: number }>('SELECT ensure_month_partitions($1::regclass, 1, 3) AS n', [t]))!.n;
      });
      if (made) this.log.log(`created ${made} partition(s)`);
    } catch (e) {
      this.log.warn(`partition maintenance failed: ${(e as Error).message}`);
    }
    return made;
  }
}
