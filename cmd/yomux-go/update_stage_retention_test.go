// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func updateRetentionStage(t *testing.T, config, id string) string {
	t.Helper()
	if err := os.Chmod(config, 0700); err != nil {
		t.Fatal(err)
	}
	stage := filepath.Join(config, "self-update", strings.Repeat("a", 40), id)
	if id == "preflight" {
		stage = filepath.Join(config, "self-update", id)
	}
	if err := prepareUpdateStage(config, stage); err != nil {
		t.Fatal(err)
	}
	return stage
}

func TestUpdateStageRetentionKeepsLiveRecoveryFailureAndLatestDiagnostics(t *testing.T) {
	config := t.TempDir()
	paths := make(map[string]string)
	for _, id := range []string{"old", "running-binary", "running-cwd", "running-command", "active-job", "recovery", "failed", "phase", "writer", "latest", "preflight"} {
		paths[id] = updateRetentionStage(t, config, id)
	}
	for id, marker := range map[string]string{"recovery": "self-update-supervisor.json", "failed": ".update-failure", "phase": ".update-build-phase", "writer": ".asset-writer"} {
		if err := os.WriteFile(filepath.Join(paths[id], marker), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"old", "latest"} {
		path := filepath.Join(paths[id], "build.log")
		if err := os.WriteFile(path, []byte("diagnostic"), 0600); err != nil {
			t.Fatal(err)
		}
		at := time.Unix(10, 0)
		if id == "latest" {
			at = time.Unix(20, 0)
		}
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
	}
	jobPath := filepath.Join(config, "job.json")
	if err := saveSelfUpdateJob(jobPath, selfUpdateJob{ID: "active-job", TargetSHA: strings.Repeat("a", 40), PreparedStage: paths["active-job"], State: "preparing"}); err != nil {
		t.Fatal(err)
	}
	unowned := filepath.Join(config, "self-update", strings.Repeat("a", 40), "unowned")
	if err := os.Mkdir(unowned, 0700); err != nil {
		t.Fatal(err)
	}
	out, err := retainUpdateStages(config, paths["preflight"], filepath.Join(config, "self-update", strings.Repeat("b", 40), "next"), jobPath, func() ([]string, error) {
		return []string{filepath.Join(paths["running-binary"], "yomux-go"), paths["running-cwd"], "bash -c " + filepath.Join(paths["running-command"], "tools/install.sh")}, nil
	})
	if err != nil || out != paths["preflight"] {
		t.Fatalf("selection=%s err=%v", out, err)
	}
	for id, path := range paths {
		_, err := os.Stat(path)
		if slices.Contains([]string{"old", "failed", "phase", "latest"}, id) {
			if !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("superseded owned stage retained: %v", err)
			}
			if _, err := os.Stat(path + ".owner"); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("superseded owner marker retained")
			}
		} else if err != nil {
			t.Fatalf("protected %s removed: %v", id, err)
		}
	}
	if _, err := os.Stat(unowned); err != nil {
		t.Fatalf("unowned stage touched: %v", err)
	}
	latest, err := os.ReadFile(filepath.Join(config, "self-update-diagnostics", "latest-build.log"))
	if err != nil || string(latest) != "diagnostic" {
		t.Fatalf("latest diagnostic was not retained: %q %v", latest, err)
	}
	failures, err := filepath.Glob(filepath.Join(config, "self-update-diagnostics", "failure-*.log"))
	if err != nil || len(failures) != 2 {
		t.Fatalf("failure markers not retained: %v %v", failures, err)
	}
}

func TestUpdateStageRetentionFailsClosedAndDoesNotOverwriteProtectedPreflight(t *testing.T) {
	for _, reason := range []string{"census", "malformed-job", "running", "recovery", "failure", "latest-log"} {
		t.Run(reason, func(t *testing.T) {
			config := t.TempDir()
			preflight := updateRetentionStage(t, config, "preflight")
			old := updateRetentionStage(t, config, "older")
			alternative := filepath.Join(config, "self-update", strings.Repeat("b", 40), "next")
			jobPath := ""
			census := func() ([]string, error) { return nil, nil }
			if reason == "census" {
				census = func() ([]string, error) { return nil, errors.New("process reference unavailable") }
			} else if reason == "running" {
				census = func() ([]string, error) { return []string{filepath.Join(preflight, "yomux-go")}, nil }
			} else if reason == "malformed-job" {
				jobPath = filepath.Join(config, "job.json")
				if err := os.WriteFile(jobPath, []byte("{broken"), 0600); err != nil {
					t.Fatal(err)
				}
			} else {
				marker := map[string]string{"recovery": "self-update-supervisor.json", "failure": ".update-failure", "latest-log": "build.log"}[reason]
				if err := os.WriteFile(filepath.Join(preflight, marker), []byte("retain"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			selected, err := retainUpdateStages(config, preflight, alternative, jobPath, census)
			protected := !slices.Contains([]string{"failure", "latest-log"}, reason)
			if protected && selected != alternative || !protected && selected != preflight {
				t.Fatalf("selected protected preflight: %s", selected)
			}
			uncertain := slices.Contains([]string{"census", "malformed-job"}, reason)
			if (err != nil) != uncertain {
				t.Fatalf("uncertainty=%v err=%v", uncertain, err)
			}
			if _, err := os.Stat(preflight); err != nil {
				t.Fatalf("protected preflight removed: %v", err)
			}
			if uncertain {
				if _, err := os.Stat(old); err != nil {
					t.Fatalf("incomplete reference inventory removed a stage: %v", err)
				}
			}
		})
	}
}

func TestUpdateStageRetentionNeverReusesProtectedUniqueStage(t *testing.T) {
	config := t.TempDir()
	stage := updateRetentionStage(t, config, "unique-job")
	selected, err := retainUpdateStages(config, stage, stage, "", func() ([]string, error) {
		return []string{filepath.Join(stage, "yomux-go")}, nil
	})
	if err != nil || selected == stage || filepath.Dir(selected) != filepath.Dir(stage) {
		t.Fatalf("protected unique stage selection=%q err=%v", selected, err)
	}
	if _, err := os.Stat(stage); err != nil {
		t.Fatalf("protected unique stage removed: %v", err)
	}
}

func TestAcceptedPreparedPreflightSurvivesRetention(t *testing.T) {
	config := t.TempDir()
	stage := updateRetentionStage(t, config, "preflight")
	job := selfUpdateJob{ID: "123-456", TargetSHA: strings.Repeat("a", 40), State: "preparing", prepared: &preparedSelfUpdate{stage: stage}}
	jobPath := filepath.Join(config, "job.json")
	if err := saveSelfUpdateJob(jobPath, job); err != nil {
		t.Fatal(err)
	}
	if persisted := loadSelfUpdateJob(jobPath); persisted.PreparedStage != stage {
		t.Fatalf("accepted job lost its exact prepared stage: %q", persisted.PreparedStage)
	}
	next := filepath.Join(config, "self-update", strings.Repeat("b", 40), "next-preflight")
	if _, err := retainUpdateStages(config, next, next, jobPath, func() ([]string, error) { return nil, nil }); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stage); err != nil {
		t.Fatalf("accepted job's prepared preflight was removed: %v", err)
	}
}

func TestActiveUpdateRetainsExactFallbackAndLegacyStages(t *testing.T) {
	for _, state := range []string{"preparing", "activating", "restarting"} {
		for _, legacy := range []bool{false, true} {
			t.Run(state+"-"+map[bool]string{false: "exact", true: "legacy"}[legacy], func(t *testing.T) {
				config := t.TempDir()
				stage := updateRetentionStage(t, config, "unrelated-preflight-fallback")
				older := updateRetentionStage(t, config, "older")
				job := selfUpdateJob{ID: "accepted-123", TargetSHA: strings.Repeat("a", 40), State: state}
				if !legacy {
					job.prepared = &preparedSelfUpdate{stage: stage}
				}
				jobPath := filepath.Join(config, "job.json")
				if err := saveSelfUpdateJob(jobPath, job); err != nil {
					t.Fatal(err)
				}
				next := filepath.Join(config, "self-update", strings.Repeat("b", 40), "next")
				if _, err := retainUpdateStages(config, next, next, jobPath, func() ([]string, error) { return nil, nil }); err != nil {
					t.Fatal(err)
				}
				if _, err := os.Stat(stage); err != nil {
					t.Fatalf("active fallback removed: %v", err)
				}
				_, oldErr := os.Stat(older)
				if legacy && oldErr != nil || !legacy && !errors.Is(oldErr, os.ErrNotExist) {
					t.Fatalf("legacy=%v older stage outcome=%v", legacy, oldErr)
				}
			})
		}
	}
}

func TestUpdateStageDiagnosticsStreamLargeLogAndBoundFailureMarkers(t *testing.T) {
	config := t.TempDir()
	stage := updateRetentionStage(t, config, "large-log")
	logPath := filepath.Join(stage, "build.log")
	log, err := os.OpenFile(logPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	const size = 32 << 20
	for _, operation := range []func() error{
		func() error { return log.Truncate(size) },
		func() error { _, err := log.WriteAt([]byte("begin"), 0); return err },
		func() error { _, err := log.WriteAt([]byte("final"), size-5); return err },
		log.Close,
	} {
		if err := operation(); err != nil {
			t.Fatal(err)
		}
	}
	next := filepath.Join(config, "self-update", strings.Repeat("b", 40), "next")
	if _, err := retainUpdateStages(config, next, next, "", func() ([]string, error) { return nil, nil }); err != nil {
		t.Fatal(err)
	}
	copy, err := os.Open(filepath.Join(config, "self-update-diagnostics", "latest-build.log"))
	if err != nil {
		t.Fatal(err)
	}
	defer copy.Close()
	info, err := copy.Stat()
	if err != nil || info.Size() != size || info.Mode().Perm() != 0600 {
		t.Fatalf("retained log metadata=%v err=%v", info, err)
	}
	for _, sample := range []struct {
		offset int64
		want   string
	}{{0, "begin"}, {size / 2, "\x00\x00\x00\x00\x00"}, {size - 5, "final"}} {
		data := make([]byte, len(sample.want))
		if _, err := copy.ReadAt(data, sample.offset); err != nil || string(data) != sample.want {
			t.Fatalf("retained log at %d = %q err=%v", sample.offset, data, err)
		}
	}
	failed := updateRetentionStage(t, config, "oversized-marker")
	if err := os.WriteFile(filepath.Join(failed, ".update-failure"), []byte(strings.Repeat("x", 4097)), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := retainUpdateStages(config, next, next, "", func() ([]string, error) { return nil, nil }); err == nil {
		t.Fatal("oversized failure marker admitted")
	}
	if _, err := os.Stat(failed); err != nil {
		t.Fatalf("unarchived failure stage removed: %v", err)
	}
}

func TestUpdateStageDiagnosticsKeepEachLatestLogAcrossStagesAndPrunes(t *testing.T) {
	for _, sameStage := range []bool{false, true} {
		t.Run(map[bool]string{false: "separate-stages", true: "same-stage"}[sameStage], func(t *testing.T) {
			config := t.TempDir()
			build := updateRetentionStage(t, config, "build-only")
			launch := build
			if !sameStage {
				launch = updateRetentionStage(t, config, "launch-only")
			}
			write := func(stage, name, text string, stamp int64) {
				t.Helper()
				path := filepath.Join(stage, name)
				if err := os.WriteFile(path, []byte(text), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Chtimes(path, time.Unix(stamp, 0), time.Unix(stamp, 0)); err != nil {
					t.Fatal(err)
				}
			}
			write(build, "build.log", "latest build", 10)
			write(launch, "managed-launcher.log", "latest launch", 20)
			next := filepath.Join(config, "self-update", strings.Repeat("b", 40), "next")
			prune := func() {
				t.Helper()
				if _, err := retainUpdateStages(config, next, next, "", func() ([]string, error) { return nil, nil }); err != nil {
					t.Fatal(err)
				}
			}
			prune()
			older := updateRetentionStage(t, config, "late-pruned-older-logs")
			write(older, "build.log", "older build", 5)
			write(older, "managed-launcher.log", "older launch", 15)
			prune()
			for name, text := range map[string]string{"build.log": "latest build", "managed-launcher.log": "latest launch"} {
				path := filepath.Join(config, "self-update-diagnostics", "latest-"+name)
				data, err := os.ReadFile(path)
				if err != nil || string(data) != text {
					t.Fatalf("latest %s=%q err=%v", name, data, err)
				}
				info, err := os.Stat(path)
				stamp := int64(10)
				if name == "managed-launcher.log" {
					stamp = 20
				}
				if err != nil || !info.ModTime().Equal(time.Unix(stamp, 0)) {
					t.Fatalf("lost %s source timestamp: %v %v", name, info, err)
				}
			}
		})
	}
}
