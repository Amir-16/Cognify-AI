import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { type Request, type Response } from 'express';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { type AuthContext } from '../../common/http/auth-context';
import { AppError } from '../../common/http/app-error';
import { requestMeta } from '../../common/http/request-meta';
import { RateLimit } from '../../common/rate-limit/rate-limit.decorator';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { AuthCookies, REFRESH_COOKIE, readCookie } from './auth.cookies';
import { AuthService, type IssuedSession, type SessionView } from './auth.service';
import { CurrentAuth } from './decorators/current-auth.decorator';
import { Public } from './decorators/public.decorator';
import {
  type LoginBody,
  loginSchema,
  type SignupBody,
  signupSchema,
  type SwitchOrganizationBody,
  switchOrganizationSchema,
} from './dto/auth.dto';
import { generateOpaqueToken } from './opaque-token';

@Controller('auth')
export class AuthController {
  private readonly cookies: AuthCookies;

  constructor(
    private readonly auth: AuthService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.cookies = new AuthCookies(config);
  }

  /** Issues the CSRF cookie. The web app calls this before its first POST. */
  @Public()
  @Get('csrf')
  csrf(@Res({ passthrough: true }) res: Response): { csrfToken: string } {
    const csrfToken = generateOpaqueToken();
    this.cookies.setCsrf(res, csrfToken);
    return { csrfToken };
  }

  @Public()
  @Post('signup')
  @HttpCode(HttpStatus.CREATED)
  @RateLimit({ name: 'signup', limit: 10, windowSeconds: 3600 })
  async signup(
    @Body(new ZodValidationPipe(signupSchema)) body: SignupBody,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionView> {
    return this.respond(res, await this.auth.signup(body, requestMeta(req)));
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ name: 'login', limit: 20, windowSeconds: 60 })
  async login(
    @Body(new ZodValidationPipe(loginSchema)) body: LoginBody,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionView> {
    return this.respond(res, await this.auth.login(body, requestMeta(req)));
  }

  /** Public: the access token is usually expired when this is called. */
  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ name: 'refresh', limit: 60, windowSeconds: 60 })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionView> {
    const token = readCookie(req.cookies, REFRESH_COOKIE);
    if (token === undefined) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        'INVALID_REFRESH_TOKEN',
        'Session expired. Sign in again.',
      );
    }
    try {
      return this.respond(res, await this.auth.refresh(token, requestMeta(req)));
    } catch (err) {
      // A dead refresh token is useless: clear it so the client stops retrying.
      if (err instanceof AppError && err.getStatus() === 401) this.cookies.clearSession(res);
      throw err;
    }
  }

  @Post('switch-organization')
  @HttpCode(HttpStatus.OK)
  async switchOrganization(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(switchOrganizationSchema)) body: SwitchOrganizationBody,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionView> {
    const token = readCookie(req.cookies, REFRESH_COOKIE);
    if (token === undefined) {
      throw new AppError(
        HttpStatus.UNAUTHORIZED,
        'INVALID_REFRESH_TOKEN',
        'Session expired. Sign in again.',
      );
    }
    return this.respond(
      res,
      await this.auth.switchOrganization(auth, body.organizationId, token, requestMeta(req)),
    );
  }

  /** Public, so a user with an expired access token can still end the session. */
  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(readCookie(req.cookies, REFRESH_COOKIE), requestMeta(req));
    this.cookies.clearSession(res);
  }

  @Get('me')
  me(@CurrentAuth() auth: AuthContext): Promise<SessionView> {
    return this.auth.me(auth);
  }

  private respond(res: Response, session: IssuedSession): SessionView {
    this.cookies.setSession(res, session.accessToken, session.refreshToken);
    // New session, new CSRF token (prevents session-fixation-style reuse).
    this.cookies.setCsrf(res, generateOpaqueToken());
    return session.view;
  }
}
