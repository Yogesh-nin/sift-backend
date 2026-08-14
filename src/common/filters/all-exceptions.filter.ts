import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Prisma } from '../../generated/prisma/client';

/** Plain number rather than the HttpStatus enum, so comparing against a numeric statusCode is type-safe. */
const SERVER_ERROR_THRESHOLD = 500;

/** The single error shape every failed request returns (see CLAUDE.md API conventions). */
interface ErrorBody {
  statusCode: number;
  message: string | string[];
  error: string;
  /**
   * Machine-readable context, present only when the thrower explicitly supplied
   * it (`throw new ConflictException({ message, error, details })`).
   *
   * An allowlist of one key rather than spreading the exception payload: a filter
   * that forwards every unrecognised property is how a stack trace, a Prisma
   * `meta`, or an internal id reaches a client through an error nobody was
   * reading closely.
   */
  details?: Record<string, unknown>;
}

/** `canceling statement due to statement timeout` — the one P2010 we asked for. */
const STATEMENT_TIMEOUT_SQLSTATE = '57014';

/**
 * Digs the driver's original SQLSTATE out of a `P2010`.
 *
 * Prisma flattens every raw-query failure into one code, so the only way to tell
 * a timeout we configured from a genuine fault is the nested adapter error.
 * Read entirely defensively — this shape is Prisma's to change, and a filter that
 * throws while classifying an error turns a 503 into a crash.
 */
function postgresErrorCode(exception: { meta?: unknown }): string | null {
  const meta = exception.meta;
  if (typeof meta !== 'object' || meta === null) return null;

  const adapterError = (meta as { driverAdapterError?: unknown })
    .driverAdapterError;
  if (typeof adapterError !== 'object' || adapterError === null) return null;

  const cause = (adapterError as { cause?: unknown }).cause;
  if (typeof cause !== 'object' || cause === null) return null;

  const code = (cause as { originalCode?: unknown }).originalCode;
  return typeof code === 'string' ? code : null;
}

/** Narrows the opt-in `details` key without trusting its shape. */
function detailsOf(payload: Record<string, unknown>): {
  details?: Record<string, unknown>;
} {
  const { details } = payload;
  if (
    typeof details !== 'object' ||
    details === null ||
    Array.isArray(details)
  ) {
    return {};
  }
  return { details: details as Record<string, unknown> };
}

/**
 * One catch-all filter rather than a chain of narrower ones.
 *
 * Nest resolves multiple global filters by first match, and the precedence rules
 * between globally-registered filters are subtle enough to be a footgun. Handling
 * every case in one place makes the mapping explicit and order-independent.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const body = this.toErrorBody(exception);

    // 5xx means we didn't anticipate it — log the whole thing. 4xx is the client's
    // problem and expected in normal operation, so it stays out of the error log.
    if (body.statusCode >= SERVER_ERROR_THRESHOLD) {
      this.logger.error(
        `${request.method} ${request.url} -> ${body.statusCode}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    response.status(body.statusCode).json(body);
  }

  private toErrorBody(exception: unknown): ErrorBody {
    if (exception instanceof HttpException) {
      return this.fromHttpException(exception);
    }
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      return this.fromPrismaError(exception);
    }
    if (exception instanceof Prisma.PrismaClientValidationError) {
      // Malformed query built from client input — a bad request, not a server fault.
      return {
        statusCode: HttpStatus.BAD_REQUEST,
        message: 'Invalid request',
        error: 'Bad Request',
      };
    }
    return {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
      error: 'Internal Server Error',
    };
  }

  private fromHttpException(exception: HttpException): ErrorBody {
    const statusCode = exception.getStatus();
    const payload = exception.getResponse();

    if (typeof payload === 'string') {
      return { statusCode, message: payload, error: exception.name };
    }

    // ValidationPipe returns { statusCode, message: string[], error } — preserve the
    // per-field array, it's the most useful part of a 400.
    const record = payload as Record<string, unknown>;
    return {
      statusCode,
      message: (record.message ?? exception.message) as string | string[],
      error: (record.error ?? exception.name) as string,
      // Spread rather than `details: record.details`, so the key is absent from
      // the JSON entirely when unset instead of serializing as `"details": null`.
      ...detailsOf(record),
    };
  }

  private fromPrismaError(
    exception: Prisma.PrismaClientKnownRequestError,
  ): ErrorBody {
    switch (exception.code) {
      case 'P2002': // unique constraint violation
        return {
          statusCode: HttpStatus.CONFLICT,
          message: `${this.targetOf(exception)} already exists`,
          error: 'Conflict',
        };
      case 'P2025': // required record not found
        return {
          statusCode: HttpStatus.NOT_FOUND,
          message: 'Record not found',
          error: 'Not Found',
        };
      case 'P2003': // foreign key constraint violation
        return {
          statusCode: HttpStatus.BAD_REQUEST,
          message: 'Related record does not exist',
          error: 'Bad Request',
        };
      case 'P2014': // violates a required relation
        return {
          statusCode: HttpStatus.BAD_REQUEST,
          message: 'Operation would break a required relation',
          error: 'Bad Request',
        };
      // The three ways a request runs out of time. All 503 rather than 500,
      // because "we could not finish in time" is a transient condition the client
      // can sensibly retry, while a 500 tells it the request will never work. They
      // are still logged with a stack, because a timeout in normal operation means
      // something needs sizing.
      case 'P2024': // timed out acquiring a connection from the pool
        return {
          statusCode: HttpStatus.SERVICE_UNAVAILABLE,
          message: 'The server is busy — try again in a moment',
          error: 'Service Unavailable',
        };
      case 'P2028': // interactive transaction expired
        return {
          statusCode: HttpStatus.SERVICE_UNAVAILABLE,
          message: 'The request took too long to complete — try again',
          error: 'Service Unavailable',
        };
      case 'P2010':
        // Raw query failed, which is a fault in almost every case. The exception
        // is a statement timeout: Postgres cancelled the query on purpose,
        // because we asked it to. Distinguishing them is why the driver's
        // original SQLSTATE has to be dug out rather than matched on the message.
        return postgresErrorCode(exception) === STATEMENT_TIMEOUT_SQLSTATE
          ? {
              statusCode: HttpStatus.SERVICE_UNAVAILABLE,
              message: 'The request took too long to complete — try again',
              error: 'Service Unavailable',
            }
          : {
              statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
              message: 'Internal server error',
              error: 'Internal Server Error',
            };
      default:
        return {
          statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
          message: 'Internal server error',
          error: 'Internal Server Error',
        };
    }
  }

  /**
   * Names the offending field for P2002 without echoing the value back —
   * "Email already exists", never "alice@example.com already exists".
   */
  private targetOf(exception: Prisma.PrismaClientKnownRequestError): string {
    const target = exception.meta?.target;
    const field = Array.isArray(target)
      ? (target as string[])[0]
      : typeof target === 'string'
        ? target
        : undefined;
    if (!field) {
      return 'Record';
    }
    return field.charAt(0).toUpperCase() + field.slice(1);
  }
}
