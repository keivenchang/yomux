// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package stats

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const codexRolloutTestBootTime = 1_796_000_000

type codexRolloutFixture struct {
	t        *testing.T
	procRoot string
	sessions string
	cwd      string
}

func newCodexRolloutFixture(t *testing.T) codexRolloutFixture {
	t.Helper()
	base := t.TempDir()
	fixture := codexRolloutFixture{t: t, procRoot: filepath.Join(base, "proc"), sessions: filepath.Join(base, "sessions"), cwd: filepath.Join(base, "tools", "mockers")}
	for _, dir := range []string{fixture.procRoot, fixture.sessions, fixture.cwd} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(fixture.procRoot, "stat"), []byte(fmt.Sprintf("cpu 0 0 0 0\nbtime %d\n", codexRolloutTestBootTime)), 0o644); err != nil {
		t.Fatal(err)
	}
	return fixture
}

// process writes a /proc/<pid> entry: stat with ppid and start ticks, cwd, cmdline.
func (f codexRolloutFixture) process(pid, ppid int, comm string, startedAt time.Time, cwd string, argv ...string) {
	f.t.Helper()
	dir := filepath.Join(f.procRoot, fmt.Sprint(pid))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		f.t.Fatal(err)
	}
	ticks := (startedAt.UnixNano() - codexRolloutTestBootTime*int64(time.Second)) / int64(10*time.Millisecond)
	stat := fmt.Sprintf("%d (%s) S %d %s%d 0 0\n", pid, comm, ppid, strings.Repeat("0 ", 17), ticks)
	if err := os.WriteFile(filepath.Join(dir, "stat"), []byte(stat), 0o644); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "cmdline"), []byte(strings.Join(argv, "\x00")+"\x00"), 0o644); err != nil {
		f.t.Fatal(err)
	}
	if err := os.Symlink(cwd, filepath.Join(dir, "cwd")); err != nil {
		f.t.Fatal(err)
	}
}

// rollout writes a Codex rollout whose session_meta records cwd and creation
// time, with a modification time after creation as the daemon leaves it.
func (f codexRolloutFixture) rollout(id string, createdAt time.Time, cwd string) string {
	f.t.Helper()
	local := createdAt.In(time.Local)
	dir := filepath.Join(f.sessions, local.Format("2006"), local.Format("01"), local.Format("02"))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		f.t.Fatal(err)
	}
	path := filepath.Join(dir, "rollout-"+local.Format("2006-01-02T15-04-05")+"-"+id+".jsonl")
	meta := fmt.Sprintf(`{"timestamp":%q,"type":"session_meta","payload":{"id":%q,"timestamp":%q,"cwd":%q,"originator":"codex-tui","cli_version":"0.172.0","base_instructions":%q}}`+"\n",
		createdAt.Add(11*time.Second).UTC().Format(time.RFC3339Nano), id, createdAt.UTC().Format(time.RFC3339Nano), cwd, strings.Repeat("x", 22000))
	if err := os.WriteFile(path, []byte(meta), 0o644); err != nil {
		f.t.Fatal(err)
	}
	modified := createdAt.Add(2 * time.Minute)
	if err := os.Chtimes(path, modified, modified); err != nil {
		f.t.Fatal(err)
	}
	return path
}

// Codex CLI 0.172.0 attached to the shared app-server holds no rollout
// descriptor, so session 1 window 3 never matched its rollout and Tabber showed
// no time or summary. Each pane must get exactly its own rollout, matched by
// cwd and start time, and a sibling Codex in the same cwd must not steal it.
func TestCodexRolloutMatcherAttributesFdLessRolloutByProcessStart(t *testing.T) {
	fixture := newCodexRolloutFixture(t)
	startA := time.Date(2026, 12, 2, 2, 33, 26, 0, time.UTC)
	startB := startA.Add(20 * time.Second)
	// Pane A: node wrapper and native child; pane B: a later Codex in the same cwd.
	fixture.process(4100001, 1, "bash", startA.Add(-time.Hour), fixture.cwd, "bash")
	fixture.process(4100002, 4100001, "node", startA, fixture.cwd, "node", "/home/u/.local/bin/codex")
	fixture.process(4100003, 4100002, "codex", startA.Add(20*time.Millisecond), fixture.cwd, "/vendor/bin/codex")
	fixture.process(4100011, 1, "bash", startB.Add(-time.Hour), fixture.cwd, "bash")
	fixture.process(4100012, 4100011, "node", startB, fixture.cwd, "node", "/home/u/.local/bin/codex")
	fixture.process(4100013, 4100012, "codex", startB.Add(20*time.Millisecond), fixture.cwd, "/vendor/bin/codex")
	// Distractors: an older session in the same cwd and a concurrent one elsewhere.
	fixture.rollout("older-same-cwd", startA.Add(-10*time.Minute), fixture.cwd)
	fixture.rollout("concurrent-other-cwd", startA.Add(time.Second), filepath.Join(filepath.Dir(fixture.cwd), "other"))
	rolloutA := fixture.rollout("01a23499-pane-a", startA.Add(2526*time.Millisecond), fixture.cwd)

	matcher := newCodexRolloutMatcher(fixture.procRoot)
	for _, pid := range []int{4100002, 4100003} {
		if got := matcher.transcript(pid, fixture.sessions); got != rolloutA {
			t.Fatalf("pane A pid %d rollout = %q, want %q", pid, got, rolloutA)
		}
	}
	if got := matcher.transcript(4100012, fixture.sessions); got != "" {
		t.Fatalf("pane B stole pane A rollout before creating its own: %q", got)
	}

	rolloutB := fixture.rollout("pane-b", startB.Add(3*time.Second), fixture.cwd)
	if got := matcher.transcript(4100012, fixture.sessions); got != rolloutB {
		t.Fatalf("pane B rollout = %q, want %q", got, rolloutB)
	}
	if got := matcher.transcript(4100002, fixture.sessions); got != rolloutA {
		t.Fatalf("pane A rollout after pane B session = %q, want %q", got, rolloutA)
	}
}

// Two Codex trees that start within one creation window cannot be told apart
// by time, so neither may claim the rollout.
func TestCodexRolloutMatcherRejectsSiblingStartedInsideCreationWindow(t *testing.T) {
	fixture := newCodexRolloutFixture(t)
	startA := time.Date(2026, 12, 2, 2, 33, 26, 0, time.UTC)
	startB := startA.Add(time.Second)
	fixture.process(4200002, 1, "codex", startA, fixture.cwd, "/vendor/bin/codex")
	fixture.process(4200012, 1, "codex", startB, fixture.cwd, "/vendor/bin/codex")
	fixture.rollout("shared-window", startA.Add(2*time.Second), fixture.cwd)

	matcher := newCodexRolloutMatcher(fixture.procRoot)
	for _, pid := range []int{4200002, 4200012} {
		if got := matcher.transcript(pid, fixture.sessions); got != "" {
			t.Fatalf("pid %d claimed an ambiguous rollout %q", pid, got)
		}
	}
}
