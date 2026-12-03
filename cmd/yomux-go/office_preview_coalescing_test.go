// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"errors"
	"runtime"
	"sync/atomic"
	"testing"
	"time"
)

func TestOfficeIdenticalMissesKeepSurvivingCaller(t *testing.T) {
	for _, cancelBuilder := range []bool{false, true} {
		t.Run(map[bool]string{false: "cancel-waiter", true: "cancel-builder"}[cancelBuilder], func(t *testing.T) {
			s := &server{}
			const key = "office:coalesced"
			started, release := make(chan struct{}), make(chan struct{})
			defer close(release)
			var calls atomic.Int32
			convert := func(ctx context.Context) ([]byte, error) {
				calls.Add(1)
				close(started)
				select {
				case <-release:
					return []byte("%PDF-fixture"), nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			builderCtx, stopBuilder := context.WithCancel(context.Background())
			defer stopBuilder()
			waiterCtx, stopWaiter := context.WithCancel(context.Background())
			defer stopWaiter()
			type result struct {
				pdf []byte
				err error
			}
			builder, waiter := make(chan result, 1), make(chan result, 1)
			go func() { pdf, err := s.sharedOfficePreview(builderCtx, key, convert); builder <- result{pdf, err} }()
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("builder did not start")
			}
			go func() { pdf, err := s.sharedOfficePreview(waiterCtx, key, convert); waiter <- result{pdf, err} }()
			deadline := time.Now().Add(5 * time.Second)
			for {
				s.officePreviewMu.Lock()
				joined := s.officePreviewFlights[key] != nil && s.officePreviewFlights[key].waiters == 2
				s.officePreviewMu.Unlock()
				if joined {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("second caller did not join")
				}
				runtime.Gosched()
			}
			if cancelBuilder {
				stopBuilder()
			} else {
				stopWaiter()
				select {
				case got := <-waiter:
					if !errors.Is(got.err, context.Canceled) {
						t.Fatalf("cancelled waiter: %v", got.err)
					}
				case <-time.After(5 * time.Second):
					t.Fatal("waiter cancellation did not return")
				}
			}
			release <- struct{}{}
			select {
			case got := <-builder:
				if !cancelBuilder && (got.err != nil || string(got.pdf) != "%PDF-fixture") {
					t.Fatalf("builder lost surviving work: %q %v", got.pdf, got.err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("builder did not finish")
			}
			if cancelBuilder {
				select {
				case got := <-waiter:
					if got.err != nil || string(got.pdf) != "%PDF-fixture" {
						t.Fatalf("waiter lost surviving work: %q %v", got.pdf, got.err)
					}
				case <-time.After(5 * time.Second):
					t.Fatal("surviving waiter did not finish")
				}
			}
			pdf, err := s.sharedOfficePreview(context.Background(), key, convert)
			if err != nil || string(pdf) != "%PDF-fixture" || calls.Load() != 1 {
				t.Fatalf("reuse pdf=%q calls=%d err=%v", pdf, calls.Load(), err)
			}
			s.officePreviewMu.Lock()
			remaining := len(s.officePreviewFlights)
			s.officePreviewMu.Unlock()
			if remaining != 0 {
				t.Fatal("completed flight retained")
			}
		})
	}
}

func TestOfficeNewCallerDoesNotJoinCanceledFlight(t *testing.T) {
	s := &server{}
	const key = "office:canceled-flight"
	oldStarted, oldCanceled, releaseOld := make(chan struct{}), make(chan struct{}), make(chan struct{})
	newStarted, releaseNew := make(chan struct{}), make(chan struct{})
	oldReleased, newReleased := false, false
	defer func() {
		if !oldReleased {
			close(releaseOld)
		}
		if !newReleased {
			close(releaseNew)
		}
	}()
	oldCtx, cancelOld := context.WithCancel(context.Background())
	defer cancelOld()
	type result struct {
		pdf []byte
		err error
	}
	oldDone := make(chan result, 1)
	go func() {
		pdf, err := s.sharedOfficePreview(oldCtx, key, func(ctx context.Context) ([]byte, error) {
			close(oldStarted)
			<-ctx.Done()
			close(oldCanceled)
			<-releaseOld
			return nil, ctx.Err()
		})
		oldDone <- result{pdf, err}
	}()
	select {
	case <-oldStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("first conversion did not start")
	}
	cancelOld()
	select {
	case <-oldCanceled:
	case <-time.After(5 * time.Second):
		t.Fatal("last waiter did not cancel the first conversion")
	}

	newDone := make(chan result, 1)
	go func() {
		pdf, err := s.sharedOfficePreview(context.Background(), key, func(context.Context) ([]byte, error) {
			close(newStarted)
			<-releaseNew
			return []byte("%PDF-new-flight"), nil
		})
		newDone <- result{pdf, err}
	}()
	select {
	case <-newStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("new caller joined the canceled flight instead of starting a conversion")
	}
	close(releaseOld)
	oldReleased = true
	select {
	case got := <-oldDone:
		if !errors.Is(got.err, context.Canceled) {
			t.Fatalf("old conversion error = %v, want canceled", got.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("canceled conversion did not finish")
	}
	s.officePreviewMu.Lock()
	flight := s.officePreviewFlights[key]
	newFlightStillRegistered := flight != nil && flight.waiters == 1
	s.officePreviewMu.Unlock()
	if !newFlightStillRegistered {
		t.Fatal("old conversion removed the newer flight")
	}
	close(releaseNew)
	newReleased = true
	select {
	case got := <-newDone:
		if got.err != nil || string(got.pdf) != "%PDF-new-flight" {
			t.Fatalf("new conversion = %q, %v", got.pdf, got.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("new conversion did not finish")
	}
}
