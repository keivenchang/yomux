// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/keivenchang/yomux/internal/stats"
)

// Codex CLI 0.172.0 attached to the shared app-server holds no descriptor for
// its rollout. Tabber then had no transcript for the pane: no time, no AI
// summary, and a recency sort near the bottom. The pane must resolve the one
// rollout its process start created in its cwd.
func TestAgentTranscriptMatchesCodexRolloutWithoutOpenDescriptor(t *testing.T) {
	base := t.TempDir()
	sessions := filepath.Join(base, "sessions")
	cwd := filepath.Join(base, "tools", "mockers")
	if err := os.MkdirAll(cwd, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("YOLOMUX_CODEX_TRANSCRIPT_ROOT", sessions)
	child := exec.Command("sleep", "300")
	child.Dir = cwd
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = child.Process.Kill()
		_ = child.Wait()
	})
	process, err := stats.CurrentPlatformAgentStatusProcess(context.Background(), child.Process.Pid)
	if err != nil || process.StartedAt <= 0 {
		t.Fatalf("process start for %d = %#v, %v", child.Process.Pid, process, err)
	}
	created := time.Unix(0, int64(process.StartedAt*1e9)).Add(2526 * time.Millisecond)
	day := created.In(time.Local)
	dir := filepath.Join(sessions, day.Format("2006"), day.Format("01"), day.Format("02"))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	sessionID := "01a23499-8e9e-7610-85fb-778e0e0646a9"
	rollout := filepath.Join(dir, "rollout-"+day.Format("2006-01-02T15-04-05")+"-"+sessionID+".jsonl")
	meta := fmt.Sprintf(`{"timestamp":%q,"type":"session_meta","payload":{"id":%q,"session_id":%q,"timestamp":%q,"cwd":%q,"originator":"codex-tui","cli_version":"0.172.0"}}`+"\n",
		created.Add(11*time.Second).UTC().Format(time.RFC3339Nano), sessionID, sessionID, created.UTC().Format(time.RFC3339Nano), cwd)
	if err := os.WriteFile(rollout, []byte(meta), 0o644); err != nil {
		t.Fatal(err)
	}

	gotID, gotPath, gotCWD := (&server{}).agentTranscriptWithCommand("codex", child.Process.Pid, cwd, "", "codex")
	if gotPath != rollout || gotID != sessionID || gotCWD != cwd {
		t.Fatalf("agentTranscriptWithCommand = (%q, %q, %q), want (%q, %q, %q)", gotID, gotPath, gotCWD, sessionID, rollout, cwd)
	}
}
