// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type texValidationBarrierInfo struct {
	os.FileInfo
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (info *texValidationBarrierInfo) Sys() any {
	info.once.Do(func() { close(info.entered) })
	<-info.release
	return info.FileInfo.Sys()
}

func TestTeXStaleValidatorDoesNotEvictFreshEntry(t *testing.T) {
	path := filepath.Join(t.TempDir(), "input.tex")
	if err := os.WriteFile(path, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	barrier := &texValidationBarrierInfo{FileInfo: before, entered: make(chan struct{}), release: make(chan struct{})}
	defer close(barrier.release)
	s := &server{}
	key := texPreviewKey{id: "tex:stale-validator"}
	meta := texPreviewEntry{inputs: []texPreviewInput{{path: path, info: barrier, digest: sha256.Sum256([]byte("old"))}}}
	s.memoryCache.put(memoryCacheTeX, key.id, []byte("old PDF"), meta, 1024)
	if err := os.WriteFile(path, []byte("changed input"), 0600); err != nil {
		t.Fatal(err)
	}
	result := make(chan bool, 1)
	go func() { _, ok := s.validTexPreview(key); result <- ok }()
	select {
	case <-barrier.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("validator did not reach the old entry's version check")
	}
	s.memoryCache.put(memoryCacheTeX, key.id, []byte("fresh PDF"), texPreviewEntry{}, 1024)
	// Release only this stale validation; its conditional eviction must retain the replacement.
	barrier.release <- struct{}{}
	select {
	case ok := <-result:
		if ok {
			t.Fatal("changed old input was accepted")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("stale validator did not finish")
	}
	if output, ok := s.validTexPreview(key); !ok || string(output.pdf) != "fresh PDF" {
		t.Fatalf("stale validation removed the replacement: hit=%v pdf=%q", ok, output.pdf)
	}
}

func TestTeXForegroundBackgroundJointMissCancellation(t *testing.T) {
	for _, cancelForeground := range []bool{false, true} {
		t.Run(map[bool]string{false: "background-cancelled", true: "foreground-cancelled"}[cancelForeground], func(t *testing.T) {
			s, root, runs := texCacheFixture(t)
			compiler, kind := s.texCompiler()
			document := filepath.Join(root, "document.tex")
			parent, stopBackground := context.WithCancel(context.Background())
			defer stopBackground()
			s.texCompileMu.Lock()
			locked := true
			defer func() {
				if locked {
					s.texCompileMu.Unlock()
				}
			}()
			background := make(chan bool, 1)
			go func() { background <- s.compileSharedTeX(parent, &shareDocument{Path: document}, "standalone") }()
			deadline := time.Now().Add(5 * time.Second)
			for {
				s.texBackgroundMu.Lock()
				registered := len(s.texBackground)
				s.texBackgroundMu.Unlock()
				if registered == 1 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("background compile did not register")
				}
				runtime.Gosched()
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			body, err := json.Marshal(map[string]string{"path": document, "content": "standalone", "job_id": "joint-miss-preview-1"})
			if err != nil {
				t.Fatal(err)
			}
			foreground := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				response := httptest.NewRecorder()
				s.texPreview(response, httptest.NewRequest("POST", "/api/tex/preview", bytes.NewReader(body)).WithContext(ctx))
				foreground <- response
			}()
			for {
				s.texBackgroundMu.Lock()
				waiting := s.texInteractive
				s.texBackgroundMu.Unlock()
				if waiting == 1 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("foreground compile did not queue")
				}
				runtime.Gosched()
			}
			if cancelForeground {
				cancel()
			} else {
				stopBackground()
			}
			select {
			case <-background:
			case <-time.After(5 * time.Second):
				t.Fatal("background compile retained the cancelled compiler wait")
			}
			s.texCompileMu.Unlock()
			locked = false
			select {
			case response := <-foreground:
				if cancelForeground {
					if !strings.Contains(response.Body.String(), "compile_cancelled") || runs() != 0 {
						t.Fatalf("cancelled foreground: runs=%d %s", runs(), response.Body.String())
					}
				} else if response.Header().Get("Content-Type") != "application/pdf" || runs() != 1 {
					t.Fatalf("surviving foreground: runs=%d %s", runs(), response.Body.String())
				}
			case <-time.After(10 * time.Second):
				t.Fatal("foreground compile did not finish")
			}
			// The background entry point still compiles and then reuses its own validated key.
			before := runs()
			for range 2 {
				pdf, err := s.compileBackgroundTeX(context.Background(), compiler, kind, "standalone")
				if err != nil || !strings.Contains(string(pdf), "standalone") {
					t.Fatalf("background retry %q: %v", pdf, err)
				}
			}
			if runs() != before+1 {
				t.Fatalf("background retry compiled %d times, want one", runs()-before)
			}
		})
	}
}
