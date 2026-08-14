import { ArgumentsHost, HttpStatus, Logger } from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { Prisma } from '../../generated/prisma/client';

/**
 * The filter's classification of database failures.
 *
 * Focused on the timeout mappings, which are the ones with a judgement in them:
 * every other Prisma code here is a straight lookup, and the whole envelope is
 * already asserted end to end in `hardening.e2e-spec.ts`.
 *
 * The error shapes below are not invented. They were captured from the real
 * driver — a `statement_timeout` inside a transaction, and a Prisma interactive
 * transaction expiring — because the nesting under `meta.driverAdapterError` is
 * exactly the kind of thing that is wrong when written from memory.
 */
describe('AllExceptionsFilter', () => {
  let filter: AllExceptionsFilter;
  let captured: { status: number; body: Record<string, unknown> };

  const host = {
    switchToHttp: () => ({
      getResponse: () => ({
        status: (status: number) => ({
          json: (body: Record<string, unknown>) => {
            captured = { status, body };
          },
        }),
      }),
      getRequest: () => ({ method: 'GET', url: '/api/v1/orgs/o/search' }),
    }),
  } as unknown as ArgumentsHost;

  beforeEach(() => {
    filter = new AllExceptionsFilter();
    captured = { status: 0, body: {} };
    // 5xx logs a stack by design; keep it out of the test output.
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  const prismaError = (code: string, meta?: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError('boom', {
      code,
      clientVersion: 'test',
      ...(meta ? { meta } : {}),
    });

  /** A `statement_timeout` as the pg driver adapter actually reports it. */
  const statementTimeout = () =>
    prismaError('P2010', {
      driverAdapterError: {
        name: 'DriverAdapterError',
        cause: {
          originalCode: '57014',
          originalMessage: 'canceling statement due to statement timeout',
          kind: 'postgres',
          code: '57014',
        },
      },
    });

  describe('running out of time', () => {
    it('maps a pool acquisition timeout to 503', () => {
      filter.catch(prismaError('P2024'), host);

      expect(captured.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(captured.body.error).toBe('Service Unavailable');
    });

    it('maps an expired interactive transaction to 503', () => {
      filter.catch(
        prismaError('P2028', { operation: 'commit', timeout: 150 }),
        host,
      );

      expect(captured.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    });

    it('maps a cancelled statement to 503', () => {
      filter.catch(statementTimeout(), host);

      expect(captured.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(captured.body.message).toMatch(/too long/i);
    });

    it('says nothing about transactions, timeouts or SQL to the client', () => {
      filter.catch(statementTimeout(), host);

      // The client is told to retry. It is not told how the server is built.
      const serialized = JSON.stringify(captured.body);
      expect(serialized).not.toMatch(/statement|transaction|prisma|57014/i);
    });
  });

  describe('raw query failures that are not timeouts', () => {
    it('stays a 500 when there is no adapter error to inspect', () => {
      filter.catch(prismaError('P2010'), host);

      expect(captured.status).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    });

    it('stays a 500 for a different SQLSTATE', () => {
      filter.catch(
        prismaError('P2010', {
          driverAdapterError: { cause: { originalCode: '42703' } },
        }),
        host,
      );

      expect(captured.status).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    });

    it('survives a malformed meta rather than throwing while classifying', () => {
      // A filter that throws mid-classification turns a handled error into a
      // crash, so every level of this shape is read defensively.
      const shapes: unknown[] = [
        { driverAdapterError: null },
        { driverAdapterError: 'nope' },
        { driverAdapterError: { cause: null } },
        { driverAdapterError: { cause: { originalCode: 57014 } } },
        { driverAdapterError: {} },
      ];

      for (const meta of shapes) {
        expect(() =>
          filter.catch(
            prismaError('P2010', meta as Record<string, unknown>),
            host,
          ),
        ).not.toThrow();
        expect(captured.status).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
      }
    });
  });

  describe('the codes that already had meanings', () => {
    it('still maps P2002 to 409 and P2025 to 404', () => {
      filter.catch(prismaError('P2002', { target: ['email'] }), host);
      expect(captured.status).toBe(HttpStatus.CONFLICT);

      filter.catch(prismaError('P2025'), host);
      expect(captured.status).toBe(HttpStatus.NOT_FOUND);
    });

    it('still maps an unknown code to 500', () => {
      filter.catch(prismaError('P9999'), host);
      expect(captured.status).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    });
  });
});
