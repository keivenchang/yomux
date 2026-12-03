// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package finder

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestSizeLimitErrorHasCompleteLocalizedParameters(t *testing.T) {
	for _, label := range []string{"file", "upload"} {
		t.Run(label, func(t *testing.T) {
			failure := SizeLimitError("/fixture/growing.md", label, MaxReadBytes+1, MaxReadBytes)
			if failure.Status != 413 || failure.Code != "too_large" || failure.MessageKey != "fs.error.tooLarge" {
				t.Fatalf("size failure lost classification: %#v", failure)
			}
			if failure.MessageParams["label"] != label || failure.MessageParams["size"] != int64(MaxReadBytes+1) || failure.MessageParams["max"] != int64(MaxReadBytes) {
				t.Fatalf("localized size failure lost its measured parameters: %#v", failure.MessageParams)
			}
		})
	}
}

func TestReadOversizeErrorKeepsObservedSize(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "growing.md")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(MaxReadBytes + 1); err != nil {
		if closeErr := file.Close(); closeErr != nil {
			t.Error(closeErr)
		}
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	service, err := New(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer service.Close()
	_, failure := service.Read(context.Background(), path, false)
	if failure == nil || failure.MessageKey != "fs.error.tooLarge" || failure.MessageParams["label"] != "file" || failure.MessageParams["size"] != int64(MaxReadBytes+1) || failure.MessageParams["max"] != int64(MaxReadBytes) {
		t.Fatalf("native read did not publish actual size and limit: %#v", failure)
	}
}
