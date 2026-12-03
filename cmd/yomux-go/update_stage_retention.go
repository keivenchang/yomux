// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type updateStageRecord struct {
	path        string
	protected   bool
	diagnostics map[string]time.Time
}

func ownedUpdateStages(config string) ([]updateStageRecord, error) {
	base := filepath.Join(config, "self-update")
	entries, err := os.ReadDir(base)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if err := privateUpdatePath(base, true); err != nil {
		return nil, err
	}
	paths := []string{}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		path := filepath.Join(base, entry.Name())
		if entry.Name() == "preflight" {
			paths = append(paths, path)
			continue
		}
		children, err := os.ReadDir(path)
		if err != nil {
			return nil, err
		}
		for _, child := range children {
			if child.IsDir() {
				paths = append(paths, filepath.Join(path, child.Name()))
			}
		}
	}
	stages := []updateStageRecord{}
	for _, path := range paths {
		if validateUpdateStage(path) != nil {
			continue // Unowned or redirected paths are never deletion candidates.
		}
		stage := updateStageRecord{path: path, diagnostics: make(map[string]time.Time)}
		for _, marker := range []string{".asset-writer", "self-update-supervisor.json"} {
			if _, err := os.Lstat(filepath.Join(path, marker)); err == nil {
				stage.protected = true
			} else if !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
		}
		for _, log := range []string{"build.log", "managed-launcher.log"} {
			info, err := os.Lstat(filepath.Join(path, log))
			if err == nil {
				stage.diagnostics[log] = info.ModTime()
			} else if err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
		}
		stages = append(stages, stage)
	}
	return stages, nil
}

// Recovery and live process references retain their complete stage. Retired stages' failure
// markers and newest logs are copied to the separate diagnostics owner before any reset/removal.
func retainedUpdateStages(stages []updateStageRecord, references []string, job selfUpdateJob) map[string]bool {
	retained := make(map[string]bool)
	for _, stage := range stages {
		keep := stage.protected
		for _, reference := range references {
			keep = keep || strings.Contains(reference, stage.path)
		}
		keep = keep || job.LauncherLog != "" && strings.Contains(job.LauncherLog, stage.path)
		if job.State == "preparing" || job.State == "activating" || job.State == "restarting" {
			// Older active job records have no exact stage. Keep everything until that job ends.
			keep = keep || job.PreparedStage == "" || stage.path == filepath.Clean(job.PreparedStage)
			keep = keep || stage.path == filepath.Join(filepath.Dir(filepath.Dir(stage.path)), job.TargetSHA, job.ID)
			keep = keep || filepath.Base(filepath.Dir(stage.path)) == job.TargetSHA && job.ID != "" && strings.HasPrefix(filepath.Base(stage.path), job.ID+"-")
			keep = keep || filepath.Base(stage.path) == "preflight" && strings.HasPrefix(job.ID, "preflight-")
		}
		retained[stage.path] = keep
	}
	return retained
}

func archiveUpdateStageDiagnostics(config string, stages []updateStageRecord, retained map[string]bool) error {
	destination := filepath.Join(config, "self-update-diagnostics")
	if err := ensurePrivateUpdateParents(config, destination); err != nil {
		return err
	}
	latest := make(map[string]time.Time)
	latestSource := make(map[string]string)
	for _, name := range []string{"build.log", "managed-launcher.log"} {
		path := filepath.Join(destination, "latest-"+name)
		info, err := os.Lstat(path)
		if err == nil {
			if err := privateUpdatePath(path, false); err != nil {
				return err
			}
			latest[name] = info.ModTime()
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	for _, stage := range stages {
		if retained[stage.path] {
			continue
		}
		for name, at := range stage.diagnostics {
			if at.After(latest[name]) {
				latest[name], latestSource[name] = at, stage.path
			}
		}
	}
	for _, stage := range stages {
		if retained[stage.path] {
			continue
		}
		for _, name := range []string{".update-build-phase", ".update-failure", "build.log", "managed-launcher.log"} {
			failure := strings.HasPrefix(name, ".update-")
			if !failure && latestSource[name] != stage.path {
				continue
			}
			path := filepath.Join(stage.path, name)
			info, err := os.Lstat(path)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return err
			}
			stat, ok := info.Sys().(*syscall.Stat_t)
			if !ok || !info.Mode().IsRegular() || stat.Uid != uint32(os.Getuid()) || stat.Nlink != 1 {
				return fmt.Errorf("update diagnostic is not an owned regular file: %s", path)
			}
			if err := ensurePrivateUpdateParents(config, destination); err != nil {
				return err
			}
			if !failure {
				output := filepath.Join(destination, "latest-"+name)
				if err := copyAtomic(path, output, 0600); err != nil {
					return err
				}
				if err := os.Chtimes(output, info.ModTime(), info.ModTime()); err != nil {
					return err
				}
				continue
			}
			marker, err := os.Open(path)
			if err != nil {
				return err
			}
			data, readErr := io.ReadAll(io.LimitReader(marker, 4097))
			if err := errors.Join(readErr, marker.Close()); err != nil {
				return err
			}
			if len(data) > 4096 {
				return fmt.Errorf("update failure marker exceeds 4096 bytes: %s", path)
			}
			identity := sha256.Sum256([]byte(fmt.Sprintf("%s:%d", path, info.ModTime().UnixNano())))
			output := fmt.Sprintf("failure-%x.log", identity[:12])
			data = append([]byte("Source: "+path+"\n"), data...)
			if err := writeAtomicFile(filepath.Join(destination, output), data); err != nil {
				return err
			}
		}
	}
	return nil
}

// An incomplete process census forbids pruning and preflight reuse. Darwin stays conservative
// until its executable/cwd/argument census has native qualification.
func updateStageProcessReferences() ([]string, error) {
	if runtime.GOOS != "linux" {
		return nil, fmt.Errorf("update-stage process census is not qualified on %s", runtime.GOOS)
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	references := []string{}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 {
			continue
		}
		info, err := entry.Info()
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok {
			return nil, errors.New("process owner is unavailable")
		}
		if stat.Uid != uint32(os.Getuid()) {
			continue
		}
		identity, executable, err := nativeProcessProof(pid)
		if errors.Is(err, os.ErrNotExist) {
			// Dead/zombie processes have no executable and cannot hold a running stage.
			continue
		}
		if err != nil {
			return nil, err
		}
		cwd, cwdErr := os.Readlink(filepath.Join("/proc", entry.Name(), "cwd"))
		args, argsErr := nativeProcessArguments(pid)
		after, _, proofErr := nativeProcessProof(pid)
		if errors.Is(proofErr, os.ErrNotExist) {
			continue
		}
		if err := errors.Join(cwdErr, argsErr, proofErr); err != nil {
			return nil, err
		}
		if after != identity {
			return nil, errors.New("process generation changed during stage census")
		}
		references = append(references, executable, cwd)
		references = append(references, args...)
	}
	return references, nil
}

// retainUpdateStages chooses a private alternative rather than overwriting a protected preflight.
// Nothing is deleted until both ownership and a complete live-reference census have been checked.
func retainUpdateStages(config, requested, alternative, jobPath string, census func() ([]string, error)) (string, error) {
	if _, err := os.Lstat(alternative); err == nil || alternative == requested {
		alternative += "-" + rand.Text()
	} else if !errors.Is(err, os.ErrNotExist) {
		return alternative, err
	}
	stages, err := ownedUpdateStages(config)
	if err != nil {
		return alternative, err
	}
	if len(stages) == 0 {
		return requested, nil
	}
	references, err := census()
	if err != nil {
		return alternative, err
	}
	job := selfUpdateJob{}
	if jobPath != "" {
		data, err := os.ReadFile(jobPath)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return alternative, err
		}
		if err == nil {
			if err := json.Unmarshal(data, &job); err != nil {
				return alternative, err
			}
		}
	}
	retained := retainedUpdateStages(stages, references, job)
	selected := requested
	if retained[requested] {
		selected = alternative
	}
	if err := archiveUpdateStageDiagnostics(config, stages, retained); err != nil {
		return alternative, err
	}
	for _, stage := range stages {
		if stage.path == selected || retained[stage.path] {
			continue
		}
		if err := validateUpdateStage(stage.path); err != nil {
			return selected, err
		}
		if err := os.RemoveAll(stage.path); err != nil {
			return selected, err
		}
		if err := os.Remove(stage.path + ".owner"); err != nil {
			return selected, err
		}
	}
	return selected, nil
}
