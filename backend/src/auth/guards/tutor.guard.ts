import { Injectable, ExecutionContext } from '@nestjs/common';
import { JwtAuthGuard } from './jwt-auth.guard';
import { Request } from 'express';
import { JwtPayload } from 'src/utils/types';

@Injectable()
export class TutorGuard extends JwtAuthGuard {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isAuthenticated = await super.canActivate(context);
    if (!isAuthenticated) return false;

    const request = context.switchToHttp().getRequest<Request>();
    const user: JwtPayload = request.user;

    return (
      !!user &&
      (user.role === 'tutor' || (Array.isArray(user.roles) && user.roles.includes('tutor')) ||
        this.authService.hasCurrentRole(user.sub, 'tutor'))
    );
  }
}
