package testsupport

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

// TimingAttempts matches tests/helpers/timing_budget.py. A busy host can starve one attempt
// of CPU without the code under test doing any extra work, so a wall-clock upper bound gets
// three attempts. Every other failure reports at once.
const TimingAttempts = 3

// TimingMiss is returned by a RunTimingBudgeted body when only a wall-clock upper bound was
// missed. A body must fail through t for any functional problem, never through TimingMiss.
type TimingMiss struct{ Detail string }

func (m TimingMiss) Error() string { return m.Detail }

// MissTiming builds the TimingMiss a body returns for an exceeded budget.
func MissTiming(format string, args ...any) error {
	return TimingMiss{Detail: fmt.Sprintf(format, args...)}
}

// timingT is the part of testing.TB the retry loop uses, so its own tests can observe failures.
type timingT interface {
	Helper()
	Logf(format string, args ...any)
	Fatalf(format string, args ...any)
}

// RunTimingBudgeted runs body up to TimingAttempts times. Each attempt must build fresh state
// (its own t.TempDir, writer, and so on) and release it before returning. Only a TimingMiss is
// retried; any other returned error fails the test on that attempt.
func RunTimingBudgeted(t testing.TB, body func() error) {
	t.Helper()
	runTimingBudgeted(t, body)
}

func runTimingBudgeted(t timingT, body func() error) {
	t.Helper()
	misses := make([]string, 0, TimingAttempts)
	for attempt := 1; attempt <= TimingAttempts; attempt++ {
		err := body()
		if err == nil {
			if len(misses) > 0 {
				t.Logf("timing budget passed on attempt %d of %d after: %s", attempt, TimingAttempts, strings.Join(misses, "; "))
			}
			return
		}
		var miss TimingMiss
		if !errors.As(err, &miss) {
			t.Fatalf("attempt %d: %v", attempt, err)
			return
		}
		misses = append(misses, fmt.Sprintf("attempt %d: %s", attempt, miss.Detail))
	}
	t.Fatalf("timing budget missed on all %d attempts: %s", TimingAttempts, strings.Join(misses, "; "))
}
