import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AuthService } from './auth.service';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import {
  AuthResponseDto,
  CurrentUserDto,
  LogoutAllResponseDto,
  SessionDto,
  VerifyEmailResponseDto,
} from './dto/auth-response.dto';
import type { DeviceContext } from './refresh-token.service';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../common/types/request-context';
import { SafeUser } from './types/safe-user';

/**
 * Best-effort device fingerprint for the session listing.
 *
 * Both values are client-controlled and neither is trusted for anything: the
 * User-Agent is whatever the client claims, and `req.ip` is the socket address unless
 * `TRUST_PROXY` is configured (see main.ts) — behind a load balancer without it, every
 * session would show the balancer's address. They exist so a human can recognise their
 * own devices, not as evidence.
 */
function deviceOf(req: Request): DeviceContext {
  return { userAgent: req.get('user-agent'), ipAddress: req.ip };
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly config: ConfigService,
  ) {}

  // Unauthenticated account creation — capped well below the global ceiling.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @Post('signup')
  @ApiOperation({
    summary:
      'Create an account — either founding an organization or joining one',
    description:
      'Collects identity only; no organization name is accepted. Which organization the account lands in depends on `invitationToken`.\n\n' +
      '**Without a token** — creates the user, creates an organization named after them, and makes them its OWNER. Rename it with `PATCH /orgs/{orgId}`.\n\n' +
      '**With `invitationToken`** — creates the user and joins the inviting organization at the invited role, creating no organization of their own. The token must have been issued to the same email.\n\n' +
      'Both run in a single transaction. Rate limited to 10 requests per minute.',
  })
  @ApiResponse({ status: 201, type: AuthResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed, unknown properties present, or the invitation has expired.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description: 'Invitation was issued to a different email address.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No invitation matches that token.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 409,
    description:
      'Email already registered, or the invitation was already used.',
    type: ErrorResponseDto,
  })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded.' })
  signup(@Body() dto: SignupDto, @Req() req: Request) {
    return this.authService.signup(dto, deviceOf(req));
  }

  // The brute-force target. bcrypt makes each attempt ~55ms, which slows an
  // attacker down but does not stop one; this is what actually stops them.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Public()
  @UseGuards(AuthGuard('local'))
  @HttpCode(HttpStatus.OK)
  @Post('login')
  @ApiOperation({
    summary: 'Exchange email and password for an access token',
    description:
      'Rate limited to 5 attempts per minute. Responses are deliberately identical — in both message and timing — whether or not the email is registered.',
  })
  @ApiBody({ type: LoginDto })
  @ApiResponse({ status: 200, type: AuthResponseDto })
  @ApiResponse({
    status: 401,
    description: 'Invalid email or password.',
    type: ErrorResponseDto,
  })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded.' })
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- LoginDto param exists purely so ValidationPipe validates the body; passport-local reads req.body directly
  login(@Req() req: Request, @Body() dto: LoginDto) {
    return this.authService.login(
      req.user as unknown as SafeUser,
      deviceOf(req),
    );
  }

  @Public()
  @UseGuards(AuthGuard('google'))
  @Get('google')
  @ApiOperation({
    summary: 'Begin the Google OAuth flow',
    description:
      'Redirects to Google. Optional integration — without credentials configured the redirect fails at Google, not at startup.',
  })
  @ApiResponse({ status: 302, description: 'Redirect to Google.' })
  googleAuth() {
    // Passport redirects to Google; handler body never runs.
  }

  @Public()
  @UseGuards(AuthGuard('google'))
  @Get('google/callback')
  @ApiOperation({
    summary: 'Google OAuth callback',
    description:
      'Google redirects the *browser* here, so the response has to be a redirect the browser can follow — not JSON, which would leave the user staring at a raw token on the API origin.\n\n' +
      'Redirects to `FRONTEND_URL/auth/callback#accessToken=<jwt>&refreshToken=<token>&expiresIn=<seconds>`. The tokens ride in the URL **fragment** rather than the query string because fragments are never sent to a server: they stay out of access logs, proxy logs, and the `Referer` header. The frontend page reads them with JS and immediately strips them from history.',
  })
  @ApiResponse({ status: 302, description: 'Redirect to the frontend.' })
  async googleCallback(@Req() req: Request, @Res() res: Response) {
    const { accessToken, refreshToken, expiresIn } =
      await this.authService.login(
        req.user as unknown as SafeUser,
        deviceOf(req),
      );
    const frontendUrl =
      this.config.get<string>('FRONTEND_URL') || 'http://localhost:3001';

    const fragment = new URLSearchParams({
      accessToken,
      refreshToken,
      expiresIn: String(expiresIn),
    });
    res.redirect(`${frontendUrl}/auth/callback#${fragment.toString()}`);
  }

  /**
   * Deliberately @Public: the whole point is to be callable once the access token has
   * expired, and requiring a live one would make the endpoint useless exactly when it
   * is needed. The refresh token in the body is the credential.
   */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('refresh')
  @ApiOperation({
    summary: 'Exchange a refresh token for a new access + refresh pair',
    description:
      'Call this when the access token is about to expire (`expiresIn` seconds after issue) or after a `401`.\n\n' +
      '**Rotation.** The presented token is consumed and a new one returned — store it, because the old one is dead. ' +
      'Presenting a spent token is treated as evidence it leaked: that session is revoked entirely and the client must log in again. ' +
      'Other devices are unaffected, since each login starts its own token family.\n\n' +
      'Rate limited to 20 requests per minute.',
  })
  @ApiBody({ type: RefreshTokenDto })
  @ApiResponse({ status: 200, type: AuthResponseDto })
  @ApiResponse({
    status: 401,
    description:
      'Unknown, expired, already-used, or revoked refresh token. All four answer identically — the client should log in again.',
    type: ErrorResponseDto,
  })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded.' })
  refresh(@Body() dto: RefreshTokenDto, @Req() req: Request) {
    return this.authService.refresh(dto.refreshToken, deviceOf(req));
  }

  @Public()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('logout')
  @ApiOperation({
    summary: 'End the session a refresh token belongs to',
    description:
      'Revokes the presented token and everything rotated from it.\n\n' +
      'Always `204`, whether or not the token existed — a public endpoint that answered differently would be a token oracle.\n\n' +
      'The access token issued alongside it is stateless and stays valid until it expires (at most `expiresIn` seconds), which is why that lifetime is short.',
  })
  @ApiBody({ type: RefreshTokenDto })
  @ApiResponse({ status: 204, description: 'Session ended, or never existed.' })
  async logout(@Body() dto: RefreshTokenDto) {
    await this.authService.logout(dto.refreshToken);
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('bearer')
  @ApiOperation({
    summary: 'End every session for the authenticated user',
    description:
      'The "sign out everywhere" button, and the remedy after a suspected compromise. Requires a valid access token, so it cannot be used to log someone else out.\n\n' +
      'Unlike ending a single session, this takes effect **immediately**: it stamps a revocation instant on the account, and access tokens issued before it are rejected on their next request — including the one that made this call.',
  })
  @ApiResponse({ status: 200, type: LogoutAllResponseDto })
  @ApiResponse({
    status: 401,
    description: 'Missing, expired, or invalid token.',
    type: ErrorResponseDto,
  })
  logoutAll(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.logoutAll(user.id);
  }

  @Get('sessions')
  @ApiBearerAuth('bearer')
  @ApiOperation({
    summary: 'List the live sessions on the account',
    description:
      'One entry per device that is currently logged in, newest activity first, with `current: true` on the session making the request.\n\n' +
      'Device details are captured from the `User-Agent` and client IP at each refresh. Both are client-supplied — useful for recognising a device, not proof of one.',
  })
  @ApiResponse({ status: 200, type: [SessionDto] })
  @ApiResponse({
    status: 401,
    description: 'Missing, expired, or invalid token.',
    type: ErrorResponseDto,
  })
  sessions(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.listSessions(user);
  }

  @Delete('sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth('bearer')
  @ApiOperation({
    summary: 'End one session — "log out that device"',
    description:
      "Revokes the named session. Only the caller's own sessions are visible: an id belonging to another account is indistinguishable from one that does not exist.\n\n" +
      'That device stops being able to refresh straight away, but an access token it already holds keeps working until it expires (at most `expiresIn` seconds). Use `POST /auth/logout-all` when the tail matters.',
  })
  @ApiParam({
    name: 'sessionId',
    description: 'The `id` from GET /auth/sessions.',
  })
  @ApiResponse({ status: 204, description: 'Session ended.' })
  @ApiResponse({
    status: 401,
    description: 'Missing, expired, or invalid token.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No such active session on this account.',
    type: ErrorResponseDto,
  })
  async revokeSession(
    @CurrentUser() user: AuthenticatedUser,
    @Param('sessionId') sessionId: string,
  ) {
    await this.authService.revokeSession(user.id, sessionId);
  }

  @Get('me')
  @ApiBearerAuth('bearer')
  @ApiOperation({
    summary: 'Return the authenticated user and their org memberships',
    description:
      'The token carries no org context, so this is how a client discovers which organizations it can act in.',
  })
  @ApiResponse({ status: 200, type: CurrentUserDto })
  @ApiResponse({
    status: 401,
    description: 'Missing, expired, or invalid token.',
    type: ErrorResponseDto,
  })
  me(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.me(user.id);
  }

  /**
   * Public because the link is clicked from an email, in a browser that may have
   * no session — requiring a live access token would break the common case of
   * confirming from a phone. The token in the body is the credential, and it is
   * single-use.
   */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('verify-email')
  @ApiOperation({
    summary: 'Confirm an email address using the token from the link',
    description:
      'Marks the address as proven, which is what unlocks `GET /orgs/invitations/mine` and accepting an invitation by id.\n\n' +
      'Single-use and valid for 24 hours. Unknown, expired, and already-used tokens all answer identically — the remedy is the same in each case: request a new link.\n\n' +
      'Rate limited to 10 requests per minute.',
  })
  @ApiBody({ type: VerifyEmailDto })
  @ApiResponse({ status: 200, type: VerifyEmailResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Unknown, expired, or already-used token.',
    type: ErrorResponseDto,
  })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded.' })
  async verifyEmail(@Body() dto: VerifyEmailDto) {
    const { email } = await this.authService.verifyEmail(dto.token, dto.email);
    return { email, emailVerified: true };
  }

  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @HttpCode(HttpStatus.ACCEPTED)
  @Post('verify-email/resend')
  @ApiBearerAuth('bearer')
  @ApiOperation({
    summary: 'Send a fresh confirmation link to the authenticated user',
    description:
      'Replaces any outstanding link rather than adding a second one. Authenticated, so it can only ever mail the caller’s own address — and rate limited to 3 per minute on top of a 60-second server-side cooldown, so it cannot be turned into a way to flood an inbox.',
  })
  @ApiResponse({ status: 202, description: 'A new link has been sent.' })
  @ApiResponse({
    status: 400,
    description: 'A link was sent too recently — wait before asking again.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 409,
    description: 'This address is already confirmed.',
    type: ErrorResponseDto,
  })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded.' })
  async resendVerification(@CurrentUser() user: AuthenticatedUser) {
    await this.authService.resendVerificationEmail(user.id);
  }
}
