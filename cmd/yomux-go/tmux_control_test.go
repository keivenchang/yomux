// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/keivenchang/yomux/internal/testsupport"
)

const tmuxControlTestDeadline = 15 * time.Second

type tmuxControlFixture struct {
	t      *testing.T
	s      *server
	socket string
	events *eventSubscription
}

func newTmuxControlFixture(t *testing.T, sessions ...string) *tmuxControlFixture {
	t.Helper()
	runtime, err := testsupport.MkdirShortTemp("tc-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(runtime) })
	socket := filepath.Join(runtime, "tmux.sock")
	t.Setenv("YOMUX_TMUX_SOCKET", socket)
	t.Setenv("YOLOMUX_TMUX_SOCKET", socket)
	f := &tmuxControlFixture{t: t, socket: socket, s: &server{events: newEventBroker(), tmuxControlBackoffMax: 50 * time.Millisecond, ignoreSizeChecked: true, ignoreSizeSupported: true}}
	t.Cleanup(func() { _ = exec.Command("tmux", "-S", socket, "kill-server").Run() })
	for _, session := range sessions {
		f.tmux("-f", os.DevNull, "new-session", "-d", "-s", session, "-x", "80", "-y", "24", "-n", "main", "exec cat")
	}
	var unsubscribe func()
	f.events, unsubscribe = f.s.events.subscribe()
	t.Cleanup(unsubscribe)
	return f
}

func (f *tmuxControlFixture) tmux(args ...string) string {
	f.t.Helper()
	out, err := exec.Command("tmux", append([]string{"-S", f.socket}, args...)...).CombinedOutput()
	if err != nil {
		f.t.Fatalf("tmux %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func (f *tmuxControlFixture) startWatcher() (stop func()) {
	f.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	f.s.startTmuxControlWatcher(ctx)
	var stopped bool
	stop = func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		<-f.s.tmuxControlDone
	}
	f.t.Cleanup(stop)
	return stop
}

// await consumes broker events until match accepts one, waiting on the subscription's
// wake-up channel against a deadline instead of sleeping.
func (f *tmuxControlFixture) await(eventType, description string, match func(payload map[string]any) bool) map[string]any {
	f.t.Helper()
	timer := time.NewTimer(tmuxControlTestDeadline)
	defer timer.Stop()
	for {
		for {
			event, ok := f.events.dequeue()
			if !ok {
				break
			}
			if event.Type == eventType && match(event.Payload) {
				return event.Payload
			}
		}
		select {
		case <-f.events.ready:
		case <-timer.C:
			f.t.Fatalf("no %s event for %s", eventType, description)
		}
	}
}

func signalWindowNames(payload map[string]any) []string {
	data, _ := payload["data"].(map[string]any)
	windows, _ := data["windows"].([]map[string]any)
	names := make([]string, 0, len(windows))
	for _, window := range windows {
		names = append(names, window["session"].(string)+":"+window["window_name"].(string))
	}
	return names
}

func containsString(items []string, want string) bool {
	for _, item := range items {
		if item == want {
			return true
		}
	}
	return false
}

func (f *tmuxControlFixture) awaitWindow(description, want string, present bool) {
	f.t.Helper()
	f.await("tmux_signals_changed", description, func(payload map[string]any) bool {
		return containsString(signalWindowNames(payload), want) == present
	})
}

func TestTmuxControlWatcherPublishesWindowAndSessionChanges(t *testing.T) {
	f := newTmuxControlFixture(t, "one")
	if _, err := f.s.tmuxTopologySnapshot(true); err != nil {
		t.Fatal(err)
	}
	f.startWatcher()
	f.awaitWindow("initial connect snapshot", "one:main", true)

	f.tmux("new-window", "-d", "-t", "=one:", "-n", "second", "exec cat")
	f.awaitWindow("window created from outside", "one:second", true)
	f.tmux("rename-window", "-t", "=one:second", "renamed")
	f.awaitWindow("window renamed", "one:renamed", true)
	f.tmux("kill-window", "-t", "=one:renamed")
	f.awaitWindow("window killed", "one:renamed", false)

	f.tmux("new-session", "-d", "-s", "two", "-n", "main", "exec cat")
	f.await("tmux_roster_changed", "new session roster", func(payload map[string]any) bool {
		sessions, _ := payload["sessions"].([]string)
		return containsString(sessions, "two")
	})
	f.awaitWindow("window of new session", "two:main", true)
	f.tmux("rename-session", "-t", "=two:", "twice")
	f.await("tmux_roster_changed", "renamed session roster", func(payload map[string]any) bool {
		sessions, _ := payload["sessions"].([]string)
		return containsString(sessions, "twice") && !containsString(sessions, "two")
	})
}

func TestTmuxControlWatcherReconnectsAfterServerRestart(t *testing.T) {
	f := newTmuxControlFixture(t, "one")
	f.startWatcher()
	f.awaitWindow("initial connect snapshot", "one:main", true)
	serverPID := strings.TrimSpace(f.tmux("display-message", "-p", "#{pid}"))
	f.tmux("kill-server")
	// kill-server returns before the old server exits. A new-session that reaches the exiting
	// server on the same socket fails with "server exited unexpectedly", so wait for it to go.
	waitFixtureCondition(t, "old tmux server exited", tmuxControlTestDeadline, func() bool {
		stat, err := os.ReadFile("/proc/" + serverPID + "/stat")
		if os.IsNotExist(err) {
			return true
		}
		// An unreaped zombie has already closed the socket.
		fields := strings.Fields(string(stat[bytes.LastIndexByte(stat, ')')+1:]))
		return err == nil && len(fields) > 0 && fields[0] == "Z"
	})
	f.tmux("-f", os.DevNull, "new-session", "-d", "-s", "again", "-n", "main", "exec cat")
	f.awaitWindow("reconnect after restart", "again:main", true)
	f.tmux("new-window", "-d", "-t", "=again:", "-n", "afterrestart", "exec cat")
	f.awaitWindow("window after reconnect", "again:afterrestart", true)
}

func TestTmuxControlWatcherStartsWhenFirstSessionAppears(t *testing.T) {
	f := newTmuxControlFixture(t)
	f.startWatcher()
	f.tmux("-f", os.DevNull, "new-session", "-d", "-s", "late", "-n", "main", "exec cat")
	f.awaitWindow("first session after watcher start", "late:main", true)
}

func TestTmuxControlWatcherStopLeavesNoClient(t *testing.T) {
	f := newTmuxControlFixture(t, "one")
	stop := f.startWatcher()
	waitFixtureCondition(t, "control client attached", tmuxControlTestDeadline, func() bool {
		return strings.Contains(f.tmux("list-clients", "-F", "#{client_control_mode}"), "1")
	})
	stop()
	waitFixtureCondition(t, "control client gone", tmuxControlTestDeadline, func() bool {
		return strings.TrimSpace(f.tmux("list-clients", "-F", "#{client_control_mode}")) == ""
	})
}

func TestTmuxRosterFallbackPublishesWindowChangesWithoutControlClient(t *testing.T) {
	f := newTmuxControlFixture(t, "one")
	ctx, cancel := context.WithCancel(context.Background())
	f.s.startTmuxRosterWatcherWithInterval(ctx, 10*time.Millisecond)
	t.Cleanup(func() { cancel(); <-f.s.tmuxRosterWatchDone })
	f.awaitWindow("baseline", "one:main", true)
	f.tmux("new-window", "-d", "-t", "=one:", "-n", "polled", "exec cat")
	f.awaitWindow("window created without control client", "one:polled", true)
	f.tmux("rename-window", "-t", "=one:polled", "polled2")
	f.awaitWindow("window renamed without control client", "one:polled2", true)
}

// The control client is YOmux's own observer. It must never read as a viewer or change the
// size the real client negotiated.
func TestTmuxSignalSnapshotHidesControlClients(t *testing.T) {
	f := newTmuxControlFixture(t, "one")
	pair, err := openPTY(24, 80)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pair.close)
	clientCtx, cancelClient := context.WithCancel(context.Background())
	client := f.s.tmuxCommandContext(clientCtx, "attach-session", "-f", "ignore-size", "-t", "=one:")
	client.SysProcAttr = terminalProcessAttributes()
	client.Env = append(client.Env, "TERM=xterm-256color")
	client.Stdin, client.Stdout, client.Stderr = pair.slave, pair.slave, pair.slave
	if err := client.Start(); err != nil {
		cancelClient()
		t.Fatal(err)
	}
	t.Cleanup(func() { cancelClient(); _ = client.Wait() })
	go func() { _, _ = io.Copy(io.Discard, pair.master) }()

	controlCtx, cancelControl := context.WithCancel(context.Background())
	control := f.s.tmuxCommandContext(controlCtx, tmuxControlAttachArguments("=one:")...)
	stdin, err := control.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	control.Stdout = io.Discard
	if err := control.Start(); err != nil {
		cancelControl()
		t.Fatal(err)
	}
	t.Cleanup(func() { cancelControl(); _ = stdin.Close(); _ = control.Wait() })
	waitFixtureCondition(t, "real and control clients attached", tmuxControlTestDeadline, func() bool {
		out := f.tmux("list-clients", "-F", "#{client_control_mode}")
		return strings.Count(out, "1") == 1 && strings.Count(out, "0") == 1
	})

	payload, status := f.s.tmuxSignalSnapshot("")
	if status != 200 {
		t.Fatalf("snapshot status %d: %v", status, payload["errors"])
	}
	if got := payload["client_count"]; got != 1 {
		t.Fatalf("client_count = %v, want only the real client", got)
	}
	for _, client := range payload["clients"].([]map[string]any) {
		if client["control_mode"] == true {
			t.Fatalf("control client leaked into clients: %v", client)
		}
	}
	for _, window := range payload["windows"].([]map[string]any) {
		if window["session_attached"] != 1 || window["active_clients"] != 1 {
			t.Fatalf("window counted the control client: attached=%v active=%v", window["session_attached"], window["active_clients"])
		}
		if strings.Contains(window["session_attached_list"].(string), ",") || strings.Contains(window["active_clients_list"].(string), ",") {
			t.Fatalf("client lists include the control client: %v / %v", window["session_attached_list"], window["active_clients_list"])
		}
	}
	session := payload["sessions"].(map[string]any)["one"].(map[string]any)
	if session["attached"] != 1 {
		t.Fatalf("session attached = %v, want 1", session["attached"])
	}
	if width, _ := strconv.Atoi(f.tmux("display-message", "-p", "-t", "=one:", "#{window_width}")); width != 80 {
		t.Fatalf("control client changed negotiated width to %d", width)
	}
}

// Other agents drive panes with `tmux send-keys` from detached command clients. tmux runs those
// on behalf of the focused attached client, so a read-only observer made every send-keys on the
// server fail with "client is read-only" for as long as YOmux ran.
func TestTmuxControlWatcherLeavesSendKeysWorkingForOtherClients(t *testing.T) {
	f := newTmuxControlFixture(t, "one")
	f.tmux("send-keys", "-t", "=one:", "-l", "before")
	f.startWatcher()
	waitFixtureCondition(t, "control client attached", tmuxControlTestDeadline, func() bool {
		return strings.Contains(f.tmux("list-clients", "-F", "#{client_control_mode}"), "1")
	})
	out, err := exec.Command("tmux", "-S", f.socket, "send-keys", "-t", "=one:", "-l", "after").CombinedOutput()
	if err != nil {
		t.Fatalf("send-keys with the watcher attached: %v %s", err, out)
	}
}
