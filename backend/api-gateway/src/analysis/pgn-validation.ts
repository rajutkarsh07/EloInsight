import { BadRequestException } from '@nestjs/common';

/**
 * Upper bound on PGN size accepted for analysis. A 300-move game with full
 * Chess.com clock annotations is ~40KB; 200KB leaves generous headroom while
 * preventing arbitrarily large payloads from reaching the engine service.
 */
export const MAX_PGN_LENGTH = 200_000;

/** Matches at least one SAN move token (e.g. e4, Nf3, exd5, O-O, e8=Q+). */
const SAN_MOVE_REGEX =
    /(?:^|[\s.])(?:O-O(?:-O)?|[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?)[+#]?(?=[\s!?)]|$)/;

/** Control characters other than tab / LF / CR are never valid in PGN. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * Cheap structural validation performed at the gateway before a PGN is sent to
 * the analysis service. Full move-legality validation remains the job of the
 * Go analysis service (which replays every move), so this only rejects input
 * that can never be a valid game: empty, oversized, binary, or move-less text.
 *
 * Returns the trimmed PGN on success; throws BadRequestException otherwise.
 */
export function validatePgnForAnalysis(pgn: unknown): string {
    if (typeof pgn !== 'string') {
        throw new BadRequestException('Game has no PGN to analyze');
    }

    const trimmed = pgn.trim();
    if (trimmed.length === 0) {
        throw new BadRequestException('Game has no PGN to analyze');
    }

    if (trimmed.length > MAX_PGN_LENGTH) {
        throw new BadRequestException(
            `PGN is too large to analyze (max ${MAX_PGN_LENGTH} characters)`,
        );
    }

    if (CONTROL_CHAR_REGEX.test(trimmed)) {
        throw new BadRequestException('PGN contains invalid control characters');
    }

    // Strip header tags and comments before looking for move tokens so that a
    // header such as [Site "e4"] cannot satisfy the check on its own.
    const movetext = trimmed
        .replace(/^\s*\[[^\]\n]*\]\s*$/gm, ' ')
        .replace(/\{[^}]*\}/g, ' ');

    if (!SAN_MOVE_REGEX.test(movetext)) {
        throw new BadRequestException('PGN does not contain any moves');
    }

    return trimmed;
}
