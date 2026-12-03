// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package stats

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Codex clients attached to the shared app-server (0.172.0 and later) do not
// hold their rollout open; the daemon writes it. The client still creates its
// session moments after it starts, and session_meta records that creation time
// and the working directory. These bounds decide when a rollout is attributable
// to one process start without guessing between siblings.
const (
	codexRolloutStartWindow   = 15 * time.Second
	codexRolloutStartSlack    = time.Second
	maxCodexRolloutMetaBytes  = 1 << 20
	maxCodexRolloutDirEntries = 4096
	maxCodexRolloutCache      = 1024
)

type codexRolloutProcess struct {
	pid, ppid  int
	cwd        string
	startTicks string
	startedAt  float64
	codex      bool
}

type codexRolloutMeta struct {
	cwd       string
	createdAt float64
}

type codexRolloutCacheKey struct {
	root, startTicks string
	pid              int
}

type codexRolloutCacheEntry struct {
	path, signature string
}

type codexRolloutMatcher struct {
	procRoot string
	mu       sync.Mutex
	matches  map[codexRolloutCacheKey]codexRolloutCacheEntry
	metas    map[string]codexRolloutMeta
}

var defaultCodexRolloutMatcher = newCodexRolloutMatcher("/proc")

func newCodexRolloutMatcher(procRoot string) *codexRolloutMatcher {
	return &codexRolloutMatcher{procRoot: procRoot, matches: map[codexRolloutCacheKey]codexRolloutCacheEntry{}, metas: map[string]codexRolloutMeta{}}
}

// transcript returns the rollout whose session_meta names this process's cwd
// and was created within codexRolloutStartWindow after the process started.
// A rollout is rejected when another Codex process tree in the same cwd also
// started inside the window before its creation, so two panes can never share
// one rollout; more than one remaining candidate is ambiguous too. The
// answer is cached per process start and recomputed only when a day directory
// that could hold the rollout changes.
func (m *codexRolloutMatcher) transcript(pid int, root string) string {
	if pid <= 0 || strings.TrimSpace(root) == "" {
		return ""
	}
	self, err := m.process(pid)
	if err != nil || self.cwd == "" || self.startedAt <= 0 {
		return ""
	}
	root = filepath.Clean(root)
	dirs := codexRolloutDayDirs(root, self.startedAt)
	signature := codexRolloutDirSignature(dirs)
	key := codexRolloutCacheKey{root: root, startTicks: self.startTicks, pid: pid}
	m.mu.Lock()
	defer m.mu.Unlock()
	if cached, ok := m.matches[key]; ok && cached.signature == signature {
		return cached.path
	}
	path := m.resolve(self, dirs)
	if len(m.matches) >= maxCodexRolloutCache {
		m.matches = map[codexRolloutCacheKey]codexRolloutCacheEntry{}
	}
	m.matches[key] = codexRolloutCacheEntry{path: path, signature: signature}
	return path
}

func (m *codexRolloutMatcher) resolve(self codexRolloutProcess, dirs []string) string {
	type candidate struct {
		path      string
		createdAt float64
	}
	earliest := self.startedAt - codexRolloutStartSlack.Seconds()
	latest := self.startedAt + codexRolloutStartWindow.Seconds()
	candidates := make([]candidate, 0, 2)
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) > maxCodexRolloutDirEntries {
			continue
		}
		for _, entry := range entries {
			name := entry.Name()
			if !entry.Type().IsRegular() || !strings.HasPrefix(name, "rollout-") || filepath.Ext(name) != ".jsonl" {
				continue
			}
			info, err := entry.Info()
			// A rollout created after this process started was last written after it too.
			if err != nil || float64(info.ModTime().UnixNano())/1e9 < earliest {
				continue
			}
			path := filepath.Join(dir, name)
			meta, ok := m.meta(path)
			if !ok || meta.createdAt < earliest || meta.createdAt > latest || !codexRolloutSameCWD(meta.cwd, self.cwd) {
				continue
			}
			candidates = append(candidates, candidate{path: path, createdAt: meta.createdAt})
		}
	}
	if len(candidates) == 0 {
		return ""
	}
	siblings, ok := m.siblingStarts(self)
	if !ok {
		return ""
	}
	match := ""
	for _, candidate := range candidates {
		ambiguous := false
		for _, started := range siblings {
			if started >= candidate.createdAt-codexRolloutStartWindow.Seconds() && started <= candidate.createdAt+codexRolloutStartSlack.Seconds() {
				ambiguous = true
				break
			}
		}
		if ambiguous {
			continue
		}
		if match != "" {
			// More than one session this process could have created.
			return ""
		}
		match = candidate.path
	}
	return match
}

func (m *codexRolloutMatcher) meta(path string) (codexRolloutMeta, bool) {
	if meta, ok := m.metas[path]; ok {
		return meta, true
	}
	meta, err := readCodexRolloutMeta(path)
	if err != nil {
		return codexRolloutMeta{}, false
	}
	if len(m.metas) >= maxCodexRolloutCache {
		m.metas = map[string]codexRolloutMeta{}
	}
	m.metas[path] = meta
	return meta, true
}

// session_meta is the first record and is never rewritten, so a parsed value
// stays valid for the life of the file.
func readCodexRolloutMeta(path string) (codexRolloutMeta, error) {
	file, err := os.Open(path)
	if err != nil {
		return codexRolloutMeta{}, err
	}
	defer file.Close()
	line, err := bufio.NewReader(io.LimitReader(file, maxCodexRolloutMetaBytes)).ReadBytes('\n')
	if err != nil {
		return codexRolloutMeta{}, errors.New("incomplete codex session_meta record")
	}
	var record struct {
		Type    string `json:"type"`
		Payload struct {
			CWD       string `json:"cwd"`
			Timestamp string `json:"timestamp"`
		} `json:"payload"`
	}
	if err := json.Unmarshal(line, &record); err != nil {
		return codexRolloutMeta{}, err
	}
	if record.Type != "session_meta" || strings.TrimSpace(record.Payload.CWD) == "" {
		return codexRolloutMeta{}, errors.New("missing codex session_meta identity")
	}
	created, err := time.Parse(time.RFC3339Nano, record.Payload.Timestamp)
	if err != nil {
		return codexRolloutMeta{}, err
	}
	return codexRolloutMeta{cwd: record.Payload.CWD, createdAt: float64(created.UnixNano()) / 1e9}, nil
}

func codexRolloutSameCWD(recorded, processCWD string) bool {
	recorded = filepath.Clean(recorded)
	if recorded == processCWD {
		return true
	}
	resolved, err := filepath.EvalSymlinks(recorded)
	return err == nil && filepath.Clean(resolved) == processCWD
}

// Codex names day directories from its own clock. Check both local and UTC
// dates at each end of the start window so a midnight or zone difference
// cannot hide the rollout.
func codexRolloutDayDirs(root string, startedAt float64) []string {
	seen := map[string]bool{}
	dirs := make([]string, 0, 4)
	for _, offset := range []time.Duration{-codexRolloutStartSlack, codexRolloutStartWindow} {
		at := time.Unix(0, int64(startedAt*1e9)).Add(offset)
		for _, location := range []*time.Location{time.Local, time.UTC} {
			day := at.In(location)
			dir := filepath.Join(root, day.Format("2006"), day.Format("01"), day.Format("02"))
			if !seen[dir] {
				seen[dir] = true
				dirs = append(dirs, dir)
			}
		}
	}
	sort.Strings(dirs)
	return dirs
}

func codexRolloutDirSignature(dirs []string) string {
	parts := make([]string, 0, len(dirs))
	for _, dir := range dirs {
		info, err := os.Stat(dir)
		if err != nil {
			parts = append(parts, dir+"=-")
			continue
		}
		parts = append(parts, dir+"="+strconv.FormatInt(info.ModTime().UnixNano(), 10))
	}
	return strings.Join(parts, "\x00")
}

// siblingStarts returns the start time of every other Codex process tree whose
// cwd matches self. A wrapper and its native child share one tree.
// An unreadable process table fails closed.
func (m *codexRolloutMatcher) siblingStarts(self codexRolloutProcess) ([]float64, bool) {
	entries, err := os.ReadDir(m.procRoot)
	if err != nil || len(entries) > maxProcessEntries {
		return nil, false
	}
	inCWD := map[int]codexRolloutProcess{self.pid: self}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 || pid == self.pid {
			continue
		}
		cwd, err := os.Readlink(filepath.Join(m.procRoot, entry.Name(), "cwd"))
		if err != nil || filepath.Clean(cwd) != self.cwd {
			continue
		}
		process, err := m.process(pid)
		if err != nil {
			continue
		}
		inCWD[pid] = process
	}
	treeRoot := func(pid int) int {
		for steps := 0; steps < len(inCWD); steps++ {
			parent, ok := inCWD[inCWD[pid].ppid]
			if !ok || !(parent.codex || parent.pid == self.pid) {
				break
			}
			pid = parent.pid
		}
		return pid
	}
	selfRoot := treeRoot(self.pid)
	inSelfTree := func(pid int) bool {
		for steps := 0; steps <= len(inCWD); steps++ {
			if pid == self.pid || pid == selfRoot {
				return true
			}
			parent, ok := inCWD[pid]
			if !ok {
				return false
			}
			pid = parent.ppid
		}
		return false
	}
	starts := map[int]float64{}
	for pid, process := range inCWD {
		if !process.codex || inSelfTree(pid) {
			continue
		}
		rootPID := treeRoot(pid)
		starts[rootPID] = inCWD[rootPID].startedAt
	}
	out := make([]float64, 0, len(starts))
	for _, started := range starts {
		out = append(out, started)
	}
	return out, true
}

func (m *codexRolloutMatcher) process(pid int) (codexRolloutProcess, error) {
	dir := filepath.Join(m.procRoot, strconv.Itoa(pid))
	cwd, err := os.Readlink(filepath.Join(dir, "cwd"))
	if err != nil {
		return codexRolloutProcess{}, err
	}
	data, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		return codexRolloutProcess{}, err
	}
	line := string(data)
	openParen, closeParen := strings.Index(line, "("), strings.LastIndex(line, ")")
	if openParen < 0 || closeParen < openParen {
		return codexRolloutProcess{}, errors.New("invalid proc stat")
	}
	fields := strings.Fields(line[closeParen+1:])
	if len(fields) <= 19 {
		return codexRolloutProcess{}, errors.New("missing proc start time")
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return codexRolloutProcess{}, err
	}
	startedAt, err := procStartedAt(m.procRoot, fields[19])
	if err != nil {
		return codexRolloutProcess{}, err
	}
	codex := line[openParen+1:closeParen] == "codex"
	if !codex {
		if command, err := boundedProcReadFile(filepath.Join(dir, "cmdline")); err == nil {
			for _, arg := range strings.Split(string(command), "\x00") {
				if filepath.Base(arg) == "codex" {
					codex = true
					break
				}
			}
		}
	}
	return codexRolloutProcess{pid: pid, ppid: ppid, cwd: filepath.Clean(cwd), startTicks: fields[19], startedAt: startedAt, codex: codex}, nil
}
