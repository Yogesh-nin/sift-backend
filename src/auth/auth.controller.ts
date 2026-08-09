import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { AuthService } from './auth.service';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { AuthResponseDto, CurrentUserDto } from './dto/auth-response.dto';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../common/types/request-context';
import { SafeUser } from './types/safe-user';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  // Unauthenticated account creation — capped well below the global ceiling.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @Post('signup')
  @ApiOperation({
    summary: 'Create an account and its first organization',
    description:
      'Creates the user, creates an organization, and makes the user its OWNER — all in one transaction. Rate limited to 10 requests per minute.',
  })
  @ApiResponse({ status: 201, type: AuthResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, or the body contained unknown properties.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 409,
    description: 'Email already registered.',
    type: ErrorResponseDto,
  })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded.' })
  signup(@Body() dto: SignupDto) {
    return this.authService.signup(dto);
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
    return this.authService.login(req.user as unknown as SafeUser);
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
  @ApiOperation({ summary: 'Google OAuth callback' })
  @ApiResponse({ status: 200, type: AuthResponseDto })
  googleCallback(@Req() req: Request) {
    return this.authService.login(req.user as unknown as SafeUser);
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
}
