import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { Strategy, VerifyCallback } from 'passport-google-oauth20';
import { AuthService } from '../auth.service';

@Injectable()
export class GoogleStrategy extends PassportStrategy(Strategy, 'google') {
  constructor(
    config: ConfigService,
    private readonly authService: AuthService,
  ) {
    super({
      // Falls back to placeholder values so the app can still boot in envs
      // without Google OAuth configured — the route will simply fail at
      // request time instead of crashing bootstrap.
      clientID: config.get<string>('GOOGLE_CLIENT_ID') || 'not-configured',
      clientSecret:
        config.get<string>('GOOGLE_CLIENT_SECRET') || 'not-configured',
      callbackURL:
        config.get<string>('GOOGLE_CALLBACK_URL') ||
        'http://localhost:3000/api/v1/auth/google/callback',
      scope: ['email', 'profile'],
    });
  }

  async validate(
    _accessToken: string,
    _refreshToken: string,
    profile: {
      id: string;
      emails?: { value: string; verified?: boolean | string }[];
      displayName?: string;
      _json?: { email_verified?: boolean };
    },
    done: VerifyCallback,
  ) {
    const email = profile.emails?.[0]?.value;
    if (!email) {
      return done(new Error('Google account has no email'), false);
    }

    // Google publishes whether it actually owns this address, and the rest of the
    // system now treats "signed in with Google" as proof of the address — that
    // account gets `emailVerifiedAt` set, and may take over an unverified local
    // account holding the same email. All of that rests on this flag, so an
    // unverified profile is refused rather than quietly trusted.
    //
    // passport-google-oauth20 exposes it in two places depending on version;
    // read both and require an explicit true. The raw claim can arrive as the
    // string "true" from the userinfo endpoint.
    const rawVerified =
      profile._json?.email_verified ?? profile.emails?.[0]?.verified;
    if (rawVerified !== true && rawVerified !== 'true') {
      return done(
        new Error('Google has not verified this account’s email address'),
        false,
      );
    }
    const user = await this.authService.validateOAuthUser({
      googleId: profile.id,
      email,
      name: profile.displayName,
    });
    done(null, user);
  }
}
