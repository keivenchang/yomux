// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/keivenchang/yomux/internal/finder"
	"github.com/keivenchang/yomux/internal/productenv"
	"github.com/keivenchang/yomux/internal/stats"
	"github.com/keivenchang/yomux/internal/tailfile"
)

const (
	maxContextTranscriptBytes = maxContextTranscriptLines * 64 * 1024
	maxContextItemText        = 5000
	maxToolItemText           = 2200
	maxCompactTranscriptItems = 200
	maxProcEntries            = 4096
	maxTranscriptEntries      = 512
	maxContextTranscriptLines = 5000
)

func splitTmuxFields(line string) []string {
	// tmux commands, paths, and window names may contain '|'; tabs are the
	// established field boundary used by the inventory readers.
	return strings.Split(line, "\t")
}

type goGitSnapshot struct {
	Root           string
	Branch         string
	Head           string
	HeadSHA        string
	Upstream       string
	DirtyCount     int
	Ahead          any
	Behind         any
	HostedRemote   map[string]string
	HostedUpstream map[string]string
}

type procEntry struct {
	PID        int
	PPID       int
	Command    string
	Executable string
	Identity   string
	CPUSeconds float64
	RSSBytes   uint64
}

type processEntryIndex struct {
	byPID                    map[int]procEntry
	children                 map[int][]procEntry
	agentKindByPID           map[int]string
	allowPaneCommandFallback bool
}

func indexProcessEntries(processes []procEntry) *processEntryIndex {
	index := &processEntryIndex{
		byPID:                    make(map[int]procEntry, len(processes)),
		children:                 make(map[int][]procEntry),
		allowPaneCommandFallback: true,
	}
	agentProcesses := make([]stats.AgentProcess, 0, len(processes))
	for _, process := range processes {
		index.byPID[process.PID] = process
		index.children[process.PPID] = append(index.children[process.PPID], process)
		agentProcesses = append(agentProcesses, stats.AgentProcess{
			PID: process.PID, PPID: process.PPID, Command: process.Command, Executable: process.Executable,
		})
	}
	index.agentKindByPID = stats.ClassifyAgentProcesses(agentProcesses)
	return index
}

func runGitMetadata(path string, args ...string) (string, bool) {
	if strings.TrimSpace(path) == "" {
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	defer cancel()
	commandArgs := append([]string{"-C", path}, args...)
	command := exec.CommandContext(ctx, "git", commandArgs...)
	command.Env = finder.GitReadEnvironment()
	output, err := command.Output()
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(string(output)), true
}

func gitSnapshotForPath(path string) (goGitSnapshot, bool) {
	root, ok := runGitMetadata(path, "rev-parse", "--show-toplevel")
	if !ok || root == "" {
		return goGitSnapshot{}, false
	}
	snapshot := goGitSnapshot{Root: filepath.Clean(root), Ahead: nil, Behind: nil}
	snapshot.Branch, _ = runGitMetadata(path, "symbolic-ref", "--short", "HEAD")
	snapshot.HeadSHA, _ = runGitMetadata(path, "rev-parse", "HEAD")
	snapshot.Head, _ = runGitMetadata(path, "show", "-s", "--format=%s", "HEAD")
	snapshot.Upstream, _ = runGitMetadata(path, "rev-parse", "--abbrev-ref", "@{upstream}")
	if raw, ok := runGitMetadata(root, "config", "--local", "--get", "remote.origin.url"); ok {
		snapshot.HostedRemote = finder.HostedGitRemoteURL(raw)
	}
	if raw, ok := runGitMetadata(root, "config", "--local", "--get", "remote.upstream.url"); ok {
		snapshot.HostedUpstream = finder.HostedGitRemoteURL(raw)
		if snapshot.HostedRemote == nil {
			snapshot.HostedRemote = snapshot.HostedUpstream
		}
	}
	if status, statusOK := runGitMetadata(path, "status", "--porcelain"); statusOK && status != "" {
		snapshot.DirtyCount = len(strings.Split(status, "\n"))
	}
	if snapshot.Upstream != "" {
		if counts, countsOK := runGitMetadata(path, "rev-list", "--left-right", "--count", snapshot.Upstream+"...HEAD"); countsOK {
			fields := strings.Fields(counts)
			if len(fields) == 2 {
				behind, behindErr := strconv.Atoi(fields[0])
				ahead, aheadErr := strconv.Atoi(fields[1])
				if behindErr == nil && aheadErr == nil {
					snapshot.Behind, snapshot.Ahead = behind, ahead
				}
			}
		}
	}
	return snapshot, true
}

func goGraphID(kind, value string) string {
	// Graph identifiers are only internal joins. Keep them stable within a host while avoiding
	// embedding arbitrary filesystem/session text into object keys consumed by the browser.
	var hash uint64 = 1469598103934665603
	for _, character := range kind + "\x1f" + value {
		hash ^= uint64(character)
		hash *= 1099511628211
	}
	return fmt.Sprintf("go:%s:%x", kind, hash)
}

func emptyGoWorkGraph(generation uint64) map[string]any {
	return map[string]any{
		"version": 1, "loading": false, "generation": generation,
		"tmux_sessions": map[string]any{}, "tmux_windows": map[string]any{}, "tmux_panes": map[string]any{},
		"runtime_actors": map[string]any{}, "path_observations": map[string]any{},
		"git_worktrees": map[string]any{}, "local_repositories": map[string]any{}, "hosted_repositories": map[string]any{},
		"local_branches": map[string]any{}, "pull_requests": map[string]any{}, "linear_issues": map[string]any{},
		"worktree_branch_activity": map[string]any{},
	}
}

func appendStringValue(values map[string]any, key, value string) {
	items, _ := values[key].([]string)
	if value != "" {
		for _, existing := range items {
			if existing == value {
				return
			}
		}
		values[key] = append(items, value)
	}
}

func (s *server) sessionWorkGraph(session string, info map[string]any, generation uint64) map[string]any {
	return s.sessionWorkGraphWithGitCache(session, info, generation, map[string]goGitSnapshotResult{})
}

type goGitSnapshotResult struct {
	snapshot  goGitSnapshot
	available bool
}

func (s *server) gitSnapshot(path string) (goGitSnapshot, bool) {
	if s.gitMetadataSnapshotFn != nil {
		return s.gitMetadataSnapshotFn(path)
	}
	return gitSnapshotForPath(path)
}

func gitWorktreePathHint(path string) string {
	resolved, err := filepath.Abs(path)
	if err != nil {
		return filepath.Clean(path)
	}
	if realPath, err := filepath.EvalSymlinks(resolved); err == nil {
		resolved = realPath
	}
	for candidate := filepath.Clean(resolved); ; candidate = filepath.Dir(candidate) {
		if _, err := os.Stat(filepath.Join(candidate, ".git")); err == nil {
			return candidate
		}
		parent := filepath.Dir(candidate)
		if parent == candidate {
			return filepath.Clean(resolved)
		}
	}
}

func (s *server) sessionWorkGraphWithGitCache(session string, info map[string]any, generation uint64, gitCache map[string]goGitSnapshotResult) map[string]any {
	graph := emptyGoWorkGraph(generation)
	sessionID := goGraphID("tmux-session", session)
	tmuxSessions := graph["tmux_sessions"].(map[string]any)
	tmuxWindows := graph["tmux_windows"].(map[string]any)
	tmuxPanes := graph["tmux_panes"].(map[string]any)
	runtimeActors := graph["runtime_actors"].(map[string]any)
	observations := graph["path_observations"].(map[string]any)
	worktrees := graph["git_worktrees"].(map[string]any)
	repositories := graph["local_repositories"].(map[string]any)
	branches := graph["local_branches"].(map[string]any)

	tmuxSessions[sessionID] = map[string]any{
		"id": sessionID, "name": session, "tmux_window_ids": []string{}, "tmux_pane_ids": []string{}, "runtime_actor_ids": []string{}, "path_observation_ids": []string{},
	}
	observePath := func(target, paneID, path, actorID, source string) string {
		observationID := goGraphID("path-observation", session+"|"+target+"|"+path)
		observation := map[string]any{"id": observationID, "path": path, "path_snapshot": path, "exists": true, "source": source, "priority": 10, "tmux_pane_id": paneID, "runtime_actor_id": nil, "git_worktree_id": nil}
		if actorID != "" {
			observation["runtime_actor_id"] = actorID
		}
		observations[observationID] = observation
		appendStringValue(tmuxSessions[sessionID].(map[string]any), "path_observation_ids", observationID)

		cacheKey := gitWorktreePathHint(path)
		result, cached := gitCache[cacheKey]
		if !cached {
			result.snapshot, result.available = s.gitSnapshot(cacheKey)
			gitCache[cacheKey] = result
		}
		if !result.available {
			return observationID
		}
		snapshot := result.snapshot
		worktreeID := goGraphID("git-worktree", snapshot.Root)
		repositoryID := goGraphID("local-repository", snapshot.Root)
		branchID := goGraphID("local-branch", snapshot.Root+"|"+snapshot.Branch)
		if _, exists := repositories[repositoryID]; !exists {
			repositories[repositoryID] = map[string]any{"id": repositoryID, "common_git_dir": filepath.Join(snapshot.Root, ".git"), "git_worktree_ids": []string{}, "local_branch_ids": []string{}, "hosted_repository_id": nil}
		}
		if _, exists := worktrees[worktreeID]; !exists {
			worktrees[worktreeID] = map[string]any{
				"id": worktreeID, "root": snapshot.Root, "git_dir": filepath.Join(snapshot.Root, ".git"), "kind": "worktree",
				"local_repository_id": repositoryID, "hosted_repository_id": nil, "current_branch_id": branchID,
				"branch_activity_ids": []string{}, "path_observation_ids": []string{}, "pull_request_ids": []string{},
				"activity_priority": 10, "has_actor_cwd": false, "activity_ts": 0, "activity_source": "",
				"has_current_pull_request": false, "has_ranked_pull_request": false,
				"git": map[string]any{"root": snapshot.Root, "cwd": path, "branch": snapshot.Branch, "head": snapshot.Head, "head_sha": snapshot.HeadSHA, "upstream": snapshot.Upstream, "dirty_count": snapshot.DirtyCount, "ahead": snapshot.Ahead, "behind": snapshot.Behind},
			}
			appendStringValue(repositories[repositoryID].(map[string]any), "git_worktree_ids", worktreeID)
		}
		appendStringValue(worktrees[worktreeID].(map[string]any), "path_observation_ids", observationID)
		observation["git_worktree_id"] = worktreeID
		if _, exists := branches[branchID]; !exists {
			branches[branchID] = map[string]any{"id": branchID, "local_repository_id": repositoryID, "name": snapshot.Branch, "sha": snapshot.HeadSHA, "head_sha": snapshot.HeadSHA, "subject": snapshot.Head, "current": true, "remote": false, "checked_out_worktree_ids": []string{worktreeID}, "pull_request_ids": []string{}, "linear_issue_ids": []string{}, "updated_ts": 0}
			s.addHostedBranchMetadata(graph, snapshot, repositories[repositoryID].(map[string]any), worktrees[worktreeID].(map[string]any), branches[branchID].(map[string]any))
			appendStringValue(repositories[repositoryID].(map[string]any), "local_branch_ids", branchID)
		}
		return observationID
	}
	panes, _ := info["panes"].([]map[string]any)
	paneIDs := map[string]string{}
	inheritedPaths := map[string]string{}
	for _, pane := range panes {
		target, _ := pane["target"].(string)
		window, _ := pane["window"].(string)
		path, _ := pane["current_path"].(string)
		paneID := goGraphID("tmux-pane", session+"|"+target)
		windowID := goGraphID("tmux-window", session+"|"+window)
		paneIDs[target] = paneID
		node := map[string]any{
			"id": paneID, "target": target, "pane_id": target, "index": pane["pane"], "current_path": path,
			"command": pane["command"], "pid": pane["pid"], "active": pane["active"], "window_active": pane["window_active"],
			"tmux_window_id": windowID, "runtime_actor_ids": []string{}, "path_observation_ids": []string{},
		}
		tmuxPanes[paneID] = node
		if _, exists := tmuxWindows[windowID]; !exists {
			tmuxWindows[windowID] = map[string]any{"id": windowID, "tmux_session_id": sessionID, "index": window, "name": pane["window_name"], "tmux_pane_ids": []string{}}
			appendStringValue(tmuxSessions[sessionID].(map[string]any), "tmux_window_ids", windowID)
		}
		appendStringValue(tmuxWindows[windowID].(map[string]any), "tmux_pane_ids", paneID)
		appendStringValue(tmuxSessions[sessionID].(map[string]any), "tmux_pane_ids", paneID)

		startPath, _ := pane["start_path"].(string)
		if s.root != "" && session != filepath.Base(s.root) &&
			filepath.Clean(startPath) == filepath.Clean(s.root) {
			inheritedPaths[target] = filepath.Clean(startPath)
		}
		projectPath, _ := pane["project_path"].(string)
		if filepath.IsAbs(projectPath) {
			if directory, err := os.Stat(projectPath); err == nil && directory.IsDir() {
				projectPath = filepath.Clean(projectPath)
				node["project_path"] = projectPath
				appendStringValue(node, "path_observation_ids", observePath(target, paneID, projectPath, "", "window-project"))
			}
		}
		if filepath.Clean(path) == inheritedPaths[target] {
			// The service checkout is the default spawn directory. Require an independent
			// observation or an explicit window association to treat it as this window's work.
			if node["project_path"] == nil {
				node["project_path"] = ""
			}
		} else if path != "" && filepath.Clean(path) != node["project_path"] {
			appendStringValue(node, "path_observation_ids", observePath(target, paneID, filepath.Clean(path), "", "pane-cwd"))
		}
	}

	agents, _ := info["agents"].([]map[string]any)
	claimed := map[string]bool{}
	for _, agent := range agents {
		target, _ := agent["pane_target"].(string)
		paneID := paneIDs[target]
		if paneID == "" {
			continue
		}
		claimed[target] = true
		actorID := goGraphID("runtime-actor", session+"|"+target+"|agent")
		runtimeActors[actorID] = map[string]any{"id": actorID, "tmux_pane_id": paneID, "kind": agent["kind"], "pid": agent["pid"], "command": agent["command"], "cwd": agent["cwd"], "status": agent["status"], "agent_session_id": agent["session_id"], "transcript": agent["transcript"], "error": agent["error"], "path_observation_ids": []string{}}
		appendStringValue(tmuxPanes[paneID].(map[string]any), "runtime_actor_ids", actorID)
		appendStringValue(tmuxSessions[sessionID].(map[string]any), "runtime_actor_ids", actorID)
		actorPath, _ := agent["cwd"].(string)
		if !filepath.IsAbs(actorPath) {
			continue
		}
		actorPath = filepath.Clean(actorPath)
		observationID := goGraphID("path-observation", session+"|"+target+"|"+actorPath)
		if observations[observationID] == nil && actorPath != inheritedPaths[target] {
			if directory, err := os.Stat(actorPath); err == nil && directory.IsDir() {
				observationID = observePath(target, paneID, actorPath, actorID, "actor-cwd")
			}
		}
		if observation, ok := observations[observationID].(map[string]any); ok {
			appendStringValue(runtimeActors[actorID].(map[string]any), "path_observation_ids", observationID)
			observation["runtime_actor_id"] = actorID
			worktreeID, _ := observation["git_worktree_id"].(string)
			if worktree := worktrees[worktreeID]; worktree != nil {
				worktree.(map[string]any)["has_actor_cwd"] = true
			}
		}
	}
	for target, paneID := range paneIDs {
		if claimed[target] {
			continue
		}
		actorID := goGraphID("runtime-actor", session+"|"+target+"|shell")
		runtimeActors[actorID] = map[string]any{"id": actorID, "tmux_pane_id": paneID, "kind": "shell", "pid": tmuxPanes[paneID].(map[string]any)["pid"], "command": tmuxPanes[paneID].(map[string]any)["command"], "cwd": tmuxPanes[paneID].(map[string]any)["current_path"], "status": nil, "agent_session_id": nil, "transcript": nil, "error": nil, "path_observation_ids": []string{}}
		appendStringValue(tmuxPanes[paneID].(map[string]any), "runtime_actor_ids", actorID)
		appendStringValue(tmuxSessions[sessionID].(map[string]any), "runtime_actor_ids", actorID)
		for _, observationID := range tmuxPanes[paneID].(map[string]any)["path_observation_ids"].([]string) {
			if observations[observationID].(map[string]any)["source"] == "pane-cwd" {
				appendStringValue(runtimeActors[actorID].(map[string]any), "path_observation_ids", observationID)
			}
		}
	}
	return graph
}

func agentKindFromCommand(command string) string {
	fields := strings.Fields(command)
	if len(fields) == 0 {
		return ""
	}
	first := strings.ToLower(filepath.Base(strings.Trim(fields[0], "\"'")))
	switch first {
	case "claude", "codex", "opencode":
		return first
	}
	if first != "node" && first != "nodejs" && first != "python" && first != "python3" {
		return ""
	}
	for _, raw := range fields[1:] {
		word := strings.Trim(raw, "\"'")
		if !strings.ContainsRune(word, '/') {
			continue
		}
		switch base := strings.ToLower(filepath.Base(word)); base {
		case "claude", "codex", "opencode":
			return base
		case "claude.py", "codex.py", "opencode.py":
			if strings.Contains(" "+strings.Join(fields, " ")+" ", " --mock ") {
				return strings.TrimSuffix(base, ".py")
			}
		}
	}
	return ""
}

func processCommand(pid int) string {
	if pid <= 0 {
		return ""
	}
	data, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "cmdline"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(strings.ReplaceAll(string(data), "\x00", " "))
}

func processParent(pid int) int {
	data, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "status"))
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(data), "\n") {
		if !strings.HasPrefix(line, "PPid:") {
			continue
		}
		parent, _ := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(line, "PPid:")))
		return parent
	}
	return 0
}

func processEntries() ([]procEntry, error) {
	if runtime.GOOS == "darwin" {
		return processEntriesFromDarwinInventory(stats.DarwinProcessInventory)
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	processes := make([]procEntry, 0)
	for _, entry := range entries {
		if len(processes) >= maxProcEntries {
			break
		}
		pid, parseErr := strconv.Atoi(entry.Name())
		if parseErr != nil || pid <= 0 {
			continue
		}
		command := processCommand(pid)
		if command == "" {
			continue
		}
		executable, _ := os.Readlink(filepath.Join("/proc", entry.Name(), "exe"))
		processes = append(processes, procEntry{PID: pid, PPID: processParent(pid), Command: command, Executable: executable})
	}
	return processes, nil
}

func processEntriesFromDarwinInventory(inventory func() ([]stats.DarwinProcess, error)) ([]procEntry, error) {
	rows, err := inventory()
	if err != nil {
		return nil, err
	}
	result := make([]procEntry, 0, len(rows))
	for _, row := range rows {
		result = append(result, procEntry{PID: row.PID, PPID: row.PPID, Command: row.Command, Executable: row.Executable, Identity: row.Identity, CPUSeconds: row.CPUSeconds, RSSBytes: row.RSSBytes})
	}
	return result, nil
}

// descendantProcessEntries walks Linux's per-process children files instead
// of scanning every process on the machine. The Go Daemons panel only needs
// descendants of this server; a machine-wide roster here duplicated the much
// more expensive agent inventory scan and was a major avoidable contributor to
// high CPU while /api/system-status was polled.
func descendantProcessEntries(rootPID int) ([]procEntry, error) {
	if runtime.GOOS == "darwin" {
		return darwinDescendantProcessEntries(rootPID)
	}
	if rootPID <= 0 || runtime.GOOS != "linux" {
		return nil, errors.New("descendant process walk unavailable")
	}
	queue := []int{rootPID}
	seen := map[int]bool{rootPID: true}
	result := make([]procEntry, 0)
	for len(queue) > 0 && len(result) < maxProcEntries {
		parent := queue[0]
		queue = queue[1:]
		children, err := processChildren(parent)
		if err != nil {
			if parent == rootPID {
				return nil, err
			}
			continue
		}
		for _, pid := range children {
			if pid <= 0 || seen[pid] {
				continue
			}
			seen[pid] = true
			command := processCommand(pid)
			executable, _ := os.Readlink(filepath.Join("/proc", strconv.Itoa(pid), "exe"))
			if command != "" {
				result = append(result, procEntry{PID: pid, PPID: parent, Command: command, Executable: executable})
			}
			queue = append(queue, pid)
			if len(result) >= maxProcEntries {
				break
			}
		}
	}
	return result, nil
}

func processChildren(pid int) ([]int, error) {
	data, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "task", strconv.Itoa(pid), "children"))
	if err != nil {
		return nil, err
	}
	return parseProcessChildren(string(data)), nil
}

func parseProcessChildren(text string) []int {
	fields := strings.Fields(text)
	children := make([]int, 0, len(fields))
	for _, field := range fields {
		child, parseErr := strconv.Atoi(field)
		if parseErr == nil && child > 0 {
			children = append(children, child)
		}
	}
	return children
}

func (s *server) paneAgentProcess(panePID int, paneCommand string) (string, int, string, string) {
	if s.processEntriesFn == nil {
		if kind := agentKindFromCommand(paneCommand); kind != "" {
			return kind, panePID, paneCommand, ""
		}
		return "", 0, "", ""
	}
	processes, err := s.processEntriesFn()
	if err != nil {
		return "", 0, "", ""
	}
	return paneAgentProcessFromIndex(panePID, paneCommand, indexProcessEntries(processes))
}

func paneAgentProcessFromIndex(panePID int, paneCommand string, processIndex *processEntryIndex) (string, int, string, string) {
	if processIndex == nil {
		if kind := agentKindFromCommand(paneCommand); kind != "" {
			return kind, panePID, paneCommand, ""
		}
		return "", 0, "", ""
	}
	if process, ok := processIndex.byPID[panePID]; ok {
		if kind := processIndex.agentKindByPID[process.PID]; kind != "" {
			return kind, process.PID, process.Command, process.Executable
		}
	} else if processIndex.allowPaneCommandFallback {
		if kind := agentKindFromCommand(paneCommand); kind != "" {
			return kind, panePID, paneCommand, ""
		}
	}
	queue := append([]procEntry(nil), processIndex.children[panePID]...)
	seen := make(map[int]struct{}, len(processIndex.byPID))
	seen[panePID] = struct{}{}
	for len(queue) > 0 {
		process := queue[0]
		queue = queue[1:]
		if _, visited := seen[process.PID]; visited {
			continue
		}
		seen[process.PID] = struct{}{}
		if kind := processIndex.agentKindByPID[process.PID]; kind != "" {
			return kind, process.PID, process.Command, process.Executable
		}
		queue = append(queue, processIndex.children[process.PID]...)
	}
	return "", 0, "", ""
}

// tmux signal rows expose pane_current_command, which is only the shell's
// short label.  Codex's launcher is commonly reported as "node" even though
// its child command is the real Codex entry point.  Reuse the same bounded
// process-tree identity check as session metadata so the signal state can
// drive the green working marker for wrapped Codex panes too.
func (s *server) tmuxSignalPaneAgent(panePID int, paneCommand string) (string, int, string) {
	kind, pid, command, _ := s.paneAgentProcess(panePID, paneCommand)
	if kind != "claude" && kind != "codex" {
		return "", 0, ""
	}
	return kind, pid, command
}

func transcriptRoot(kind string) string {
	if kind == "claude" {
		if root := strings.TrimSpace(productenv.Value("CLAUDE_TRANSCRIPT_ROOT")); root != "" {
			return root
		}
		home, _ := os.UserHomeDir()
		return filepath.Join(home, ".claude", "projects")
	}
	if kind == "opencode" {
		return ""
	}
	if root := strings.TrimSpace(productenv.Value("CODEX_TRANSCRIPT_ROOT")); root != "" {
		return root
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".codex", "sessions")
}

type transcriptIdentity struct {
	CWD, SessionID string
	Valid          bool
}

var transcriptIdentityRecord = tailfile.RegisterProjection(func(_ []byte, record map[string]any) transcriptIdentity {
	if record == nil {
		return transcriptIdentity{}
	}
	identity := transcriptIdentity{CWD: stringValue(record["cwd"]), Valid: true}
	payload, _ := record["payload"].(map[string]any)
	if identity.CWD == "" {
		identity.CWD = stringValue(payload["cwd"])
	}
	if record["type"] == "session_meta" {
		identity.SessionID = stringValue(payload["id"])
	}
	return identity
})

func (s *server) transcriptIdentity(path string, records int) transcriptIdentity {
	file, err := os.Open(path)
	if err != nil {
		return transcriptIdentity{}
	}
	defer file.Close()
	snapshot, err := s.transcriptIngestion.Snapshot(file)
	if err != nil {
		return transcriptIdentity{}
	}
	reader := bufio.NewReader(io.NewSectionReader(snapshot, 0, snapshot.Size()))
	var identity transcriptIdentity
	for index := 0; index < records; index++ {
		line, _, complete, cut, err := tailfile.ReadRecord(context.Background(), reader, tailfile.MaxRecordBytes)
		if err != nil || cut {
			break
		}
		record := transcriptIdentityRecord.Read(&s.transcriptIngestion, line)
		if !record.Valid {
			break
		}
		if index == 0 {
			identity = record
		}
		if record.SessionID != "" {
			identity.SessionID = record.SessionID
			break
		}
		if !complete {
			break
		}
	}
	return identity
}

func (s *server) newestTranscriptForCWD(root, cwd string) string {
	if root == "" {
		return ""
	}
	var newestPath string
	var newestTime time.Time
	entries := 0
	_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil || entry == nil || entry.IsDir() {
			return nil
		}
		if !strings.HasSuffix(entry.Name(), ".jsonl") {
			return nil
		}
		entries++
		if entries > maxTranscriptEntries {
			return filepath.SkipAll
		}
		if cwd != "" && s.transcriptIdentity(path, 1).CWD != cwd {
			return nil
		}
		info, statErr := entry.Info()
		if statErr == nil && (newestPath == "" || info.ModTime().After(newestTime)) {
			newestPath, newestTime = filepath.Clean(path), info.ModTime()
		}
		return nil
	})
	return newestPath
}

func openTranscriptForProcess(pid int, kind string) string {
	if pid <= 0 {
		return ""
	}
	if kind == "codex" {
		return stats.CodexTranscriptFromProcess(pid, transcriptRoot(kind))
	}
	root := filepath.Clean(transcriptRoot(kind))
	for _, target := range stats.ProcessOpenFiles(pid) {
		if !strings.HasSuffix(target, ".jsonl") || !strings.HasPrefix(filepath.Clean(target), root+string(os.PathSeparator)) {
			continue
		}
		return filepath.Clean(target)
	}
	return ""
}

func (s *server) agentTranscript(kind string, pid int, cwd string) (string, string, string) {
	return s.agentTranscriptWithTitle(kind, pid, cwd, "")
}

func (s *server) agentTranscriptWithTitle(kind string, pid int, cwd, title string) (string, string, string) {
	return s.agentTranscriptWithCommand(kind, pid, cwd, title, "")
}

func (s *server) agentTranscriptWithCommand(kind string, pid int, cwd, title, command string) (string, string, string) {
	if kind == "opencode" {
		databasePath := strings.TrimSpace(productenv.Value("OPENCODE_DATABASE"))
		if databasePath == "" {
			return "", "", cwd
		}
		database, err := stats.OpenOpenCodeReadOnly(context.Background(), databasePath)
		if err != nil {
			return "", databasePath, cwd
		}
		defer database.Close()
		sessionID := explicitOpenCodeSessionID(command)
		if sessionID == "" {
			sessionID, _ = database.ResolveSessionID(context.Background(), cwd, title, 0, float64(time.Now().UnixNano())/1e9)
		}
		return sessionID, databasePath, cwd
	}
	if kind == "claude" {
		sessionID, transcript, resolvedCWD := resolveClaudePaneIdentity(strconv.Itoa(pid), cwd)
		if sessionID != "" || transcript != "" {
			return sessionID, transcript, resolvedCWD
		}
	}
	transcript := openTranscriptForProcess(pid, kind)
	if transcript == "" && kind != "codex" {
		transcript = s.newestTranscriptForCWD(transcriptRoot(kind), cwd)
	}
	if transcript == "" {
		return "", "", cwd
	}
	identity := s.transcriptIdentity(transcript, 20)
	return identity.SessionID, transcript, identity.CWD
}

func explicitOpenCodeSessionID(command string) string {
	fields := strings.Fields(command)
	for index, field := range fields {
		field = strings.Trim(field, "\"'")
		if strings.HasPrefix(field, "--session=") {
			return strings.TrimPrefix(field, "--session=")
		}
		if (field == "--session" || field == "-s") && index+1 < len(fields) {
			return strings.Trim(fields[index+1], "\"'")
		}
	}
	return ""
}

func (s *server) tmuxStatus(w http.ResponseWriter, r *http.Request) {
	session := strings.TrimSpace(r.URL.Query().Get("session"))
	if session == "" {
		jsonResponse(w, http.StatusBadRequest, map[string]any{"error": "session is required"})
		return
	}
	if s.tmuxCommand("has-session", "-t", session).Run() != nil {
		jsonResponse(w, http.StatusNotFound, map[string]any{"error": "unknown session", "session": session})
		return
	}
	if r.Method == http.MethodPost {
		user, status := s.identityStatus(r)
		if status != 0 {
			if !rejectCredentialAdmission(w, status) {
				s.rejectUnauthorized(w, r)
			}
			return
		}
		if user.role != "admin" {
			s.rejectForbidden(w, user, "admin")
			return
		}
		mode, err := s.readTmuxStatusMode(session)
		if err != nil {
			jsonResponse(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "session": session})
			return
		}
		next := map[string]string{"top": "bottom", "bottom": "none", "none": "top"}[mode]
		if next == "none" {
			err = s.tmuxCommand("set-option", "-t", s.exactTarget(session), "status", "off").Run()
		} else {
			err = s.tmuxCommand("set-option", "-t", s.exactTarget(session), "status", "on").Run()
			if err == nil {
				err = s.tmuxCommand("set-option", "-t", s.exactTarget(session), "status-position", next).Run()
			}
		}
		if err != nil {
			jsonResponse(w, http.StatusInternalServerError, map[string]any{"error": "tmux status update failed", "session": session})
			return
		}
		jsonResponse(w, http.StatusOK, map[string]any{"session": session, "status": next})
		return
	}
	if r.Method != http.MethodGet {
		jsonResponse(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	mode, err := s.readTmuxStatusMode(session)
	if err != nil {
		jsonResponse(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "session": session})
		return
	}
	jsonResponse(w, http.StatusOK, map[string]any{"session": session, "status": mode})
}

func (s *server) readTmuxStatusMode(session string) (string, error) {
	target := s.exactTarget(session)
	status, err := s.tmuxCommand("show-options", "-A", "-t", target, "-v", "status").Output()
	if err != nil {
		return "", fmt.Errorf("tmux status read failed")
	}
	if strings.TrimSpace(string(status)) != "on" {
		return "none", nil
	}
	position, err := s.tmuxCommand("show-options", "-A", "-t", target, "-v", "status-position").Output()
	if err != nil {
		return "", fmt.Errorf("tmux status position read failed")
	}
	mode := strings.ToLower(strings.TrimSpace(string(position)))
	if mode != "top" && mode != "bottom" {
		mode = "bottom"
	}
	return mode, nil
}

func (s *server) eventLogTail(session string, limit int) []map[string]any {
	if limit < 1 {
		limit = 1
	}
	if limit > 1000 {
		limit = 1000
	}
	path := s.eventLogPath
	if path == "" && s.config != "" {
		path = filepath.Join(s.config, "event-log.jsonl")
	}
	file, err := os.Open(path)
	if err != nil {
		return []map[string]any{}
	}
	defer file.Close()
	values := make([]map[string]any, 0, limit)
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		var event map[string]any
		if json.Unmarshal(scanner.Bytes(), &event) != nil || event == nil {
			continue
		}
		eventSession, _ := event["session"].(string)
		if session != "" && eventSession != "" && eventSession != session {
			continue
		}
		values = append(values, event)
		if len(values) > limit {
			copy(values, values[len(values)-limit:])
			values = values[:limit]
		}
	}
	return values
}

func (s *server) contextStream(w http.ResponseWriter, r *http.Request) {
	selection, ok := s.selectTranscriptRequest(w, r, "messages", 40, maxCompactTranscriptItems, false)
	if !ok {
		return
	}
	session, path, agent, limit := selection.session, selection.path, selection.agent, selection.limit
	s.streamContextTranscript(w, r, session, path, agent, limit)
}

func (s *server) streamContextTranscript(w http.ResponseWriter, r *http.Request, session, path string, agent map[string]any, limit int) {
	isOpenCode := agent["kind"] == "opencode"
	var items []map[string]any
	var position tailfile.Position
	var err error
	if isOpenCode {
		items, err = s.readContextItemsForAgent(path, agent, limit)
	} else {
		items, position, err = s.readContextSnapshot(r.Context(), path, limit)
	}
	if err != nil {
		jsonResponse(w, http.StatusInternalServerError, map[string]any{"session": session, "error": "transcript read failed"})
		return
	}
	stream, ok := newJSONSSEWriter(w, r.Context())
	if !ok {
		jsonResponse(w, http.StatusInternalServerError, map[string]any{"error": "streaming unavailable"})
		return
	}
	defer stream.close()
	writeSSE := func(event string, value any) bool { return stream.write(event, value) == nil }
	if !writeSSE("reset", map[string]any{"session": session, "path": path, "items": items, "pending": false, "stale": false, "agent": agent, "errors": []any{}}) {
		return
	}
	lastSize, lastMod := transcriptSignature(path)
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	ping := time.NewTicker(15 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			var size, mod int64
			if isOpenCode {
				size, mod = transcriptSignature(path)
				if size == lastSize && mod == lastMod {
					continue
				}
			}
			if !isOpenCode {
				updated, batch, readErr := s.readTranscriptItems(r.Context(), path, position)
				if readErr != nil {
					_ = writeSSE("error", map[string]any{"error": "transcript read failed", "gap": batch.Gap})
					return
				}
				if !batch.Reset {
					position = batch.After
					lastSize, lastMod = size, mod
					if len(updated) > 0 && !writeSSE("items", map[string]any{"items": updated}) {
						return
					}
					continue
				}
			}
			var updated []map[string]any
			var readErr error
			if isOpenCode {
				updated, readErr = s.readContextItemsForAgent(path, agent, limit)
			} else {
				updated, position, readErr = s.readContextSnapshot(r.Context(), path, limit)
			}
			if readErr != nil {
				_ = writeSSE("error", map[string]any{"error": "transcript read failed"})
				return
			}
			lastSize, lastMod = size, mod
			if !writeSSE("reset", map[string]any{"session": session, "path": path, "items": updated, "pending": false, "stale": false, "agent": agent, "errors": []any{}}) {
				return
			}
		case <-ping.C:
			if !writeSSE("ping", map[string]any{"time": time.Now().UTC().Format(time.RFC3339)}) {
				return
			}
		}
	}
}

func (s *server) contextItems(w http.ResponseWriter, r *http.Request) {
	selection, ok := s.selectTranscriptRequest(w, r, "messages", 40, maxCompactTranscriptItems, false)
	if !ok {
		return
	}
	session, path, agent, limit := selection.session, selection.path, selection.agent, selection.limit
	items, err := s.readContextItemsForAgent(path, agent, limit)
	if err != nil {
		jsonResponse(w, http.StatusInternalServerError, map[string]any{"session": session, "error": "transcript read failed"})
		return
	}
	jsonResponse(w, http.StatusOK, map[string]any{"session": session, "path": path, "messages": limit, "items": items, "pending": false, "stale": false, "agent": agent, "errors": []any{}})
}

func (s *server) transcript(w http.ResponseWriter, r *http.Request) {
	selection, ok := s.selectTranscriptRequest(w, r, "lines", 120, 5000, true)
	if !ok {
		return
	}
	session, path, agent, lines := selection.session, selection.path, selection.agent, selection.limit
	text, contextItems, err := s.readTranscriptTextForAgent(path, agent, lines)
	if err != nil {
		jsonResponse(w, http.StatusInternalServerError, map[string]any{"session": session, "agent": agent, "error": "transcript read failed", "errors": []any{}})
		return
	}
	response := map[string]any{"session": session, "agent": agent, "path": path, "lines": lines, "text": text, "errors": []any{}}
	if contextItems != nil {
		response["items"] = contextItems
		response["source"] = "opencode"
	}
	jsonResponse(w, http.StatusOK, response)
}

func (s *server) context(w http.ResponseWriter, r *http.Request) {
	selection, ok := s.selectTranscriptRequest(w, r, "messages", 40, maxCompactTranscriptItems, true)
	if !ok {
		return
	}
	session, path, agent, messages := selection.session, selection.path, selection.agent, selection.limit
	items, err := s.readContextItemsForAgent(path, agent, messages)
	if err != nil {
		jsonResponse(w, http.StatusInternalServerError, map[string]any{"session": session, "agent": agent, "error": "transcript read failed", "errors": []any{}})
		return
	}
	lines := make([]string, 0, len(items))
	for _, item := range items {
		lines = append(lines, formatTranscriptItem(item))
	}
	jsonResponse(w, http.StatusOK, map[string]any{"session": session, "path": path, "messages": messages, "text": strings.Join(lines, "\n\n"), "pending": false, "stale": false, "agent": agent, "errors": []any{}})
}

type selectedTranscriptRequest struct {
	session, path string
	agent         map[string]any
	limit         int
}

func (s *server) selectTranscriptRequest(w http.ResponseWriter, r *http.Request, limitName string, defaultLimit, maximum int, detailedError bool) (selectedTranscriptRequest, bool) {
	selection := selectedTranscriptRequest{}
	if r.Method != http.MethodGet {
		jsonResponse(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return selection, false
	}
	selection.session = strings.TrimSpace(r.URL.Query().Get("session"))
	if selection.session == "" || s.tmuxCommand("has-session", "-t", selection.session).Run() != nil {
		jsonResponse(w, http.StatusNotFound, map[string]any{"session": selection.session, "error": "unknown session"})
		return selection, false
	}
	var ok bool
	selection.limit, ok = transcriptQueryLimit(w, r, limitName, defaultLimit, maximum)
	if !ok {
		return selection, false
	}
	var reason string
	selection.path, selection.agent, reason = s.sessionTranscriptForRequest(selection.session, r.URL.Query().Get("pane_target"), r.URL.Query().Get("window"))
	if selection.path == "" {
		payload := map[string]any{"session": selection.session, "error": reason}
		if detailedError {
			payload["agent"] = selection.agent
			payload["errors"] = []any{}
		}
		jsonResponse(w, http.StatusNotFound, payload)
		return selection, false
	}
	return selection, true
}

func transcriptQueryLimit(w http.ResponseWriter, r *http.Request, name string, defaultValue, maximum int) (int, bool) {
	raw, present := r.URL.Query()[name]
	if !present || len(raw) == 0 || raw[0] == "" {
		return defaultValue, true
	}
	value, err := strconv.Atoi(raw[0])
	if err != nil {
		jsonResponse(w, http.StatusBadRequest, map[string]any{
			"error": "" + name + " must be an integer", "field": name,
		})
		return 0, false
	}
	if value < 1 {
		jsonResponse(w, http.StatusBadRequest, map[string]any{
			"error": "" + name + " must be at least 1", "field": name, "min": 1,
		})
		return 0, false
	}
	if value > maximum {
		value = maximum
	}
	return value, true
}

func (s *server) sessionTranscriptForRequest(session, requestedPane, requestedWindow string) (string, map[string]any, string) {
	agents, finderErr := s.sessionFilesPaneInputs(session)
	if finderErr != nil {
		return "", nil, finderErr.Message
	}
	activeTarget := s.activeTmuxPaneTarget(session)
	candidate, reason := chooseSessionTranscript(agents, requestedPane, requestedWindow, activeTarget)
	if candidate == nil {
		return "", nil, reason
	}
	if candidate.Transcript == "" {
		return "", transcriptAgentPayload(session, *candidate), reason
	}
	return candidate.Transcript, transcriptAgentPayload(session, *candidate), ""
}

func chooseSessionTranscript(agents []finder.SessionFileAgent, requestedPane, requestedWindow, activeTarget string) (*finder.SessionFileAgent, string) {
	requestedPane = strings.TrimSpace(requestedPane)
	requestedWindow = strings.TrimSpace(requestedWindow)
	if requestedPane != "" {
		for index := range agents {
			if agents[index].PaneTarget == requestedPane {
				if agents[index].Transcript == "" {
					return &agents[index], "selected pane has no agent transcript"
				}
				return &agents[index], ""
			}
		}
		return nil, "selected pane has no agent transcript"
	}
	if requestedWindow != "" {
		var windowAgents []*finder.SessionFileAgent
		for index := range agents {
			if agents[index].Window == requestedWindow {
				windowAgents = append(windowAgents, &agents[index])
			}
		}
		if len(windowAgents) == 1 {
			if windowAgents[0].Transcript == "" {
				return windowAgents[0], "selected window has no agent transcript"
			}
			return windowAgents[0], ""
		}
		for _, candidate := range windowAgents {
			if !candidate.Active {
				continue
			}
			if candidate.Transcript == "" {
				return candidate, "selected window has no agent transcript"
			}
			return candidate, ""
		}
		if len(windowAgents) > 1 {
			return nil, "selected window has ambiguous agent transcripts"
		}
		return nil, "selected window has no agent transcript"
	}
	activeTarget = strings.TrimSpace(activeTarget)
	for index := range agents {
		if activeTarget != "" && agents[index].PaneTarget == activeTarget {
			if agents[index].Transcript == "" {
				return &agents[index], "active pane has no agent transcript"
			}
			return &agents[index], ""
		}
	}
	return nil, "active pane has no agent transcript"
}

func (s *server) activeTmuxPaneTarget(session string) string {
	output, err := s.tmuxCommand("display-message", "-p", "-t", s.exactTarget(session), "#{pane_id}").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(output))
}

func transcriptAgentPayload(session string, agent finder.SessionFileAgent) map[string]any {
	return map[string]any{
		"session": session, "kind": agent.Kind, "pid": agent.PID, "pane_target": agent.PaneTarget,
		"command": agent.Command, "cwd": agent.CWD, "status": "idle", "session_id": agent.SessionID,
		"transcript": agent.Transcript, "error": "", "window": agent.Window, "window_index": agent.WindowIndex,
		"pane": agent.Pane, "window_active": agent.WindowActive, "current": agent.Active && agent.WindowActive,
	}
}

func formatTranscriptItem(item map[string]any) string {
	role, _ := item["role"].(string)
	if role == "" {
		role = "message"
	}
	metadata := make([]string, 0, 2)
	for _, key := range []string{"timestamp", "cwd"} {
		if value, _ := item[key].(string); value != "" {
			metadata = append(metadata, value)
		}
	}
	header := role
	if len(metadata) > 0 {
		header += " (" + strings.Join(metadata, ", ") + ")"
	}
	text, _ := item["text"].(string)
	return header + "\n" + text
}

func (s *server) readTranscriptTextForAgent(path string, agent map[string]any, lines int) (string, []map[string]any, error) {
	if kind, _ := agent["kind"].(string); kind == "opencode" {
		itemLimit := lines
		if itemLimit > maxCompactTranscriptItems {
			itemLimit = maxCompactTranscriptItems
		}
		items, err := s.readContextItemsForAgent(path, agent, itemLimit)
		if err != nil {
			return "", nil, err
		}
		formatted := make([]string, 0, len(items))
		for _, item := range items {
			formatted = append(formatted, formatTranscriptItem(item))
		}
		return strings.Join(formatted, "\n\n"), items, nil
	}
	text, err := s.transcriptIngestion.ReadTail(path, lines, 0)
	return text, nil, err
}

const liveSessionMetadataTmuxFormat = "#{session_name}\t#{window_index}\t#{window_name}\t#{pane_index}\t#{pane_id}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_title}\t#{pane_pid}\t#{pane_active}\t#{window_active}\t#{window_id}\t#{@yomux_description}\t#{pane_start_path}\t#{@yomux_project_path}"

const (
	goTmuxSignalWindowFormat = "#{session_name}\t#{session_id}\t#{session_activity}\t#{session_last_attached}\t#{session_attached}\t#{session_attached_list}\t#{window_index}\t#{window_id}\t#{window_name}\t#{window_active}\t#{window_activity}\t#{window_activity_flag}\t#{window_bell_flag}\t#{window_silence_flag}\t#{window_active_clients}\t#{window_active_clients_list}\t#{window_panes}\t#{window_width}\t#{window_height}\t#{window_zoomed_flag}\t#{window_layout}\t#{window_visible_layout}"
	goTmuxSignalPaneFormat   = "#{session_name}\t#{window_index}\t#{window_id}\t#{pane_index}\t#{pane_id}\t#{pane_active}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_title}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_dead_signal}\t#{pane_dead_time}\t#{alternate_on}\t#{pane_in_mode}\t#{pane_mode}\t#{pane_input_off}\t#{pane_synchronized}\t#{pane_pid}\t#{pane_width}\t#{pane_height}\t#{history_size}\t#{history_bytes}"
	goTmuxSignalClientFormat = "#{client_name}\t#{client_session}\t#{client_activity}\t#{client_width}\t#{client_height}\t#{client_flags}\t#{client_control_mode}\t#{client_readonly}\t#{client_user}"
)

func (s *server) liveSessionMetadata(session string) map[string]any {
	return s.liveSessionMetadataForSessions([]string{session})[session]
}

func (s *server) liveSessionMetadataForSessions(sessions []string) map[string]map[string]any {
	result, _ := s.liveSessionMetadataForSessionsWithError(sessions)
	return result
}

// liveSessionMetadataForSessionsWithError keeps the roster and pane inventory as
// separate observations.  A transient list-panes failure must not turn a known
// global session roster into a healthy-looking empty topology.
func (s *server) liveSessionMetadataForSessionsWithError(sessions []string) (map[string]map[string]any, error) {
	// Use one machine-wide inventory, matching Python's discover_sessions() path.
	// Operator launches must see every session on the global tmux server.
	// Keep the global pane scan bounded just like the session roster scan. A wedged
	// tmux server must degrade metadata to empty panes, not hold Tabber's request
	// open indefinitely.
	result := make(map[string]map[string]any, len(sessions))
	if len(sessions) == 0 {
		return result, nil
	}
	commandContext, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	output, err := s.tmuxCommandContext(commandContext, "list-panes", "-a", "-F", liveSessionMetadataTmuxFormat).Output()
	if err != nil && errors.Is(commandContext.Err(), context.DeadlineExceeded) {
		err = fmt.Errorf("%w: %w", errPaneInventoryDeadline, err)
	}
	return s.liveSessionMetadataForSessionsFromOutput(sessions, output, err), err
}

// errPaneInventoryDeadline marks a pane inventory that tmux did not answer within its deadline,
// the one failure that a later attempt can fix without any change to the tmux topology.
var errPaneInventoryDeadline = errors.New("tmux pane inventory exceeded its deadline")

func (s *server) liveSessionMetadataForSessionsFromOutput(sessions []string, output []byte, err error) map[string]map[string]any {
	result := make(map[string]map[string]any, len(sessions))
	var processIndex *processEntryIndex
	if err == nil && s.processEntriesFn != nil {
		if processes, processErr := s.processEntriesFn(); processErr == nil {
			processIndex = indexProcessEntries(processes)
		} else {
			processIndex = &processEntryIndex{}
		}
	}
	for _, session := range sessions {
		result[session] = s.liveSessionMetadataFromOutputWithIndex(session, output, err, processIndex)
	}
	return result
}

func (s *server) liveSessionMetadataFromOutput(session string, output []byte, err error) map[string]any {
	var processIndex *processEntryIndex
	if err == nil && s.processEntriesFn != nil {
		if processes, processErr := s.processEntriesFn(); processErr == nil {
			processIndex = indexProcessEntries(processes)
		} else {
			processIndex = &processEntryIndex{}
		}
	}
	return s.liveSessionMetadataFromOutputWithIndex(session, output, err, processIndex)
}

func (s *server) liveSessionMetadataFromOutputWithIndex(session string, output []byte, err error, processIndex *processEntryIndex) map[string]any {
	if err != nil {
		return map[string]any{
			"panes":           []map[string]any{},
			"selected_pane":   nil,
			"agents":          []map[string]any{},
			"window_metadata": []map[string]any{},
		}
	}
	panes := make([]map[string]any, 0)
	agents := make([]map[string]any, 0)
	windows := make(map[string]map[string]any)
	descriptionTargets := make(map[string]tabberDescriptionTarget)
	var selected map[string]any
	for _, line := range strings.Split(strings.Trim(string(output), "\r\n"), "\n") {
		parts := splitTmuxFields(line)
		if len(parts) < 11 || parts[0] != session {
			continue
		}
		pid, _ := strconv.Atoi(parts[8])
		paneIndex, _ := strconv.Atoi(parts[3])
		windowIndex, _ := strconv.Atoi(parts[1])
		active := parts[9] == "1"
		windowActive := parts[10] == "1"
		pane := map[string]any{
			"session": session, "window": parts[1], "window_index": windowIndex, "pane": parts[3],
			"pane_index": paneIndex, "pane_id": parts[4], "target": parts[4], "current_path": parts[5],
			"command": parts[6], "active": active, "window_active": windowActive, "title": parts[7], "pid": pid,
			"window_name": parts[2],
		}
		if len(parts) >= 12 {
			pane["window_id"] = parts[11]
		}
		if len(parts) >= 14 {
			pane["start_path"] = parts[13]
		}
		if len(parts) >= 15 {
			pane["project_path"] = parts[14]
		}
		panes = append(panes, pane)
		if windowActive && active {
			selected = pane
		}
		if selected == nil && active {
			selected = pane
		}
		if _, ok := windows[parts[1]]; !ok {
			windows[parts[1]] = map[string]any{
				"window": parts[1], "window_index": windowIndex, "window_name": parts[2],
				"path": parts[5], "pane": parts[3], "pane_target": parts[4],
			}
			if len(parts) >= 13 {
				windows[parts[1]]["window_id"] = parts[11]
				tabberDescriptionFields(windows[parts[1]], parts[12])
			}
		}
		kind, agentPID, agentCommand, agentExecutable := paneAgentProcessFromIndex(pid, parts[6], processIndex)
		if kind == "" {
			continue
		}
		cwd := parts[5]
		sessionID, transcript, resolvedCWD := s.agentTranscriptWithCommand(kind, agentPID, cwd, parts[7], agentCommand)
		if resolvedCWD != "" {
			cwd = resolvedCWD
		}
		if len(parts) >= 13 && transcript != "" {
			target := tabberDescriptionTarget{kind: kind, path: transcript, sessionID: sessionID, paneIndex: paneIndex, active: active}
			prior, exists := descriptionTargets[parts[1]]
			if !exists || target.precedes(prior) {
				descriptionTargets[parts[1]] = target
			}
		}
		status := "idle"
		queuedFollowupQuestion := false
		attentionSignature, attentionKind := "", ""
		statusObservedAt := time.Now()
		if s.agentStatusClassifier != nil {
			classified := s.agentStatusClassifier(context.Background(), stats.AgentStatusRequest{
				Kind: kind, PID: agentPID, Command: agentCommand, Executable: agentExecutable, PaneTarget: parts[4], Directory: cwd,
			})
			status = liveAgentWindowState(classified.Status)
			queuedFollowupQuestion = classified.QueuedFollowupQuestion
			attentionSignature = classified.AttentionSignature
			attentionKind = classified.AttentionKind
			if !classified.ObservedAt.IsZero() {
				statusObservedAt = classified.ObservedAt
			}
		}
		processInstanceID := ""
		if s.agentProcessSnapshot != nil {
			if process, err := s.agentProcessSnapshot(context.Background(), agentPID); err == nil && process.Alive && process.StartedIdentity != "" {
				processInstanceID = stats.AgentStatusProcessInstanceID(stats.AgentRecord{PID: agentPID, StartedIdentity: process.StartedIdentity})
			}
		}
		agent := map[string]any{
			"session": session, "kind": kind, "pid": agentPID, "pane_target": parts[4], "command": agentCommand, "executable": agentExecutable,
			"cwd": cwd, "status": status, "queued_followup_question": queuedFollowupQuestion, "attention_signature": attentionSignature, "attention_kind": attentionKind,
			"status_observed_at": float64(statusObservedAt.UnixNano()) / 1e9, "session_id": sessionID, "transcript": transcript,
			"process_instance_id": processInstanceID, "attention_pending": s.agentStatusCollector != nil && attentionSignature != "",
			"error": "", "window": parts[1], "window_index": windowIndex, "pane": parts[3],
			"window_active": windowActive, "current": active && windowActive,
		}
		agent["last_used_ts"] = s.agentConversationActivityTS(agent)
		agents = append(agents, agent)
	}
	windowMetadata := make([]map[string]any, 0, len(windows))
	for index, item := range windows {
		windowID, _ := item["window_id"].(string)
		if windowID != "" {
			target := descriptionTargets[index]
			s.queueTabberDescription(windowID, target.kind, target.path, target.sessionID)
		}
		windowMetadata = append(windowMetadata, item)
	}
	sort.SliceStable(windowMetadata, func(i, j int) bool {
		left, _ := windowMetadata[i]["window_index"].(int)
		right, _ := windowMetadata[j]["window_index"].(int)
		return left < right
	})
	return map[string]any{"panes": panes, "selected_pane": selected, "agents": agents, "window_metadata": windowMetadata}
}

func liveAgentWindowState(status stats.AgentStatus) string {
	switch status {
	case stats.AgentStatusRun:
		return "working"
	case stats.AgentStatusAsk:
		return "needs-input"
	case stats.AgentStatusTransition:
		return "cooldown"
	case stats.AgentStatusError:
		return "blocked"
	case stats.AgentStatusUnavailable:
		return "unavailable"
	default:
		return "idle"
	}
}

func activityAgentStatusKey(session, pane, kind string) string {
	return strings.Join([]string{session, pane, strings.ToLower(strings.TrimSpace(kind))}, "\x00")
}

func activityStatusObservedAt(seconds float64) time.Time {
	wholeSeconds := int64(seconds)
	nanoseconds := int64((seconds - float64(wholeSeconds)) * 1e9)
	return time.Unix(wholeSeconds, nanoseconds)
}

type goAgentStatusOverride struct {
	processInstanceID      string
	state                  string
	attentionKind          string
	observedAt             time.Time
	workingStoppedTS       float64
	transitionID           string
	cooldownAttentionKey   string
	attentionKey           string
	attentionSignature     string
	attentionAcknowledged  bool
	queuedFollowupQuestion bool
}

func activityAgentStatusOverrides(snapshot stats.AgentStatusSnapshot) map[string]goAgentStatusOverride {
	if !snapshot.Available {
		return nil
	}
	result := make(map[string]goAgentStatusOverride, len(snapshot.Agents))
	cycleObservedAt := time.Time{}
	if snapshot.Freshness != nil {
		cycleObservedAt = activityStatusObservedAt(snapshot.Freshness.ObservedAt)
	}
	for _, raw := range snapshot.Agents {
		row, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		session := stringValue(row["session"])
		pane := stringValue(row["pane"])
		kind := stringValue(row["kind"])
		state := stats.AgentStatus(stringValue(row["state"]))
		if session == "" || pane == "" || kind == "" || state == "" {
			continue
		}
		key := activityAgentStatusKey(session, pane, kind)
		observedAt := cycleObservedAt
		if value, ok := row["observed_at"].(float64); ok && value > 0 {
			observedAt = activityStatusObservedAt(value)
		}
		workingStoppedTS, _ := row["working_stopped_ts"].(float64)
		result[key] = goAgentStatusOverride{
			state: liveAgentWindowState(state), attentionKind: stringValue(row["attention_kind"]), observedAt: observedAt, processInstanceID: stringValue(row["process_instance_id"]),
			workingStoppedTS:     workingStoppedTS,
			transitionID:         stringValue(row["transition_id"]),
			cooldownAttentionKey: stringValue(row["cooldown_attention_key"]),
			attentionKey:         stringValue(row["attention_key"]), attentionSignature: stringValue(row["attention_signature"]),
			attentionAcknowledged: row["attention_acknowledged"] == true, queuedFollowupQuestion: row["queued_followup_question"] == true,
		}
	}
	return result
}

func (s *server) currentAgentStatusOverrides(ctx context.Context) (map[string]goAgentStatusOverride, error) {
	snapshot, err := s.currentAgentStatusSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	return activityAgentStatusOverrides(snapshot), nil
}

func (s *server) currentAgentStatusSnapshot(ctx context.Context) (stats.AgentStatusSnapshot, error) {
	if s.statsService == nil {
		return stats.AgentStatusSnapshot{}, nil
	}
	return s.statsService.AgentStatus(ctx)
}

// A newer metadata capture can confirm the same state, or the idle side of a
// retained completion, without invalidating the collector lifecycle identity.
func agentStatusOverrideObservationMatches(agent map[string]any, override goAgentStatusOverride, now time.Time) bool {
	observed, _ := agent["status_observed_at"].(float64)
	if observed <= 0 || !override.observedAt.Before(activityStatusObservedAt(observed)) {
		return true
	}
	currentState := stringValue(agent["status"])
	stoppedAt := time.Unix(0, int64(override.workingStoppedTS*1e9))
	completionIsCurrent := (override.state == "cooldown" || override.state == "idle") && currentState == "idle" && override.workingStoppedTS > 0 && !now.Before(stoppedAt)
	// A metadata build classifies one screen with no history, so a completion summary still on the
	// screen reads as cooldown long after the collector's lifecycle resolved it to idle. That reading
	// cannot contradict the collector; treating it as newer evidence dropped the agent's row until the
	// next collector sample, so its window label flipped between the agent and the raw tmux name.
	resolvedCompletion := currentState == "cooldown" && override.state == "idle"
	return completionIsCurrent || resolvedCompletion || (currentState == override.state && stringValue(agent["attention_signature"]) == override.attentionSignature)
}

func (s *server) applyAgentStatusLifecycle(sessions map[string]any, overrides map[string]goAgentStatusOverride) error {
	for session, raw := range sessions {
		info, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		agents, _ := info["agents"].([]map[string]any)
		for _, agent := range agents {
			key := activityAgentStatusKey(session, stringValue(agent["pane_target"]), stringValue(agent["kind"]))
			override, exists := overrides[key]
			if exists && stringValue(agent["process_instance_id"]) != "" && override.processInstanceID != "" && override.processInstanceID != stringValue(agent["process_instance_id"]) {
				exists = false
			}
			if agent["attention_pending"] == true {
				observed, _ := agent["status_observed_at"].(float64)
				newerSameProcess := exists && override.processInstanceID != "" && override.processInstanceID == stringValue(agent["process_instance_id"]) && observed > 0 && override.observedAt.After(activityStatusObservedAt(observed))
				if !newerSameProcess && (!exists || override.processInstanceID == "" || override.processInstanceID != stringValue(agent["process_instance_id"]) || override.attentionKey == "" || override.attentionSignature != stringValue(agent["attention_signature"])) {
					if agent["status"] != "working" {
						agent["status"] = "unavailable"
					}
					agent["queued_followup_question"] = false
					continue
				}
			}
			if !exists {
				continue
			}
			if !agentStatusOverrideObservationMatches(agent, override, s.attentionAckNow()) {
				continue
			}
			delete(agent, "attention_pending")
			delete(agent, "attention_key")
			delete(agent, "attention_signature")
			delete(agent, "attention_acknowledged")
			agent["queued_followup_question"] = override.queuedFollowupQuestion
			if override.attentionKey != "" {
				_, acknowledged, err := s.attentionAckStore().acknowledged(override.attentionKey, s.attentionAckNow())
				if err != nil {
					return err
				}
				agent["attention_key"] = override.attentionKey
				agent["attention_signature"] = override.attentionSignature
				agent["attention_acknowledged"] = acknowledged || override.attentionAcknowledged
			}
			agent["status"] = override.state
			agent["attention_kind"] = override.attentionKind
			agent["status_observed_at"] = float64(override.observedAt.UnixNano()) / 1e9
			delete(agent, "working_stopped_ts")
			delete(agent, "transition_id")
			delete(agent, "cooldown_attention_key")
			delete(agent, "cooldown_acknowledged")
			if override.workingStoppedTS <= 0 {
				continue
			}
			// A prompt reached from working carries its stop time without a cooldown identity;
			// Tabber sorts that window by when it stopped working.
			agent["working_stopped_ts"] = override.workingStoppedTS
			if override.cooldownAttentionKey == "" {
				continue
			}
			agent["transition_id"] = override.transitionID
			agent["cooldown_attention_key"] = override.cooldownAttentionKey
			_, acknowledged, err := s.attentionAckStore().acknowledged(override.cooldownAttentionKey, s.attentionAckNow())
			if err != nil {
				return err
			}
			agent["cooldown_acknowledged"] = acknowledged
		}
	}
	return nil
}

func goTmuxSignalFields(line string, want int) ([]string, bool) {
	parts := splitTmuxFields(line)
	return parts, len(parts) == want
}

func goTmuxSignalInt(value string) int {
	parsed, err := strconv.Atoi(strings.TrimSpace(value))
	if err != nil {
		return 0
	}
	return parsed
}

func goTmuxSignalNullableInt(value string) any {
	parsed, err := strconv.Atoi(strings.TrimSpace(value))
	if err != nil || strings.TrimSpace(value) == "" {
		return nil
	}
	return parsed
}

func goTmuxSignalBool(value string) bool {
	return strings.TrimSpace(value) == "1"
}

func goTmuxSignalList(value string) []string {
	value = strings.NewReplacer(",", " ").Replace(value)
	items := strings.Fields(value)
	if len(items) == 0 {
		return []string{}
	}
	return items
}

// goTmuxSignalWithoutClients drops the named clients from a tmux client count and its
// comma-separated list, so the count matches what the list still names.
func goTmuxSignalWithoutClients(count int, list string, drop map[string]struct{}) (int, string) {
	if len(drop) == 0 {
		return count, list
	}
	kept := make([]string, 0)
	removed := 0
	for _, name := range goTmuxSignalList(list) {
		if _, ok := drop[name]; ok {
			removed++
			continue
		}
		kept = append(kept, name)
	}
	if count -= removed; count < 0 {
		count = 0
	}
	return count, strings.Join(kept, ",")
}

func goTmuxSignalWindowKey(session, window string) string {
	return session + ":" + window
}

func goTmuxSignalPaneKey(session, window, pane string) string {
	return goTmuxSignalWindowKey(session, window) + "." + pane
}

func goTmuxSignalCommandError(label string, err error, output []byte) string {
	detail := strings.TrimSpace(string(output))
	if detail == "" {
		detail = err.Error()
	}
	return label + ": " + detail
}

func (s *server) tmuxSignalSnapshot(session string) (map[string]any, int) {
	started := time.Now()
	target := strings.TrimSpace(session)
	targetArgs := []string{}
	if target != "" {
		// Match Python's tmux_session_target(): a bare name permits tmux's
		// prefix/glob resolution (for example, `1` can select `12`).  Signal
		// snapshots are read-only, but selecting the wrong session still makes
		// Tabber display the wrong window, so filtered reads must be exact.
		targetArgs = []string{"-t", "=" + target + ":"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	errorsPayload := make([]string, 0)
	read := func(label, format string, args ...string) []byte {
		commandArgs := append([]string{}, args...)
		commandArgs = append(commandArgs, "-F", format)
		output, err := s.tmuxCommandContext(ctx, commandArgs...).CombinedOutput()
		if err != nil {
			errorsPayload = append(errorsPayload, goTmuxSignalCommandError(label, err, output))
			return nil
		}
		return output
	}
	windowArgs := []string{"list-windows"}
	if target == "" {
		windowArgs = append(windowArgs, "-a")
	} else {
		windowArgs = append(windowArgs, targetArgs...)
	}
	paneArgs := []string{"list-panes"}
	if target == "" {
		paneArgs = append(paneArgs, "-a")
	} else {
		paneArgs = append(paneArgs, targetArgs...)
	}
	clientArgs := []string{"list-clients"}
	if target != "" {
		clientArgs = append(clientArgs, targetArgs...)
	}
	windowsOutput := read("tmux list-windows failed", goTmuxSignalWindowFormat, windowArgs...)
	panesOutput := read("tmux list-panes failed", goTmuxSignalPaneFormat, paneArgs...)
	clientsOutput := read("tmux list-clients failed", goTmuxSignalClientFormat, clientArgs...)

	windows := make([]map[string]any, 0)
	windowsByKey := make(map[string]map[string]any)
	sessions := make(map[string]map[string]any)
	for _, line := range strings.Split(strings.TrimSpace(string(windowsOutput)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts, ok := goTmuxSignalFields(line, 22)
		if !ok {
			errorsPayload = append(errorsPayload, "invalid tmux sub-window signal row")
			continue
		}
		sessionName, windowIndex := parts[0], parts[6]
		activityTS := goTmuxSignalInt(parts[10])
		window := map[string]any{
			"key": goTmuxSignalWindowKey(sessionName, windowIndex), "session": sessionName, "session_name": sessionName,
			"session_id": parts[1], "session_activity_ts": goTmuxSignalInt(parts[2]), "session_last_attached_ts": goTmuxSignalInt(parts[3]),
			"session_attached": goTmuxSignalInt(parts[4]), "session_attached_list": parts[5], "window_index": windowIndex,
			"window": windowIndex, "window_id": parts[7], "window_name": parts[8], "active": goTmuxSignalBool(parts[9]),
			"activity_ts": activityTS, "window_activity": activityTS, "activity_age_seconds": nil,
			"activity_flag": goTmuxSignalBool(parts[11]), "bell_flag": goTmuxSignalBool(parts[12]), "silence_flag": goTmuxSignalBool(parts[13]),
			"active_clients": goTmuxSignalInt(parts[14]), "active_clients_list": parts[15], "pane_count": goTmuxSignalInt(parts[16]),
			"width": goTmuxSignalInt(parts[17]), "height": goTmuxSignalInt(parts[18]), "zoomed": goTmuxSignalBool(parts[19]),
			"layout": parts[20], "visible_layout": parts[21], "panes": []map[string]any{},
			"active_client_details": []map[string]any{}, "authoritative_client": nil,
		}
		if activityTS > 0 {
			window["activity_age_seconds"] = math.Max(0, time.Now().Sub(time.Unix(int64(activityTS), 0)).Seconds())
		}
		windows = append(windows, window)
		windowsByKey[window["key"].(string)] = window
		if sessions[sessionName] == nil {
			sessions[sessionName] = map[string]any{
				"name": sessionName, "session_id": parts[1], "activity_ts": goTmuxSignalInt(parts[2]),
				"last_attached_ts": goTmuxSignalInt(parts[3]), "attached": goTmuxSignalInt(parts[4]),
				"attached_list": parts[5], "windows": []string{},
			}
		}
		sessions[sessionName]["windows"] = append(sessions[sessionName]["windows"].([]string), window["key"].(string))
	}

	panes := make([]map[string]any, 0)
	orphanPanes := make([]map[string]any, 0)
	agents := make([]map[string]any, 0)
	for _, line := range strings.Split(strings.TrimSpace(string(panesOutput)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts, ok := goTmuxSignalFields(line, 23)
		if !ok {
			errorsPayload = append(errorsPayload, "invalid tmux pane signal row")
			continue
		}
		sessionName, windowIndex, paneIndex, paneID := parts[0], parts[1], parts[3], parts[4]
		command := parts[7]
		panePID := goTmuxSignalInt(parts[18])
		pane := map[string]any{
			"key": goTmuxSignalPaneKey(sessionName, windowIndex, paneIndex), "window_key": goTmuxSignalWindowKey(sessionName, windowIndex),
			"session": sessionName, "window_index": windowIndex, "window": windowIndex, "window_id": parts[2], "pane_index": paneIndex,
			"pane": paneIndex, "pane_id": paneID, "target": paneID, "active": goTmuxSignalBool(parts[5]), "current_path": parts[6],
			"current_command": command, "command": command, "title": parts[8], "dead": goTmuxSignalBool(parts[9]),
			"dead_status": goTmuxSignalNullableInt(parts[10]), "dead_signal": goTmuxSignalNullableInt(parts[11]), "dead_time": goTmuxSignalNullableInt(parts[12]),
			"alternate_on": goTmuxSignalBool(parts[13]), "in_mode": goTmuxSignalBool(parts[14]), "mode": parts[15],
			"input_off": goTmuxSignalBool(parts[16]), "synchronized": goTmuxSignalBool(parts[17]), "pid": goTmuxSignalNullableInt(parts[18]),
			"width": goTmuxSignalInt(parts[19]), "height": goTmuxSignalInt(parts[20]), "history_size": goTmuxSignalInt(parts[21]),
			"history_bytes": goTmuxSignalInt(parts[22]),
		}
		if kind, agentPID, agentCommand := s.tmuxSignalPaneAgent(panePID, command); kind != "" {
			pane["agent"] = kind
			agents = append(agents, map[string]any{"session": sessionName, "window_index": windowIndex, "pane_id": paneID, "target": paneID, "agent": kind, "pid": agentPID, "command": agentCommand, "current_path": parts[6], "alternate_on": pane["alternate_on"], "dead": pane["dead"]})
		} else {
			pane["agent"] = ""
		}
		panes = append(panes, pane)
		window := windowsByKey[goTmuxSignalWindowKey(sessionName, windowIndex)]
		if window == nil {
			orphanPanes = append(orphanPanes, pane)
			continue
		}
		window["panes"] = append(window["panes"].([]map[string]any), pane)
	}

	clients := make([]map[string]any, 0)
	controlClients := make(map[string]struct{})
	for _, line := range strings.Split(strings.TrimSpace(string(clientsOutput)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts, ok := goTmuxSignalFields(line, 9)
		if !ok {
			errorsPayload = append(errorsPayload, "invalid tmux client signal row")
			continue
		}
		if goTmuxSignalBool(parts[6]) {
			// YOmux's own control-mode observer (or any other control client) is not a viewer.
			controlClients[parts[0]] = struct{}{}
			continue
		}
		clients = append(clients, map[string]any{"name": parts[0], "session": parts[1], "activity_ts": goTmuxSignalInt(parts[2]), "width": goTmuxSignalInt(parts[3]), "height": goTmuxSignalInt(parts[4]), "flags": parts[5], "control_mode": goTmuxSignalBool(parts[6]), "readonly": goTmuxSignalBool(parts[7]), "user": parts[8]})
	}

	for _, window := range windows {
		sort.SliceStable(window["panes"].([]map[string]any), func(i, j int) bool {
			left := goTmuxSignalInt(window["panes"].([]map[string]any)[i]["pane_index"].(string))
			right := goTmuxSignalInt(window["panes"].([]map[string]any)[j]["pane_index"].(string))
			return left < right
		})
		window["session_attached"], window["session_attached_list"] = goTmuxSignalWithoutClients(window["session_attached"].(int), window["session_attached_list"].(string), controlClients)
		window["active_clients"], window["active_clients_list"] = goTmuxSignalWithoutClients(window["active_clients"].(int), window["active_clients_list"].(string), controlClients)
		if session := sessions[window["session"].(string)]; session != nil {
			session["attached"], session["attached_list"] = window["session_attached"], window["session_attached_list"]
		}
		names := make(map[string]struct{})
		for _, name := range goTmuxSignalList(window["active_clients_list"].(string)) {
			names[name] = struct{}{}
		}
		active := make([]map[string]any, 0)
		var authoritative map[string]any
		for _, client := range clients {
			if client["session"] != window["session"] {
				continue
			}
			if _, ok := names[client["name"].(string)]; !ok {
				continue
			}
			active = append(active, client)
			if client["control_mode"].(bool) || client["width"].(int) <= 0 || client["height"].(int) <= 0 {
				continue
			}
			if authoritative == nil || client["activity_ts"].(int) > authoritative["activity_ts"].(int) || (client["activity_ts"].(int) == authoritative["activity_ts"].(int) && client["width"].(int)*client["height"].(int) > authoritative["width"].(int)*authoritative["height"].(int)) {
				authoritative = client
			}
		}
		window["active_client_details"] = active
		if authoritative != nil {
			window["authoritative_client"] = map[string]any{"client_name": authoritative["name"], "client_user": authoritative["user"], "activity_ts": authoritative["activity_ts"], "width": authoritative["width"], "height": authoritative["height"], "readonly": authoritative["readonly"], "flags": authoritative["flags"], "reason": "most-recent-active-viewer"}
		}
	}

	sessionNames := make([]string, 0, len(sessions))
	for name := range sessions {
		sessionNames = append(sessionNames, name)
	}
	sort.SliceStable(sessionNames, func(i, j int) bool {
		left, right := tmuxSessionSortKey(sessionNames[i]), tmuxSessionSortKey(sessionNames[j])
		if left.rank != right.rank {
			return left.rank < right.rank
		}
		if left.group != right.group {
			return left.group < right.group
		}
		return left.number < right.number
	})
	sortedSessions := make(map[string]any, len(sessionNames))
	for _, name := range sessionNames {
		sortedSessions[name] = sessions[name]
	}
	sort.SliceStable(windows, func(i, j int) bool {
		left, right := tmuxSessionSortKey(windows[i]["session"].(string)), tmuxSessionSortKey(windows[j]["session"].(string))
		if left.rank != right.rank {
			return left.rank < right.rank
		}
		if left.group != right.group {
			return left.group < right.group
		}
		if left.number != right.number {
			return left.number < right.number
		}
		return goTmuxSignalInt(windows[i]["window_index"].(string)) < goTmuxSignalInt(windows[j]["window_index"].(string))
	})
	status := http.StatusOK
	if len(errorsPayload) > 0 {
		status = http.StatusServiceUnavailable
	}
	// scope_session names the one session a filtered read covers ("" for the global inventory).
	// The browser merges a scoped read into its inventory; replacing the inventory with it would
	// erase every other session's pane state.
	return map[string]any{
		"scope_session": target,
		"ok":            len(errorsPayload) == 0, "generated_at": float64(time.Now().UnixNano()) / 1e9,
		"compute_ms": time.Since(started).Seconds() * 1000, "window_count": len(windows), "pane_count": len(panes),
		"client_count": len(clients), "agent_count": len(agents), "sessions": sortedSessions, "session_order": sessionNames,
		"windows": windows, "clients": clients, "orphan_panes": orphanPanes, "agents": agents, "errors": errorsPayload,
	}, status
}

func transcriptSignature(path string) (int64, int64) {
	// SQLite commits can land in the WAL while the main database remains unchanged.
	// Include both sidecars so an OpenCode stream observes those commits as well as
	// ordinary JSONL appends and replacements.
	paths := []string{path, path + "-wal", path + "-shm"}
	var size int64
	hasher := fnv.New64a()
	for index, candidate := range paths {
		info, err := os.Stat(candidate)
		if err != nil {
			continue
		}
		size += info.Size() + int64(index)
		_, _ = fmt.Fprintf(hasher, "%d:%s:%d:%d:%v\x00", index, candidate, info.Size(), info.ModTime().UnixNano(), info.Sys())
	}
	return size, int64(hasher.Sum64())
}

func (s *server) checkpointTranscript(ctx context.Context, path string) (tailfile.Position, error) {
	file, err := os.Open(path)
	if err != nil {
		return tailfile.Position{}, err
	}
	defer file.Close()
	snapshot, err := s.transcriptIngestion.Snapshot(file)
	if err != nil {
		return tailfile.Position{}, err
	}
	return snapshot.Checkpoint(ctx, snapshot.Size())
}

func (s *server) readTranscriptItems(ctx context.Context, path string, position tailfile.Position) ([]map[string]any, tailfile.Batch, error) {
	batch, err := s.transcriptIngestion.ReadBatch(ctx, path, position, tailfile.CompleteRecordBatchBytes, maxContextTranscriptLines)
	if err != nil {
		return nil, batch, err
	}
	items := make([]map[string]any, 0, len(batch.Records))
	for _, row := range batch.Records {
		items = append(items, conversationRecord.Read(&s.transcriptIngestion, row.Data)...)
	}
	return items, batch, nil
}

func (s *server) readContextSnapshot(ctx context.Context, path string, limit int) ([]map[string]any, tailfile.Position, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, tailfile.Position{}, err
	}
	defer file.Close()
	snapshot, err := s.transcriptIngestion.Snapshot(file)
	if err != nil {
		return nil, tailfile.Position{}, err
	}
	data, err := snapshot.ReadTail(maxContextTranscriptLines, maxContextTranscriptBytes)
	if err != nil {
		return nil, tailfile.Position{}, err
	}
	offset := snapshot.Size()
	if data != "" && !strings.HasSuffix(data, "\n") {
		boundary := strings.LastIndexByte(data, '\n') + 1
		offset -= int64(len(data) - boundary)
		data = data[:boundary]
	}
	position, err := snapshot.Checkpoint(ctx, offset)
	if err != nil {
		return nil, tailfile.Position{}, err
	}
	return s.contextItemsFromData(data, limit), position, nil
}

func (s *server) readContextItems(path string, limit int) ([]map[string]any, error) {
	return s.readContextItemsWithLimits(path, limit, maxContextTranscriptLines, maxContextTranscriptBytes)
}

func (s *server) readContextItemsWithLimits(path string, limit, lines int, byteLimit int64) ([]map[string]any, error) {
	data, err := s.transcriptIngestion.ReadTail(path, lines, byteLimit)
	if err != nil {
		return nil, err
	}
	return s.contextItemsFromData(data, limit), nil
}

func (s *server) contextItemsFromData(data string, limit int) []map[string]any {
	all := make([]map[string]any, 0, limit)
	for line := range strings.SplitSeq(data, "\n") {
		all = append(all, conversationRecord.Read(&s.transcriptIngestion, []byte(line))...)
	}
	if len(all) > limit {
		all = all[len(all)-limit:]
	}
	return all
}

// Reuse the conversation decoder; filesystem writes and observation times do
// not establish that the user or agent did work.
func (s *server) agentConversationActivityTS(agent map[string]any) float64 {
	path := stringValue(agent["transcript"])
	if path == "" {
		return 0
	}
	var items []map[string]any
	var err error
	if stringValue(agent["kind"]) == "opencode" {
		items, err = s.readContextItemsForAgent(path, agent, 128)
	} else {
		items, err = s.readContextItemsWithLimits(path, 128, 128, 256*1024)
	}
	if err != nil {
		return 0
	}
	var latest float64
	for _, item := range items {
		switch stringValue(item["role"]) {
		case "user", "assistant", "tool", "tool_use", "tool_result":
		default:
			continue
		}
		if timestamp, err := time.Parse(time.RFC3339Nano, stringValue(item["timestamp"])); err == nil {
			latest = max(latest, float64(timestamp.UnixNano())/1e9)
		}
	}
	return latest
}

func (s *server) readContextItemsForAgent(path string, agent map[string]any, limit int) ([]map[string]any, error) {
	if kind, _ := agent["kind"].(string); kind == "opencode" {
		sessionID, _ := agent["session_id"].(string)
		if sessionID == "" {
			return nil, fmt.Errorf("OpenCode session identity unavailable")
		}
		database, err := stats.OpenOpenCodeReadOnly(context.Background(), path)
		if err != nil {
			return nil, err
		}
		defer database.Close()
		contextItems, err := database.ReadContextItems(context.Background(), sessionID, limit)
		if err != nil {
			return nil, err
		}
		items := make([]map[string]any, 0, len(contextItems))
		for _, item := range contextItems {
			items = append(items, map[string]any{
				"role": item.Role, "timestamp": item.Timestamp, "cwd": item.CWD, "text": item.Text,
			})
		}
		return items, nil
	}
	return s.readContextItems(path, limit)
}

var conversationRecord = tailfile.RegisterProjection(func(_ []byte, record map[string]any) []map[string]any {
	return transcriptItems(record)
})

func transcriptItems(record map[string]any) []map[string]any {
	timestamp, _ := record["timestamp"].(string)
	cwd, _ := record["cwd"].(string)
	entryType, _ := record["type"].(string)
	if message, ok := record["message"].(map[string]any); ok {
		role, _ := message["role"].(string)
		if role == "" {
			role = entryType
			if role == "" {
				role = "message"
			}
		}
		return transcriptContentBlocks(message["content"], role, timestamp, cwd)
	}
	payload, _ := record["payload"].(map[string]any)
	if payload == nil {
		return nil
	}
	payloadType, _ := payload["type"].(string)
	if payloadType == "message" {
		role, _ := payload["role"].(string)
		if role == "" {
			role = "message"
		}
		return transcriptContentBlocks(payload["content"], role, timestamp, cwd)
	}
	if payloadType == "function_call" || payloadType == "custom_tool_call" {
		name, _ := payload["name"].(string)
		if name == "" {
			name = "tool"
		}
		argumentKey := "arguments"
		if payloadType == "custom_tool_call" {
			argumentKey = "input"
		}
		encoded, _ := json.Marshal(payload[argumentKey])
		return []map[string]any{{"role": "tool_use", "timestamp": timestamp, "cwd": cwd, "text": boundedText(name+"\n"+string(encoded), maxToolItemText)}}
	}
	if payloadType == "function_call_output" || payloadType == "custom_tool_call_output" {
		return []map[string]any{{"role": "tool_result", "timestamp": timestamp, "cwd": cwd, "text": boundedText(transcriptValueText(payload["output"]), maxToolItemText)}}
	}
	if payloadType == "agent_message" || payloadType == "user_message" {
		message, _ := payload["message"].(string)
		role := "assistant"
		if payloadType == "user_message" {
			role = "user"
		}
		if strings.TrimSpace(message) == "" {
			return nil
		}
		return []map[string]any{{"role": role, "timestamp": timestamp, "cwd": cwd, "text": boundedText(message, maxContextItemText)}}
	}
	if payloadType == "task_started" || payloadType == "task_complete" {
		field := "turn_id"
		if payloadType == "task_complete" {
			field = "last_agent_message"
		}
		message, _ := payload[field].(string)
		if message == "" {
			return nil
		}
		return []map[string]any{{"role": payloadType, "timestamp": timestamp, "cwd": cwd, "text": boundedText(message, maxToolItemText)}}
	}
	if payloadType == "patch_apply_end" {
		stdout, _ := payload["stdout"].(string)
		stderr, _ := payload["stderr"].(string)
		parts := make([]string, 0, 2)
		if strings.TrimSpace(stdout) != "" {
			parts = append(parts, strings.TrimSpace(stdout))
		}
		if strings.TrimSpace(stderr) != "" {
			parts = append(parts, strings.TrimSpace(stderr))
		}
		if len(parts) == 0 {
			return nil
		}
		return []map[string]any{{"role": "tool_result", "timestamp": timestamp, "cwd": cwd, "text": boundedText(strings.Join(parts, "\n"), maxToolItemText)}}
	}
	return nil
}

func transcriptContentBlocks(raw any, role, timestamp, cwd string) []map[string]any {
	if text, ok := raw.(string); ok && strings.TrimSpace(text) != "" {
		return []map[string]any{{"role": role, "timestamp": timestamp, "cwd": cwd, "text": boundedText(text, maxContextItemText)}}
	}
	blocks, ok := raw.([]any)
	if !ok {
		return nil
	}
	items := make([]map[string]any, 0, len(blocks))
	for _, rawBlock := range blocks {
		block, _ := rawBlock.(map[string]any)
		if block == nil {
			continue
		}
		kind, _ := block["type"].(string)
		if kind == "text" || kind == "input_text" || kind == "output_text" {
			text, _ := block["text"].(string)
			if strings.TrimSpace(text) != "" {
				items = append(items, map[string]any{"role": role, "timestamp": timestamp, "cwd": cwd, "text": boundedText(text, maxContextItemText)})
			}
		} else if kind == "tool_use" {
			name, _ := block["name"].(string)
			encoded, _ := json.Marshal(block["input"])
			items = append(items, map[string]any{"role": "tool_use", "timestamp": timestamp, "cwd": cwd, "text": boundedText(name+"\n"+string(encoded), maxToolItemText)})
		} else if kind == "tool_result" {
			text := transcriptValueText(block["content"])
			items = append(items, map[string]any{"role": "tool_result", "timestamp": timestamp, "cwd": cwd, "text": boundedText(text, maxToolItemText)})
		}
	}
	return items
}

func transcriptValueText(value any) string {
	if text, ok := value.(string); ok {
		return text
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	return string(encoded)
}
