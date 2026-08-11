import { Injectable, Logger } from '@nestjs/common';

export interface OutboundEmail {
  to: string;
  subject: string;
  body: string;
}

/**
 * The seam between "this code decided to send an email" and "an email was sent".
 *
 * An abstract class rather than an interface so it can be its own DI token, which
 * is what lets `test-app.ts` swap in an in-memory outbox without the callers
 * knowing. Swapping in SES/Postmark later is a second subclass and one line in
 * MailerModule — no call site changes.
 */
@Injectable()
export abstract class MailerService {
  abstract send(email: OutboundEmail): Promise<void>;
}

/**
 * Development transport: writes the message to the server log instead of sending it.
 *
 * This exists specifically so email verification can be *correct* before an email
 * provider is wired up. The obvious shortcut — returning the verification token in
 * the signup response, the way invitations currently return theirs — would defeat
 * the entire feature, because the security property being bought is precisely that
 * the person who typed the address cannot read what was sent to it. An attacker who
 * registers someone else's email gets a 201 and nothing else; the token goes
 * somewhere only the operator can see.
 *
 * The invitation flow returns its token for a different reason — the invite is
 * handed to an *already-authenticated* admin who is trusted with it — but that
 * distinction is easy to lose, so it is written down here.
 */
@Injectable()
export class ConsoleMailerService extends MailerService {
  private readonly logger = new Logger('Mailer');

  send(email: OutboundEmail): Promise<void> {
    this.logger.log(
      `\n  ── outbound email (console transport, nothing was actually sent) ──\n` +
        `  To:      ${email.to}\n` +
        `  Subject: ${email.subject}\n\n` +
        `${email.body
          .split('\n')
          .map((line) => `  ${line}`)
          .join('\n')}\n` +
        `  ──────────────────────────────────────────────────────────────────`,
    );
    return Promise.resolve();
  }
}
