/**
 * MoveFacts: the only chess input a coaching model receives.
 *
 * It is projected from one CoachingContext moment (stored Stockfish analysis)
 * and contains no identifying information: no usernames, game or user ids,
 * PGN tags, comments or opening names. Every move is recomputed with chess.js
 * from engine UCI data and checked for legality; stored free text is never
 * copied through.
 *
 * Evaluations are given as labels (from the mover's point of view) plus mate
 * distances, not centipawns. Exact scores are shown to users from Stockfish
 * data, never from model output.
 */

import { Chess } from 'chess.js';
import { CoachingContext, CoachingMoment, WhiteScore } from '../../analysis/coaching/coaching-context';
import { MIDDLEGAME_END_PLY, OPENING_END_PLY } from '../../analysis/insights/game-insights';
import {
    ChessInputError,
    Side,
    UCI_PATTERN,
    assertFen,
    normalizeSan,
    playUci,
    samePlacement,
    sideToMove,
    uciLineToSan,
} from './chess-utils';
import { TacticalFacts, computeTacticalFacts } from './tactical-facts';
import { stableHash } from './stable-hash';

export const MOVE_FACTS_VERSION = 1;
/** Plies kept per engine line. */
export const MAX_FACT_LINE_PLIES = 6;
/** Engine alternatives kept. */
export const MAX_FACT_LINES = 3;

export const CLASSIFICATIONS = [
    'brilliant', 'great', 'best', 'excellent', 'good', 'book', 'normal',
    'inaccuracy', 'mistake', 'blunder', 'missed_win',
] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];

export const ASSESSMENTS = [
    'checkmate_delivered', 'forced_mate_for_player', 'winning', 'clearly_better', 'slightly_better',
    'equal', 'slightly_worse', 'clearly_worse', 'losing', 'forced_mate_against_player', 'unknown',
] as const;
/** A position's evaluation from the point of view of the player who moved. */
export type Assessment = (typeof ASSESSMENTS)[number];

export type PlayerLevel = 'beginner' | 'intermediate' | 'advanced' | 'expert';
export type GamePhase = 'opening' | 'middlegame' | 'endgame';

export interface EngineLine {
    rank: number;
    /** SAN from the position before the move; the first move is the alternative itself. */
    moves: string[];
}

export interface MoveFacts {
    version: typeof MOVE_FACTS_VERSION;
    moveNumber: number;
    side: Side;
    phase: GamePhase;
    /** Approximate level from this game's performance, to pitch the explanation. */
    playerLevel: PlayerLevel;
    classification: Classification;
    fenBefore: string;
    played: { san: string; uci: string };
    engineBest: { san: string; uci: string } | null;
    playedIsEngineBest: boolean;
    evaluation: {
        before: Assessment;
        after: Assessment;
        /** Mate distances in moves, from the mover's point of view (+ mover mates, - mover is mated). */
        mateBefore: number | null;
        mateAfter: number | null;
    };
    /** Stockfish's alternatives in the position before the move, best first. */
    engineLines: EngineLine[];
    /** Stockfish's continuation after the move played (SAN, starting with the opponent's reply). */
    lineAfterPlayed: string[];
    tactics: TacticalFacts;
}

export interface MoveFactsResult {
    facts: MoveFacts;
    /** Normalised SAN of every move the explanation may mention. */
    allowedMoves: string[];
    /** Absolute mate distances the explanation may mention. */
    allowedMateDistances: number[];
    /** Hash of `facts`; part of the explanation cache key. */
    factsHash: string;
}

export type MoveFactsErrorCode =
    | 'not_a_moment'
    | 'missing_position'
    | 'invalid_position'
    | 'inconsistent_move'
    | 'unknown_classification';

export class MoveFactsError extends Error {
    constructor(readonly code: MoveFactsErrorCode, message: string) {
        super(message);
        this.name = 'MoveFactsError';
    }
}

export function phaseOf(moveIndex: number): GamePhase {
    const ply = moveIndex - 1;
    return ply < OPENING_END_PLY ? 'opening' : ply < MIDDLEGAME_END_PLY ? 'middlegame' : 'endgame';
}

export function playerLevel(gameRating: number | null | undefined): PlayerLevel {
    const r = Number(gameRating) || 0;
    if (r < 1000) return 'beginner';
    if (r < 1600) return 'intermediate';
    if (r < 2100) return 'advanced';
    return 'expert';
}

/** Mover-perspective label for a white-perspective score of a position. */
export function assessFor(score: WhiteScore | null, mover: Side, fen: string): Assessment {
    if (!score) return 'unknown';
    const sign = mover === 'white' ? 1 : -1;
    if (score.mateIn !== null && score.mateIn !== undefined) {
        if (score.mateIn === 0) {
            return sideToMove(fen) === mover ? 'forced_mate_against_player' : 'checkmate_delivered';
        }
        return sign * score.mateIn > 0 ? 'forced_mate_for_player' : 'forced_mate_against_player';
    }
    if (score.centipawns === null || score.centipawns === undefined) return 'unknown';
    const cp = sign * score.centipawns;
    const abs = Math.abs(cp);
    if (abs <= 30) return 'equal';
    if (abs <= 100) return cp > 0 ? 'slightly_better' : 'slightly_worse';
    if (abs <= 300) return cp > 0 ? 'clearly_better' : 'clearly_worse';
    return cp > 0 ? 'winning' : 'losing';
}

function mateFor(score: WhiteScore | null, mover: Side): number | null {
    if (!score || score.mateIn === null || score.mateIn === undefined || score.mateIn === 0) return null;
    return (mover === 'white' ? 1 : -1) * score.mateIn;
}

/** Leading UCI moves of a stored line, up to the first malformed entry (never splices around bad data). */
function uciPrefix(line: unknown[]): string[] {
    const out: string[] = [];
    for (const m of line) {
        if (typeof m !== 'string' || !UCI_PATTERN.test(m)) break;
        out.push(m);
    }
    return out;
}

/** The engine line for a candidate, as UCI, guaranteed to start with the candidate move. */
function candidateUciLine(moveUci: string, line: unknown[]): string[] {
    const clean = uciPrefix(line);
    return clean[0] === moveUci ? clean : [moveUci, ...clean];
}

function resolvePlayed(fenBefore: string, fenAfter: string, moment: CoachingMoment): { san: string; uci: string } {
    const chess = new Chess(fenBefore);
    let move = moment.played.uci ? playUci(chess, moment.played.uci) : null;
    if (!move) {
        // Older rows may lack the UCI form: let chess.js parse the stored SAN,
        // but only its own re-rendered SAN is used from here on.
        try {
            move = chess.move(String(moment.played.san ?? '').slice(0, 12));
        } catch {
            move = null;
        }
    }
    if (!move || !samePlacement(chess.fen(), fenAfter)) {
        throw new MoveFactsError('inconsistent_move', 'Played move does not lead to the stored position');
    }
    return { san: move.san, uci: move.lan };
}

/**
 * Project one coaching moment (by 1-based move index) to MoveFacts.
 * Throws MoveFactsError when the moment is missing or its data is unusable.
 */
export function projectMoveFacts(context: CoachingContext, moveIndex: number): MoveFactsResult {
    const moment = context.moments.find((m) => m.moveIndex === moveIndex);
    if (!moment) throw new MoveFactsError('not_a_moment', `Move ${moveIndex} is not a coaching moment`);
    if (!moment.fenBefore) {
        throw new MoveFactsError('missing_position', 'Analysis predates stored positions; re-analyse the game');
    }
    if (!(CLASSIFICATIONS as readonly string[]).includes(moment.classification)) {
        throw new MoveFactsError('unknown_classification', `Unknown classification: ${moment.classification}`);
    }

    let fenBefore: string;
    let fenAfter: string;
    try {
        fenBefore = assertFen(moment.fenBefore);
        fenAfter = assertFen(moment.fenAfter);
    } catch (e) {
        if (e instanceof ChessInputError) throw new MoveFactsError('invalid_position', e.message);
        throw e;
    }

    const mover = sideToMove(fenBefore);
    if (mover !== moment.side) {
        throw new MoveFactsError('inconsistent_move', 'Stored side does not match the position');
    }

    const played = resolvePlayed(fenBefore, fenAfter, moment);

    let engineBest: { san: string; uci: string } | null = null;
    if (moment.engineBest.uci) {
        const move = playUci(new Chess(fenBefore), moment.engineBest.uci);
        if (move) engineBest = { san: move.san, uci: move.lan };
    }

    const candidates = [...moment.candidateLines]
        .sort((a, b) => a.rank - b.rank)
        .slice(0, MAX_FACT_LINES)
        .map((c) => ({ rank: c.rank, uci: candidateUciLine(c.moveUci, c.line).slice(0, MAX_FACT_LINE_PLIES) }));
    const engineLines: EngineLine[] = candidates
        .map((c) => ({ rank: c.rank, moves: uciLineToSan(fenBefore, c.uci, MAX_FACT_LINE_PLIES) }))
        .filter((l) => l.moves.length > 0);

    const afterLineUci = uciPrefix(moment.principalVariation).slice(0, MAX_FACT_LINE_PLIES);
    const lineAfterPlayed = uciLineToSan(fenAfter, afterLineUci, MAX_FACT_LINE_PLIES);

    const bestLineUci = engineBest ? candidates.find((c) => c.uci[0] === engineBest!.uci)?.uci ?? [engineBest.uci] : [];
    const tactics = computeTacticalFacts({
        fenBefore,
        mover,
        playedUci: played.uci,
        bestUci: engineBest?.uci ?? null,
        playedLine: afterLineUci,
        bestLine: bestLineUci,
    });
    if (!tactics) throw new MoveFactsError('inconsistent_move', 'Played move is not legal in the stored position');

    const mateBefore = mateFor(moment.scoreBefore, mover);
    const mateAfter = mateFor(moment.scoreAfter, mover);

    const facts: MoveFacts = {
        version: MOVE_FACTS_VERSION,
        moveNumber: moment.moveNumber,
        side: mover,
        phase: phaseOf(moment.moveIndex),
        playerLevel: playerLevel(context.players[mover]?.gameRating),
        classification: moment.classification as Classification,
        fenBefore,
        played,
        engineBest,
        playedIsEngineBest: engineBest !== null && engineBest.uci === played.uci,
        evaluation: {
            before: assessFor(moment.scoreBefore, mover, fenBefore),
            after: assessFor(moment.scoreAfter, mover, fenAfter),
            mateBefore,
            mateAfter,
        },
        engineLines,
        lineAfterPlayed,
        tactics,
    };

    const allowed = new Set<string>([
        played.san,
        ...(engineBest ? [engineBest.san] : []),
        ...engineLines.flatMap((l) => l.moves),
        ...lineAfterPlayed,
    ].map(normalizeSan));
    const mates = [mateBefore, mateAfter].filter((m): m is number => m !== null).map(Math.abs);

    return {
        facts,
        allowedMoves: [...allowed].sort(),
        allowedMateDistances: [...new Set(mates)].sort((a, b) => a - b),
        factsHash: stableHash(facts),
    };
}
