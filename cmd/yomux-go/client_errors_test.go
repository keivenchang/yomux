// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func postClientErrors(t *testing.T, s *server, body string) (int, map[string]any) {
	t.Helper()
	recorder := httptest.NewRecorder()
	s.clientErrors(recorder, httptest.NewRequest(http.MethodPost, "/api/client-errors", strings.NewReader(body)))
	var payload map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil {
		t.Fatalf("client errors response is not JSON: %v: %s", err, recorder.Body.String())
	}
	return recorder.Code, payload
}

func browserLogEntries(s *server) []map[string]any {
	entries := []map[string]any{}
	for _, entry := range s.logState().payload()["logs"].([]map[string]any) {
		if entry["source"] == "browser" {
			entries = append(entries, entry)
		}
	}
	return entries
}

func TestClientErrorsReachTheSharedLogWithTheirCategoryAndLevel(t *testing.T) {
	s := &server{config: t.TempDir(), events: newEventBroker(), children: make(map[*exec.Cmd]struct{})}
	t.Cleanup(s.shutdown)
	status, payload := postClientErrors(t, s, `{"client_id":"tab-1","errors":[
		{"level":"error","category":"Editor!","message":"CodeMirror unavailable","detail":"TypeError: x is undefined","count":3,"page":"/tmp/test.html"},
		{"level":"warning","message":"slow render"}]}`)
	if status != http.StatusOK || payload["accepted"] != float64(2) || payload["dropped"] != float64(0) {
		t.Fatalf("client errors were not accepted: %d %v", status, payload)
	}
	entries := browserLogEntries(s)
	if len(entries) != 2 {
		t.Fatalf("want 2 browser log entries, got %v", entries)
	}
	first, second := entries[0], entries[1]
	if first["level"] != "error" || first["category"] != "editor" ||
		first["message"] != "CodeMirror unavailable\nTypeError: x is undefined\n(repeated 3 times)\npage: /tmp/test.html" {
		t.Fatalf("first browser entry is wrong: %v", first)
	}
	if second["level"] != "warning" || second["category"] != "js" || second["message"] != "slow render" {
		t.Fatalf("second browser entry is wrong: %v", second)
	}
}

func TestClientErrorsRejectMalformedBatches(t *testing.T) {
	s := &server{config: t.TempDir(), events: newEventBroker(), children: make(map[*exec.Cmd]struct{})}
	t.Cleanup(s.shutdown)
	tooMany := `{"errors":[` + strings.TrimSuffix(strings.Repeat(`{"message":"x"},`, maxClientErrorBatch+1), ",") + `]}`
	for name, body := range map[string]string{
		"not json":      `{`,
		"no errors":     `{"errors":[]}`,
		"too many":      tooMany,
		"no message":    `{"errors":[{"level":"error"}]}`,
		"not an object": `{"errors":["boom"]}`,
	} {
		if status, _ := postClientErrors(t, s, body); status != http.StatusBadRequest {
			t.Fatalf("%s: want 400, got %d", name, status)
		}
	}
	if entries := browserLogEntries(s); len(entries) != 0 {
		t.Fatalf("rejected batches reached the log: %v", entries)
	}
	recorder := httptest.NewRecorder()
	s.clientErrors(recorder, httptest.NewRequest(http.MethodGet, "/api/client-errors", nil))
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET: want 405, got %d", recorder.Code)
	}
}

func TestClientErrorLimiterCapsAWindowAndReportsItsDropsOnce(t *testing.T) {
	var limiter clientErrorLimiter
	start := time.Unix(1_000, 0)
	for index := 0; index < maxClientErrorsPerWindow; index++ {
		if admitted, _ := limiter.admit(start); !admitted {
			t.Fatalf("entry %d was refused inside the limit", index)
		}
	}
	for index := 0; index < 5; index++ {
		if admitted, ended := limiter.admit(start.Add(time.Second)); admitted || ended != 0 {
			t.Fatalf("entry over the limit: admitted=%v ended=%d", admitted, ended)
		}
	}
	admitted, ended := limiter.admit(start.Add(clientErrorWindow))
	if !admitted || ended != 5 {
		t.Fatalf("next window: admitted=%v ended drops=%d, want true and 5", admitted, ended)
	}
	if _, ended := limiter.admit(start.Add(clientErrorWindow + time.Second)); ended != 0 {
		t.Fatalf("ended drops were reported twice: %d", ended)
	}
}
