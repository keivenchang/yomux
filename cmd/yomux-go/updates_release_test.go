// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type releaseFixtureEntry struct {
	name string
	body string
	mode int64
	kind byte
}

func releaseFixtureBundle(t *testing.T, entries []releaseFixtureEntry) []byte {
	t.Helper()
	var buffer bytes.Buffer
	compressed := gzip.NewWriter(&buffer)
	archive := tar.NewWriter(compressed)
	for _, entry := range entries {
		header := &tar.Header{Name: entry.name, Mode: entry.mode, Size: int64(len(entry.body)), Typeflag: entry.kind, Linkname: "/etc/passwd"}
		if entry.kind != tar.TypeSymlink {
			header.Linkname = ""
		}
		if entry.kind != tar.TypeReg {
			header.Size = 0
		}
		if err := archive.WriteHeader(header); err != nil {
			t.Fatal(err)
		}
		if entry.kind == tar.TypeReg {
			if _, err := archive.Write([]byte(entry.body)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err := compressed.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func validReleaseFixture(t *testing.T, version, target string) []byte {
	top := "yomux-" + version + "-" + target
	return releaseFixtureBundle(t, []releaseFixtureEntry{
		{name: top + "/", mode: 0o755, kind: tar.TypeDir},
		{name: top + "/yomux-go", body: "#!/bin/sh\necho 'yomux-go " + version + "'\n", mode: 0o755, kind: tar.TypeReg},
		{name: top + "/version.yaml", body: "version: \"" + version + "\"\n", mode: 0o644, kind: tar.TypeReg},
		{name: top + "/static/yomux.js", body: "// fixture\n", mode: 0o644, kind: tar.TypeReg},
		{name: top + "/release.json", body: `{"schema":1,"version":"` + version + `","target":"` + target + `"}`, mode: 0o644, kind: tar.TypeReg},
	})
}

type releaseFixture struct {
	libDir, root string
	server       *httptest.Server
	bundle       []byte
	manifestSHA  string
}

// newReleaseFixture lays out an installed 0.0.1 copy and a release server
// whose manifest offers 0.0.2. manifestSHA overrides the advertised digest.
func newReleaseFixture(t *testing.T, bundle []byte, manifestSHA string) *releaseFixture {
	t.Helper()
	const target = "linux-x86_64"
	fixture := &releaseFixture{libDir: filepath.Join(t.TempDir(), "lib", "yomux"), bundle: bundle, manifestSHA: manifestSHA}
	if fixture.manifestSHA == "" {
		sum := sha256.Sum256(bundle)
		fixture.manifestSHA = hex.EncodeToString(sum[:])
	}
	fixture.server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest.json":
			fmt.Fprintf(w, `{"schema":1,"version":"0.0.2","assets":{%q:{"name":"b.tar.gz","url":"b.tar.gz","sha256":%q,"size":%d}}}`, target, fixture.manifestSHA, len(bundle))
		case "/releases/b.tar.gz":
			_, _ = w.Write(bundle)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(fixture.server.Close)
	previousClient := releaseHTTPClient
	trusting := *releaseHTTPClient
	trusting.Transport = fixture.server.Client().Transport
	releaseHTTPClient = &trusting
	t.Cleanup(func() { releaseHTTPClient = previousClient })
	fixture.root = filepath.Join(fixture.libDir, "0.0.1")
	if err := os.MkdirAll(fixture.root, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		filepath.Join(fixture.root, "release.json"):    `{"schema":1,"version":"0.0.1","target":"` + target + `"}`,
		filepath.Join(fixture.libDir, "launcher.conf"): "port=9998\nmanifest_url=" + fixture.server.URL + "/releases/latest.json\n",
		filepath.Join(fixture.root, "yomux-go"):        "#!/bin/sh\necho 'yomux-go 0.0.1'\n",
	} {
		if err := os.WriteFile(name, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("0.0.1", filepath.Join(fixture.libDir, "current")); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func TestReleaseInstallUpdatesFromManifestAndSwitchesCurrent(t *testing.T) {
	fixture := newReleaseFixture(t, validReleaseFixture(t, "0.0.2", "linux-x86_64"), "")
	checker := newUpdateChecker(fixture.root, "0.0.1", nil)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	result := checker.check(ctx)
	if result.Error != "" || !result.Available || result.Target != "0.0.2" || result.TargetSHA != fixture.manifestSHA || result.Level != "patch" {
		t.Fatalf("release manifest was not read as a patch update: %#v", result)
	}
	s := &server{root: fixture.root, config: t.TempDir(), updateJobPath: filepath.Join(t.TempDir(), "self-update-job.json")}
	prepared, err := s.prepareSelfUpdate(ctx, selfUpdateJob{ID: "preflight-release", Target: result.Target, TargetSHA: result.TargetSHA})
	if err != nil {
		t.Fatal(err)
	}
	if prepared.release == nil || validatePreparedUpdate(ctx, prepared) != nil {
		t.Fatalf("prepared release update is not verifiable: %#v", prepared)
	}
	if link, err := os.Readlink(filepath.Join(fixture.libDir, "current")); err != nil || link != "0.0.1" {
		t.Fatalf("preparation changed current before activation: %q %v", link, err)
	}
	final, err := activateReleaseUpdate(prepared, result.Target)
	if err != nil {
		t.Fatal(err)
	}
	if final != filepath.Join(fixture.libDir, "0.0.2") {
		t.Fatalf("activated into %s", final)
	}
	if link, err := os.Readlink(filepath.Join(fixture.libDir, "current")); err != nil || link != "0.0.2" {
		t.Fatalf("current was not switched to 0.0.2: %q %v", link, err)
	}
	if _, err := os.Stat(filepath.Join(fixture.root, "yomux-go")); err != nil {
		t.Fatalf("the running version's files were removed: %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(final, ".bundle-sha256")); err != nil || strings.TrimSpace(string(data)) != fixture.manifestSHA {
		t.Fatalf("activated version does not record its bundle digest: %q %v", data, err)
	}
	entries, err := os.ReadDir(fixture.libDir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	if strings.Join(names, ",") != "0.0.1,0.0.2,current,launcher.conf" {
		t.Fatalf("activation left unexpected entries: %v", names)
	}
}

func TestReleaseUpdateRefusesDigestMismatchWithoutSwitching(t *testing.T) {
	wrong := strings.Repeat("ab", 32)
	fixture := newReleaseFixture(t, validReleaseFixture(t, "0.0.2", "linux-x86_64"), wrong)
	s := &server{root: fixture.root, config: t.TempDir(), updateJobPath: filepath.Join(t.TempDir(), "self-update-job.json")}
	_, err := s.prepareSelfUpdate(context.Background(), selfUpdateJob{ID: "preflight-release", Target: "0.0.2", TargetSHA: wrong})
	if err == nil || !strings.Contains(err.Error(), "SHA-256 mismatch") {
		t.Fatalf("digest mismatch was not refused: %v", err)
	}
	if link, err := os.Readlink(filepath.Join(fixture.libDir, "current")); err != nil || link != "0.0.1" {
		t.Fatalf("a refused bundle changed current: %q %v", link, err)
	}
	if _, err := os.Stat(filepath.Join(fixture.libDir, "0.0.2")); !os.IsNotExist(err) {
		t.Fatalf("a refused bundle created a version directory: %v", err)
	}
}

func TestReleaseUpdateRefusesPinnedTargetChange(t *testing.T) {
	fixture := newReleaseFixture(t, validReleaseFixture(t, "0.0.2", "linux-x86_64"), "")
	s := &server{root: fixture.root, config: t.TempDir(), updateJobPath: filepath.Join(t.TempDir(), "self-update-job.json")}
	_, err := s.prepareSelfUpdate(context.Background(), selfUpdateJob{ID: "preflight-release", Target: "0.0.2", TargetSHA: strings.Repeat("cd", 32)})
	if err == nil || !strings.Contains(err.Error(), "manifest changed") {
		t.Fatalf("a manifest that no longer matches the pinned digest was accepted: %v", err)
	}
}

func TestReleaseBundleUnpackRejectsEscapesAndLinks(t *testing.T) {
	top := "yomux-0.0.2-linux-x86_64"
	for name, entries := range map[string][]releaseFixtureEntry{
		"parent escape": {{name: top + "/../../evil", body: "x", mode: 0o644, kind: tar.TypeReg}},
		"other folder":  {{name: "elsewhere/yomux-go", body: "x", mode: 0o755, kind: tar.TypeReg}},
		"symlink":       {{name: top + "/link", mode: 0o777, kind: tar.TypeSymlink}},
		"no binary":     {{name: top + "/version.yaml", body: "x", mode: 0o644, kind: tar.TypeReg}},
	} {
		t.Run(name, func(t *testing.T) {
			archive := filepath.Join(t.TempDir(), "bundle.tar.gz")
			if err := os.WriteFile(archive, releaseFixtureBundle(t, entries), 0o600); err != nil {
				t.Fatal(err)
			}
			destination := filepath.Join(t.TempDir(), "unpack")
			if err := unpackReleaseBundle(archive, destination, top); err == nil {
				t.Fatal("hostile bundle was unpacked")
			}
			if _, err := os.Stat(filepath.Join(filepath.Dir(destination), "evil")); !os.IsNotExist(err) {
				t.Fatalf("bundle wrote outside its destination: %v", err)
			}
		})
	}
}

func TestReleaseRecoveryChecksRunningVersion(t *testing.T) {
	fixture := newReleaseFixture(t, validReleaseFixture(t, "0.0.2", "linux-x86_64"), "")
	s := &server{root: fixture.root, config: t.TempDir(), updateJobPath: filepath.Join(t.TempDir(), "self-update-job.json")}
	if err := s.saveUpdateJob(selfUpdateJob{ID: "release-ok", State: "restarting", Target: version, TargetSHA: fixture.manifestSHA, StartedAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	s.recoverSelfUpdateJob()
	if job := s.loadUpdateJob(); job.State != "restarting" || job.Error != "" || job.Progress != "New instance started; awaiting managed readiness" {
		t.Fatalf("release restart at the pinned version was not accepted: %#v", job)
	}
	if err := s.saveUpdateJob(selfUpdateJob{ID: "release-wrong", State: "restarting", Target: "9.9.9", TargetSHA: fixture.manifestSHA, StartedAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	s.recoverSelfUpdateJob()
	if job := s.loadUpdateJob(); job.State != "failed" || !strings.Contains(job.Error, "expected version 9.9.9") {
		t.Fatalf("release restart at another version was not reported: %#v", job)
	}
}

func TestReleaseRootStartsWithoutGitCheckout(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "release.json"), []byte(`{"schema":1,"version":"0.0.1","target":"linux-x86_64"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	// No static assets exist, so verification fails; it must fail on assets, not on git.
	err := nativeStartupAssets(root)
	if err == nil || strings.Contains(err.Error(), "update source") {
		t.Fatalf("release root fell back to the source-checkout startup path: %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, "release.json"), []byte("{"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := nativeStartupAssets(root); err == nil || !strings.Contains(err.Error(), "release marker") {
		t.Fatalf("unreadable release marker was not reported: %v", err)
	}
}

func TestReleaseUpdateRefusesNonHTTPSURLs(t *testing.T) {
	for _, raw := range []string{"http://example.com/latest.json", "file:///tmp/latest.json", "ftp://example.com/x", "https:///nohost"} {
		if _, err := fetchReleaseManifest(context.Background(), raw); err == nil || !strings.Contains(err.Error(), "must use https") {
			t.Fatalf("manifest %q was not refused: %v", raw, err)
		}
	}
	sha := strings.Repeat("ab", 32)
	for _, tc := range []struct{ manifestURL, assetURL string }{
		{"https://example.com/releases/latest.json", "http://evil.example/b.tar.gz"},
		{"http://example.com/releases/latest.json", "b.tar.gz"},
		{"https://example.com/releases/latest.json", "file:///etc/passwd"},
	} {
		release := &releaseInstall{manifestURL: tc.manifestURL, target: "linux-x86_64"}
		manifest := releaseManifest{Version: "0.0.2", Assets: map[string]releaseManifestAsset{"linux-x86_64": {URL: tc.assetURL, SHA256: sha}}}
		if _, err := release.releaseAsset(manifest); err == nil || !strings.Contains(err.Error(), "must use https") {
			t.Fatalf("bundle %q from %q was not refused: %v", tc.assetURL, tc.manifestURL, err)
		}
	}
	if err := downloadVerifiedBundle(context.Background(), "http://example.com/b.tar.gz", filepath.Join(t.TempDir(), "b"), sha); err == nil || !strings.Contains(err.Error(), "must use https") {
		t.Fatalf("plain-http bundle download was not refused: %v", err)
	}
	// A redirect from https to http is refused as well.
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("{}")) }))
	defer plain.Close()
	redirect := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, plain.URL+"/latest.json", http.StatusFound)
	}))
	defer redirect.Close()
	previousClient := releaseHTTPClient
	trusting := *releaseHTTPClient
	trusting.Transport = redirect.Client().Transport
	releaseHTTPClient = &trusting
	defer func() { releaseHTTPClient = previousClient }()
	if _, err := fetchReleaseManifest(context.Background(), redirect.URL+"/latest.json"); err == nil || !strings.Contains(err.Error(), "must use https") {
		t.Fatalf("https to http redirect was not refused: %v", err)
	}
}

func TestReleaseSelfUpdateLaunchFilesLandInActivatedVersion(t *testing.T) {
	fixture := newReleaseFixture(t, validReleaseFixture(t, "0.0.2", "linux-x86_64"), "")
	config := filepath.Join(t.TempDir(), "config")
	s := &server{root: fixture.root, config: config, updateJobPath: filepath.Join(config, "self-update-job.json"), port: 9998, host: "127.0.0.1"}
	s.runSelfUpdate(selfUpdateJob{ID: "release-launch", State: "preparing", Target: "0.0.2", TargetSHA: fixture.manifestSHA, StartedAt: time.Now()})
	job := s.loadUpdateJob()
	final := filepath.Join(fixture.libDir, "0.0.2")
	if job.State != "restarting" || job.Error != "" {
		t.Fatalf("release update did not reach the managed restart: %#v", job)
	}
	if job.LauncherLog != filepath.Join(final, "managed-launcher.log") || job.PreparedStage != final {
		t.Fatalf("launch files point outside the activated version: log=%q stage=%q", job.LauncherLog, job.PreparedStage)
	}
	for _, name := range []string{"managed-launcher.log", "self-update-supervisor.json"} {
		if _, err := os.Stat(filepath.Join(final, name)); err != nil {
			t.Fatalf("%s is not in the activated version: %v", name, err)
		}
	}
	entries, err := os.ReadDir(fixture.libDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".incoming") {
			t.Fatalf("activation left or recreated the removed stage %s", entry.Name())
		}
	}
}
