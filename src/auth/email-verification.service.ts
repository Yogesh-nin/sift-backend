import {
  BadRequestException,
  Injectable,
  Logger,
  ConflictException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { MailerService } from '../common/mailer/mailer.service';

/**
 * One string for every failure, for the same reason refresh tokens have one:
 * "no such token", "already used" and "expired" are distinctions an attacker can
 * act on, and the user's next step is identical in all three — request a new link.
 */
const INVALID_VERIFICATION_TOKEN = 'Invalid or expired verification link';

/** 256 bits, URL-safe so it can be dropped straight into a link. */
const TOKEN_BYTES = 32;

/** Long enough to survive a link sat in an inbox overnight, short enough to matter. */
export const VERIFICATION_TTL_HOURS = 24;

/** Minimum gap between resend requests, so the endpoint can't be used to mail-bomb an address. */
export const RESEND_COOLDOWN_MS = 60_000;

/** Same reasoning as RefreshTokenService: the row is looked up *by* the hash, and 256 random bits don't need a slow hash. */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class EmailVerificationService {
  private readonly logger = new Logger(EmailVerificationService.name);

  /** Lowercased address suffix the fixed code applies to, e.g. `@sift.test`. Empty = off. */
  private readonly testSuffix: string;
  /** The fixed code itself. Empty = off. */
  private readonly testCode: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mailer: MailerService,
    private readonly config: ConfigService,
  ) {
    this.testSuffix = (config.get<string>('TEST_EMAIL_SUFFIX') ?? '')
      .trim()
      .toLowerCase();
    this.testCode = (
      config.get<string>('TEST_EMAIL_VERIFICATION_CODE') ?? ''
    ).trim();

    if (this.testShortcutEnabled) {
      // Loud on purpose. AppModule's Joi schema already makes this impossible to
      // boot with NODE_ENV=production, so this line is for the case that actually
      // happens: a staging or shared environment where someone copied a .env.
      this.logger.warn(
        `Test-address verification is ACTIVE: any address ending "${this.testSuffix}" ` +
          'can be confirmed with the fixed code. Never enable this outside local development.',
      );
    }
  }

  /** Both halves must be configured — one alone does nothing. */
  private get testShortcutEnabled(): boolean {
    return this.testSuffix.length > 0 && this.testCode.length > 0;
  }

  /**
   * Issues a token and mails the link.
   *
   * Best-effort by design: a mail transport failure must not roll back a signup
   * that otherwise succeeded, because the user can always ask for another link.
   * Losing the account instead would be the worse outcome.
   */
  async sendVerificationEmail(user: {
    id: string;
    email: string;
    name: string | null;
  }): Promise<void> {
    try {
      const token = await this.issueToken(user.id);
      await this.mailer.send({
        to: user.email,
        subject: 'Confirm your email address',
        body: this.buildBody(user.name, token),
      });
    } catch (error) {
      this.logger.error(
        `Failed to send verification email to user ${user.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * Re-issues and re-sends. Replaces any outstanding token rather than adding a
   * second one — a user with two live links is a user who can be confused about
   * which one is real.
   */
  async resend(userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        emailVerifiedAt: true,
        emailVerificationSentAt: true,
      },
    });
    if (!user) {
      throw new BadRequestException(INVALID_VERIFICATION_TOKEN);
    }
    if (user.emailVerifiedAt) {
      throw new ConflictException('This email address is already verified');
    }

    const sentAt = user.emailVerificationSentAt?.getTime() ?? 0;
    if (Date.now() - sentAt < RESEND_COOLDOWN_MS) {
      throw new BadRequestException(
        'A verification link was sent recently — check your inbox before requesting another',
      );
    }

    await this.sendVerificationEmail(user);
  }

  /**
   * Consumes a token and marks the address verified.
   *
   * The update is a compare-and-swap on the hash — the same trick refresh-token
   * rotation uses — so two clicks of the same link can't both succeed, and the
   * token is cleared in the same statement that verifies.
   */
  async verify(
    presentedToken: string,
    email?: string,
  ): Promise<{ email: string }> {
    // Checked before the real lookup so the fixed code can be short and memorable
    // without colliding with the token space. `email` is required here because a
    // shared code identifies nobody — a real token is unique and self-identifying,
    // which is exactly the property being traded away for convenience.
    if (this.testShortcutEnabled && presentedToken === this.testCode) {
      return this.verifyTestAddress(email);
    }

    const tokenHash = hashToken(presentedToken);

    const user = await this.prisma.user.findUnique({
      where: { emailVerificationTokenHash: tokenHash },
      select: { id: true, email: true, emailVerificationSentAt: true },
    });
    if (!user) {
      throw new BadRequestException(INVALID_VERIFICATION_TOKEN);
    }

    const issuedAt = user.emailVerificationSentAt?.getTime() ?? 0;
    if (Date.now() - issuedAt > VERIFICATION_TTL_HOURS * 60 * 60 * 1000) {
      throw new BadRequestException(INVALID_VERIFICATION_TOKEN);
    }

    const { count } = await this.prisma.user.updateMany({
      where: { id: user.id, emailVerificationTokenHash: tokenHash },
      data: {
        emailVerifiedAt: new Date(),
        emailVerificationTokenHash: null,
        emailVerificationSentAt: null,
      },
    });
    if (count === 0) {
      throw new BadRequestException(INVALID_VERIFICATION_TOKEN);
    }

    return { email: user.email };
  }

  /**
   * The fixed-code path. Deliberately narrow.
   *
   * The suffix check is the containment: even with the shortcut switched on, the
   * code only works for addresses that were obviously created for testing. A
   * developer who leaves it enabled and then signs up with their real address does
   * not get a bypass on it, and neither does anyone else.
   *
   * Failures answer with the same message as every other verification failure, so
   * the endpoint doesn't become a way to discover whether the shortcut is on.
   */
  private async verifyTestAddress(email?: string): Promise<{ email: string }> {
    const normalised = email?.trim().toLowerCase();
    if (!normalised || !normalised.endsWith(this.testSuffix)) {
      throw new BadRequestException(INVALID_VERIFICATION_TOKEN);
    }

    const { count } = await this.prisma.user.updateMany({
      where: { email: normalised },
      data: {
        emailVerifiedAt: new Date(),
        emailVerificationTokenHash: null,
        emailVerificationSentAt: null,
      },
    });
    if (count === 0) {
      throw new BadRequestException(INVALID_VERIFICATION_TOKEN);
    }

    this.logger.warn(`Confirmed ${normalised} via the test-address code`);
    return { email: normalised };
  }

  private async issueToken(userId: string): Promise<string> {
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        emailVerificationTokenHash: hashToken(token),
        emailVerificationSentAt: new Date(),
      },
    });
    return token;
  }

  private buildBody(name: string | null, token: string): string {
    const frontendUrl =
      this.config.get<string>('FRONTEND_URL') || 'http://localhost:3001';
    const link = `${frontendUrl}/auth/verify-email?token=${token}`;

    return [
      `Hi${name ? ` ${name}` : ''},`,
      '',
      'Confirm this address to finish setting up your account:',
      '',
      link,
      '',
      `This link expires in ${VERIFICATION_TTL_HOURS} hours.`,
      "If you didn't create an account, you can ignore this email.",
    ].join('\n');
  }
}
