// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Browser pages report their JavaScript errors here so they reach YO!Stats > Logs from every
// tab and the server log, instead of living only in the tab that hit them.
const (
	maxClientErrorBatch       = 20
	maxClientErrorFieldBytes  = 2048
	clientErrorWindow         = time.Minute
	maxClientErrorsPerWindow  = 60
	maxClientErrorCategoryLen = 32
)

// clientErrorLimiter caps browser reports per minute for the whole server, so one page stuck in
// an error loop cannot flood the shared log. Its zero value is ready to use.
type clientErrorLimiter struct {
	mu          sync.Mutex
	windowStart time.Time
	accepted    int
	dropped     int
}

// admit reports whether one more entry fits the current window, and how many entries the
// window that just ended dropped, so the caller can log that once.
func (l *clientErrorLimiter) admit(now time.Time) (bool, int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	endedDrops := 0
	if l.windowStart.IsZero() || now.Sub(l.windowStart) >= clientErrorWindow {
		endedDrops = l.dropped
		l.windowStart, l.accepted, l.dropped = now, 0, 0
	}
	if l.accepted >= maxClientErrorsPerWindow {
		l.dropped++
		return false, endedDrops
	}
	l.accepted++
	return true, endedDrops
}

func clientErrorField(value any) string {
	text, _ := value.(string)
	text = strings.TrimSpace(text)
	if len(text) > maxClientErrorFieldBytes {
		text = text[:maxClientErrorFieldBytes]
	}
	return text
}

func clientErrorCategory(value any) string {
	text := strings.ToLower(clientErrorField(value))
	var builder strings.Builder
	for _, char := range text {
		if (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char == '-' || char == '_' || char == '.' {
			builder.WriteRune(char)
		}
		if builder.Len() >= maxClientErrorCategoryLen {
			break
		}
	}
	if builder.Len() == 0 {
		return "js"
	}
	return builder.String()
}

func (s *server) clientErrors(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var body map[string]any
	if err := decodeJSONBody(r.Body, 64*1024, &body); err != nil || body == nil {
		w.Header().Set("Connection", "close")
		jsonResponse(w, http.StatusBadRequest, map[string]any{"error": "invalid client errors"})
		return
	}
	rawErrors, ok := body["errors"].([]any)
	if !ok || len(rawErrors) == 0 || len(rawErrors) > maxClientErrorBatch {
		jsonResponse(w, http.StatusBadRequest, map[string]any{"error": "invalid client errors", "max_errors": maxClientErrorBatch})
		return
	}
	clientID := clientErrorField(body["client_id"])
	if len(clientID) > 96 {
		clientID = clientID[:96]
	}
	ring := s.logState()
	accepted, dropped := 0, 0
	for _, raw := range rawErrors {
		entry, ok := raw.(map[string]any)
		if !ok {
			jsonResponse(w, http.StatusBadRequest, map[string]any{"error": "invalid client error"})
			return
		}
		message := clientErrorField(entry["message"])
		if message == "" {
			jsonResponse(w, http.StatusBadRequest, map[string]any{"error": "client error needs a message"})
			return
		}
		level := "error"
		if clientErrorField(entry["level"]) == "warning" {
			level = "warning"
		}
		category := clientErrorCategory(entry["category"])
		count := 1
		if value, ok := entry["count"].(float64); ok && value > 1 && value < 1e6 {
			count = int(value)
		}
		admitted, endedDrops := s.clientErrorLimit.admit(time.Now())
		if endedDrops > 0 {
			ring.emitCategory("warning", "browser", "js", "browser error reports dropped by the per-minute limit: "+strconv.Itoa(endedDrops))
		}
		if !admitted {
			dropped++
			continue
		}
		text := message
		if detail := clientErrorField(entry["detail"]); detail != "" {
			text += "\n" + detail
		}
		if count > 1 {
			text += "\n(repeated " + strconv.Itoa(count) + " times)"
		}
		if page := clientErrorField(entry["page"]); page != "" {
			text += "\npage: " + page
		}
		ring.emitCategory(level, "browser", category, text)
		slog.Warn("browser_error", "level", level, "category", category, "client_id", clientID, "count", count, "message", text)
		accepted++
	}
	jsonResponse(w, http.StatusOK, map[string]any{"ok": true, "accepted": accepted, "dropped": dropped})
}
