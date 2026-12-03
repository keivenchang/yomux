// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/keivenchang/yomux/internal/finder"
	"github.com/keivenchang/yomux/internal/testsupport"
)

func TestShareRejectsLoneCROnEveryDiskReload(t *testing.T) {
	for _, route := range []string{"refresh", "resume", "recovery"} {
		t.Run(route, func(t *testing.T) {
			s, path := newShareFixture(t)
			_, _, grant := createShareFixture(t, s, path, true, 1)
			doc := grant.Resources[0].document
			if err := s.journalShareDocument(doc, doc.Text); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte("external\rbroken"), 0600); err != nil {
				t.Fatal(err)
			}
			response := httptest.NewRecorder()
			switch route {
			case "refresh":
				s.shareHostDocument(response, httptest.NewRequest("GET", "https://example.test/api/share/document?path="+url.QueryEscape(path)+"&client=host-client-12345", nil))
			case "resume":
				s.shareHostDocument(response, httptest.NewRequest("POST", "https://example.test/api/share/document?path="+url.QueryEscape(path)+"&client=host-client-12345", strings.NewReader(`{"version":0,"resolve":"resume"}`)))
			case "recovery":
				body, err := json.Marshal(map[string]string{"path": path, "action": "restore"})
				if err != nil {
					t.Fatal(err)
				}
				s.shareRecovery(response, httptest.NewRequest("POST", "https://example.test/api/share/recovery", bytes.NewReader(body)))
			}
			if !strings.Contains(response.Body.String(), "unsupported_file") {
				t.Fatalf("%s admitted lone CR: %d %s", route, response.Code, response.Body.String())
			}
			data, err := os.ReadFile(path)
			if err != nil || string(data) != "external\rbroken" || doc.Saved != "hello\n" {
				t.Fatalf("invalid reload changed disk=%q saved=%q: %v", data, doc.Saved, err)
			}
		})
	}
}

func TestShareReadonlyCRLFPDFIsFresh(t *testing.T) {
	s, path := newShareFixture(t)
	if err := os.WriteFile(path, []byte("hello\r\n"), 0600); err != nil {
		t.Fatal(err)
	}
	id, secret, grant := createShareFixture(t, s, path, false, 1)
	cookie := joinShareFixture(t, s, id, secret)
	if err := s.sharePublishPDF(path, "hello\n", []byte("%PDF-1.4\nfixture")); err != nil {
		t.Fatal(err)
	}
	response := shareRequest(s, "GET", "/share/"+id+"/"+grant.Resources[0].ID, nil, cookie)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"pdf_stale":false`) {
		t.Fatalf("CRLF PDF freshness %d %s", response.Code, response.Body.String())
	}
}

func TestShareLocalEditorPathsAreCanonicalAndEmptyMapsPruned(t *testing.T) {
	s, path := newShareFixture(t)
	alias := filepath.Dir(path) + "/./" + filepath.Base(path)
	reportShareLocalEditors(t, s, path, "first-client-12345")
	reportShareLocalEditors(t, s, alias, "second-client-12345")
	if s.shares.documents[path] == nil || len(s.shares.editors) != 1 {
		t.Fatalf("aliases did not share a document: documents=%d paths=%d", len(s.shares.documents), len(s.shares.editors))
	}
	for _, client := range []string{"first-client-12345", "second-client-12345"} {
		response := httptest.NewRecorder()
		s.shareLocalEditing(response, httptest.NewRequest("POST", "/api/share/editing", strings.NewReader(`{"client":"`+client+`","files":[]}`)))
		if response.Code != 200 {
			t.Fatalf("close: %d %s", response.Code, response.Body.String())
		}
	}
	if len(s.shares.editors) != 0 {
		t.Fatalf("closed editors retained %d empty path maps", len(s.shares.editors))
	}
}

func TestSharePausedUnchangedDocumentDoesNotReread(t *testing.T) {
	s, path := newShareFixture(t)
	fileSettleClock = func() time.Time { return time.Now().Add(time.Hour) }
	t.Cleanup(func() { fileSettleClock = time.Now })
	_, _, grant := createShareFixture(t, s, path, true, 1)
	doc := grant.Resources[0].document
	doc.mu.Lock()
	defer doc.mu.Unlock()
	s.refreshShareDocument(context.Background(), doc, true)
	doc.Paused = "document_revision_limit"
	for range 3 {
		s.refreshShareDocument(context.Background(), doc, true)
	}
	if doc.diskReads != 1 || doc.Paused != "document_revision_limit" {
		t.Fatalf("unchanged paused document reads=%d paused=%q", doc.diskReads, doc.Paused)
	}
	if err := os.WriteFile(path, []byte("changed\n"), 0600); err != nil {
		t.Fatal(err)
	}
	s.refreshShareDocument(context.Background(), doc, true)
	if doc.diskReads != 2 || doc.Saved != "changed\n" {
		t.Fatalf("changed paused document reads=%d saved=%q", doc.diskReads, doc.Saved)
	}
}

func TestShareRevisionLimitRetriesSameDiskVersionAfterBudgetFrees(t *testing.T) {
	s, path := newShareFixture(t)
	_, _, grant := createShareFixture(t, s, path, true, 1)
	doc := grant.Resources[0].document
	originalClock := fileSettleClock
	fileSettleClock = func() time.Time { return time.Now().Add(time.Hour) }
	t.Cleanup(func() { fileSettleClock = originalClock })
	if err := os.WriteFile(path, []byte("external edit\n"), 0600); err != nil {
		t.Fatal(err)
	}
	doc.mu.Lock()
	defer doc.mu.Unlock()
	s.shares.historyBytes.Store(64 << 20)
	s.refreshShareDocument(context.Background(), doc, true)
	if doc.Paused != "document_revision_limit" || doc.diskReads != 1 || doc.Saved != "hello\n" {
		t.Fatalf("initial budget rejection paused=%q reads=%d saved=%q", doc.Paused, doc.diskReads, doc.Saved)
	}
	s.shares.historyBytes.Store(0)
	s.refreshShareDocument(context.Background(), doc, true)
	if doc.Paused != "" || doc.diskReads != 2 || doc.Saved != "external edit\n" {
		t.Fatalf("freed budget did not retry unchanged version: paused=%q reads=%d saved=%q", doc.Paused, doc.diskReads, doc.Saved)
	}
}

func TestShareUnsupportedDiskVersionIsObservedWithoutAdmittingText(t *testing.T) {
	for _, unsupported := range []string{"lone\rcarriage", "nul\x00byte", "bad\xffutf8"} {
		t.Run(unsupported, func(t *testing.T) {
			s, path := newShareFixture(t)
			fileSettleClock = func() time.Time { return time.Now().Add(time.Hour) }
			t.Cleanup(func() { fileSettleClock = time.Now })
			_, _, grant := createShareFixture(t, s, path, true, 1)
			doc := grant.Resources[0].document
			if err := os.WriteFile(path, []byte(unsupported), 0600); err != nil {
				t.Fatal(err)
			}
			poll := func() {
				s.shareHostDocument(httptest.NewRecorder(), httptest.NewRequest("GET", "https://example.test/api/share/document?path="+url.QueryEscape(path)+"&client=host-client-12345", nil))
			}
			for range 3 {
				poll()
			}
			if doc.diskReads != 1 || doc.Paused != "unsupported_file" || doc.Saved != "hello\n" || doc.lineEnding != "" {
				t.Fatalf("unsupported observation reads=%d paused=%q saved=%q lineEnding=%q", doc.diskReads, doc.Paused, doc.Saved, doc.lineEnding)
			}
			if err := os.WriteFile(path, []byte("valid\r\n"), 0600); err != nil {
				t.Fatal(err)
			}
			poll()
			if doc.diskReads != 2 || doc.Paused != "" || doc.Saved != "valid\n" || doc.lineEnding != "\r\n" {
				t.Fatalf("changed observation reads=%d paused=%q saved=%q lineEnding=%q", doc.diskReads, doc.Paused, doc.Saved, doc.lineEnding)
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			for range 3 {
				poll()
			}
			if doc.diskReads != 5 || doc.diskVersion != nil || doc.Paused != "file_unavailable" {
				t.Fatalf("unversioned failure reads=%d version=%v paused=%q", doc.diskReads, doc.diskVersion, doc.Paused)
			}
		})
	}
}

func TestShareRecoveryPreservesReadonlyCompileAndSavedJournalFailure(t *testing.T) {
	for _, journalFailure := range []bool{false, true} {
		t.Run(map[bool]string{false: "read-only-share", true: "journal-failure"}[journalFailure], func(t *testing.T) {
			if journalFailure && os.Geteuid() == 0 {
				t.Skip("requires unprivileged filesystem permissions")
			}
			s, path := newShareFixture(t)
			tex := strings.TrimSuffix(path, ".md") + ".tex"
			if err := os.Rename(path, tex); err != nil {
				t.Fatal(err)
			}
			tools := t.TempDir()
			if err := testsupport.WriteExecutable(filepath.Join(tools, "pdflatex"), []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", tools)
			s.texCompileMu.Lock()
			defer s.texCompileMu.Unlock()
			producer, stop := context.WithCancel(context.Background())
			s.producerContext = producer
			t.Cleanup(func() { stop(); s.stopBackgroundWork() })
			id, secret, grant := createShareFixture(t, s, tex, true, 1)
			cookie := joinShareFixture(t, s, id, secret)
			doc := grant.Resources[0].document
			if err := os.WriteFile(tex, []byte("external\n"), 0600); err != nil {
				t.Fatal(err)
			}
			body := map[string]any{"version": 0, "updates": []map[string]any{{"id": "retained-operation-1", "changes": json.RawMessage(`[[0,"draft "],6]`)}}}
			if response := shareRequest(s, "POST", "/share/"+id+"/"+grant.Resources[0].ID+"?client=recovery-client-1", body, cookie); response.Code != 200 {
				t.Fatalf("draft %d %s", response.Code, response.Body.String())
			}
			createNamedShareFixture(t, s, tex, "Readonly guest", false, 1)
			stopped := httptest.NewRecorder()
			s.shareAdmin(stopped, httptest.NewRequest("DELETE", "https://example.test/api/share?id="+id, nil))
			if stopped.Code != 200 {
				t.Fatal(stopped.Body.String())
			}
			if journalFailure {
				directory := filepath.Dir(s.shareJournalPath(tex))
				if err := os.Chmod(directory, 0500); err != nil {
					t.Fatal(err)
				}
				defer func() {
					if err := os.Chmod(directory, 0700); err != nil {
						t.Error(err)
					}
				}()
			}
			request, err := json.Marshal(map[string]string{"path": tex, "action": "restore"})
			if err != nil {
				t.Fatal(err)
			}
			response := httptest.NewRecorder()
			s.shareRecovery(response, httptest.NewRequest("POST", "https://example.test/api/share/recovery", bytes.NewReader(request)))
			wantCode := 200
			if journalFailure {
				wantCode = 409
				if !strings.Contains(response.Body.String(), "journal_unavailable") {
					t.Fatalf("missing journal conflict: %s", response.Body.String())
				}
			}
			data, err := os.ReadFile(tex)
			if response.Code != wantCode || err != nil || string(data) != "draft hello\n" {
				t.Fatalf("recover status=%d disk=%q err=%v: %s", response.Code, data, err, response.Body.String())
			}
			doc.mu.Lock()
			pending := doc.texCancel != nil
			doc.mu.Unlock()
			if !pending || s.shares.documents[tex] != nil {
				t.Fatalf("read-only share pending compile=%v retained idle document=%v", pending, s.shares.documents[tex] != nil)
			}
		})
	}
}

type shareDiskBarrierContext struct {
	context.Context
	entered chan struct{}
	release chan struct{}
	once    sync.Once
	skip    int32
	calls   atomic.Int32
}

func (ctx *shareDiskBarrierContext) Err() error {
	if ctx.calls.Add(1) <= ctx.skip {
		return ctx.Context.Err()
	}
	ctx.once.Do(func() {
		close(ctx.entered)
		<-ctx.release
	})
	return ctx.Context.Err()
}

func TestSharePrivateReservationReleaseRetainsAndAutomaticallyDrains(t *testing.T) {
	s, path := newShareFixture(t)
	t.Cleanup(s.stopBackgroundWork)
	file, failure := s.finder.GrantFile(context.Background(), path)
	if failure != nil {
		t.Fatal(failure)
	}
	doc, err := newShareDocument(file, shareDiskRecord(path, []byte("hello\n")))
	if err != nil {
		t.Fatal(err)
	}
	if failure := file.ReserveWrites(context.Background()); failure != nil {
		t.Fatal(failure)
	}
	// LockContext checks cancellation once before, then once after acquiring Finder's mutation
	// owner. Hold the latter check to block actual releases without adding a production test hook.
	mutation, cancelMutation := context.WithCancel(context.Background())
	defer cancelMutation()
	barrier := &shareDiskBarrierContext{Context: mutation, entered: make(chan struct{}), release: make(chan struct{}), skip: 1}
	defer close(barrier.release)
	mutating := make(chan *finder.Error, 1)
	go func() {
		_, failure := s.finder.Write(barrier, filepath.Join(filepath.Dir(path), "unrelated.md"), "unused", nil)
		mutating <- failure
	}()
	select {
	case <-barrier.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("Finder mutation did not reach its owned barrier")
	}
	// Drive the same failed bounded attempt without spending the production five-second deadline.
	expired, cancel := context.WithDeadline(context.Background(), time.Unix(0, 0))
	defer cancel()
	s.shares.mu.Lock()
	s.releaseShareDocumentsWithContextLocked(expired, map[string]*shareDocument{path: doc})
	retained := s.shares.pendingReleases[file] == doc && s.shares.releaseCancel != nil
	s.shares.mu.Unlock()
	if !retained {
		t.Fatal("failed private release lost its reservation owner or automatic cleanup worker")
	}
	// Read-only admission has no Finder write reservation to acquire and must still progress.
	body, err := json.Marshal(map[string]any{"guest": "Unrelated guest", "minutes": 1, "limit": 1,
		"resources": []map[string]any{{"kind": "file", "path": path}}})
	if err != nil {
		t.Fatal(err)
	}
	unrelated := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		response := httptest.NewRecorder()
		s.shareAdmin(response, httptest.NewRequest("POST", "https://example.test/api/share", bytes.NewReader(body)))
		unrelated <- response
	}()
	select {
	case response := <-unrelated:
		if response.Code != 201 {
			t.Fatalf("unrelated grant %d %s", response.Code, response.Body.String())
		}
	case <-time.After(2 * time.Second):
		t.Fatal("private release blocked an unrelated read-only grant")
	}
	cancelMutation()
	barrier.release <- struct{}{}
	select {
	case failure := <-mutating:
		if failure == nil {
			t.Fatal("cancelled fixture mutation was accepted")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("fixture mutation did not release Finder ownership")
	}
	drained := make(chan struct{})
	go func() { s.backgroundWork.Wait(); close(drained) }()
	select {
	case <-drained:
	case <-time.After(5 * time.Second):
		t.Fatal("automatic private reservation cleanup did not drain")
	}
	s.shares.mu.Lock()
	remaining := len(s.shares.pendingReleases)
	s.shares.mu.Unlock()
	if remaining != 0 {
		t.Fatal("released private reservation retained a cleanup entry")
	}
	if _, failure := s.finder.Write(context.Background(), path, "ordinary save\n", nil); failure != nil {
		t.Fatalf("private reservation still blocks ordinary save: %v", failure)
	}
}

func TestShareDiskAdmissionDoesNotHoldRegistry(t *testing.T) {
	for _, route := range []string{"local-open", "new-share", "membership", "recovery", "pdf"} {
		t.Run(route, func(t *testing.T) {
			s, path := newShareFixture(t)
			ctx := &shareDiskBarrierContext{Context: context.Background(), entered: make(chan struct{}), release: make(chan struct{})}
			defer close(ctx.release)
			var run func()
			switch route {
			case "local-open":
				reportShareLocalEditors(t, s, path, "first-client-12345")
				body, err := json.Marshal(map[string]any{"client": "second-client-12345", "files": []map[string]any{{"path": path, "clean": true}}})
				if err != nil {
					t.Fatal(err)
				}
				run = func() {
					s.shareLocalEditing(httptest.NewRecorder(), httptest.NewRequest("POST", "/api/share/editing", bytes.NewReader(body)).WithContext(ctx))
				}
			case "new-share":
				body, err := json.Marshal(map[string]any{"guest": "Disk guest", "minutes": 5, "limit": 1, "resources": []map[string]any{{"kind": "file", "path": path, "writable": true, "saved_content": "hello\n"}}})
				if err != nil {
					t.Fatal(err)
				}
				run = func() {
					s.shareAdmin(httptest.NewRecorder(), httptest.NewRequest("POST", "https://example.test/api/share", bytes.NewReader(body)).WithContext(ctx))
				}
			case "membership":
				id, _, grant := createShareFixture(t, s, path, false, 1)
				body, err := json.Marshal(map[string]any{"resource": grant.Resources[0].ID, "writable": true, "permission_revision": grant.Resources[0].PermissionRevision, "saved_content": "hello\n"})
				if err != nil {
					t.Fatal(err)
				}
				run = func() {
					s.shareAdmin(httptest.NewRecorder(), httptest.NewRequest("PATCH", "https://example.test/api/share?id="+id, bytes.NewReader(body)).WithContext(ctx))
				}
			case "recovery":
				_, _, grant := createShareFixture(t, s, path, true, 1)
				if err := s.journalShareDocument(grant.Resources[0].document, "hello\n"); err != nil {
					t.Fatal(err)
				}
				body, err := json.Marshal(map[string]string{"path": path, "action": "restore"})
				if err != nil {
					t.Fatal(err)
				}
				run = func() {
					s.shareRecovery(httptest.NewRecorder(), httptest.NewRequest("POST", "https://example.test/api/share/recovery", bytes.NewReader(body)).WithContext(ctx))
				}
			case "pdf":
				createShareFixture(t, s, path, false, 1)
				file, failure := s.finder.GrantFile(context.Background(), path)
				if failure != nil {
					t.Fatal(failure)
				}
				doc, err := newShareDocument(file, shareDiskRecord(path, []byte("hello\n")))
				if err != nil {
					t.Fatal(err)
				}
				run = func() { s.publishSharedTeX(ctx, doc, "hello\n", []byte("%PDF-fixture")) }
			}
			done := make(chan struct{})
			go func() { run(); close(done) }()
			select {
			case <-ctx.entered:
			case <-time.After(5 * time.Second):
				t.Fatal("disk operation did not reach its context barrier")
			}
			free := s.shares.mu.TryLock()
			if free {
				s.shares.mu.Unlock()
			}
			ctx.release <- struct{}{}
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("disk operation did not finish")
			}
			if !free {
				t.Fatal("disk admission retained the registry lock")
			}
		})
	}
}

func TestShareExistingDocumentSourceRevalidated(t *testing.T) {
	s, path := newShareFixture(t)
	_, _, grant := createShareFixture(t, s, path, true, 1)
	resource := &shareResource{Kind: "file", Path: path, file: grant.Resources[0].file}
	saved := "hello\n"
	pending := map[string]*shareDocument{}
	doc, err := s.prepareShareDocument(context.Background(), resource, &saved, pending)
	if err != nil {
		t.Fatal(err)
	}
	resource.document = doc
	if err := os.WriteFile(path, []byte("replacement\n"), 0600); err != nil {
		t.Fatal(err)
	}
	s.shares.mu.Lock()
	code := s.reserveShareDocumentsLocked(context.Background(), pending, []*shareResource{resource})
	s.shares.mu.Unlock()
	if code == "" {
		t.Fatal("publication admitted an existing document after source changed")
	}
}

func TestSharePDFSurvivingGrantStillReceivesPublication(t *testing.T) {
	s, path := newShareFixture(t)
	id, _, _ := createShareFixture(t, s, path, false, 1)
	_, _, remaining := createNamedShareFixture(t, s, path, "Remaining guest", false, 1)
	file, failure := s.finder.GrantFile(context.Background(), path)
	if failure != nil {
		t.Fatal(failure)
	}
	doc, err := newShareDocument(file, shareDiskRecord(path, []byte("hello\n")))
	if err != nil {
		t.Fatal(err)
	}
	ctx := &shareDiskBarrierContext{Context: context.Background(), entered: make(chan struct{}), release: make(chan struct{})}
	done := make(chan struct{})
	go func() { defer close(done); s.publishSharedTeX(ctx, doc, "hello\n", []byte("%PDF-fixture")) }()
	<-ctx.entered
	response := httptest.NewRecorder()
	s.shareAdmin(response, httptest.NewRequest("DELETE", "https://example.test/api/share?id="+id, nil))
	close(ctx.release)
	<-done
	if response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	if len(remaining.Resources[0].pdf) == 0 {
		t.Fatal("one revoked grant suppressed PDF for surviving grant")
	}
}

func TestSharePrivateAdmissionCannotReuseRetiredReservationOwner(t *testing.T) {
	s, path := newShareFixture(t)
	_, _, grant := createShareFixture(t, s, path, false, 1)
	resource := grant.Resources[0]
	saved := "hello\n"
	pending := make(map[string]*shareDocument)
	old, err := s.prepareShareDocument(context.Background(), resource, &saved, pending)
	if err != nil {
		t.Fatal(err)
	}
	if old.file == resource.file {
		t.Fatal("private admission reused the surviving read-only resource's reservation owner")
	}
	if failure := old.file.ReserveWrites(context.Background()); failure != nil {
		t.Fatal(failure)
	}
	// Retain the failed admission as if its bounded cleanup attempt had expired. The next
	// membership request must conflict until cleanup releases this exact reservation owner.
	s.shares.pendingReleases = map[*finder.GrantedFile]*shareDocument{old.file: old}
	change := func() *httptest.ResponseRecorder {
		response := httptest.NewRecorder()
		s.shares.mu.Lock()
		s.changeShareMembershipLocked(response, httptest.NewRequest("POST", "https://example.test/api/share", nil), grant, grant.Revision,
			[]shareSelection{{ID: resource.ID, Writable: true, SavedContent: &saved}}, true)
		s.shares.mu.Unlock()
		return response
	}
	if response := change(); response.Code != 409 {
		t.Fatalf("admission before cleanup: %d %s", response.Code, response.Body.String())
	}
	s.tryShareDocumentRelease(context.Background(), old)
	if response := change(); response.Code != 200 {
		t.Fatalf("admission after cleanup: %d %s", response.Code, response.Body.String())
	}
	current := s.shares.documents[path]
	if current == nil || current.file == old.file || current.file == resource.file {
		t.Fatal("new document did not receive an independent pinned reservation owner")
	}
	// Replay a stale cleanup after the newer admission, including its map retirement. Neither
	// Finder's reservation nor the newer document's pending cleanup may be affected.
	s.shares.pendingReleases[current.file] = current
	s.tryShareDocumentRelease(context.Background(), old)
	if s.shares.pendingReleases[current.file] != current {
		t.Fatal("stale cleanup retired the newer document's cleanup owner")
	}
	if _, failure := s.finder.Write(context.Background(), path, "must remain blocked\n", nil); failure == nil || failure.Code != "collaboration_owns_save" {
		t.Fatalf("stale cleanup released the published document's reservation: %v", failure)
	}
	s.tryShareDocumentRelease(context.Background(), current)
	if _, failure := s.finder.Write(context.Background(), path, "cleanup complete\n", nil); failure != nil {
		t.Fatalf("new cleanup did not release its own reservation: %v", failure)
	}
}

func TestSharePrivateReleaseRetiresOnlyMatchingDocument(t *testing.T) {
	s, path := newShareFixture(t)
	file, failure := s.finder.GrantFile(context.Background(), path)
	if failure != nil {
		t.Fatal(failure)
	}
	old, err := newShareDocument(file, shareDiskRecord(path, []byte("hello\n")))
	if err != nil {
		t.Fatal(err)
	}
	next, err := newShareDocument(file, shareDiskRecord(path, []byte("hello\n")))
	if err != nil {
		t.Fatal(err)
	}
	// Retirement must compare the value as well as the map key, even when a stale caller still
	// holds the old document. Normal preparation additionally forks the underlying grant.
	s.shares.pendingReleases = map[*finder.GrantedFile]*shareDocument{file: next}
	s.tryShareDocumentRelease(context.Background(), old)
	if s.shares.pendingReleases[file] != next {
		t.Fatal("old document retirement deleted a replacement cleanup record")
	}
	s.tryShareDocumentRelease(context.Background(), next)
	if len(s.shares.pendingReleases) != 0 {
		t.Fatal("matching document cleanup was not retired")
	}
}
