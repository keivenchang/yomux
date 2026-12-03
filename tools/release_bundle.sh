#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# Release bundles hold exactly the runtime root tools/install.sh publishes, so a
# downloaded copy runs with no Bazel, Go, Node, or compiler on the machine.
#
#   tools/release_bundle.sh bundle [--target OS-ARCH] [--output-dir DIR]
#   tools/release_bundle.sh manifest --version X [--base-url URL] --output FILE BUNDLE...
set -euo pipefail
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"

usage() {
  sed -n '8,9p' "${BASH_SOURCE[0]}" | sed 's/^#   //'
}

die() {
  printf 'release_bundle: %s\n' "$*" >&2
  exit 2
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | awk '{print $1}'
  else
    shasum -a 256 -- "$1" | awk '{print $1}'
  fi
}

host_target() {
  local os arch
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=macos ;;
    *) die "unsupported build OS: $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch=x86_64 ;;
    aarch64|arm64) arch=aarch64 ;;
    *) die "unsupported build CPU: $(uname -m)" ;;
  esac
  printf '%s-%s' "$os" "$arch"
}

build_bundle() {
  local target="" output_dir="$repo_root/dist"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --target) [[ $# -ge 2 ]] || die "--target needs a value"; target="$2"; shift 2 ;;
      --output-dir) [[ $# -ge 2 ]] || die "--output-dir needs a value"; output_dir="$2"; shift 2 ;;
      *) die "unknown bundle option: $1" ;;
    esac
  done
  [[ -n "$target" ]] || target="$(host_target)"
  [[ "$target" =~ ^(linux|macos)-(x86_64|aarch64)$ ]] || die "target must be linux|macos-x86_64|aarch64, got $target"
  source "$repo_root/tools/startup_common.sh"
  local binary version name
  binary="$(yomux_go_binary "$repo_root")"
  version="$("$binary" --operator version --root "$repo_root")"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "unexpected product version: $version"
  name="yomux-$version-$target"
  mkdir -p "$output_dir"
  output_dir="$(cd -- "$output_dir" && pwd -P)"
  # Global so the EXIT trap still sees it after this function returns.
  stage="$(mktemp -d "${TMPDIR:-/tmp}/yomux-bundle.XXXXXX")"
  trap 'rm -rf -- "$stage"' EXIT
  bash "$repo_root/tools/install.sh" --payload-dir "$stage/$name"
  # The marker lets an installed copy update from the release manifest instead of git.
  printf '{"schema":1,"version":"%s","target":"%s"}\n' "$version" "$target" > "$stage/$name/release.json"
  local archive="$output_dir/$name.tar.gz"
  # Owner and timestamps are normalized so the archive does not leak the build account.
  if tar --version 2>/dev/null | grep -q 'GNU tar'; then
    tar --owner=0 --group=0 --numeric-owner -C "$stage" -czf "$archive.partial" "$name"
  else
    tar --uid 0 --gid 0 -C "$stage" -czf "$archive.partial" "$name"
  fi
  mv -f -- "$archive.partial" "$archive"
  printf '%s  %s\n' "$(sha256_of "$archive")" "$(basename -- "$archive")" > "$archive.sha256"
  printf '%s\n' "$archive"
}

write_manifest() {
  local version="" base_url="" output=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version) [[ $# -ge 2 ]] || die "--version needs a value"; version="$2"; shift 2 ;;
      --base-url) [[ $# -ge 2 ]] || die "--base-url needs a value"; base_url="$2"; shift 2 ;;
      --output) [[ $# -ge 2 ]] || die "--output needs a value"; output="$2"; shift 2 ;;
      --) shift; break ;;
      -*) die "unknown manifest option: $1" ;;
      *) break ;;
    esac
  done
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--version must be MAJOR.MINOR.PATCH"
  [[ -n "$output" ]] || die "--output is required"
  # Installers and the updater refuse non-https bundle URLs, so never publish one.
  [[ -z "$base_url" || "$base_url" == https://* ]] || die "--base-url must use https, got: $base_url"
  [[ $# -gt 0 ]] || die "at least one bundle is required"
  local bundle name target url size sha separator="" body=""
  for bundle in "$@"; do
    name="$(basename -- "$bundle")"
    [[ "$name" =~ ^yomux-${version//./\\.}-((linux|macos)-(x86_64|aarch64))\.tar\.gz$ ]] || die "bundle name does not match version $version: $name"
    target="${BASH_REMATCH[1]}"
    sha="$(sha256_of "$bundle")"
    size="$(wc -c < "$bundle" | tr -d ' ')"
    # An empty base URL keeps the URL relative to the manifest location.
    url="$name"
    [[ -z "$base_url" ]] || url="${base_url%/}/$name"
    # One target per line keeps the manifest readable by POSIX sed in install.sh.
    body="$body$separator    \"$target\": {\"name\": \"$name\", \"url\": \"$url\", \"sha256\": \"$sha\", \"size\": $size}"
    separator=$',\n'
  done
  printf '{\n  "schema": 1,\n  "version": "%s",\n  "assets": {\n%s\n  }\n}\n' "$version" "$body" > "$output.partial"
  mv -f -- "$output.partial" "$output"
  printf '%s\n' "$output"
}

[[ $# -gt 0 ]] || { usage; exit 2; }
command="$1"
shift
case "$command" in
  bundle) build_bundle "$@" ;;
  manifest) write_manifest "$@" ;;
  --help|-h) usage ;;
  *) die "unknown command: $command" ;;
esac
