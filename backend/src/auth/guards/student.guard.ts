import { Injectable, ExecutionContext } from '@nestjs/common';
import { JwtAuthGuard } from './jwt-auth.guard';
import type { UserRole } from '../../users/user.entity';
import { JwtPayload } from 'src/utils/types';
import { Request } from 'express';

@Injectable()
export class StudentGuard extends JwtAuthGuard {
  protected readonly allowed: UserRole[] = ['student'];

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isAuthenticated = await super.canActivate(context);
    if (!isAuthenticated) return false;

    const request = context.switchToHttp().getRequest<Request>();
    const user: JwtPayload = request.user;

    if (!user?.sub) return false;
    if (this.allowed.some(role => user.role === role || user.roles?.includes(role))) return true;
    for (const role of this.allowed) {
      if (await this.authService.hasCurrentRole(user.sub, role)) return true;
    }
    return false;
  }
}

// Only the participant side of consultations is shared with tutors.
@Injectable()
export class BookingGuard extends StudentGuard {
  protected readonly allowed: UserRole[] = ['student', 'tutor'];
}
