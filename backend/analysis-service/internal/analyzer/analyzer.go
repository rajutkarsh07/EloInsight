package analyzer

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/notnil/chess"
	"go.uber.org/zap"

	"github.com/eloinsight/analysis-service/internal/engine"
	"github.com/eloinsight/analysis-service/internal/evaluation"
	"github.com/eloinsight/analysis-service/internal/pool"
)

// PositionCache caches analysis results to avoid re-analyzing common positions
// This is especially effective for opening positions shared across many games
type PositionCache struct {
	mu      sync.RWMutex
	cache   map[string]cachedEvaluation
	maxSize int
	hits    int64
	misses  int64
}

type cachedEvaluation struct {
	lines     []engine.Evaluation // all MultiPV lines, best first
	bestMove  string
	depth     int
	timestamp time.Time
}

// NewPositionCache creates a new position cache
func NewPositionCache(maxSize int) *PositionCache {
	if maxSize <= 0 {
		maxSize = 10000 // Default 10k positions
	}
	return &PositionCache{
		cache:   make(map[string]cachedEvaluation),
		maxSize: maxSize,
	}
}

// cacheKey creates a unique key for FEN + depth + MultiPV
func (c *PositionCache) cacheKey(fen string, depth, multiPV int) string {
	// Only use the position part of FEN (first 4 fields) to normalize
	// This ignores halfmove clock and fullmove number
	parts := strings.Fields(fen)
	if len(parts) >= 4 {
		return fmt.Sprintf("%s %s %s %s|%d|%d", parts[0], parts[1], parts[2], parts[3], depth, multiPV)
	}
	return fmt.Sprintf("%s|%d|%d", fen, depth, multiPV)
}

// Get retrieves cached lines if available
func (c *PositionCache) Get(fen string, depth, multiPV int) ([]engine.Evaluation, string, bool) {
	c.mu.Lock() // write lock: hit/miss counters are mutated
	defer c.mu.Unlock()

	key := c.cacheKey(fen, depth, multiPV)
	if cached, ok := c.cache[key]; ok && cached.depth >= depth {
		c.hits++
		return cached.lines, cached.bestMove, true
	}
	c.misses++
	return nil, "", false
}

// Set stores evaluation lines in the cache
func (c *PositionCache) Set(fen string, depth, multiPV int, lines []engine.Evaluation, bestMove string) {
	if len(lines) == 0 {
		return // never cache a failed / empty search
	}
	c.mu.Lock()
	defer c.mu.Unlock()

	// Simple eviction: if at capacity, remove oldest entries
	if len(c.cache) >= c.maxSize {
		c.evictOldest(c.maxSize / 10) // Remove 10% oldest
	}

	key := c.cacheKey(fen, depth, multiPV)
	c.cache[key] = cachedEvaluation{
		lines:     append([]engine.Evaluation(nil), lines...),
		bestMove:  bestMove,
		depth:     depth,
		timestamp: time.Now(),
	}
}

// evictOldest removes the n oldest entries (must be called with lock held)
func (c *PositionCache) evictOldest(n int) {
	if n <= 0 || len(c.cache) == 0 {
		return
	}

	type entry struct {
		key string
		ts  time.Time
	}
	entries := make([]entry, 0, len(c.cache))
	for k, v := range c.cache {
		entries = append(entries, entry{k, v.timestamp})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].ts.Before(entries[j].ts) })
	for i := 0; i < n && i < len(entries); i++ {
		delete(c.cache, entries[i].key)
	}
}

// Stats returns cache statistics
func (c *PositionCache) Stats() (size int, hits, misses int64, hitRate float64) {
	c.mu.RLock()
	defer c.mu.RUnlock()

	size = len(c.cache)
	hits = c.hits
	misses = c.misses
	total := hits + misses
	if total > 0 {
		hitRate = float64(hits) / float64(total) * 100
	}
	return
}

// Game analysis limits.
const (
	// DefaultGameMultiPV is the number of candidate lines computed for every
	// position during game analysis. Two lines are needed to detect "only
	// moves" (great) and to expose an alternative to the player.
	DefaultGameMultiPV = 2
	// MaxGameMultiPV bounds request-supplied MultiPV for game analysis.
	MaxGameMultiPV = 5
	// MaxGamePlies bounds the number of half-moves analyzed in one game.
	MaxGamePlies = 600
)

// ErrInvalidPGN is returned (wrapped) when the PGN cannot be parsed or replayed.
var ErrInvalidPGN = errors.New("invalid PGN")

// MoveClassification represents the quality of a move
type MoveClassification string

const (
	ClassBrilliant  MoveClassification = "brilliant"
	ClassGreat      MoveClassification = "great"
	ClassBest       MoveClassification = "best"
	ClassExcellent  MoveClassification = "excellent"
	ClassGood       MoveClassification = "good"
	ClassBook       MoveClassification = "book"
	ClassNormal     MoveClassification = "normal"
	ClassInaccuracy MoveClassification = "inaccuracy"
	ClassMistake    MoveClassification = "mistake"
	ClassBlunder    MoveClassification = "blunder"
	ClassMissedWin  MoveClassification = "missed_win"
)

// CandidateLine is one engine line (MultiPV entry) for a position.
// Eval is from the perspective of the side to move in that position.
type CandidateLine struct {
	Rank    int
	MoveUCI string
	MoveSAN string
	Eval    engine.Evaluation
}

// MoveAnalysis holds analysis for a single move.
//
// Evaluation perspective: EvalBefore is from the mover's perspective (the
// mover is to move in FENBefore); EvalAfter is from the opponent's perspective
// (the opponent is to move in FENAfter).
type MoveAnalysis struct {
	MoveNumber     int
	Ply            int
	Color          string // "white" or "black"
	PlayedMove     string // SAN
	PlayedMoveUCI  string
	BestMove       string // SAN
	BestMoveUCI    string
	FENBefore      string
	FENAfter       string
	EvalBefore     engine.Evaluation
	EvalAfter      engine.Evaluation
	CentipawnLoss  int
	Classification MoveClassification
	PV             []string // best line from FENBefore
	Depth          int
	CandidateLines []CandidateLine // top engine lines from FENBefore, best first
}

// GameMetrics holds aggregated metrics for a player
type GameMetrics struct {
	Accuracy          float64
	ACPL              float64
	Blunders          int
	Mistakes          int
	Inaccuracies      int
	GoodMoves         int
	ExcellentMoves    int
	BestMoves         int
	BrilliantMoves    int
	GreatMoves        int
	BookMoves         int
	MissedWins        int
	TotalMoves        int
	PerformanceRating int
}

// GameAnalysis holds the complete game analysis
type GameAnalysis struct {
	GameID        string
	Moves         []MoveAnalysis
	WhiteMetrics  GameMetrics
	BlackMetrics  GameMetrics
	TotalTimeMs   int64
	EngineVersion string
}

// ProgressCallback is called for each move analyzed
type ProgressCallback func(current, total int, move *MoveAnalysis)

// Analyzer performs chess game analysis
type Analyzer struct {
	pool         *pool.Pool
	logger       *zap.Logger
	defaultDepth int
	maxDepth     int
	timeout      time.Duration
	posCache     *PositionCache // Cache for analyzed positions
}

// NewAnalyzer creates a new analyzer
func NewAnalyzer(p *pool.Pool, logger *zap.Logger, defaultDepth, maxDepth int, timeout time.Duration) *Analyzer {
	return &Analyzer{
		pool:         p,
		logger:       logger,
		defaultDepth: defaultDepth,
		maxDepth:     maxDepth,
		timeout:      timeout,
		posCache:     NewPositionCache(50000), // Cache 50k positions (~common openings + recent games)
	}
}

// CacheStats returns position cache statistics
func (a *Analyzer) CacheStats() (size int, hits, misses int64, hitRate float64) {
	return a.posCache.Stats()
}

func (a *Analyzer) clampDepth(depth int) int {
	if depth <= 0 {
		depth = a.defaultDepth
	}
	if depth > a.maxDepth {
		depth = a.maxDepth
	}
	return depth
}

// AnalyzePosition analyzes a single FEN position
func (a *Analyzer) AnalyzePosition(ctx context.Context, fen string, depth int, multiPV int) (*engine.AnalysisResult, error) {
	if err := engine.ValidateFEN(fen); err != nil {
		return nil, err
	}
	depth = a.clampDepth(depth)
	if multiPV <= 0 {
		multiPV = 1
	}

	if lines, bestMove, found := a.posCache.Get(fen, depth, multiPV); found {
		return &engine.AnalysisResult{
			FEN:         fen,
			Depth:       lines[0].Depth,
			BestMove:    bestMove,
			Evaluations: lines,
		}, nil
	}

	eng, err := a.pool.Get(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to get engine: %w", err)
	}
	defer a.pool.Put(eng)

	result, err := eng.AnalyzePosition(fen, depth, multiPV)
	if err != nil {
		return nil, fmt.Errorf("analysis failed: %w", err)
	}

	a.posCache.Set(fen, depth, multiPV, result.Evaluations, result.BestMove)
	return result, nil
}

// positionWork represents a position to analyze
type positionWork struct {
	index int
	fen   string
}

// positionResult represents the result of analyzing a position
type positionResult struct {
	index    int
	lines    []engine.Evaluation
	bestMove string
	err      error
}

// positionEval is the engine output for one position of a game.
type positionEval struct {
	lines    []engine.Evaluation // best first; never empty for a valid result
	bestMove string
}

// AnalyzeGame analyzes a complete game.
//
//  1. Every position is evaluated exactly once (with multiPV candidate lines);
//     the evaluation after move N is the evaluation before move N+1.
//  2. Results are cached across games (common openings).
//  3. Uncached positions are analyzed in parallel on pooled engines.
//  4. A position that cannot be evaluated is retried once; if it still fails
//     the whole analysis fails rather than storing a fabricated evaluation.
func (a *Analyzer) AnalyzeGame(ctx context.Context, gameID string, pgn string, depth int, multiPV int, callback ProgressCallback) (*GameAnalysis, error) {
	startTime := time.Now()
	depth = a.clampDepth(depth)
	if multiPV <= 0 {
		multiPV = DefaultGameMultiPV
	}
	if multiPV > MaxGameMultiPV {
		multiPV = MaxGameMultiPV
	}

	positions, err := ParsePGN(pgn)
	if err != nil {
		return nil, err
	}
	if len(positions) < 2 {
		return nil, fmt.Errorf("%w: no moves found", ErrInvalidPGN)
	}

	totalMoves := len(positions) - 1 // Exclude starting position

	eng, err := a.pool.Get(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to get engine: %w", err)
	}
	engineVersion := eng.Version()
	a.pool.Put(eng)

	evals := make([]positionEval, len(positions))
	uncachedWork := make([]positionWork, 0, len(positions))
	cacheHits := 0

	a.logger.Info("Starting game analysis",
		zap.String("gameId", gameID),
		zap.Int("totalPositions", len(positions)),
		zap.Int("depth", depth),
		zap.Int("multiPV", multiPV))

	for i, pos := range positions {
		if term, ok := terminalEvaluation(pos.FEN); ok {
			evals[i] = positionEval{lines: []engine.Evaluation{term}}
			continue
		}
		if lines, bestMove, found := a.posCache.Get(pos.FEN, depth, multiPV); found {
			evals[i] = positionEval{lines: lines, bestMove: bestMove}
			cacheHits++
			continue
		}
		uncachedWork = append(uncachedWork, positionWork{index: i, fen: pos.FEN})
	}

	a.logger.Info("Cache check completed",
		zap.Int("cacheHits", cacheHits),
		zap.Int("toAnalyze", len(uncachedWork)))

	if len(uncachedWork) > 0 {
		failed, err := a.evaluatePositions(ctx, uncachedWork, depth, multiPV, evals, positions, cacheHits, totalMoves, callback)
		if err != nil {
			return nil, err
		}
		if len(failed) > 0 {
			// One sequential retry for positions that failed (e.g. engine restart).
			a.logger.Warn("Retrying failed positions", zap.Int("count", len(failed)))
			stillFailed, err := a.evaluatePositions(ctx, failed, depth, multiPV, evals, positions, -1, totalMoves, nil)
			if err != nil {
				return nil, err
			}
			if len(stillFailed) > 0 {
				return nil, fmt.Errorf("failed to evaluate %d of %d positions", len(stillFailed), len(positions))
			}
		}
	}

	moves := buildMoveAnalyses(positions, evals)
	if callback != nil {
		for i := range moves {
			callback(i+1, totalMoves, &moves[i])
		}
	}

	analysis := &GameAnalysis{
		GameID:        gameID,
		Moves:         moves,
		EngineVersion: engineVersion,
		WhiteMetrics:  calculateMetrics(moves, "white"),
		BlackMetrics:  calculateMetrics(moves, "black"),
		TotalTimeMs:   time.Since(startTime).Milliseconds(),
	}

	a.logger.Info("Game analysis completed",
		zap.String("gameId", gameID),
		zap.Int("movesAnalyzed", len(analysis.Moves)),
		zap.Int("cacheHits", cacheHits),
		zap.Int64("totalTimeMs", analysis.TotalTimeMs))

	return analysis, nil
}

// evaluatePositions runs the given work on up to 4 pooled engines, writing
// successful results into evals. Returns the work items that failed.
// progressBase < 0 disables progress callbacks.
func (a *Analyzer) evaluatePositions(
	ctx context.Context,
	work []positionWork,
	depth, multiPV int,
	evals []positionEval,
	positions []Position,
	progressBase, totalMoves int,
	callback ProgressCallback,
) ([]positionWork, error) {
	numWorkers := a.pool.Available()
	if numWorkers > 4 {
		numWorkers = 4
	}
	if numWorkers < 1 {
		numWorkers = 1
	}
	if numWorkers > len(work) {
		numWorkers = len(work)
	}

	workChan := make(chan positionWork, len(work))
	resultChan := make(chan positionResult, len(work))
	for _, w := range work {
		workChan <- w
	}
	close(workChan)

	workerCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var wg sync.WaitGroup
	for w := 0; w < numWorkers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			a.analyzeWorker(workerCtx, workChan, resultChan, depth, multiPV)
		}()
	}
	go func() {
		wg.Wait()
		close(resultChan)
	}()

	var failed []positionWork
	analyzed := progressBase
	for result := range resultChan {
		if result.err != nil || len(result.lines) == 0 {
			failed = append(failed, positionWork{index: result.index, fen: positions[result.index].FEN})
		} else {
			evals[result.index] = positionEval{lines: result.lines, bestMove: result.bestMove}
			a.posCache.Set(positions[result.index].FEN, depth, multiPV, result.lines, result.bestMove)
		}

		if callback != nil && progressBase >= 0 {
			analyzed++
			progress := analyzed
			if progress > totalMoves {
				progress = totalMoves
			}
			callback(progress, totalMoves, nil)
		}
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return failed, nil
}

// analyzeWorker is a goroutine worker that analyzes positions in parallel
func (a *Analyzer) analyzeWorker(ctx context.Context, work <-chan positionWork, results chan<- positionResult, depth, multiPV int) {
	eng, err := a.pool.Get(ctx)
	if err != nil {
		for w := range work {
			results <- positionResult{index: w.index, err: err}
		}
		return
	}
	defer a.pool.Put(eng)

	for w := range work {
		if ctx.Err() != nil {
			results <- positionResult{index: w.index, err: ctx.Err()}
			continue
		}

		result, err := eng.AnalyzePosition(w.fen, depth, multiPV)
		if err != nil {
			a.logger.Warn("Worker failed to analyze position",
				zap.Int("index", w.index),
				zap.Error(err))
			results <- positionResult{index: w.index, err: err}
			continue
		}
		results <- positionResult{index: w.index, lines: result.Evaluations, bestMove: result.BestMove}
	}
}

// terminalEvaluation returns the evaluation of a game-over position without
// running the engine: checkmate = side to move is mated ("mate 0"), stalemate
// and other draws = 0.00.
func terminalEvaluation(fen string) (engine.Evaluation, bool) {
	fenOpt, err := chess.FEN(fen)
	if err != nil {
		return engine.Evaluation{}, false
	}
	pos := chess.NewGame(fenOpt).Position()
	switch pos.Status() {
	case chess.Checkmate:
		mate := 0
		return engine.Evaluation{IsMate: true, MateIn: &mate}, true
	case chess.Stalemate:
		return engine.Evaluation{}, true
	}
	return engine.Evaluation{}, false
}

// buildMoveAnalyses turns per-position engine output into per-move analysis.
// It is pure (no engine access) so classification can be unit tested.
// evals[i] must contain at least one line for every i.
func buildMoveAnalyses(positions []Position, evals []positionEval) []MoveAnalysis {
	moves := make([]MoveAnalysis, 0, len(positions)-1)
	standardStart := len(positions) > 0 && positions[0].FEN == chess.StartingPosition().String()
	inBook := standardStart
	sans := make([]string, 0, len(positions))

	for i := 0; i < len(positions)-1; i++ {
		cur, next := positions[i], positions[i+1]
		before, after := evals[i], evals[i+1]
		if len(before.lines) == 0 || len(after.lines) == 0 {
			continue // defensive: AnalyzeGame guarantees non-empty lines
		}

		moverIsWhite := sideToMoveIsWhite(cur.FEN)
		color := "white"
		if !moverIsWhite {
			color = "black"
		}

		sans = append(sans, next.MoveSAN)
		inBook = inBook && isBookSequence(sans)

		bestLine := before.lines[0]
		bestMoveUCI := before.bestMove
		if bestMoveUCI == "" && len(bestLine.PV) > 0 {
			bestMoveUCI = bestLine.PV[0]
		}

		var second *engine.Evaluation
		if len(before.lines) > 1 {
			second = &before.lines[1]
		}

		in := classificationInput{
			Before:        bestLine,
			SecondBest:    second,
			After:         after.lines[0],
			PlayedIsBest:  next.MoveUCI == bestMoveUCI,
			InBook:        inBook,
			MaterialDelta: materialDelta(cur.FEN, next.FEN, moverIsWhite, after.lines[0].PV),
		}
		class, loss := classify(in)

		moves = append(moves, MoveAnalysis{
			MoveNumber:     fullMoveNumber(cur.FEN, i),
			Ply:            i,
			Color:          color,
			PlayedMove:     next.MoveSAN,
			PlayedMoveUCI:  next.MoveUCI,
			BestMove:       uciToSAN(cur.FEN, bestMoveUCI),
			BestMoveUCI:    bestMoveUCI,
			FENBefore:      cur.FEN,
			FENAfter:       next.FEN,
			EvalBefore:     bestLine,
			EvalAfter:      after.lines[0],
			CentipawnLoss:  loss,
			Classification: class,
			PV:             bestLine.PV,
			Depth:          bestLine.Depth,
			CandidateLines: candidateLines(cur.FEN, before.lines),
		})
	}
	return moves
}

func candidateLines(fen string, lines []engine.Evaluation) []CandidateLine {
	out := make([]CandidateLine, 0, len(lines))
	for i, l := range lines {
		c := CandidateLine{Rank: i + 1, Eval: l}
		if len(l.PV) > 0 {
			c.MoveUCI = l.PV[0]
			c.MoveSAN = uciToSAN(fen, l.PV[0])
		}
		out = append(out, c)
	}
	return out
}

func sideToMoveIsWhite(fen string) bool {
	parts := strings.Fields(fen)
	return len(parts) < 2 || parts[1] == "w"
}

// fullMoveNumber returns the FEN fullmove number (correct for games that start
// from a custom position), falling back to ply-based numbering.
func fullMoveNumber(fen string, ply int) int {
	parts := strings.Fields(fen)
	if len(parts) >= 6 {
		var n int
		if _, err := fmt.Sscanf(parts[5], "%d", &n); err == nil && n > 0 {
			return n
		}
	}
	return ply/2 + 1
}

// uciToSAN converts a UCI move notation to SAN notation given a FEN position.
// Returns the UCI string unchanged if it cannot be decoded.
func uciToSAN(fen, uciMove string) string {
	if uciMove == "" {
		return ""
	}
	fenFunc, err := chess.FEN(fen)
	if err != nil {
		return uciMove
	}
	position := chess.NewGame(fenFunc).Position()
	move, err := chess.UCINotation{}.Decode(position, uciMove)
	if err != nil {
		return uciMove
	}
	return chess.AlgebraicNotation{}.Encode(position, move)
}

// calculateMetrics calculates aggregated metrics for a color.
// Accuracy is linear in average centipawn loss, capped at
// evaluation.MaxCPLossPerMove per move (unchanged from earlier versions so
// stored accuracies remain comparable).
func calculateMetrics(moves []MoveAnalysis, color string) GameMetrics {
	metrics := GameMetrics{}
	var totalCPLoss, cappedLoss float64

	for _, move := range moves {
		if move.Color != color {
			continue
		}
		metrics.TotalMoves++
		totalCPLoss += float64(move.CentipawnLoss)
		cappedLoss += math.Min(float64(move.CentipawnLoss), evaluation.MaxCPLossPerMove)

		switch move.Classification {
		case ClassBrilliant:
			metrics.BrilliantMoves++
		case ClassGreat:
			metrics.GreatMoves++
		case ClassBest:
			metrics.BestMoves++
		case ClassExcellent:
			metrics.ExcellentMoves++
		case ClassGood:
			metrics.GoodMoves++
		case ClassBook:
			metrics.BookMoves++
		case ClassInaccuracy:
			metrics.Inaccuracies++
		case ClassMistake:
			metrics.Mistakes++
		case ClassBlunder:
			metrics.Blunders++
		case ClassMissedWin:
			metrics.MissedWins++
		}
	}

	if metrics.TotalMoves > 0 {
		n := float64(metrics.TotalMoves)
		metrics.ACPL = totalCPLoss / n
		metrics.Accuracy = 100 - (cappedLoss/(n*evaluation.MaxCPLossPerMove))*100
		metrics.Accuracy = math.Max(0, math.Min(100, metrics.Accuracy))
	} else {
		metrics.Accuracy = 100
	}
	return metrics
}

// Position represents a chess position in a game
type Position struct {
	FEN     string
	MoveSAN string // move that led to this position (empty for the start)
	MoveUCI string
}

// ParsePGN parses a PGN and returns every position of the mainline, starting
// with the initial position (the [FEN] tag's position if present).
// Handles both Chess.com format (full PGN with headers) and Lichess format (moves only).
// Errors wrap ErrInvalidPGN.
func ParsePGN(pgn string) ([]Position, error) {
	cleanedPGN := cleanPGNForParsing(pgn)

	pgnReader, err := chess.PGN(strings.NewReader(cleanedPGN))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidPGN, err)
	}
	game := chess.NewGame(pgnReader)

	moves := game.Moves()
	gamePositions := game.Positions() // len(moves)+1, includes the start position
	if len(gamePositions) != len(moves)+1 {
		return nil, fmt.Errorf("%w: inconsistent move list", ErrInvalidPGN)
	}
	if len(moves) > MaxGamePlies {
		return nil, fmt.Errorf("%w: game has %d plies (max %d)", ErrInvalidPGN, len(moves), MaxGamePlies)
	}

	positions := make([]Position, 0, len(gamePositions))
	positions = append(positions, Position{FEN: gamePositions[0].String()})
	for i, move := range moves {
		positions = append(positions, Position{
			FEN:     gamePositions[i+1].String(),
			MoveSAN: chess.AlgebraicNotation{}.Encode(gamePositions[i], move),
			MoveUCI: move.String(),
		})
	}
	return positions, nil
}

// cleanPGNForParsing converts various PGN formats to a standard format the chess library can parse
func cleanPGNForParsing(pgn string) string {
	pgn = strings.TrimSpace(pgn)

	// Check if it's a Lichess-style PGN (just moves, no headers)
	// Lichess format: "e4 c5 Nf3 Nc6 Bb5..."
	if !strings.Contains(pgn, "[") {
		moves := strings.Fields(pgn)
		if len(moves) == 0 {
			return pgn
		}

		var builder strings.Builder
		builder.WriteString("[Event \"?\"]\n")
		builder.WriteString("[Site \"?\"]\n")
		builder.WriteString("[Date \"????.??.??\"]\n")
		builder.WriteString("[Round \"?\"]\n")
		builder.WriteString("[White \"?\"]\n")
		builder.WriteString("[Black \"?\"]\n")
		builder.WriteString("[Result \"*\"]\n\n")

		moveNum := 1
		for i, move := range moves {
			if i%2 == 0 {
				builder.WriteString(fmt.Sprintf("%d. %s ", moveNum, move))
			} else {
				builder.WriteString(fmt.Sprintf("%s ", move))
				moveNum++
			}
		}
		builder.WriteString("*")
		return builder.String()
	}

	// Chess.com format with headers - return as-is, the library handles it
	return pgn
}

// GetBestMoves returns the top N candidate lines for a position, with SAN.
func (a *Analyzer) GetBestMoves(ctx context.Context, fen string, count int, depth int) ([]CandidateLine, int, error) {
	if count < 1 {
		count = 1
	}
	if count > 10 {
		count = 10
	}
	result, err := a.AnalyzePosition(ctx, fen, depth, count)
	if err != nil {
		return nil, 0, err
	}
	return candidateLines(fen, result.Evaluations), result.Depth, nil
}
