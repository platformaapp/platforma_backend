import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JsonWebTokenError, JwtService, TokenExpiredError } from '@nestjs/jwt';
import { Request, Response } from 'express';
import { AuthService } from '../auth.service';
import { JwtPayload } from 'src/utils/types';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private jwtService: JwtService,
    protected authService: AuthService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();
    const token = this.extractTokenFromHeader(request);

    if (!token) {
      throw new UnauthorizedException('Token not found');
    }

    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(token);
      request.user = payload;
      return true;
    } catch (error) {
      if (error instanceof TokenExpiredError) {
        return await this.handleExpiredToken(request, response);
      }
      if (error instanceof JsonWebTokenError) {
        throw new UnauthorizedException('Invalid token');
      }

      throw new UnauthorizedException('Authentication failed');
    }
  }

  private async handleExpiredToken(request: Request, response: Response): Promise<boolean> {
    try {
      const cookies = (request.cookies ?? {}) as Record<string, string | undefined>;
      const body = (request.body ?? {}) as Record<string, string | undefined>;
      const refreshToken =
        cookies.refreshToken ??
        body.refresh_token ??
        (request.headers['x-refresh-token'] as string | undefined);

      if (!refreshToken) {
        throw new UnauthorizedException('Refresh token not found');
      }

      const result = await this.authService.refresh(refreshToken);

      const isProduction = process.env.NODE_ENV === 'production';
      response.cookie('refreshToken', result.refresh_token, {
        httpOnly: true,
        secure: isProduction,
        sameSite: isProduction ? 'strict' : 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000,
        path: '/',
      });

      request.headers.authorization = `Bearer ${result.access_token}`;
      response.setHeader('New-Access-Token', result.access_token);

      const payload = await this.jwtService.verifyAsync<JwtPayload>(result.access_token);
      request.user = payload;

      return true;
    } catch (refreshError) {
      console.error(
        'Token refresh failed:',
        refreshError instanceof Error ? refreshError.message : 'Unknown error'
      );
      throw new UnauthorizedException('Token expired and refresh failed');
    }
  }

  private extractTokenFromHeader(request: Request): string | undefined {
    const authHeader = request.headers.authorization;
    if (!authHeader) return undefined;

    const [type, token] = authHeader.split(' ');
    return type === 'Bearer' ? token : undefined;
  }
}
