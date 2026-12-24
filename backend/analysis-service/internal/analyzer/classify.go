package analyzer

import (
	"strings"
	"sync"
	"unicode"

	"github.com/notnil/chess"

	"github.com/eloinsight/analysis-service/internal/engine"
	"github.com/eloinsight/analysis-service/internal/evaluation"
)

// Classification tuning constants. Centipawn thresholds for best..blunder are
// shared with the evaluation package (BestMoveThreshold etc. below).
const (
	// EvalClampCP bounds every score (including normalized mate scores) before
	// computing centipawn loss, so mate scores (~10000) cannot produce absurd
	// losses and "still totally winning" moves are not penalized.
	EvalClampCP = 1000

	// GreatMoveGapCP: the played best move is "great" when the second-best
	// candidate is at least this much worse (i.e. it was essentially the only
	// good move).
	GreatMoveGapCP = 150

	// WinningCP / NotWinningCP: a move is a "missed win" when the mover had at
	// least WinningCP before the move and, after it, the position is within
	// ±NotWinningCP (the advantage is gone, but the mover is not losing).
	WinningCP    = 300
	NotWinningCP = 100

	// BrilliantMinSacrifice is the minimum material (in pawns) the mover must
	// be down after the expected continuation for a best move to be brilliant.
	BrilliantMinSacrifice = 2
	// BrilliantMinEvalAfterCP: the sacrifice must leave the mover not worse
	// than this (a sound sacrifice, not a desperate one).
	BrilliantMinEvalAfterCP = -50
)

// Re-exported for backward compatibility; the canonical values live in the
// evaluation package so classification thresholds are defined in one place.
const (
	BestMoveThreshold      = evaluation.BestMoveThreshold
	ExcellentMoveThreshold = evaluation.ExcellentMoveThreshold
	GoodMoveThreshold      = evaluation.GoodMoveThreshold
	InaccuracyThreshold    = evaluation.InaccuracyThreshold
	MistakeThreshold       = evaluation.MistakeThreshold
	BlunderThreshold       = evaluation.BlunderThreshold
)

// ScoreCP returns the evaluation in centipawns from the perspective of the
// side to move, with mate scores normalized (mate in N for the side to move is
// ~+10000, being mated is ~-10000; "mate 0" means the side to move is mated).
func ScoreCP(e engine.Evaluation) int {
	if e.IsMate && e.MateIn != nil {
		return evaluation.NormalizeMateScore(*e.MateIn)
	}
	return e.Centipawns
}

func clampCP(v int) int {
	if v > EvalClampCP {
		return EvalClampCP
	}
	if v < -EvalClampCP {
		return -EvalClampCP
	}
	return v
}

// moverScores returns the mover's (clamped) score before and after the move.
// before is from the mover's perspective (mover is to move); after is from
// the opponent's perspective (opponent is to move) and is therefore negated.
func moverScores(before, after engine.Evaluation) (int, int) {
	return clampCP(ScoreCP(before)), clampCP(-ScoreCP(after))
}

// CentipawnLoss is how much the mover's evaluation dropped because of the
// move, mate-aware and clamped. Improvements count as zero loss.
func CentipawnLoss(before, after engine.Evaluation) int {
	b, a := moverScores(before, after)
	if loss := b - a; loss > 0 {
		return loss
	}
	return 0
}

// classificationInput is everything needed to classify one move.
type classificationInput struct {
	Before        engine.Evaluation  // best line from the position before the move
	SecondBest    *engine.Evaluation // second-best line before the move (nil if unavailable / only one legal move)
	After         engine.Evaluation  // best line from the position after the move (opponent to move)
	PlayedIsBest  bool               // played move == engine best move
	InBook        bool               // move sequence so far is a known opening line
	MaterialDelta int                // mover's material change (pawns) after the expected continuation; negative = sacrificed
}

// classify returns the move classification and centipawn loss.
//
// Precedence: book → missed win → threshold bands; a "best" move is upgraded
// to brilliant (sound sacrifice) or great (only good move) when applicable.
func classify(in classificationInput) (MoveClassification, int) {
	loss := CentipawnLoss(in.Before, in.After)
	moverBefore, moverAfter := moverScores(in.Before, in.After)

	if in.InBook && loss <= GoodMoveThreshold {
		return ClassBook, loss
	}

	if loss > InaccuracyThreshold &&
		moverBefore >= WinningCP &&
		moverAfter <= NotWinningCP && moverAfter >= -NotWinningCP {
		return ClassMissedWin, loss
	}

	base := classifyByLoss(loss, in.PlayedIsBest)
	if base != ClassBest {
		return base, loss
	}

	if -in.MaterialDelta >= BrilliantMinSacrifice && moverAfter >= BrilliantMinEvalAfterCP {
		return ClassBrilliant, loss
	}

	if in.PlayedIsBest && in.SecondBest != nil {
		gap := moverBefore - clampCP(ScoreCP(*in.SecondBest))
		// Only meaningful when the game is not already decided either way.
		if gap >= GreatMoveGapCP && moverBefore > -WinningCP {
			return ClassGreat, loss
		}
	}

	return ClassBest, loss
}

// classifyByLoss maps a centipawn loss onto the threshold bands.
func classifyByLoss(cpLoss int, isBestMove bool) MoveClassification {
	if isBestMove || cpLoss <= BestMoveThreshold {
		return ClassBest
	}
	if cpLoss <= ExcellentMoveThreshold {
		return ClassExcellent
	}
	if cpLoss <= GoodMoveThreshold {
		return ClassGood
	}
	if cpLoss <= InaccuracyThreshold {
		return ClassInaccuracy
	}
	if cpLoss <= MistakeThreshold {
		return ClassMistake
	}
	return ClassBlunder
}

// === Material ===

var pieceValues = map[rune]int{'p': 1, 'n': 3, 'b': 3, 'r': 5, 'q': 9}

// materialBalance returns (white material - black material) in pawns for a FEN.
func materialBalance(fen string) int {
	board := fen
	if i := strings.IndexByte(fen, ' '); i >= 0 {
		board = fen[:i]
	}
	balance := 0
	for _, r := range board {
		v, ok := pieceValues[unicode.ToLower(r)]
		if !ok {
			continue
		}
		if unicode.IsUpper(r) {
			balance += v
		} else {
			balance -= v
		}
	}
	return balance
}

// materialDelta returns the mover's material change (in pawns) from the
// position before the move to the position reached after the move plus the
// expected continuation (opponent's best reply and the mover's follow-up from
// the engine PV). Looking two plies ahead keeps even trades (piece taken and
// immediately recaptured) from being reported as sacrifices.
func materialDelta(fenBefore, fenAfter string, moverIsWhite bool, continuation []string) int {
	sign := 1
	if !moverIsWhite {
		sign = -1
	}
	start := sign * materialBalance(fenBefore)

	end := fenAfter
	if len(continuation) > 0 {
		end = playUCI(fenAfter, continuation, 2)
	}
	return sign*materialBalance(end) - start
}

// playUCI plays up to maxPlies UCI moves from fen and returns the resulting
// FEN. Illegal or undecodable moves stop the replay.
func playUCI(fen string, moves []string, maxPlies int) string {
	fenOpt, err := chess.FEN(fen)
	if err != nil {
		return fen
	}
	game := chess.NewGame(fenOpt)
	for i, uci := range moves {
		if i >= maxPlies {
			break
		}
		mv, err := chess.UCINotation{}.Decode(game.Position(), uci)
		if err != nil {
			break
		}
		if err := game.Move(mv); err != nil {
			break
		}
	}
	return game.Position().String()
}

// === Opening book ===

var (
	bookOnce     sync.Once
	bookPrefixes map[string]struct{}
)

// isBookSequence reports whether the SAN move sequence (from the standard
// starting position) is a prefix of a known opening line.
func isBookSequence(sans []string) bool {
	if len(sans) == 0 {
		return false
	}
	bookOnce.Do(func() {
		bookPrefixes = make(map[string]struct{})
		for _, line := range openingBookLines {
			moves := strings.Fields(line)
			for i := 1; i <= len(moves); i++ {
				bookPrefixes[normalizeSANSequence(moves[:i])] = struct{}{}
			}
		}
	})
	_, ok := bookPrefixes[normalizeSANSequence(sans)]
	return ok
}

// normalizeSANSequence strips check/mate/annotation suffixes so "Bb5+" in a
// game matches "Bb5" in the book.
func normalizeSANSequence(sans []string) string {
	clean := make([]string, len(sans))
	for i, s := range sans {
		clean[i] = strings.TrimRight(s, "+#!?")
	}
	return strings.Join(clean, " ")
}
