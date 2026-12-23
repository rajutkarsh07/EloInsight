package engine

import "testing"

func feedAll(c *searchCollector, lines []string) {
	for _, l := range lines {
		if c.Feed(l) {
			return
		}
	}
}

func TestCollectorIgnoresCurrmoveLinesWithoutScore(t *testing.T) {
	c := newSearchCollector()
	feedAll(c, []string{
		"info string NNUE evaluation using nn-1111.nnue",
		"info depth 20 seldepth 28 multipv 1 score cp 35 nodes 1000 nps 500 time 2 pv e2e4 e7e5",
		// Progress line after the final PV: no score. Must not reset eval to 0.
		"info depth 20 currmove g1f3 currmovenumber 2",
		"bestmove e2e4 ponder e7e5",
	})
	r := c.Result("fen", 1)
	if len(r.Evaluations) != 1 {
		t.Fatalf("expected 1 evaluation, got %d", len(r.Evaluations))
	}
	if r.Evaluations[0].Centipawns != 35 {
		t.Errorf("expected 35cp, got %d", r.Evaluations[0].Centipawns)
	}
	if r.BestMove != "e2e4" || r.PonderMove != "e7e5" {
		t.Errorf("bestmove/ponder = %q/%q", r.BestMove, r.PonderMove)
	}
	if r.Depth != 20 {
		t.Errorf("depth = %d", r.Depth)
	}
}

func TestCollectorIgnoresBoundScores(t *testing.T) {
	c := newSearchCollector()
	feedAll(c, []string{
		"info depth 18 multipv 1 score cp 40 pv d2d4",
		"info depth 19 multipv 1 score cp 900 lowerbound pv d2d4",
		"bestmove d2d4",
	})
	r := c.Result("fen", 1)
	if got := r.Evaluations[0].Centipawns; got != 40 {
		t.Errorf("bound score must be ignored: got %d", got)
	}
}

func TestCollectorOrdersMultiPVAndKeepsDeepest(t *testing.T) {
	c := newSearchCollector()
	feedAll(c, []string{
		"info depth 10 multipv 1 score cp 20 pv e2e4",
		"info depth 10 multipv 2 score cp 10 pv d2d4",
		"info depth 10 multipv 3 score cp -5 pv a2a3",
		"info depth 11 multipv 1 score cp 25 pv e2e4 e7e5",
		"info depth 11 multipv 2 score mate 3 pv g1f3",
		"bestmove e2e4",
	})
	r := c.Result("fen", 3)
	if len(r.Evaluations) != 3 {
		t.Fatalf("expected 3 lines, got %d", len(r.Evaluations))
	}
	if r.Evaluations[0].Centipawns != 25 || r.Evaluations[0].Depth != 11 {
		t.Errorf("pv1 = %+v", r.Evaluations[0])
	}
	if !r.Evaluations[1].IsMate || *r.Evaluations[1].MateIn != 3 {
		t.Errorf("pv2 should be mate in 3: %+v", r.Evaluations[1])
	}
	if r.Evaluations[2].Centipawns != -5 {
		t.Errorf("pv3 = %+v", r.Evaluations[2])
	}
	if c2 := c.Result("fen", 1); len(c2.Evaluations) != 1 {
		t.Errorf("multiPV=1 should return only the first line")
	}
}

func TestCollectorTerminalPosition(t *testing.T) {
	c := newSearchCollector()
	feedAll(c, []string{
		"info depth 0 score mate 0",
		"bestmove (none)",
	})
	r := c.Result("fen", 1)
	if r.BestMove != "" {
		t.Errorf("bestmove (none) should yield empty best move, got %q", r.BestMove)
	}
	if len(r.Evaluations) != 1 || !r.Evaluations[0].IsMate || *r.Evaluations[0].MateIn != 0 {
		t.Errorf("expected mate 0 evaluation, got %+v", r.Evaluations)
	}
}

func TestCollectorStopsAtBestmove(t *testing.T) {
	c := newSearchCollector()
	if c.Feed("info depth 5 score cp 1 pv e2e4") {
		t.Fatal("info line must not finish the search")
	}
	if !c.Feed("bestmove e2e4") {
		t.Fatal("bestmove must finish the search")
	}
}

func TestParseInfoLinePV(t *testing.T) {
	e := parseInfoLine("info depth 22 seldepth 30 multipv 2 score cp -12 nodes 123 nps 456 time 789 pv e7e5 g1f3 b8c6")
	if e.Depth != 22 || e.SelDepth != 30 || e.MultiPV != 2 || e.Centipawns != -12 ||
		e.Nodes != 123 || e.NPS != 456 || e.TimeMs != 789 || len(e.PV) != 3 || !e.hasScore {
		t.Errorf("unexpected parse: %+v", e)
	}
}
