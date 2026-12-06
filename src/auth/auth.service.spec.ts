import { beforeEach, describe, expect, it, jest } from 'bun:test';
import { UnauthorizedException } from '@nestjs/common';
import type { AuthService as BetterAuthService } from '@thallesp/nestjs-better-auth';
import type { PrismaService } from '../prisma/prisma.service';
import type { NotificationService } from '../notification/notification.service';
import { AuthService } from './auth.service';

describe('AuthService.login', () => {
  let service: AuthService;
  let signInEmail: ReturnType<typeof jest.fn>;
  let findUnique: ReturnType<typeof jest.fn>;
  let response: { setHeader: ReturnType<typeof jest.fn> };

  beforeEach(() => {
    signInEmail = jest.fn();
    findUnique = jest.fn();
    response = { setHeader: jest.fn() };

    service = new AuthService(
      { api: { signInEmail } } as unknown as BetterAuthService,
      { user: { findUnique } } as unknown as PrismaService,
      {} as NotificationService,
    );
  });

  it('returns unauthorized when Better Auth rejects the credentials', async () => {
    signInEmail.mockResolvedValue(
      new Response(JSON.stringify({ message: 'User not found' }), {
        status: 401,
        headers: {
          'set-cookie': 'better-auth.session_token=invalid; Path=/',
        },
      }),
    );

    await expect(
      service.login(
        { email: 'unknown@example.com', password: 'password123' },
        response,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(findUnique).not.toHaveBeenCalled();
    expect(response.setHeader).not.toHaveBeenCalled();
  });

  it('returns the authenticated user and forwards the session cookie', async () => {
    signInEmail.mockResolvedValue(
      new Response(
        JSON.stringify({ user: { id: 'user-1' }, session: { id: 'session-1' } }),
        {
          status: 200,
          headers: {
            'set-cookie': 'better-auth.session_token=token-1; Path=/',
          },
        },
      ),
    );
    findUnique.mockResolvedValue({ id: 'user-1', email: 'user@example.com' });

    const result = await service.login(
      { email: 'user@example.com', password: 'password123' },
      response,
    );

    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'user-1' } });
    expect(response.setHeader).toHaveBeenCalledWith(
      'Set-Cookie',
      'better-auth.session_token=token-1; Path=/',
    );
    expect(result.user).toEqual({ id: 'user-1', email: 'user@example.com' });
    expect(result.sessionToken).toBe('token-1');
  });
});
