/**
 * Tactical facts computed in code from engine moves, so the model explains
 * concrete facts instead of working them out (and possibly getting them
 * wrong). Everything here is deterministic and derived from chess.js.
 */

import { Chess, Move, Square } from 'chess.js';
import {
    PieceName,
    PIECE_VALUES,
    Side,
    materialFor,
    pieceName,
    playUci,
    sideOf,
} from './chess-utils';

export interface MoveFeatures {
    san: string;
    piece: PieceName;
    from: string;
    to: string;
    captured: PieceName | null;
    promotion: PieceName | null;
    isCheck: boolean;
    isCheckmate: boolean;
    isCastle: boolean;
}

export interface HangingPiece {
    square: string;
    piece: PieceName;
    /** Opponent pieces attacking it. */
    attackers: number;
}

export interface TacticalFacts {
    /** Features of the move played. */
    played: MoveFeatures;
    /** Features of the engine's best move, when it differs from the move played. */
    best: MoveFeatures | null;
    /** The engine's reply to the move played (first move of its line), if any. */
    refutation: MoveFeatures | null;
    /** The mover's pieces left attacked and undefended after the move played (most valuable first). */
    hangingAfterPlayed: HangingPiece[];
    /** Whether the move played ended the game. */
    playedEndsGame: 'checkmate' | 'stalemate' | null;
    /**
     * Material change for the mover, in pawns, from before the move to the
     * end of each engine line (positive = the mover gains material).
     */
    materialChange: { playedLine: number; bestLine: number | null };
}

export function moveFeatures(move: Move, chess: Chess): MoveFeatures {
    return {
        san: move.san,
        piece: pieceName(move.piece),
        from: move.from,
        to: move.to,
        captured: move.captured ? pieceName(move.captured) : null,
        promotion: move.promotion ? pieceName(move.promotion) : null,
        isCheck: chess.inCheck(),
        isCheckmate: chess.isCheckmate(),
        isCastle: move.flags.includes('k') || move.flags.includes('q'),
    };
}

/** Pieces of `side` attacked by the opponent and defended by none of their own. */
export function hangingPieces(fen: string, side: Side): HangingPiece[] {
    const chess = new Chess(fen);
    const color = side === 'white' ? 'w' : 'b';
    const enemy = side === 'white' ? 'b' : 'w';
    const out: HangingPiece[] = [];
    for (const row of chess.board()) {
        for (const cell of row) {
            if (!cell || cell.color !== color || cell.type === 'k') continue;
            const attackers = chess.attackers(cell.square as Square, enemy).length;
            if (attackers === 0) continue;
            if (chess.attackers(cell.square as Square, color).length > 0) continue;
            out.push({ square: cell.square, piece: pieceName(cell.type), attackers });
        }
    }
    return out.sort((a, b) => PIECE_VALUES[b.piece] - PIECE_VALUES[a.piece] || a.square.localeCompare(b.square));
}

/** Final position after playing `line` (UCI) from `fen`, stopping at the first illegal move. */
function playLine(fen: string, line: string[]): string {
    const chess = new Chess(fen);
    for (const uci of line) {
        if (!playUci(chess, uci)) break;
    }
    return chess.fen();
}

export interface TacticalInput {
    fenBefore: string;
    mover: Side;
    playedUci: string;
    /** Engine best move in fenBefore (UCI), if known. */
    bestUci: string | null;
    /** Engine line after the move played, from the position after it (UCI). */
    playedLine: string[];
    /** Engine best line from fenBefore, starting with the best move (UCI). */
    bestLine: string[];
}

/** Returns null when the move played is not legal in fenBefore. */
export function computeTacticalFacts(input: TacticalInput): TacticalFacts | null {
    const { fenBefore, mover } = input;
    const chess = new Chess(fenBefore);
    if (sideOf(chess.turn()) !== mover) return null;

    const playedMove = playUci(chess, input.playedUci);
    if (!playedMove) return null;
    const played = moveFeatures(playedMove, chess);
    const fenAfter = chess.fen();
    const playedEndsGame = chess.isCheckmate() ? 'checkmate' : chess.isStalemate() ? 'stalemate' : null;

    let refutation: MoveFeatures | null = null;
    if (!playedEndsGame && input.playedLine.length > 0) {
        const replyBoard = new Chess(fenAfter);
        const reply = playUci(replyBoard, input.playedLine[0]);
        if (reply) refutation = moveFeatures(reply, replyBoard);
    }

    let best: MoveFeatures | null = null;
    if (input.bestUci && input.bestUci !== input.playedUci) {
        const bestBoard = new Chess(fenBefore);
        const bestMove = playUci(bestBoard, input.bestUci);
        if (bestMove) best = moveFeatures(bestMove, bestBoard);
    }

    const materialBefore = materialFor(fenBefore, mover);
    const afterPlayedLine = playLine(fenAfter, input.playedLine);
    const bestLine = input.bestLine.length > 0 ? input.bestLine : input.bestUci ? [input.bestUci] : [];

    return {
        played,
        best,
        refutation,
        hangingAfterPlayed: playedEndsGame ? [] : hangingPieces(fenAfter, mover),
        playedEndsGame,
        materialChange: {
            playedLine: materialFor(afterPlayedLine, mover) - materialBefore,
            bestLine: bestLine.length > 0 ? materialFor(playLine(fenBefore, bestLine), mover) - materialBefore : null,
        },
    };
}
