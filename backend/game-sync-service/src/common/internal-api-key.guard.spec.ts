import 'reflect-metadata';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { InternalApiKeyGuard, INTERNAL_API_KEY_HEADER } from './internal-api-key.guard';
import { SyncController } from '../sync/sync.controller';
import { HealthController } from '../health.controller';

const KEY = 'test-internal-key-123';

function contextWithHeaders(headers: Record<string, unknown>): any {
    return { switchToHttp: () => ({ getRequest: () => ({ headers }) }) };
}

function guardWith(key: string | undefined) {
    return new InternalApiKeyGuard({ get: jest.fn(() => key) } as any);
}

describe('InternalApiKeyGuard', () => {
    it('allows a request with the correct key', () => {
        expect(guardWith(KEY).canActivate(contextWithHeaders({ [INTERNAL_API_KEY_HEADER]: KEY }))).toBe(true);
    });

    it.each([
        ['missing header', {}],
        ['wrong key', { [INTERNAL_API_KEY_HEADER]: 'nope' }],
        ['same-prefix key of different length', { [INTERNAL_API_KEY_HEADER]: `${KEY}x` }],
        ['empty key', { [INTERNAL_API_KEY_HEADER]: '' }],
        ['array header', { [INTERNAL_API_KEY_HEADER]: [KEY] }],
    ])('rejects a request with %s', (_label, headers) => {
        expect(() => guardWith(KEY).canActivate(contextWithHeaders(headers))).toThrow(UnauthorizedException);
    });

    it('fails closed when INTERNAL_API_KEY is not configured', () => {
        expect(() =>
            guardWith(undefined).canActivate(contextWithHeaders({ [INTERNAL_API_KEY_HEADER]: KEY })),
        ).toThrow(ServiceUnavailableException);
        expect(() => guardWith('').canActivate(contextWithHeaders({ [INTERNAL_API_KEY_HEADER]: '' }))).toThrow(
            ServiceUnavailableException,
        );
    });
});

describe('route protection wiring', () => {
    it('applies the guard to every /sync route', () => {
        expect(Reflect.getMetadata(GUARDS_METADATA, SyncController)).toContain(InternalApiKeyGuard);
    });

    it('leaves the health controller public', () => {
        expect(Reflect.getMetadata(GUARDS_METADATA, HealthController)).toBeUndefined();
    });
});
