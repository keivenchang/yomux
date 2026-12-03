// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package finder

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestGitHistoryWorktreeStatusPreservesLiteralFilenameModificationTimes(t *testing.T) {
	for _, fixture := range []struct {
		label  string
		name   string
		rename bool
	}{
		{"leading-space", " leading", false},
		{"trailing-space", "trailing ", false},
		{"quoted", `"quoted"`, false},
		{"literal-arrow", "arrow -> target", false},
		{"renamed-arrow", "renamed -> target", true},
	} {
		t.Run(fixture.label, func(t *testing.T) {
			root, _ := newCommittedTestRepo(t)
			original := fixture.name
			if fixture.rename {
				original = "original"
			}
			path := filepath.Join(root, original)
			if err := os.WriteFile(path, []byte("original\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			for _, args := range [][]string{
				{"-C", root, "add", "--", original},
				{"-C", root, "commit", "-qm", "literal filename"},
			} {
				if output, err := exec.Command("git", args...).CombinedOutput(); err != nil {
					t.Fatalf("git %v: %v (%s)", args, err, output)
				}
			}
			if fixture.rename {
				if output, err := exec.Command("git", "-C", root, "mv", "--", original, fixture.name).CombinedOutput(); err != nil {
					t.Fatalf("git mv: %v (%s)", err, output)
				}
				path = filepath.Join(root, fixture.name)
			}
			if err := os.WriteFile(path, []byte("modified\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			stamp := time.Unix(1_700_000_123, 0)
			if err := os.Chtimes(path, stamp, stamp); err != nil {
				t.Fatal(err)
			}
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			service, err := New(root, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer service.Close()
			history, finderErr := service.GitHistory(context.Background(), root, "10", "")
			if finderErr != nil {
				t.Fatal(finderErr)
			}
			status := history["worktree_status"].(map[string]any)
			entries := status["entries"].([]map[string]any)
			if status["available"] != true || status["dirty"] != true || len(entries) != 1 || entries[0]["path"] != fixture.name {
				t.Fatalf("literal worktree filename %q: %#v", fixture.name, status)
			}
			if fixture.rename && entries[0]["old_path"] != original {
				t.Fatalf("rename source for %q: %#v", fixture.name, entries[0])
			}
			if status["modified_at"] != info.ModTime().Unix() {
				t.Fatalf("literal worktree filename %q modification time = %#v, want %d", fixture.name, status["modified_at"], info.ModTime().Unix())
			}
		})
	}
}
