package grpc

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/eloinsight/analysis-service/internal/analyzer"
)

func TestGameAnalysisErrorCodes(t *testing.T) {
	cases := []struct {
		err  error
		want codes.Code
	}{
		{fmt.Errorf("%w: illegal move", analyzer.ErrInvalidPGN), codes.InvalidArgument},
		{context.Canceled, codes.Canceled},
		{fmt.Errorf("wrapped: %w", context.DeadlineExceeded), codes.DeadlineExceeded},
		{errors.New("engine crashed"), codes.Internal},
	}
	for _, c := range cases {
		if got := status.Code(gameAnalysisError(c.err)); got != c.want {
			t.Errorf("%v: got %s want %s", c.err, got, c.want)
		}
	}
}

func TestConvertCandidateLines(t *testing.T) {
	lines := []analyzer.CandidateLine{{Rank: 1, MoveUCI: "e2e4", MoveSAN: "e4"}, {Rank: 2, MoveUCI: "d2d4", MoveSAN: "d4"}}
	out := convertCandidateLines(lines)
	if len(out) != 2 || out[1].Rank != 2 || out[1].MoveSan != "d4" || out[0].MoveUci != "e2e4" {
		t.Errorf("unexpected conversion: %+v", out)
	}
}
