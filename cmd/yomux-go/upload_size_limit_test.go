// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestUploadSizeLimitPublishesLocalizedMeasurements(t *testing.T) {
	t.Setenv("YOLOMUX_FILE_TRANSFER_MAX_BYTES", "1048576")
	s := &server{config: t.TempDir()}
	limit := s.fileTransferMaxBytes()
	request := httptest.NewRequest(http.MethodPost, "/api/upload", strings.NewReader(""))
	request.ContentLength = limit + 1
	response := httptest.NewRecorder()
	s.upload(response, request)
	var envelope struct {
		UserMessage struct {
			Key    string         `json:"key"`
			Params map[string]any `json:"params"`
		} `json:"user_message"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	params := envelope.UserMessage.Params
	if response.Code != http.StatusRequestEntityTooLarge || envelope.UserMessage.Key != "fs.error.tooLarge" || params["label"] != "upload" || params["size"] != float64(limit+1) || params["max"] != float64(limit) {
		t.Fatalf("upload refusal lost its localized measurements: %d %s", response.Code, response.Body.String())
	}
}
