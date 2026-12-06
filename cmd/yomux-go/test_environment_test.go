// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"fmt"
	"os"
	"testing"

	"github.com/keivenchang/yomux/internal/testsupport"
)

func TestMain(main *testing.M) {
	if os.Getenv("YOMUX_SELF_UPDATE_TEST_WORKER") == "1" {
		// Test workers dispatch before testing.Main applies Bazel's shard-specific
		// -test.run filter, like the production binary's supervisor entrypoint.
		fmt.Fprintln(os.Stderr, "self-update subprocess helper entered")
		if err := runSelfUpdateSupervisor(os.Getenv("YOMUX_SELF_UPDATE_TEST_SPEC")); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	cleanup, err := testsupport.NewPrivateTestEnvironment()
	if err != nil {
		fmt.Fprintln(os.Stderr, "create private test environment:", err)
		os.Exit(2)
	}
	code := main.Run()
	cleanup()
	os.Exit(code)
}

func nativeSettingsFixtureServer(t *testing.T) *server {
	t.Helper()
	testsupport.PreserveProductEnvironment(t)
	for _, prefix := range []string{"YOMUX_", "YOLOMUX_"} {
		for _, suffix := range []string{"SUMMARY_MODEL", "SUMMARY_EFFORT", "SUMMARY_SERVICE_TIER", "FILE_TRANSFER_MAX_BYTES", "UPLOAD_MAX_BYTES"} {
			if err := os.Unsetenv(prefix + suffix); err != nil {
				t.Fatal(err)
			}
		}
	}
	return &server{root: testsupport.RepoRoot(t), config: t.TempDir()}
}
