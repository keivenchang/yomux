// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"time"
)

// One tmux control-mode client watches every session on the server, so window,
// session and layout changes reach the browser without polling. It is attached with
// ignore-size and no-output: it never sizes a window, never receives pane output and never
// sends keys. tmuxSignalSnapshot hides it from every client list and attached count.
const (
	tmuxControlDebounce     = 50 * time.Millisecond
	tmuxControlMinGap       = 200 * time.Millisecond
	tmuxControlBackoffStart = 100 * time.Millisecond
	tmuxControlBackoffCap   = 5 * time.Second
)

var errTmuxControlNoSession = errors.New("no tmux session to attach the control client to")

// tmuxControlNotification maps a control-mode line to what it invalidates.
func tmuxControlNotification(line string) (signals, roster bool) {
	name, _, _ := strings.Cut(line, " ")
	switch name {
	case "%sessions-changed", "%session-renamed":
		return true, true
	case "%window-add", "%window-close", "%window-renamed", "%session-window-changed", "%window-pane-changed",
		"%unlinked-window-add", "%unlinked-window-close", "%unlinked-window-renamed", "%layout-change":
		return true, false
	}
	return false, false
}

type tmuxControlDirty struct {
	mu              sync.Mutex
	signals, roster bool
	wake            chan struct{}
}

func (d *tmuxControlDirty) mark(signals, roster bool) {
	d.mu.Lock()
	d.signals = d.signals || signals
	d.roster = d.roster || roster
	d.mu.Unlock()
	select {
	case d.wake <- struct{}{}:
	default:
	}
}

func (d *tmuxControlDirty) take() (signals, roster bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	signals, roster = d.signals, d.roster
	d.signals, d.roster = false, false
	return
}

func (s *server) startTmuxControlWatcher(parent context.Context) {
	ctx, cancel := context.WithCancel(parent)
	s.tmuxControlCancel = cancel
	s.tmuxControlDone = make(chan struct{})
	s.tmuxControlWake = make(chan struct{}, 1)
	go func() {
		defer close(s.tmuxControlDone)
		s.watchTmuxControl(ctx)
	}()
}

func (s *server) watchTmuxControl(ctx context.Context) {
	dirty := &tmuxControlDirty{wake: make(chan struct{}, 1)}
	publisherDone := make(chan struct{})
	go func() {
		defer close(publisherDone)
		s.publishTmuxControlChanges(ctx, dirty)
	}()
	defer func() { <-publisherDone }()
	backoffMax := s.tmuxControlBackoffMax
	if backoffMax <= 0 {
		backoffMax = tmuxControlBackoffCap
	}
	backoff := tmuxControlBackoffStart
	for ctx.Err() == nil {
		connectedAt := time.Now()
		err := s.runTmuxControlClient(ctx, dirty)
		s.tmuxControlConnected.Store(false)
		if ctx.Err() != nil {
			return
		}
		if err != nil && !errors.Is(err, errTmuxControlNoSession) {
			slog.Debug("tmux control client ended", "error", err)
		}
		// Window changes made while no client was attached were missed; re-read once.
		dirty.mark(true, true)
		if time.Since(connectedAt) > backoffMax {
			backoff = tmuxControlBackoffStart
		}
		if backoff > backoffMax {
			backoff = backoffMax
		}
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-s.tmuxControlWake:
			timer.Stop()
		case <-timer.C:
		}
		backoff *= 2
	}
}

// tmuxControlAttachArguments attaches the observer without -r. tmux runs a command from a
// detached command client (`tmux send-keys -t ...` from a script or another agent) on behalf of
// the most recently focused attached client. A read-only observer becomes that client, and from
// then on every send-keys on the server fails with "client is read-only". The observer never
// sends keys, and no-output plus ignore-size keep it from drawing or resizing.
func tmuxControlAttachArguments(target string) []string {
	return []string{"-C", "attach-session", "-f", "ignore-size,no-output", "-t", target}
}

// runTmuxControlClient attaches once and reads notifications until the client exits.
func (s *server) runTmuxControlClient(ctx context.Context, dirty *tmuxControlDirty) error {
	listCtx, cancelList := context.WithTimeout(ctx, 3*time.Second)
	output, err := s.tmuxCommandContext(listCtx, "list-sessions", "-F", "#{session_id}").Output()
	cancelList()
	if err != nil {
		return err
	}
	target, _, _ := strings.Cut(strings.TrimSpace(string(output)), "\n")
	if target == "" {
		return errTmuxControlNoSession
	}
	command := s.tmuxCommandContext(ctx, tmuxControlAttachArguments(target)...)
	stdin, err := command.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		return err
	}
	command.WaitDelay = 2 * time.Second
	if err := command.Start(); err != nil {
		return err
	}
	// Control mode exits when stdin closes; ctx cancellation kills it and Wait reaps it.
	defer func() { _ = stdin.Close(); _ = command.Wait() }()
	reader := bufio.NewReader(stdout)
	first := true
	for {
		line, readErr := reader.ReadString('\n')
		if line != "" && first {
			first = false
			s.tmuxControlConnected.Store(true)
			// Cover everything that changed before the client was attached.
			dirty.mark(true, true)
		}
		if signals, roster := tmuxControlNotification(strings.TrimRight(line, "\r\n")); signals || roster {
			dirty.mark(signals, roster)
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			return readErr
		}
	}
}

// publishTmuxControlChanges debounces bursts and bounds the publish rate, because each
// publish reads the whole window and pane inventory.
func (s *server) publishTmuxControlChanges(ctx context.Context, dirty *tmuxControlDirty) {
	wait := func(delay time.Duration) bool {
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return false
		case <-timer.C:
			return true
		}
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-dirty.wake:
		}
		if !wait(tmuxControlDebounce) {
			return
		}
		signals, roster := dirty.take()
		if roster {
			s.refreshTmuxRosterNow()
		}
		if signals || roster {
			s.publishTmuxSignalsChanged()
		}
		if !wait(tmuxControlMinGap) {
			return
		}
	}
}

// refreshTmuxRosterNow applies a session-level change without waiting for the 1s roster tick.
func (s *server) refreshTmuxRosterNow() {
	next, err := s.tmuxTopologySnapshot(true)
	if err != nil {
		return
	}
	s.queueMetadataRefresh(true, next.sessions, next.identities, nil, next.generation)
}

// publishTmuxSignalsChanged pushes the same inventory /api/tmux-signals serves. A snapshot with
// errors is not an inventory, so it is dropped and the next change or the browser's gap repair
// reads again.
func (s *server) publishTmuxSignalsChanged() {
	if s.events == nil {
		return
	}
	payload, status := s.tmuxSignalSnapshot("")
	if status != 200 {
		return
	}
	if _, err := s.events.publish("tmux_signals_changed", map[string]any{"data": payload}); err != nil {
		slog.Warn("tmux signals event publish failed", "error", err)
	}
}

// tmuxWindowSignature is the one-command window inventory the roster poll compares while the
// control client is down.
const tmuxWindowSignatureFormat = "#{session_id}\t#{window_id}\t#{window_index}\t#{window_name}\t#{window_active}"

func (s *server) tmuxWindowSignature(ctx context.Context) (string, error) {
	output, err := s.tmuxCommandContext(ctx, "list-windows", "-a", "-F", tmuxWindowSignatureFormat).Output()
	return string(output), err
}
