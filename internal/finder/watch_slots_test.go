// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package finder

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"
)

func watchSlotFile(t *testing.T, root, name string) map[string]any {
	t.Helper()
	path := filepath.Join(root, name)
	if err := os.WriteFile(path, []byte("document"), 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]any{"path": path, "file_id": fileID(info)}
}

func startWatchSlotReview(t *testing.T, s *Service, client string, row map[string]any) map[string]any {
	t.Helper()
	request := map[string]any{"client_id": client, "tracking_id": row["tracking_id"], "action": "start", "minutes": float64(0)}
	review, err := s.Review(request)
	if err != nil {
		t.Fatal(err)
	}
	request["action"] = "read"
	request["review_id"] = review["review_id"]
	return request
}

func TestWatchClientCapacityReclaimsOldestReleasedLease(t *testing.T) {
	for _, name := range []string{"all-disconnected", "connected-client", "reopened-event-stream", "expired-lease"} {
		t.Run(name, func(t *testing.T) {
			s, root := newTestService(t, nil)
			paths := []map[string]any{
				watchSlotFile(t, root, "reconnect.md"),
				watchSlotFile(t, root, "oldest.md"),
				watchSlotFile(t, root, "shared.md"),
			}
			reviews := make([]map[string]any, 2)
			descriptors := make([]*os.File, 2)
			for i := 0; i < maxActiveWatchClients; i++ {
				client := fmt.Sprintf("client-%02d", i)
				path := paths[min(i, len(paths)-1)]
				row := registerTestOpenFile(t, s, client, path["path"].(string), path["file_id"].(string), "", nil)
				if i < len(reviews) {
					reviews[i] = startWatchSlotReview(t, s, client, row)
					s.mu.Lock()
					descriptors[i] = s.openFiles[row["tracking_id"].(string)].file
					s.mu.Unlock()
				}
			}
			if name == "reopened-event-stream" {
				// Reattach the oldest client before its watch POST, then close
				// only one stream. The remaining stream still pins this lease.
				s.ReleaseWatchClient("client-00")
				s.ConnectWatchClient("client-00")
				s.ConnectWatchClient("client-00")
				s.ReleaseWatchClient("client-00")
				defer s.ReleaseWatchClient("client-00")
			}
			// Registration order differs from disconnect order.
			for i := 1; i < maxActiveWatchClients; i++ {
				s.ReleaseWatchClient(fmt.Sprintf("client-%02d", i))
			}
			if name == "all-disconnected" || name == "expired-lease" {
				s.ReleaseWatchClient("client-00")
			}
			s.ReleaseWatchClient("client-01")

			if _, err := s.WatchRoots(context.Background(), map[string]any{
				"client_id": "bad", "open_files": []any{paths[1], "invalid row"},
			}); err == nil || err.Status != http.StatusBadRequest {
				t.Fatalf("invalid registration at capacity = %v", err)
			}
			s.mu.Lock()
			countAfterRejection := len(s.watches)
			_, firstReleasedPresent := s.watches["client-01"]
			s.mu.Unlock()
			if countAfterRejection != maxActiveWatchClients || !firstReleasedPresent {
				t.Fatalf("rejected request changed reservations: count=%d oldest=%v", countAfterRejection, firstReleasedPresent)
			}

			if name == "expired-lease" {
				s.mu.Lock()
				record := s.watches["client-02"]
				record.ExpiresAt = time.Now().Add(-time.Second)
				s.watches["client-02"] = record
				s.mu.Unlock()
			}
			if _, err := s.WatchRoots(context.Background(), map[string]any{"client_id": "new"}); err != nil {
				t.Fatalf("new active client rejected with disconnected leases: %v", err)
			}
			s.mu.Lock()
			count := len(s.watches)
			_, oldestPresent := s.watches["client-01"]
			_, runnerUpPresent := s.watches["client-02"]
			_, oldestReviewPresent := s.reviews[reviews[1]["review_id"].(string)]
			s.mu.Unlock()
			if name == "expired-lease" {
				if count != maxActiveWatchClients || !oldestPresent || runnerUpPresent || !oldestReviewPresent {
					t.Fatalf("expired lease displaced a valid lease: count=%d oldest=%v expired=%v review=%v", count, oldestPresent, runnerUpPresent, oldestReviewPresent)
				}
			} else {
				if count != maxActiveWatchClients || oldestPresent || !runnerUpPresent || oldestReviewPresent {
					t.Fatalf("wrong leases reclaimed: count=%d oldest=%v next=%v review=%v", count, oldestPresent, runnerUpPresent, oldestReviewPresent)
				}
				if _, err := descriptors[1].Stat(); err == nil {
					t.Fatal("oldest watch's descriptor remained open after eviction")
				}
			}

			// Reconnecting now consumes its existing slot. The review and
			// descriptor must survive even though the registry is full again.
			path := paths[0]
			review := reviews[0]
			row := registerTestOpenFile(t, s, "client-00", path["path"].(string), path["file_id"].(string), review["tracking_id"].(string), nil)
			if row["tracking_id"] != review["tracking_id"] {
				t.Fatalf("reconnect changed tracking identity: %v", row)
			}
			if _, err := s.Review(review); err != nil {
				t.Fatalf("reconnect lost review: %v", err)
			}
			if _, err := descriptors[0].Stat(); err != nil {
				t.Fatalf("surviving client's descriptor closed: %v", err)
			}
		})
	}
}

func TestWatchDescriptorCapacityReclaimsOnlyRequiredPrefix(t *testing.T) {
	s, root := newTestService(t, nil)
	ctx := context.Background()
	rows := make([]any, 0, maxActiveWatchFiles)
	for i := 0; i < maxActiveWatchFiles; i++ {
		rows = append(rows, watchSlotFile(t, root, fmt.Sprintf("doc-%03d.md", i)))
	}
	register := func(client string, selection []any) []map[string]any {
		t.Helper()
		watch, err := s.WatchRoots(ctx, map[string]any{"client_id": client, "open_files": selection})
		if err != nil {
			t.Fatal(err)
		}
		return watch["open_files"].([]map[string]any)
	}
	register("connected", rows[:maxActiveWatchFiles-2])
	shared := register("oldest", rows[:1])[0]
	victim := register("middle", rows[maxActiveWatchFiles-2:maxActiveWatchFiles-1])[0]
	register("youngest", rows[maxActiveWatchFiles-1:])
	review := startWatchSlotReview(t, s, "middle", victim)
	sharedReview := startWatchSlotReview(t, s, "oldest", shared)
	// An empty reload registration can leave a live review as the only
	// holder of the descriptor. Its disconnected lease must still be reclaimable.
	register("middle", []any{})
	s.mu.Lock()
	victimDescriptor := s.openFiles[victim["tracking_id"].(string)].file
	sharedDescriptor := s.openFiles[shared["tracking_id"].(string)].file
	s.mu.Unlock()
	for _, client := range []string{"oldest", "middle", "youngest"} {
		s.ReleaseWatchClient(client)
	}

	extra := []any{watchSlotFile(t, root, "new.md"), watchSlotFile(t, root, "newer.md"), watchSlotFile(t, root, "newest.md")}
	if _, err := s.WatchRoots(ctx, map[string]any{"client_id": "over-capacity", "open_files": extra}); err == nil || err.Code != "watch_capacity_exceeded" {
		t.Fatalf("connected descriptor budget error = %v", err)
	}
	s.mu.Lock()
	countAfterRejection := len(s.watches)
	s.mu.Unlock()
	if countAfterRejection != 4 {
		t.Fatalf("unsatisfiable registration evicted leases: count=%d", countAfterRejection)
	}
	register("new", extra[:1])
	s.mu.Lock()
	count := len(s.openFiles)
	_, oldest := s.watches["oldest"]
	_, middle := s.watches["middle"]
	_, youngest := s.watches["youngest"]
	_, connected := s.watches["connected"]
	_, victimReview := s.reviews[review["review_id"].(string)]
	_, evictedSharedReview := s.reviews[sharedReview["review_id"].(string)]
	s.mu.Unlock()
	if count != maxActiveWatchFiles || oldest || middle || !youngest || !connected {
		t.Fatalf("descriptors=%d oldest=%v middle=%v youngest=%v connected=%v", count, oldest, middle, youngest, connected)
	}
	if victimReview || evictedSharedReview {
		t.Fatal("evicted reviews retained")
	}
	if _, err := victimDescriptor.Stat(); err == nil {
		t.Fatal("evicted exclusive descriptor still open")
	}
	if _, err := sharedDescriptor.Stat(); err != nil {
		t.Fatalf("connected client lost its shared descriptor: %v", err)
	}
}

func TestWatchAdmissionCancellationPreservesReservations(t *testing.T) {
	native := &cancellingNativeWatcher{events: make(chan nativeWatchEvent), started: make(chan struct{})}
	s, root := newTestServiceWithNative(t, nil, native, nativeWatchStatus{available: true})
	path := watchSlotFile(t, root, "retained.md")
	for i := 0; i < maxActiveWatchClients; i++ {
		client := fmt.Sprintf("released-%02d", i)
		registerTestOpenFile(t, s, client, path["path"].(string), path["file_id"].(string), "", nil)
		s.ReleaseWatchClient(client)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan *Error, 1)
	go func() {
		_, err := s.WatchRoots(ctx, map[string]any{"client_id": "cancelled", "roots": []any{root}})
		result <- err
	}()
	select {
	case <-native.started:
	case err := <-result:
		t.Fatalf("reserved registry rejected registration: %v", err)
	case <-time.After(time.Second):
		t.Fatal("native registration did not start")
	}
	cancel()
	select {
	case err := <-result:
		if err == nil || err.Code != "cancelled" {
			t.Fatalf("registration result = %#v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("cancelled registration did not finish")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, admitted := s.watches["cancelled"]
	_, oldest := s.watches["released-00"]
	if admitted || !oldest || len(s.watches) != maxActiveWatchClients || len(s.openFiles) != 1 {
		t.Fatalf("cancellation leaked state: admitted=%v oldest=%v watches=%d descriptors=%d", admitted, oldest, len(s.watches), len(s.openFiles))
	}
}

func TestWatchAdmissionProtectsConcurrentReconnect(t *testing.T) {
	native := &serializedNativeWatcher{
		events: make(chan nativeWatchEvent), firstStarted: make(chan struct{}),
		secondStarted: make(chan struct{}), releaseFirst: make(chan struct{}),
	}
	s, root := newTestServiceWithNative(t, nil, native, nativeWatchStatus{available: true})
	release := sync.OnceFunc(func() { close(native.releaseFirst) })
	defer release()
	path := watchSlotFile(t, root, "tracked.md")
	for i := 0; i < maxActiveWatchClients; i++ {
		client := fmt.Sprintf("released-%02d", i)
		registerTestOpenFile(t, s, client, path["path"].(string), path["file_id"].(string), "", nil)
		s.ReleaseWatchClient(client)
	}
	register := func(client string) <-chan *Error {
		result := make(chan *Error, 1)
		go func() {
			_, err := s.WatchRoots(context.Background(), map[string]any{
				"client_id": client, "roots": []any{root}, "open_files": []any{path},
			})
			result <- err
		}()
		return result
	}
	first := register("new")
	select {
	case <-native.firstStarted:
	case err := <-first:
		t.Fatalf("new registration rejected before native admission: %v", err)
	case <-time.After(time.Second):
		t.Fatal("native registration did not start")
	}
	reconnect := register("released-00")
	deadline := time.NewTimer(time.Second)
	defer deadline.Stop()
	for {
		s.mu.Lock()
		reconnecting := len(s.watches["released-00"].Roots) == 1
		s.mu.Unlock()
		if reconnecting {
			break
		}
		select {
		case err := <-reconnect:
			t.Fatalf("reconnect returned before native admission: %v", err)
		case <-deadline.C:
			t.Fatal("reconnect did not reserve its slot")
		default:
			runtime.Gosched()
		}
	}
	release()
	for _, result := range []<-chan *Error{first, reconnect} {
		select {
		case err := <-result:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(time.Second):
			t.Fatal("registration did not complete")
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	oldest, reconnected := s.watches["released-00"]
	_, runnerUp := s.watches["released-01"]
	_, admitted := s.watches["new"]
	if !reconnected || !oldest.DisconnectedAt.IsZero() || runnerUp || !admitted || len(s.watches) != maxActiveWatchClients {
		t.Fatalf("reconnected=%v next-oldest=%v admitted=%v watches=%d", reconnected, runnerUp, admitted, len(s.watches))
	}
}

func TestWatchRootCapacityUsesCommittedReplacement(t *testing.T) {
	native := &serializedNativeWatcher{
		events: make(chan nativeWatchEvent), firstStarted: make(chan struct{}),
		secondStarted: make(chan struct{}), releaseFirst: make(chan struct{}),
	}
	s, root := newTestServiceWithNative(t, nil, native, nativeWatchStatus{available: true})
	release := sync.OnceFunc(func() { close(native.releaseFirst) })
	defer release()
	s.mu.Lock()
	for _, client := range []string{"replace", "keep"} {
		roots := make([]string, MaxWatchRoots)
		for i := range roots {
			roots[i] = filepath.Join(root, fmt.Sprintf("%s-%03d", client, i))
		}
		s.watches[client] = watchRecord{Roots: roots, ExpiresAt: time.Now().Add(watchLeaseDuration)}
	}
	s.nativeRoots = s.activeWatchRootsLocked()
	s.mu.Unlock()

	replaced := make(chan *Error, 1)
	go func() {
		_, err := s.WatchRoots(context.Background(), map[string]any{"client_id": "replace", "open_files": []any{"invalid"}})
		replaced <- err
	}()
	select {
	case <-native.firstStarted:
	case <-time.After(time.Second):
		t.Fatal("tentative capacity reduction did not reach native registration")
	}
	admitted := make(chan *Error, 1)
	go func() {
		_, err := s.WatchRoots(context.Background(), map[string]any{"client_id": "new", "roots": []any{root}})
		admitted <- err
	}()
	select {
	case err := <-admitted:
		if err == nil || err.Code != "watch_capacity_exceeded" {
			t.Fatalf("new registration used tentative capacity: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("new registration waited on capacity held by the previous lease")
	}
	release()
	select {
	case err := <-replaced:
		if err == nil || err.Status != http.StatusBadRequest {
			t.Fatalf("failed replacement = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("invalid replacement did not return")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.watches["replace"].Roots) != MaxWatchRoots || len(s.watches) != 2 {
		t.Fatalf("invalid replacement changed watch capacity: %v", s.watches)
	}
}
