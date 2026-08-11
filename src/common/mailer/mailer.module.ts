import { Global, Module } from '@nestjs/common';
import { ConsoleMailerService, MailerService } from './mailer.service';

/**
 * Global so any future module (invitation delivery, password reset) can inject
 * MailerService without re-importing, matching how PrismaModule is wired.
 *
 * One provider today. When a real transport arrives it is selected here — by
 * config, so the console transport stays the default for local development and
 * tests rather than something a missing API key silently falls back to.
 */
@Global()
@Module({
  providers: [{ provide: MailerService, useClass: ConsoleMailerService }],
  exports: [MailerService],
})
export class MailerModule {}
