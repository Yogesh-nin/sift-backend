import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import {
  EmailVerificationService,
  RESEND_COOLDOWN_MS,
  VERIFICATION_TTL_HOURS,
} from './email-verification.service';
import { PrismaService } from '../prisma/prisma.service';
import { MailerService, OutboundEmail } from '../common/mailer/mailer.service';

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

describe('EmailVerificationService', () => {
  let service: EmailVerificationService;
  let prisma: {
    user: { findUnique: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
  };
  let sent: OutboundEmail[];

  const user = { id: 'user-1', email: 'alice@example.com', name: 'Alice' };

  const config: Record<string, string> = {
    FRONTEND_URL: 'http://localhost:3001',
  };

  const TEST_MODE = {
    TEST_EMAIL_SUFFIX: '@sift.test',
    TEST_EMAIL_VERIFICATION_CODE: '000000',
  };

  beforeEach(async () => {
    sent = [];
    prisma = {
      user: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailVerificationService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: MailerService,
          useValue: {
            send: jest.fn((email: OutboundEmail) => {
              sent.push(email);
              return Promise.resolve();
            }),
          },
        },
        {
          provide: ConfigService,
          useValue: { get: (key: string) => config[key] },
        },
      ],
    }).compile();

    service = module.get(EmailVerificationService);
  });

  /** Rebuilds the service with different configuration — used by the test-address cases. */
  async function withConfig(
    overrides: Record<string, string>,
  ): Promise<EmailVerificationService> {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailVerificationService,
        { provide: PrismaService, useValue: prisma },
        { provide: MailerService, useValue: { send: jest.fn() } },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => ({ ...config, ...overrides })[key],
          },
        },
      ],
    }).compile();
    return module.get(EmailVerificationService);
  }

  describe('sendVerificationEmail', () => {
    it('stores only the hash, and puts the plaintext solely in the email', async () => {
      await service.sendVerificationEmail(user);

      const [args] = prisma.user.update.mock.calls[0] as [
        { data: { emailVerificationTokenHash: string } },
      ];
      const stored = args.data.emailVerificationTokenHash;

      // Recover the plaintext from the link — the only place it exists.
      const token = /token=([^\s]+)/.exec(sent[0].body)?.[1];
      expect(token).toBeDefined();
      expect(stored).toBe(sha256(token!));
      // A database leak must not yield working links.
      expect(stored).not.toBe(token);
      expect(sent[0].to).toBe(user.email);
    });

    // A signup that succeeded must not be undone because SMTP was down; the user
    // can always ask for another link, but cannot recover a rolled-back account.
    it('swallows transport failures rather than failing the caller', async () => {
      prisma.user.update.mockRejectedValue(new Error('smtp exploded'));

      await expect(
        service.sendVerificationEmail(user),
      ).resolves.toBeUndefined();
    });
  });

  describe('verify', () => {
    it('marks the address verified and clears the token in one statement', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...user,
        emailVerificationSentAt: new Date(),
      });

      await expect(service.verify('tok')).resolves.toEqual({
        email: user.email,
      });

      const [args] = prisma.user.updateMany.mock.calls[0] as [
        {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        },
      ];
      // Compare-and-swap on the hash, so two clicks can't both win.
      expect(args.where.emailVerificationTokenHash).toBe(sha256('tok'));
      expect(args.data.emailVerifiedAt).toEqual(expect.any(Date));
      expect(args.data.emailVerificationTokenHash).toBeNull();
    });

    it('looks the token up by hash, never by plaintext', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.verify('tok')).rejects.toThrow(BadRequestException);
      expect(prisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { emailVerificationTokenHash: sha256('tok') },
        }),
      );
    });

    it('rejects a token older than its TTL', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...user,
        emailVerificationSentAt: new Date(
          Date.now() - (VERIFICATION_TTL_HOURS + 1) * 60 * 60 * 1000,
        ),
      });

      await expect(service.verify('tok')).rejects.toThrow(BadRequestException);
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('rejects when the compare-and-swap loses to a concurrent click', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...user,
        emailVerificationSentAt: new Date(),
      });
      prisma.user.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.verify('tok')).rejects.toThrow(BadRequestException);
    });

    // Unknown, expired and already-spent must be indistinguishable — the remedy is
    // identical in all three, and the differences are only useful to an attacker.
    it('answers with one message for every failure', async () => {
      const messages: string[] = [];

      prisma.user.findUnique.mockResolvedValue(null);
      messages.push(await service.verify('a').catch((e: Error) => e.message));

      prisma.user.findUnique.mockResolvedValue({
        ...user,
        emailVerificationSentAt: new Date(
          Date.now() - (VERIFICATION_TTL_HOURS + 1) * 60 * 60 * 1000,
        ),
      });
      messages.push(await service.verify('b').catch((e: Error) => e.message));

      prisma.user.findUnique.mockResolvedValue({
        ...user,
        emailVerificationSentAt: new Date(),
      });
      prisma.user.updateMany.mockResolvedValue({ count: 0 });
      messages.push(await service.verify('c').catch((e: Error) => e.message));

      expect(new Set(messages).size).toBe(1);
    });
  });

  /**
   * The local-development shortcut. These tests exist mostly to pin its *limits* —
   * a fixed code that works in the wrong place is a full authentication bypass, and
   * it would re-open the invitation escalation that verification exists to close.
   * (AppModule's Joi schema is the real backstop: setting either variable with
   * NODE_ENV=production fails the boot.)
   */
  describe('the test-address code', () => {
    it('confirms a matching address without any token being issued', async () => {
      const svc = await withConfig(TEST_MODE);

      await expect(svc.verify('000000', 'alice@sift.test')).resolves.toEqual({
        email: 'alice@sift.test',
      });
      expect(prisma.user.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { email: 'alice@sift.test' } }),
      );
      // It short-circuits: no hash lookup happens at all.
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    // The containment. Leaving the shortcut on must not hand anyone a bypass on a
    // real address — including the developer's own.
    it('refuses an address outside the configured suffix', async () => {
      const svc = await withConfig(TEST_MODE);

      await expect(svc.verify('000000', 'alice@gmail.com')).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('refuses when no address is supplied, since a shared code identifies nobody', async () => {
      const svc = await withConfig(TEST_MODE);

      await expect(svc.verify('000000')).rejects.toThrow(BadRequestException);
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('is inert when only one half is configured', async () => {
      const suffixOnly = await withConfig({
        TEST_EMAIL_SUFFIX: '@sift.test',
        TEST_EMAIL_VERIFICATION_CODE: '',
      });
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(
        suffixOnly.verify('000000', 'alice@sift.test'),
      ).rejects.toThrow(BadRequestException);
      // Fell through to the real path rather than short-circuiting.
      expect(prisma.user.findUnique).toHaveBeenCalled();
    });

    it('is inert when unconfigured, which is the default', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.verify('000000', 'alice@sift.test')).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.user.findUnique).toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('leaves the real token path working while enabled', async () => {
      const svc = await withConfig(TEST_MODE);
      prisma.user.findUnique.mockResolvedValue({
        ...user,
        emailVerificationSentAt: new Date(),
      });

      await expect(svc.verify('a-real-43-char-token')).resolves.toEqual({
        email: user.email,
      });
    });

    // Otherwise the endpoint becomes a way to probe whether the shortcut is on.
    it('fails with the same message as every other verification failure', async () => {
      const svc = await withConfig(TEST_MODE);
      prisma.user.findUnique.mockResolvedValue(null);

      const wrongSuffix = await svc
        .verify('000000', 'alice@gmail.com')
        .catch((e: Error) => e.message);
      const unknownToken = await svc
        .verify('not-a-token')
        .catch((e: Error) => e.message);

      expect(wrongSuffix).toBe(unknownToken);
    });
  });

  describe('resend', () => {
    it('refuses when the address is already verified', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...user,
        emailVerifiedAt: new Date(),
        emailVerificationSentAt: null,
      });

      await expect(service.resend(user.id)).rejects.toThrow(ConflictException);
    });

    it('enforces a cooldown so the endpoint cannot flood an inbox', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...user,
        emailVerifiedAt: null,
        emailVerificationSentAt: new Date(Date.now() - RESEND_COOLDOWN_MS / 2),
      });

      await expect(service.resend(user.id)).rejects.toThrow(
        BadRequestException,
      );
      expect(sent).toHaveLength(0);
    });

    it('issues a replacement once the cooldown has passed', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...user,
        emailVerifiedAt: null,
        emailVerificationSentAt: new Date(
          Date.now() - RESEND_COOLDOWN_MS - 1000,
        ),
      });

      await service.resend(user.id);

      expect(sent).toHaveLength(1);
    });
  });
});
