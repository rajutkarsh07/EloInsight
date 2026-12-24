import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

/** Chess.com usernames: 3-25 letters, digits, '_' or '-'. */
export const CHESS_COM_USERNAME = /^[A-Za-z0-9_-]{3,25}$/;

/**
 * Checks Chess.com's public API for a player. Kept separate from AuthService
 * so the network call is easy to stub in tests.
 */
@Injectable()
export class ChessComPlayerClient {
    private readonly logger = new Logger(ChessComPlayerClient.name);

    /**
     * true if the player exists, false if Chess.com says it does not (404).
     * Any other outcome (timeout, 5xx, rate limit) throws 503: we could not
     * verify, which must not be treated as "not found".
     */
    async playerExists(username: string): Promise<boolean> {
        const url = `https://api.chess.com/pub/player/${encodeURIComponent(username.toLowerCase())}`;
        let status: number;
        try {
            const response = await fetch(url, {
                headers: { 'User-Agent': 'EloInsight/1.0', Accept: 'application/json' },
                signal: AbortSignal.timeout(10_000),
            });
            status = response.status;
        } catch (error) {
            this.logger.warn(`Chess.com lookup failed for ${username}: ${error}`);
            throw new ServiceUnavailableException('Could not reach Chess.com to verify the username. Please try again.');
        }
        if (status === 200) return true;
        if (status === 404 || status === 410) return false;
        this.logger.warn(`Chess.com lookup for ${username} returned HTTP ${status}`);
        throw new ServiceUnavailableException('Could not verify the username with Chess.com. Please try again.');
    }
}
