/**
 * Grounding guard: checks a schema-valid explanation against the MoveFacts it
 * was generated from. It enforces in code what the prompt asks for:
 *
 *  - every move named (in `referencedMoves` or in the text) is one Stockfish
 *    supplied: the move played, the engine's move, or a move from an engine line;
 *  - no evaluation is stated (signed scores, centipawns, "M3");
 *  - a mate distance is only stated when the engine reported it.
 *
 * Bare squares ("e4") are not checked as moves: in prose they usually name a
 * square, and pawn pushes cannot be told apart from squares.
 */

import { MoveExplanation } from './explanation.schema';
import { normalizeSan } from './chess-utils';

export type ViolationType = 'unknown_move' | 'uci_notation' | 'stated_evaluation' | 'ungrounded_mate';

export interface Violation {
    type: ViolationType;
    field: keyof MoveExplanation;
    detail: string;
}

export type GroundingResult = { status: 'grounded' } | { status: 'ungrounded'; violations: Violation[] };

export interface GroundingFacts {
    allowedMoves: string[];
    allowedMateDistances: number[];
}

const PROSE_FIELDS = ['summary', 'whatWasMissed', 'whyBestIsBetter', 'lesson'] as const;

/** Piece moves, captures, promotions and castling in SAN. Bare pawn pushes are excluded on purpose. */
const SAN_MOVE = /(?<![A-Za-z0-9])(?:O-O-O|O-O|[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x[a-h][1-8](?:=[QRBN])?|[a-h][18]=[QRBN])[+#]?(?![A-Za-z0-9])/g;
const UCI_MOVE = /(?<![A-Za-z0-9])[a-h][1-8][a-h][1-8][qrbn]?(?![A-Za-z0-9])/g;

const EVALUATION_PATTERNS: Array<{ re: RegExp; label: string }> = [
    { re: /(?<![\w.])[+\-−]\s?\d+(?:\.\d+)?(?!\.?\d)(?![A-Za-z_])/g, label: 'signed score' },
    { re: /(?<![A-Za-z0-9])#?-?M\d+(?![A-Za-z0-9])/g, label: 'mate score' },
    { re: /centi-?pawns?/gi, label: 'centipawns' },
    { re: /\b\d+(?:\.\d+)?\s*(?:pawns?\s+(?:advantage|ahead|better|worse|behind)|points?\s+(?:advantage|ahead|better|worse|behind))/gi, label: 'numeric advantage' },
    { re: /\b(?:eval(?:uation)?|engine\s+score|score)\s*(?:of|is|was|:)\s*[+\-−]?\d/gi, label: 'stated evaluation' },
];

const NUMBER_WORDS: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const MATE_IN = /\bmate\s+in\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/gi;

export function checkGrounding(explanation: MoveExplanation, facts: GroundingFacts): GroundingResult {
    const allowed = new Set(facts.allowedMoves.map(normalizeSan));
    const mates = new Set(facts.allowedMateDistances);
    const violations: Violation[] = [];

    for (const move of explanation.referencedMoves) {
        if (!allowed.has(normalizeSan(move))) {
            violations.push({ type: 'unknown_move', field: 'referencedMoves', detail: move });
        }
    }

    for (const field of PROSE_FIELDS) {
        const text = explanation[field];
        if (!text) continue;

        for (const match of text.matchAll(SAN_MOVE)) {
            if (!allowed.has(normalizeSan(match[0]))) {
                violations.push({ type: 'unknown_move', field, detail: match[0] });
            }
        }
        for (const match of text.matchAll(UCI_MOVE)) {
            violations.push({ type: 'uci_notation', field, detail: match[0] });
        }
        for (const { re, label } of EVALUATION_PATTERNS) {
            for (const match of text.matchAll(re)) {
                violations.push({ type: 'stated_evaluation', field, detail: `${label}: ${match[0].trim()}` });
            }
        }
        for (const match of text.matchAll(MATE_IN)) {
            const token = match[1].toLowerCase();
            const n = NUMBER_WORDS[token] ?? Number(token);
            if (!mates.has(n)) violations.push({ type: 'ungrounded_mate', field, detail: match[0] });
        }
    }

    return violations.length === 0 ? { status: 'grounded' } : { status: 'ungrounded', violations: dedupe(violations) };
}

function dedupe(violations: Violation[]): Violation[] {
    const seen = new Set<string>();
    return violations.filter((v) => {
        const key = `${v.type}|${v.field}|${v.detail}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** Short correction text for a single retry; lists what to fix without echoing the full reply. */
export function describeViolations(violations: Violation[]): string {
    const lines = violations.slice(0, 10).map((v) => {
        switch (v.type) {
            case 'unknown_move':
                return `- "${v.detail}" in ${v.field} is not one of the moves in the facts. Only mention moves listed in the facts.`;
            case 'uci_notation':
                return `- "${v.detail}" in ${v.field} uses coordinate notation. Use the SAN given in the facts.`;
            case 'stated_evaluation':
                return `- ${v.field} states an evaluation (${v.detail}). Describe advantages in words, without numbers.`;
            case 'ungrounded_mate':
                return `- "${v.detail}" in ${v.field} is not supported by the facts. Only mention a mate distance the facts give.`;
        }
    });
    return `Your previous answer broke these rules:\n${lines.join('\n')}`;
}
