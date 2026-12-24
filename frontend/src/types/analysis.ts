// Types for the game analysis viewer. They mirror GET /analysis/game/:gameId
// and POST /analysis/position on the API gateway.

export interface WinProbability {
    white: number;
    draw: number;
    black: number;
}

export interface CandidateLine {
    rank: number;
    moveUci: string;
    moveSan?: string;
    evaluation: { centipawns?: number | null; mateIn?: number | null; isMate?: boolean };
    pv: string[];
}

export interface PhaseStats {
    acpl: number;
    moves: number;
    brilliant: number;
    best: number;
    good: number;
    book: number;
    inaccuracies: number;
    mistakes: number;
    blunders: number;
}

export type PhaseName = 'opening' | 'middlegame' | 'endgame';
export type PhaseBreakdown = Record<PhaseName, { white: PhaseStats; black: PhaseStats }>;

export interface ServerKeyMoment {
    moveIndex: number;
    evalSwing: number;
    type: 'blunder' | 'mistake' | 'brilliant' | 'turning_point';
    description: string;
}

export interface FocusArea {
    area: string;
    reason: string;
    priority: 'high' | 'medium' | 'low';
}

export interface GameInsights {
    keyMoments: ServerKeyMoment[];
    phaseBreakdown: PhaseBreakdown | null;
    gameRating: { white: number; black: number };
    ratingDescription: { white: string; black: string };
    focusAreas: { white: FocusArea[]; black: FocusArea[] };
}

// Interface for exploration position analysis response
export interface ExplorationEvaluation {
    evaluation: number | null;
    mateIn: number | null;
    bestMove: string | null;
    bestMoveUci: string | null;
    loading: boolean;
    /** Win/draw/loss estimate from the API (white's perspective); null until loaded. */
    winProbability?: WinProbability | null;
}

export interface MoveAnalysis {
    moveNumber: number;
    halfMove: number;
    fen: string;
    evaluation: number | null;
    mateIn: number | null;
    bestMove: string;
    bestMoveUci?: string | null; // UCI format for arrow display
    playedMove: string;
    playedMoveUci?: string | null; // UCI format for last move highlight (e.g., "e2e4")
    classification: string;
    centipawnLoss: number | null;
    isBlunder: boolean;
    isMistake: boolean;
    isInaccuracy: boolean;
    isBrilliant: boolean;
    isGood: boolean;
    isBest: boolean;
    pv: string[];
    depth: number | null;
    /** Server-provided: score of `fen` from white's perspective (pawns, like `evaluation`). */
    evaluationWhite?: number | null;
    mateInWhite?: number | null;
    /** Server-provided win/draw/loss estimate for `fen` (white's perspective). */
    winProbability?: WinProbability | null;
    /** Position before the move (null for analyses stored before this field existed). */
    fenBefore?: string | null;
    evaluationBefore?: number | null;
    mateInBefore?: number | null;
    /** Top engine lines from fenBefore, best first. */
    candidateLines?: CandidateLine[];
    // Time analysis fields (optional - may not be available for all games)
    timeSpent?: number | null; // Time spent on move in milliseconds
    clockAfter?: string | null; // Remaining clock time after move
}

export interface GameMetrics {
    accuracy: number;
    acpl: number;
    blunders: number;
    mistakes: number;
    inaccuracies: number;
    brilliantMoves: number;
    goodMoves: number;
    bookMoves: number;
    greatMoves?: number;
    missedWins?: number;
    performanceRating: number | null;
}

export interface GameInfo {
    id: string;
    platform: string;
    whitePlayer: string;
    blackPlayer: string;
    result: string;
    timeControl: string;
    playedAt: string;
    openingName?: string;
    pgn: string;
}

export interface FullAnalysis {
    gameId: string;
    status: string;
    game: GameInfo;
    whiteMetrics: GameMetrics;
    blackMetrics: GameMetrics;
    moves: MoveAnalysis[];
    /** Derived insights computed by the API (single source of truth). */
    insights?: GameInsights;
    analysisDepth: number;
    engineVersion: string;
    analyzedAt: string;
}
