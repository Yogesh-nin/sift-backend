import { Injectable } from '@nestjs/common';
import {
  MailerService,
  OutboundEmail,
} from '../../../src/common/mailer/mailer.service';

/**
 * Captures outbound mail so e2e tests can drive the flows that depend on it.
 *
 * This is the reason MailerService is a seam at all. Verification tokens are
 * deliberately unreachable through the API — that is the entire security
 * property — and stored only as a SHA-256, so a test cannot read them from the
 * database either. Reading them out of the outbox is exactly what a real user
 * does with their inbox, which makes these tests exercise the real path rather
 * than a back door built for them.
 */
@Injectable()
export class InMemoryMailerService extends MailerService {
  readonly outbox: OutboundEmail[] = [];

  send(email: OutboundEmail): Promise<void> {
    this.outbox.push(email);
    return Promise.resolve();
  }

  /** The most recent message sent to an address, or undefined if there is none. */
  lastTo(email: string): OutboundEmail | undefined {
    return [...this.outbox]
      .reverse()
      .find((m) => m.to.toLowerCase() === email.toLowerCase());
  }

  /** Pulls the verification token out of the link in the latest message to an address. */
  verificationTokenFor(email: string): string {
    const message = this.lastTo(email);
    if (!message) {
      throw new Error(`No verification email was sent to ${email}`);
    }
    const token = /token=([^\s]+)/.exec(message.body)?.[1];
    if (!token) {
      throw new Error(`No token found in the email sent to ${email}`);
    }
    return token;
  }

  clear(): void {
    this.outbox.length = 0;
  }
}
