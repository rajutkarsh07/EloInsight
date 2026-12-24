package analyzer

import (
	"errors"
	"strings"
	"testing"

	"github.com/notnil/chess"

	"github.com/eloinsight/analysis-service/internal/engine"
)

func cp(v int) engine.Evaluation { return engine.Evaluation{Centipawns: v, Depth: 20} }
func mate(n int) engine.Evaluation {
	m := n
	return engine.Evaluation{IsMate: true, MateIn: &m, Depth: 20}
}
func withPV(e engine.Evaluation, pv ...string) engine.Evaluation { e.PV = pv; return e }

// === Centipawn loss (mover perspective, mate-aware) ===

func TestCentipawnLoss(t *testing.T) {
	cases := []struct {
		name          string
		before, after engine.Evaluation
		want          int
	}{
		{"quiet best move", cp(30), cp(-30), 0},
		{"improvement counts as zero", cp(0), cp(-80), 0},
		{"normal loss", cp(50), cp(100), 150},
		{"blunder into forced mate", cp(50), mate(2), 1050},
		{"keeping a forced mate is not a loss", mate(3), mate(-2), 0},
		{"losing a forced mate", mate(2), cp(0), 1000},
		// Previously scored as a 500cp blunder: any mate score before the move
		// was treated as "mover had mate", including the mover being mated.
		{"escaping a mating attack is not a loss", mate(-3), cp(-200), 0},
		{"still mated after the move", mate(-3), mate(2), 0},
		{"totally winning stays totally winning", cp(1500), cp(-1100), 0},
		{"checkmating move", mate(1), mate(0), 0},
	}
	for _, c := range cases {
		if got := CentipawnLoss(c.before, c.after); got != c.want {
			t.Errorf("%s: CentipawnLoss = %d, want %d", c.name, got, c.want)
		}
	}
}

// === Classification ===

func TestClassifyThresholdBands(t *testing.T) {
	cases := []struct {
		loss int
		want MoveClassification
	}{
		{0, ClassBest}, {10, ClassBest}, {11, ClassExcellent}, {25, ClassExcellent},
		{26, ClassGood}, {50, ClassGood}, {51, ClassInaccuracy}, {100, ClassInaccuracy},
		{101, ClassMistake}, {300, ClassMistake}, {301, ClassBlunder},
	}
	for _, c := range cases {
		// before = 0, after = loss from opponent perspective → mover loses `loss`.
		got, loss := classify(classificationInput{Before: cp(0), After: cp(c.loss)})
		if got != c.want || loss != c.loss {
			t.Errorf("loss %d: got %s (%d), want %s", c.loss, got, loss, c.want)
		}
	}
}

func TestClassifyPlayedBestIsBestEvenWithSmallLoss(t *testing.T) {
	got, _ := classify(classificationInput{Before: cp(40), After: cp(-10), PlayedIsBest: true})
	if got != ClassBest {
		t.Errorf("got %s", got)
	}
}

func TestClassifyGreatOnlyMove(t *testing.T) {
	second := cp(-150)
	got, _ := classify(classificationInput{
		Before: cp(60), SecondBest: &second, After: cp(-55), PlayedIsBest: true,
	})
	if got != ClassGreat {
		t.Errorf("only move with a 210cp gap should be great, got %s", got)
	}

	small := cp(20)
	got, _ = classify(classificationInput{Before: cp(60), SecondBest: &small, After: cp(-55), PlayedIsBest: true})
	if got != ClassBest {
		t.Errorf("40cp gap should stay best, got %s", got)
	}

	// Not great when the played move was not the engine's choice.
	got, _ = classify(classificationInput{Before: cp(60), SecondBest: &second, After: cp(-55), PlayedIsBest: false})
	if got != ClassBest {
		t.Errorf("non-engine move should not be great, got %s", got)
	}

	// Not great when already completely lost.
	lost := cp(-900)
	got, _ = classify(classificationInput{Before: cp(-400), SecondBest: &lost, After: cp(400), PlayedIsBest: true})
	if got == ClassGreat {
		t.Errorf("move in a lost position should not be great")
	}
}

func TestClassifyBrilliantSacrifice(t *testing.T) {
	got, _ := classify(classificationInput{
		Before: cp(120), After: cp(-110), PlayedIsBest: true, MaterialDelta: -3,
	})
	if got != ClassBrilliant {
		t.Errorf("sound piece sacrifice should be brilliant, got %s", got)
	}

	got, _ = classify(classificationInput{Before: cp(120), After: cp(-110), PlayedIsBest: true, MaterialDelta: -1})
	if got == ClassBrilliant {
		t.Errorf("pawn sacrifice should not be brilliant")
	}

	got, _ = classify(classificationInput{Before: cp(-200), After: cp(195), PlayedIsBest: true, MaterialDelta: -5})
	if got == ClassBrilliant {
		t.Errorf("sacrifice that leaves the mover losing should not be brilliant")
	}

	got, _ = classify(classificationInput{Before: cp(120), After: cp(300), PlayedIsBest: false, MaterialDelta: -3})
	if got == ClassBrilliant {
		t.Errorf("unsound sacrifice (180cp loss) should not be brilliant, got %s", got)
	}
}

func TestClassifyMissedWin(t *testing.T) {
	got, loss := classify(classificationInput{Before: mate(2), After: cp(0)})
	if got != ClassMissedWin || loss != 1000 {
		t.Errorf("losing a forced mate into equality should be missed_win, got %s (%d)", got, loss)
	}
	got, _ = classify(classificationInput{Before: cp(450), After: cp(-50)})
	if got != ClassMissedWin {
		t.Errorf("+4.5 → +0.5 should be missed_win, got %s", got)
	}
	got, _ = classify(classificationInput{Before: cp(450), After: cp(400)})
	if got != ClassBlunder {
		t.Errorf("+4.5 → -4.0 is a blunder, not a missed win, got %s", got)
	}
	got, _ = classify(classificationInput{Before: cp(150), After: cp(50)})
	if got == ClassMissedWin {
		t.Errorf("+1.5 was not winning; should not be missed_win")
	}
}

func TestClassifyBook(t *testing.T) {
	got, _ := classify(classificationInput{Before: cp(30), After: cp(-10), InBook: true})
	if got != ClassBook {
		t.Errorf("book move should be book, got %s", got)
	}
	got, _ = classify(classificationInput{Before: cp(30), After: cp(120), InBook: true})
	if got == ClassBook {
		t.Errorf("a 150cp-losing move should not be hidden as book")
	}
}

// === Material ===

func TestMaterialDelta(t *testing.T) {
	// Qd7+ Rxd7: white gives up the queen.
	before := "3rk3/8/8/8/8/8/8/3QK3 w - - 0 1"
	after := playUCI(before, []string{"d1d7"}, 1)
	if d := materialDelta(before, after, true, []string{"d8d7"}); d != -9 {
		t.Errorf("queen sacrifice delta = %d, want -9", d)
	}

	// Nxd5 exd5: an even knight trade is not a sacrifice.
	before = "4k3/8/4p3/3n4/8/2N5/8/4K3 w - - 0 1"
	after = playUCI(before, []string{"c3d5"}, 1)
	if d := materialDelta(before, after, true, []string{"e6d5"}); d != 0 {
		t.Errorf("even trade delta = %d, want 0", d)
	}

	// Black perspective: black wins a rook for nothing.
	before = "4k3/8/8/8/8/8/r7/R3K3 b - - 0 1"
	after = playUCI(before, []string{"a2a1"}, 1)
	if d := materialDelta(before, after, false, nil); d != 5 {
		t.Errorf("black capture delta = %d, want 5", d)
	}
}

// === Opening book ===

func TestOpeningBookLinesAreLegal(t *testing.T) {
	for _, line := range openingBookLines {
		game := chess.NewGame()
		for _, san := range strings.Fields(line) {
			if err := game.MoveStr(san); err != nil {
				t.Errorf("book line %q: illegal move %q: %v", line, san, err)
				break
			}
		}
	}
}

func TestIsBookSequence(t *testing.T) {
	if !isBookSequence([]string{"e4"}) {
		t.Error("1.e4 should be book")
	}
	if got := normalizeSANSequence([]string{"Bb5+", "Qxf7#", "e4!?"}); got != "Bb5 Qxf7 e4" {
		t.Errorf("suffixes should be stripped, got %q", got)
	}
	if !isBookSequence([]string{"e4", "e5", "Nf3", "Nc6", "Bb5"}) {
		t.Error("Ruy Lopez should be book")
	}
	if isBookSequence([]string{"e4", "e5", "Ke2", "Ke7"}) {
		t.Error("bongcloud mirror should not be book")
	}
	if isBookSequence(nil) {
		t.Error("empty sequence is not book")
	}
}

// === PGN parsing ===

func TestParsePGNFormats(t *testing.T) {
	for _, pgn := range []string{
		"e4 e5 Nf3 Nc6",
		"1. e4 e5 2. Nf3 Nc6 *",
		"[Event \"x\"]\n[Result \"*\"]\n\n1. e4 {[%clk 0:09:58]} 1... e5 2. Nf3 Nc6 *",
	} {
		pos, err := ParsePGN(pgn)
		if err != nil {
			t.Fatalf("%q: %v", pgn, err)
		}
		if len(pos) != 5 || pos[4].MoveSAN != "Nc6" || pos[4].MoveUCI != "b8c6" {
			t.Errorf("%q: unexpected positions %+v", pgn, pos)
		}
		if pos[0].FEN != chess.StartingPosition().String() {
			t.Errorf("%q: wrong start FEN %s", pgn, pos[0].FEN)
		}
	}
}

func TestParsePGNHonoursFENTag(t *testing.T) {
	pgn := "[Event \"x\"]\n[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/4P3/4K3 w - - 0 1\"]\n\n1. e4 Kd7 *"
	pos, err := ParsePGN(pgn)
	if err != nil {
		t.Fatalf("custom start position must parse: %v", err)
	}
	if len(pos) != 3 || !strings.HasPrefix(pos[0].FEN, "4k3/8/8/8/8/8/4P3/4K3 w") || pos[2].MoveSAN != "Kd7" {
		t.Errorf("unexpected positions: %+v", pos)
	}
}

func TestParsePGNRejectsInvalid(t *testing.T) {
	for _, pgn := range []string{
		"[Event \"x\"]\n\n1. e4 e5 2. Ke3 Qh4 3. Kxh4 *",     // illegal move
		strings.Repeat("Nf3 Nf6 Ng1 Ng8 ", MaxGamePlies/4+1), // too long
	} {
		if _, err := ParsePGN(pgn); !errors.Is(err, ErrInvalidPGN) {
			t.Errorf("expected ErrInvalidPGN, got %v", err)
		}
	}
}

// === Move building (position before/after consistency) ===

func TestBuildMoveAnalysesFoolsMate(t *testing.T) {
	positions, err := ParsePGN("f3 e5 g4 Qh4#")
	if err != nil {
		t.Fatal(err)
	}
	term, ok := terminalEvaluation(positions[4].FEN)
	if !ok || !term.IsMate || *term.MateIn != 0 {
		t.Fatalf("final position should be mate 0, got %+v ok=%v", term, ok)
	}

	evals := []positionEval{
		{lines: []engine.Evaluation{withPV(cp(20), "e2e4"), withPV(cp(10), "d2d4")}, bestMove: "e2e4"},
		{lines: []engine.Evaluation{withPV(cp(60), "e7e5"), withPV(cp(50), "d7d5")}, bestMove: "e7e5"},
		{lines: []engine.Evaluation{withPV(cp(-80), "e1f2"), withPV(cp(-90), "d2d4")}, bestMove: "e1f2"},
		{lines: []engine.Evaluation{withPV(mate(1), "d8h4"), withPV(cp(300), "b8c6")}, bestMove: "d8h4"},
		{lines: []engine.Evaluation{term}},
	}
	moves := buildMoveAnalyses(positions, evals)
	if len(moves) != 4 {
		t.Fatalf("expected 4 moves, got %d", len(moves))
	}

	for i, m := range moves {
		if m.FENBefore != positions[i].FEN || m.FENAfter != positions[i+1].FEN {
			t.Errorf("move %d: FEN before/after mismatch", i)
		}
		if i > 0 && m.FENBefore != moves[i-1].FENAfter {
			t.Errorf("move %d: FENBefore must equal previous FENAfter", i)
		}
		if m.Ply != i {
			t.Errorf("move %d: ply %d", i, m.Ply)
		}
		if len(m.CandidateLines) != len(evals[i].lines) || m.CandidateLines[0].Rank != 1 {
			t.Errorf("move %d: candidate lines %+v", i, m.CandidateLines)
		}
	}

	if moves[0].Color != "white" || moves[1].Color != "black" || moves[1].MoveNumber != 1 || moves[2].MoveNumber != 2 {
		t.Errorf("color / move number mismatch: %+v", moves[:3])
	}
	if moves[0].CandidateLines[1].MoveSAN != "d4" || moves[0].BestMove != "e4" {
		t.Errorf("SAN conversion: best=%s second=%s", moves[0].BestMove, moves[0].CandidateLines[1].MoveSAN)
	}

	// 2.g4?? allows mate: white goes from -0.80 to being mated.
	if moves[2].Classification != ClassBlunder {
		t.Errorf("g4 should be a blunder, got %s (%d)", moves[2].Classification, moves[2].CentipawnLoss)
	}
	// 2...Qh4# is the best (only winning) move.
	last := moves[3]
	if last.CentipawnLoss != 0 || (last.Classification != ClassBest && last.Classification != ClassGreat) {
		t.Errorf("Qh4# should be best/great with 0 loss, got %s (%d)", last.Classification, last.CentipawnLoss)
	}
	if !last.EvalAfter.IsMate || *last.EvalAfter.MateIn != 0 {
		t.Errorf("eval after mate should be mate 0, got %+v", last.EvalAfter)
	}
}

func TestBuildMoveAnalysesBookMoves(t *testing.T) {
	positions, err := ParsePGN("e4 e5 Nf3 Nc6 Ke2")
	if err != nil {
		t.Fatal(err)
	}
	evals := make([]positionEval, len(positions))
	for i := range evals {
		sign := 1
		if i%2 == 1 {
			sign = -1
		}
		evals[i] = positionEval{lines: []engine.Evaluation{withPV(cp(sign * 20))}}
	}
	moves := buildMoveAnalyses(positions, evals)
	for i := 0; i < 4; i++ {
		if moves[i].Classification != ClassBook {
			t.Errorf("move %d (%s) should be book, got %s", i, moves[i].PlayedMove, moves[i].Classification)
		}
	}
	if moves[4].Classification == ClassBook {
		t.Errorf("Ke2 is not book")
	}
}

func TestCalculateMetrics(t *testing.T) {
	moves := []MoveAnalysis{
		{Color: "white", CentipawnLoss: 0, Classification: ClassBook},
		{Color: "black", CentipawnLoss: 400, Classification: ClassBlunder},
		{Color: "white", CentipawnLoss: 1000, Classification: ClassMissedWin},
		{Color: "black", CentipawnLoss: 0, Classification: ClassGreat},
		{Color: "white", CentipawnLoss: 0, Classification: ClassBrilliant},
	}
	w := calculateMetrics(moves, "white")
	if w.TotalMoves != 3 || w.BookMoves != 1 || w.MissedWins != 1 || w.BrilliantMoves != 1 {
		t.Errorf("white counts: %+v", w)
	}
	// ACPL is uncapped; accuracy caps each move at 500.
	if w.ACPL < 333 || w.ACPL > 334 {
		t.Errorf("white ACPL = %v", w.ACPL)
	}
	if want := 100 - 500.0/1500*100; w.Accuracy < want-0.01 || w.Accuracy > want+0.01 {
		t.Errorf("white accuracy = %v want %v", w.Accuracy, want)
	}
	b := calculateMetrics(moves, "black")
	if b.Blunders != 1 || b.GreatMoves != 1 || b.TotalMoves != 2 {
		t.Errorf("black counts: %+v", b)
	}
	if e := calculateMetrics(nil, "white"); e.Accuracy != 100 {
		t.Errorf("empty accuracy = %v", e.Accuracy)
	}
}

func TestPositionCacheKeepsAllLines(t *testing.T) {
	c := NewPositionCache(10)
	fen := chess.StartingPosition().String()
	c.Set(fen, 20, 2, []engine.Evaluation{cp(20), cp(10)}, "e2e4")
	lines, best, ok := c.Get(fen, 20, 2)
	if !ok || len(lines) != 2 || best != "e2e4" {
		t.Fatalf("cache get: %v %v %v", lines, best, ok)
	}
	if _, _, ok := c.Get(fen, 20, 1); ok {
		t.Error("a different MultiPV must not hit")
	}
	if _, _, ok := c.Get(fen, 22, 2); ok {
		t.Error("deeper request must not be served from a shallower entry")
	}
	c.Set(fen, 18, 1, nil, "")
	if _, _, ok := c.Get(fen, 18, 1); ok {
		t.Error("empty results must not be cached")
	}
}
