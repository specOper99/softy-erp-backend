import { Module, Optional, Injectable } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { FlagsModule } from './flags.module';
import { FlagsService } from './flags.service';

@Injectable()
class KillSwitchConsumer {
  constructor(@Optional() readonly flags?: FlagsService) {}
}

/** Like OutboxModule and NotificationsModule: uses flags without importing them. */
@Module({ providers: [KillSwitchConsumer] })
class FeatureWithoutFlagsImport {}

describe('FlagsModule', () => {
  it('reaches modules that do not import it, as one shared instance', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), FlagsModule, FeatureWithoutFlagsImport],
    }).compile();

    const consumer = moduleRef.get(KillSwitchConsumer, { strict: false });
    expect(consumer.flags).toBeInstanceOf(FlagsService);
    expect(consumer.flags).toBe(moduleRef.get(FlagsService, { strict: false }));
  });
});
