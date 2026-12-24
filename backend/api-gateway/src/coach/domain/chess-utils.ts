/**
 * Small chess helpers for the coach domain, built on chess.js.
 *
 * Everything that reaches a model is produced here from engine data (UCI
 * moves) and validated by chess.js: stored text such as SAN strings is never
 * copied into model input, only recomputed.
 */

import { Chess, Move, validateFen } from 'chess.js';

export type Side = 'white' | 'black';
export type PieceName = 'pawn' | 'knight' | 'bishop' | 'rook' | 'queen' | 'king';

const PIECE_NAMES: Record<string, PieceName> = {
    p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king',
};

/** Conventional piece values (king excluded). */
export const PIECE_VALUES: Record<PieceName, number> = {
    pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 0,
};

export const UCI_PATTERN = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
/** Upper bound on a FEN string; real FENs are under 100 characters. */
export const MAX_FEN_LENGTH = 100;

export class ChessInputError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ChessInputError';
    }
}

export const pieceName = (symbol: string): PieceName => PIECE_NAMES[symbol.toLowerCase()];
export const sideOf = (color: 'w' | 'b'): Side => (color === 'w' ? 'white' : 'black');
export const otherSide = (side: Side): Side => (side === 'white' ? 'black' : 'white');

/** Returns a canonical FEN, or throws ChessInputError. */
export function assertFen(fen: unknown): string {
    if (typeof fen !== 'string' || fen.length === 0 || fen.length > MAX_FEN_LENGTH) {
        throw new ChessInputError('FEN missing or too long');
    }
    const trimmed = fen.trim();
    const result = validateFen(trimmed);
    if (!result.ok) throw new ChessInputError(`Invalid FEN: ${result.error}`);
    return new Chess(trimmed).fen();
}

export function sideToMove(fen: string): Side {
    return fen.split(' ')[1] === 'b' ? 'black' : 'white';
}

/** Play one UCI move; returns the move or null when it is malformed or illegal. */
export function playUci(chess: Chess, uci: unknown): Move | null {
    if (typeof uci !== 'string' || !UCI_PATTERN.test(uci)) return null;
    try {
        return chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    } catch {
        return null;
    }
}

/**
 * Convert a UCI line to SAN from `fen`, stopping at the first malformed or
 * illegal move (engine lines are trusted to be legal, but stored JSON is not).
 */
export function uciLineToSan(fen: string, line: unknown, maxPlies: number): string[] {
    if (!Array.isArray(line)) return [];
    const chess = new Chess(fen);
    const out: string[] = [];
    for (const uci of line.slice(0, maxPlies)) {
        const move = playUci(chess, uci);
        if (!move) break;
        out.push(move.san);
    }
    return out;
}

/** SAN without check, mate and annotation marks, for comparisons. */
export function normalizeSan(san: string): string {
    return san.replace(/[+#!?]+$/g, '').trim();
}

/** Material balance from white's perspective (pawn = 1). */
export function materialBalance(fen: string): number {
    const board = fen.split(' ')[0];
    let total = 0;
    for (const ch of board) {
        const name = PIECE_NAMES[ch.toLowerCase()];
        if (!name) continue;
        total += ch === ch.toUpperCase() ? PIECE_VALUES[name] : -PIECE_VALUES[name];
    }
    return total;
}

/** Material balance from `side`'s perspective. */
export function materialFor(fen: string, side: Side): number {
    const white = materialBalance(fen);
    return side === 'white' ? white : -white;
}

/** Board part of two FENs matches (same piece placement). */
export function samePlacement(a: string, b: string): boolean {
    return a.split(' ')[0] === b.split(' ')[0];
}
