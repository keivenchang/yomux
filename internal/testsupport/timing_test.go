package testsupport

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

type recordingT struct {
	logs   []string
	fatals []string
}

func (r *recordingT) Helper() {}
func (r *recordingT) Logf(format string, args ...any) {
	r.logs = append(r.logs, fmt.Sprintf(format, args...))
}
func (r *recordingT) Fatalf(format string, args ...any) {
	r.fatals = append(r.fatals, fmt.Sprintf(format, args...))
}

func TestTimingBudgetPassesOnThirdAttemptAfterTwoMisses(t *testing.T) {
	recorder := &recordingT{}
	calls := 0
	runTimingBudgeted(recorder, func() error {
		calls++
		if calls < 3 {
			return MissTiming("took %dms", 700+calls)
		}
		return nil
	})
	if calls != 3 || len(recorder.fatals) != 0 {
		t.Fatalf("calls=%d fatals=%v, want 3 calls and no failure", calls, recorder.fatals)
	}
	if len(recorder.logs) != 1 || !strings.Contains(recorder.logs[0], "attempt 3 of 3") || !strings.Contains(recorder.logs[0], "took 702ms") {
		t.Fatalf("logs=%v, want one note naming both misses", recorder.logs)
	}
}

func TestTimingBudgetFailsAfterThreeMisses(t *testing.T) {
	recorder := &recordingT{}
	calls := 0
	runTimingBudgeted(recorder, func() error {
		calls++
		return MissTiming("took %dms", 800+calls)
	})
	if calls != TimingAttempts || len(recorder.fatals) != 1 || !strings.Contains(recorder.fatals[0], "all 3 attempts") || !strings.Contains(recorder.fatals[0], "took 803ms") {
		t.Fatalf("calls=%d fatals=%v, want 3 calls and one failure listing every miss", calls, recorder.fatals)
	}
}

func TestTimingBudgetDoesNotRetryFunctionalFailure(t *testing.T) {
	recorder := &recordingT{}
	calls := 0
	runTimingBudgeted(recorder, func() error {
		calls++
		return errors.New("wrong bucket count")
	})
	if calls != 1 || len(recorder.fatals) != 1 || !strings.Contains(recorder.fatals[0], "wrong bucket count") {
		t.Fatalf("calls=%d fatals=%v, want one call and an immediate failure", calls, recorder.fatals)
	}
}
