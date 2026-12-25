import { Global, Module } from '@nestjs/common';
import { FlagsService } from './flags.service';

/**
 * Global, so every `@Optional() FlagsService` gets the one shared client. Without it the outbox relay and
 * the notification handlers silently ran with "always on" defaults, and the kill switches had no effect.
 */
@Global()
@Module({
  providers: [FlagsService],
  exports: [FlagsService],
})
export class FlagsModule {}
