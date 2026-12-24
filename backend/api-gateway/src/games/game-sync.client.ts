import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';

export const INTERNAL_API_KEY_HEADER = 'x-internal-api-key';

export interface SyncTriggerResult {
    /** 'queued' when game-sync accepted the job, 'disabled' when it is not configured. */
    status: 'queued' | 'disabled';
    message: string;
    timestamp: string;
}

/**
 * Thin client for the internal game-sync service. All calls authenticate with
 * the shared INTERNAL_API_KEY; the user ID is taken from the verified JWT by
 * the caller, never from request input.
 */
@Injectable()
export class GameSyncClient {
    private readonly logger = new Logger(GameSyncClient.name);

    constructor(
        private readonly http: HttpService,
        private readonly config: ConfigService,
    ) { }

    private get baseUrl(): string | null {
        const host = this.config.get<string>('GAME_SYNC_SERVICE_HOST');
        const port = this.config.get<string>('GAME_SYNC_SERVICE_PORT');
        return host && port ? `http://${host}:${port}` : null;
    }

    isConfigured(): boolean {
        return !!this.baseUrl && !!this.config.get<string>('INTERNAL_API_KEY');
    }

    async triggerUserSync(userId: string): Promise<SyncTriggerResult> {
        const baseUrl = this.baseUrl;
        const apiKey = this.config.get<string>('INTERNAL_API_KEY');

        if (!baseUrl || !apiKey) {
            this.logger.warn('Game sync requested but GAME_SYNC_SERVICE_HOST/PORT or INTERNAL_API_KEY is not configured');
            return {
                status: 'disabled',
                message: 'Background game sync is not configured on this server',
                timestamp: new Date().toISOString(),
            };
        }

        try {
            const response = await firstValueFrom(
                this.http.post(
                    `${baseUrl}/sync/user/${encodeURIComponent(userId)}`,
                    {},
                    { headers: { [INTERNAL_API_KEY_HEADER]: apiKey }, timeout: 10_000 },
                ),
            );
            return {
                status: 'queued',
                message: 'Game sync started',
                timestamp: response.data?.timestamp ?? new Date().toISOString(),
            };
        } catch (error: any) {
            this.logger.error(`Failed to trigger game sync for user ${userId}: ${error?.message}`);
            throw new ServiceUnavailableException('Game sync service is unavailable');
        }
    }
}
