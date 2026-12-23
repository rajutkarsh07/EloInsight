import {
    CanActivate,
    ExecutionContext,
    Injectable,
    Logger,
    ServiceUnavailableException,
    UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';

export const INTERNAL_API_KEY_HEADER = 'x-internal-api-key';

/**
 * Service-to-service authentication for the game-sync API.
 *
 * game-sync is an internal service: only the API gateway (and operators) may
 * trigger syncs or read sync status. Callers must present the shared secret
 * configured in INTERNAL_API_KEY in the `x-internal-api-key` header.
 *
 * Fails closed: if INTERNAL_API_KEY is not configured, every request to a
 * guarded route is rejected (503) instead of silently allowing access.
 */
@Injectable()
export class InternalApiKeyGuard implements CanActivate {
    private readonly logger = new Logger(InternalApiKeyGuard.name);

    constructor(private readonly configService: ConfigService) { }

    canActivate(context: ExecutionContext): boolean {
        const expected = this.configService.get<string>('INTERNAL_API_KEY');
        if (!expected) {
            this.logger.error('INTERNAL_API_KEY is not configured; rejecting internal API request');
            throw new ServiceUnavailableException('Internal API is not configured');
        }

        const request = context.switchToHttp().getRequest();
        const provided = request.headers?.[INTERNAL_API_KEY_HEADER];

        if (typeof provided !== 'string' || !safeEqual(provided, expected)) {
            throw new UnauthorizedException('Invalid internal API key');
        }
        return true;
    }
}

function safeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) {
        return false;
    }
    return timingSafeEqual(bufA, bufB);
}
