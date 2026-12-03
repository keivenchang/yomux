// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"time"
)

// Installed release copies (install.sh) update from the same latest.json the
// installer reads; development checkouts keep the git path in updates.go.
const defaultReleaseManifestURL = "https://github.com/keivenchang/yomux/releases/latest/download/latest.json"

// Bundles are tens of megabytes; the cap only stops a runaway download.
const maxReleaseBundleBytes = 1 << 30

type releaseInstall struct {
	// libDir holds one directory per version plus the `current` symlink.
	libDir      string
	manifestURL string
	target      string
}

type releaseManifestAsset struct {
	Name   string `json:"name"`
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

type releaseManifest struct {
	Version string                          `json:"version"`
	Assets  map[string]releaseManifestAsset `json:"assets"`
}

// releaseInstallFor reports whether root was unpacked from a release bundle.
// The bundle's release.json marker is the identity; a git checkout has none.
func releaseInstallFor(root string) (*releaseInstall, error) {
	data, err := os.ReadFile(filepath.Join(root, "release.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var marker struct {
		Schema int    `json:"schema"`
		Target string `json:"target"`
	}
	if err := json.Unmarshal(data, &marker); err != nil || marker.Schema != 1 || marker.Target == "" {
		return nil, errors.New("release marker release.json is unreadable")
	}
	install := &releaseInstall{libDir: filepath.Dir(root), manifestURL: defaultReleaseManifestURL, target: marker.Target}
	if conf, err := os.Open(filepath.Join(install.libDir, "launcher.conf")); err == nil {
		scanner := bufio.NewScanner(conf)
		for scanner.Scan() {
			if value, ok := strings.CutPrefix(scanner.Text(), "manifest_url="); ok && strings.TrimSpace(value) != "" {
				install.manifestURL = strings.TrimSpace(value)
			}
		}
		if err := errors.Join(scanner.Err(), conf.Close()); err != nil {
			return nil, fmt.Errorf("read launcher.conf: %w", err)
		}
	}
	return install, nil
}

// releaseHTTPClient fetches manifests and bundles; redirects may not leave https,
// since the manifest is what vouches for every bundle digest.
var releaseHTTPClient = &http.Client{CheckRedirect: func(request *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return errors.New("too many redirects")
	}
	return requireHTTPSURL("release redirect", request.URL.String())
}}

// requireHTTPSURL refuses plain-http (or any non-https) release URLs: a
// network attacker could otherwise serve a manifest naming their own bundle.
func requireHTTPSURL(what, raw string) error {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		return fmt.Errorf("%s URL %q must use https", what, raw)
	}
	return nil
}

func fetchReleaseManifest(ctx context.Context, manifestURL string) (releaseManifest, error) {
	var manifest releaseManifest
	if err := requireHTTPSURL("release manifest", manifestURL); err != nil {
		return manifest, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, manifestURL, nil)
	if err != nil {
		return manifest, err
	}
	response, err := releaseHTTPClient.Do(request)
	if err != nil {
		return manifest, fmt.Errorf("release manifest: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return manifest, fmt.Errorf("release manifest %s: HTTP %d", manifestURL, response.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&manifest); err != nil {
		return manifest, fmt.Errorf("release manifest: %w", err)
	}
	if !semverPattern.MatchString(manifest.Version) {
		return manifest, fmt.Errorf("release manifest has an invalid version %q", manifest.Version)
	}
	return manifest, nil
}

// releaseAsset resolves this machine's bundle, accepting URLs relative to the manifest.
func (r *releaseInstall) releaseAsset(manifest releaseManifest) (releaseManifestAsset, error) {
	asset, ok := manifest.Assets[r.target]
	if !ok {
		return asset, fmt.Errorf("release %s has no build for %s", manifest.Version, r.target)
	}
	if len(asset.SHA256) != 64 {
		return asset, fmt.Errorf("release %s lists no valid sha256 for %s", manifest.Version, r.target)
	}
	if _, err := hex.DecodeString(asset.SHA256); err != nil {
		return asset, fmt.Errorf("release %s lists no valid sha256 for %s", manifest.Version, r.target)
	}
	base, err := url.Parse(r.manifestURL)
	if err != nil {
		return asset, err
	}
	reference, err := url.Parse(asset.URL)
	if err != nil || asset.URL == "" {
		return asset, fmt.Errorf("release %s lists no valid URL for %s", manifest.Version, r.target)
	}
	asset.URL = base.ResolveReference(reference).String()
	if err := requireHTTPSURL("release bundle", asset.URL); err != nil {
		return asset, err
	}
	return asset, nil
}

func (c *updateChecker) checkRelease(ctx context.Context, release *releaseInstall, result updateSnapshot, preference string) updateSnapshot {
	manifest, err := fetchReleaseManifest(ctx, release.manifestURL)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	asset, err := release.releaseAsset(manifest)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	// The bundle digest pins the update exactly as a commit SHA pins a git update.
	result.Target, result.TargetSHA = manifest.Version, asset.SHA256
	result.Level = versionChangeLevel(c.current, manifest.Version)
	result.Available = result.Level != "none" && updateNotifyLevelAllows(result.Level, preference)
	return result
}

// prepareReleaseUpdate downloads, verifies, and unpacks the pinned bundle beside
// the running version; nothing the running server reads is touched.
func prepareReleaseUpdate(ctx context.Context, runtimeRoot string, release *releaseInstall, job selfUpdateJob) (*preparedSelfUpdate, error) {
	if len(job.TargetSHA) != 64 {
		return nil, errors.New("release update is not pinned to a bundle digest")
	}
	manifest, err := fetchReleaseManifest(ctx, release.manifestURL)
	if err != nil {
		return nil, err
	}
	asset, err := release.releaseAsset(manifest)
	if err != nil {
		return nil, err
	}
	if manifest.Version != job.Target || asset.SHA256 != job.TargetSHA {
		return nil, errors.New("the release manifest changed; check for updates again")
	}
	work := filepath.Join(release.libDir, ".incoming-"+job.TargetSHA[:12])
	if err := os.RemoveAll(work); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(work, 0o755); err != nil {
		return nil, err
	}
	archive := filepath.Join(work, "bundle.tar.gz")
	if err := downloadVerifiedBundle(ctx, asset.URL, archive, asset.SHA256); err != nil {
		return nil, err
	}
	topLevel := "yomux-" + manifest.Version + "-" + release.target
	if err := unpackReleaseBundle(archive, filepath.Join(work, "unpack"), topLevel); err != nil {
		return nil, err
	}
	if err := os.Remove(archive); err != nil {
		return nil, err
	}
	stage := filepath.Join(work, "unpack", topLevel)
	binary := filepath.Join(stage, "yomux-go")
	versionCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	output, err := exec.CommandContext(versionCtx, binary, "--version").CombinedOutput()
	cancel()
	if err != nil || strings.TrimSpace(string(output)) != "yomux-go "+manifest.Version {
		return nil, fmt.Errorf("verification failed: the downloaded server does not run here (%v: %s)", err, strings.TrimSpace(string(output)))
	}
	if err := writeAtomicFile(filepath.Join(stage, ".bundle-sha256"), []byte(asset.SHA256+"\n")); err != nil {
		return nil, err
	}
	hashes, err := preparedUpdateHashes(stage, binary)
	if err != nil {
		return nil, fmt.Errorf("verification failed: %w", err)
	}
	return &preparedSelfUpdate{runtimeRoot: runtimeRoot, stage: stage, binary: binary, target: job.TargetSHA, hashes: hashes, release: release}, nil
}

func downloadVerifiedBundle(ctx context.Context, bundleURL, destination, expected string) error {
	if err := requireHTTPSURL("release bundle", bundleURL); err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, bundleURL, nil)
	if err != nil {
		return err
	}
	response, err := releaseHTTPClient.Do(request)
	if err != nil {
		return fmt.Errorf("download release bundle: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("download release bundle %s: HTTP %d", bundleURL, response.StatusCode)
	}
	output, err := os.OpenFile(destination, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	digest := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(output, digest), io.LimitReader(response.Body, maxReleaseBundleBytes+1))
	if err := errors.Join(copyErr, output.Close()); err != nil {
		return fmt.Errorf("download release bundle: %w", err)
	}
	if written > maxReleaseBundleBytes {
		return errors.New("release bundle is larger than 1 GiB")
	}
	if actual := hex.EncodeToString(digest.Sum(nil)); actual != expected {
		return fmt.Errorf("release bundle SHA-256 mismatch: expected %s, got %s", expected, actual)
	}
	return nil
}

// unpackReleaseBundle accepts only directories and regular files below one
// top-level folder, so a hostile archive cannot write outside the stage.
func unpackReleaseBundle(archivePath, destination, topLevel string) error {
	input, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer input.Close()
	decompressed, err := gzip.NewReader(input)
	if err != nil {
		return fmt.Errorf("release bundle: %w", err)
	}
	defer decompressed.Close()
	reader := tar.NewReader(decompressed)
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("release bundle: %w", err)
		}
		name := path.Clean(header.Name)
		if name != topLevel && !strings.HasPrefix(name, topLevel+"/") || !filepath.IsLocal(name) {
			return fmt.Errorf("release bundle entry is outside %s: %s", topLevel, header.Name)
		}
		target := filepath.Join(destination, filepath.FromSlash(name))
		switch header.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			output, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, os.FileMode(header.Mode).Perm()|0o400)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(output, reader)
			if err := errors.Join(copyErr, output.Close()); err != nil {
				return err
			}
		default:
			return fmt.Errorf("release bundle entry is not a file or directory: %s", header.Name)
		}
	}
	if info, err := os.Stat(filepath.Join(destination, topLevel, "yomux-go")); err != nil || !info.Mode().IsRegular() {
		return fmt.Errorf("release bundle does not contain %s/yomux-go", topLevel)
	}
	return nil
}

// activateReleaseUpdate moves the verified stage to its version directory and
// switches `current`. The old version directory stays for the running server.
func activateReleaseUpdate(prepared *preparedSelfUpdate, targetVersion string) (string, error) {
	release := prepared.release
	final := filepath.Join(release.libDir, targetVersion)
	if existing, err := os.ReadFile(filepath.Join(final, ".bundle-sha256")); err == nil && strings.TrimSpace(string(existing)) != prepared.target {
		final = filepath.Join(release.libDir, targetVersion+"-"+prepared.target[:12])
	}
	if existing, err := os.ReadFile(filepath.Join(final, ".bundle-sha256")); err == nil && strings.TrimSpace(string(existing)) == prepared.target {
		// The same bundle is already unpacked; keep it and discard the duplicate stage.
		if err := os.RemoveAll(filepath.Dir(filepath.Dir(prepared.stage))); err != nil {
			return "", err
		}
	} else {
		if _, err := os.Lstat(final); err == nil {
			return "", fmt.Errorf("%s exists but was not unpacked from a release bundle; move it aside and retry", final)
		}
		if err := os.Rename(prepared.stage, final); err != nil {
			return "", err
		}
		if err := os.RemoveAll(filepath.Dir(filepath.Dir(prepared.stage))); err != nil {
			return "", err
		}
	}
	// Rename over the old link is atomic: readers see the old or the new version.
	link := filepath.Join(release.libDir, "current")
	staged := filepath.Join(release.libDir, fmt.Sprintf(".current-%d", os.Getpid()))
	_ = os.Remove(staged)
	if err := os.Symlink(filepath.Base(final), staged); err != nil {
		return "", err
	}
	if err := os.Rename(staged, link); err != nil {
		return "", errors.Join(err, os.Remove(staged))
	}
	return final, nil
}

// A release restart is verified by version alone: the bundle digest was checked
// before activation and the new root carries no git history.
func (s *server) recoverReleaseUpdateJob(job selfUpdateJob) {
	_, _ = mutateSelfUpdateJob(s.updateJobPath, job.ID, []string{"restarting"}, func(current *selfUpdateJob) {
		if job.Target != version {
			current.State, current.Progress = "failed", "Managed restart did not start the pinned target"
			current.Error = fmt.Sprintf("expected version %s, running version is %s", job.Target, version)
			return
		}
		current.Progress = "New instance started; awaiting managed readiness"
		current.Error = ""
	})
}
