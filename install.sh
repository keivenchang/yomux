#!/bin/sh
# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# YOmux installer. Usage:
#   curl -fsSL https://raw.githubusercontent.com/keivenchang/yomux/main/install.sh | sh
#   curl -fsSL .../install.sh | sh -s -- --port 9998 --no-start
#
# POSIX sh only: with `curl | sh` the script may run under dash, so no bash
# syntax. Prompts read /dev/tty because stdin is the script itself. No sudo.
set -eu

# The oldest tmux the server supports: it starts sessions with
# `new-session -e NAME=VALUE`, which tmux added in 3.2.
TMUX_MIN_MAJOR=3
TMUX_MIN_MINOR=2
DEFAULT_PORT=9998
DEFAULT_MANIFEST_URL="https://github.com/keivenchang/yomux/releases/latest/download/latest.json"
RELEASES_URL="https://github.com/keivenchang/yomux/releases"

prefix="${YOMUX_INSTALL_DIR:-$HOME/.local}"
want_version=""
port=""
no_start=0
dry_run=0

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
check_ok() { printf '  ok    %s\n' "$*"; }
check_note() { printf '  note  %s\n' "$*"; }
# Every state change goes through act so --dry-run prints it instead.
act() {
  if [ "$dry_run" -eq 1 ]; then
    printf '  [dry-run] would %s\n' "$1"
    return 1
  fi
  return 0
}

usage() {
  cat <<'EOF'
Install YOmux from a release bundle.

Options:
  --version X     install release X instead of the latest one
  --prefix DIR    install below DIR (default ~/.local; also YOMUX_INSTALL_DIR)
  --port N        port the server listens on (default 9998, or the saved port)
  --no-start      install only; do not create an account or start the server
  --dry-run       print every check and action, change nothing
  -h, --help      show this help

Environment:
  YOMUX_INSTALL_DIR   same as --prefix
  YOMUX_MANIFEST_URL  release manifest to read instead of the GitHub release
                      (https only; file:// is accepted for local testing)
  YOMUX_INSTALL_ALLOW_INSECURE=1
                      also accept plain http manifest and bundle URLs (tests only;
                      anyone on the network path could swap the bundle)
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) [ "$#" -ge 2 ] || die "--version needs a value"; want_version="${2#v}"; shift 2 ;;
    --version=*) want_version="${1#--version=}"; want_version="${want_version#v}"; shift ;;
    --prefix) [ "$#" -ge 2 ] || die "--prefix needs a directory"; prefix="$2"; shift 2 ;;
    --prefix=*) prefix="${1#--prefix=}"; shift ;;
    --port) [ "$#" -ge 2 ] || die "--port needs a number"; port="$2"; shift 2 ;;
    --port=*) port="${1#--port=}"; shift ;;
    --no-start) no_start=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

case "$prefix" in
  /*) ;;
  *) die "--prefix must be an absolute directory, got: $prefix" ;;
esac
[ "$prefix" != / ] || die "--prefix must not be /"
prefix="${prefix%/}"
case "$want_version" in
  ""|[0-9]*.[0-9]*.[0-9]*) ;;
  *) die "--version must look like 0.11.2, got: $want_version" ;;
esac
case "$port" in
  "") ;;
  *[!0-9]*) die "--port must be a number, got: $port" ;;
  *) { [ "$port" -ge 1 ] && [ "$port" -le 65535 ]; } || die "--port must be between 1 and 65535" ;;
esac

lib_dir="$prefix/lib/yomux"
bin_dir="$prefix/bin"
conf_file="$lib_dir/launcher.conf"

[ "$dry_run" -eq 0 ] || say "Dry run: nothing below is changed."
say "Checking this machine"

# --- Operating system and CPU -------------------------------------------------
os_name="$(uname -s 2>/dev/null || echo unknown)"
cpu_name="$(uname -m 2>/dev/null || echo unknown)"
if [ -n "${TERMUX_VERSION:-}" ] || [ "$(uname -o 2>/dev/null || true)" = Android ]; then
  die "Android and Termux are not supported. Install YOmux on a Linux or macOS machine and open it from this device's browser."
fi
case "$os_name" in
  Linux) target_os=linux ;;
  Darwin) target_os=macos ;;
  MINGW*|MSYS*|CYGWIN*|Windows_NT) die "Windows is not supported directly because YOmux needs tmux. Install WSL (wsl --install), then run this command inside the WSL shell." ;;
  *) die "unsupported operating system: $os_name. YOmux runs on Linux and macOS." ;;
esac
case "$cpu_name" in
  x86_64|amd64) target_arch=x86_64 ;;
  aarch64|arm64) target_arch=aarch64 ;;
  *) die "unsupported CPU: $cpu_name. YOmux release builds exist for x86_64 and arm64." ;;
esac
target="$target_os-$target_arch"
check_ok "platform $target"

# --- Required tools -------------------------------------------------------------
package_hint() {
  if [ "$target_os" = macos ]; then
    printf 'brew install %s' "$1"
  elif command -v apt-get >/dev/null 2>&1; then
    printf 'sudo apt-get install -y %s' "$1"
  elif command -v dnf >/dev/null 2>&1; then
    printf 'sudo dnf install -y %s' "$1"
  elif command -v yum >/dev/null 2>&1; then
    printf 'sudo yum install -y %s' "$1"
  elif command -v pacman >/dev/null 2>&1; then
    printf 'sudo pacman -S %s' "$1"
  elif command -v zypper >/dev/null 2>&1; then
    printf 'sudo zypper install %s' "$1"
  elif command -v apk >/dev/null 2>&1; then
    printf 'sudo apk add %s' "$1"
  else
    printf "install '%s' with your system package manager" "$1"
  fi
}
for tool in curl tar gzip awk sed bash; do
  command -v "$tool" >/dev/null 2>&1 || die "'$tool' is required. Install it with: $(package_hint "$tool"). Manual downloads: $RELEASES_URL"
done
check_ok "curl, tar, gzip, awk, sed, bash"
if command -v sha256sum >/dev/null 2>&1; then
  sha_tool=sha256sum
elif command -v shasum >/dev/null 2>&1; then
  sha_tool=shasum
elif command -v openssl >/dev/null 2>&1; then
  sha_tool=openssl
else
  die "a SHA-256 tool is required to verify the download (sha256sum, shasum, or openssl). Install one with: $(package_hint coreutils)"
fi
check_ok "SHA-256 tool: $sha_tool"
sha256_of() {
  case "$sha_tool" in
    sha256sum) sha256sum "$1" | awk '{print $1}' ;;
    shasum) shasum -a 256 "$1" | awk '{print $1}' ;;
    openssl) openssl dgst -sha256 "$1" | awk '{print $NF}' ;;
  esac
}

if ! command -v tmux >/dev/null 2>&1; then
  die "tmux $TMUX_MIN_MAJOR.$TMUX_MIN_MINOR or newer is required. Install it with: $(package_hint tmux)"
fi
tmux_version="$(tmux -V 2>/dev/null || true)"
tmux_numbers="$(printf '%s\n' "$tmux_version" | sed -n 's/^[^0-9]*\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p')"
if [ -z "$tmux_numbers" ]; then
  check_note "could not read the tmux version from '$tmux_version'; YOmux needs $TMUX_MIN_MAJOR.$TMUX_MIN_MINOR or newer"
else
  tmux_major="${tmux_numbers% *}"
  tmux_minor="${tmux_numbers#* }"
  if [ "$tmux_major" -lt "$TMUX_MIN_MAJOR" ] || { [ "$tmux_major" -eq "$TMUX_MIN_MAJOR" ] && [ "$tmux_minor" -lt "$TMUX_MIN_MINOR" ]; }; then
    die "$tmux_version is too old; YOmux needs tmux $TMUX_MIN_MAJOR.$TMUX_MIN_MINOR or newer. Upgrade with: $(package_hint tmux)"
  fi
  check_ok "$tmux_version"
fi

if command -v git >/dev/null 2>&1; then
  check_ok "git $(git --version 2>/dev/null | awk '{print $3}')"
else
  warn "git is not installed. Finder, Differ, and change attribution need it. Install with: $(package_hint git)"
fi

agents_found=""
for agent in claude codex opencode; do
  if command -v "$agent" >/dev/null 2>&1; then
    agents_found="$agents_found $agent"
  fi
done
if [ -n "$agents_found" ]; then
  check_ok "agent CLIs on PATH:$agents_found"
else
  check_note "no agent CLI (claude, codex, opencode) found on PATH; YOmux works without one, and finds them once installed"
fi

# --- Existing installation and saved port -----------------------------------------
conf_value() {
  [ -f "$conf_file" ] || return 0
  sed -n "s/^$1=//p" "$conf_file" | tail -n 1
}
installed_version=""
if [ -L "$lib_dir/current" ] && [ -x "$lib_dir/current/yomux-go" ]; then
  installed_version="$(sed -n 's/^version: *"\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$lib_dir/current/version.yaml" 2>/dev/null || true)"
  check_ok "existing install: version ${installed_version:-unknown} in $lib_dir; upgrading in place"
elif [ -f "$lib_dir/yomux-go" ]; then
  die "a source-built YOmux (from 'make setup') already owns $lib_dir. Keep updating it with 'make setup', or install the release elsewhere with --prefix DIR."
fi
saved_port="$(conf_value port)"
if [ -z "$port" ]; then
  port="${saved_port:-$DEFAULT_PORT}"
fi

# --- Port -----------------------------------------------------------------------
# A server started with --http answers plain http, so try both schemes.
yomux_on_port() {
  for scheme in https http; do
    if curl -ksf --max-time 3 "$scheme://127.0.0.1:$1/healthz" </dev/null 2>/dev/null | grep -q '"ok":true'; then
      return 0
    fi
  done
  return 1
}
port_holder() {
  if command -v ss >/dev/null 2>&1; then
    ss -ltnpH "sport = :$1" 2>/dev/null | sed -n 's/.*users:((\(.*\)))/\1/p' | head -n 1
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1 " pid " $2}'
  fi
}
server_running=0
set +e
curl -s -o /dev/null --max-time 3 "http://127.0.0.1:$port/" </dev/null
probe=$?
set -e
if [ "$probe" -eq 7 ]; then
  check_ok "port $port is free"
elif yomux_on_port "$port"; then
  server_running=1
  check_ok "port $port already serves YOmux; it keeps running during the upgrade"
else
  holder="$(port_holder "$port" || true)"
  die "port $port is already in use${holder:+ by $holder}. Pick another one, for example: --port $((port + 1))"
fi

# --- Release manifest ----------------------------------------------------------------
# The manifest vouches for the bundle digest, so both must come over https.
require_secure_url() {
  case "$2" in
    https://*) return 0 ;;
    file://*) return 0 ;; # a local file, used for offline and test installs
    http://*)
      if [ "${YOMUX_INSTALL_ALLOW_INSECURE:-0}" = 1 ]; then
        warn "YOMUX_INSTALL_ALLOW_INSECURE=1: accepting the plain-http $1 URL $2"
        return 0
      fi
      ;;
  esac
  die "the $1 URL must use https, got: $2"
}
manifest_url="${YOMUX_MANIFEST_URL:-}"
if [ -z "$manifest_url" ]; then
  if [ -n "$want_version" ]; then
    manifest_url="$RELEASES_URL/download/v$want_version/latest.json"
  else
    manifest_url="$DEFAULT_MANIFEST_URL"
  fi
fi
require_secure_url "release manifest" "$manifest_url"
manifest="$(curl -fsSL --proto '=https,http,file' "$manifest_url" </dev/null)" || die "could not download the release manifest from $manifest_url. Check the network, or download a bundle by hand from $RELEASES_URL"
release_version="$(printf '%s\n' "$manifest" | sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' | head -n 1)"
[ -n "$release_version" ] || die "the release manifest at $manifest_url has no version"
if [ -n "$want_version" ] && [ "$release_version" != "$want_version" ]; then
  die "the manifest at $manifest_url describes $release_version, not the requested $want_version"
fi
asset_line="$(printf '%s\n' "$manifest" | grep "\"$target\":" | head -n 1 || true)"
[ -n "$asset_line" ] || die "release $release_version has no build for $target. See $RELEASES_URL"
asset_field() {
  printf '%s\n' "$asset_line" | sed -n "s/.*\"$1\": *\"\{0,1\}\([^\",}]*\)\"\{0,1\}.*/\1/p"
}
asset_name="$(asset_field name)"
asset_url="$(asset_field url)"
asset_sha="$(asset_field sha256)"
asset_size="$(asset_field size)"
case "$asset_sha" in
  *[!0-9a-f]*|"") die "release manifest entry for $target has no valid sha256" ;;
esac
[ "${#asset_sha}" -eq 64 ] || die "release manifest entry for $target has no valid sha256"
case "$asset_url" in
  *://*) ;;
  # Relative URLs resolve against the manifest location, like a browser.
  *) asset_url="${manifest_url%/*}/$asset_url" ;;
esac
require_secure_url "release bundle" "$asset_url"
check_ok "release $release_version for $target: $asset_name"

# --- Disk space -------------------------------------------------------------------------
space_dir="$prefix"
while [ ! -d "$space_dir" ]; do
  space_dir="$(dirname "$space_dir")"
done
free_kb="$(df -Pk "$space_dir" | awk 'NR==2 {print $4}')"
case "$asset_size" in
  ""|*[!0-9]*) asset_size=104857600 ;;
esac
# The archive, its unpacked copy (about three times larger), and 100 MB to run.
need_kb=$((asset_size * 4 / 1024 + 102400))
if [ -n "$free_kb" ] && [ "$free_kb" -lt "$need_kb" ]; then
  die "not enough disk space in $space_dir: $((free_kb / 1024)) MB free, about $((need_kb / 1024)) MB needed"
fi
check_ok "disk space: $((free_kb / 1024)) MB free in $space_dir, about $((need_kb / 1024)) MB needed"

# --- Download, verify, unpack ---------------------------------------------------------------
say "Installing YOmux $release_version"
release_dir="$lib_dir/$release_version"
if [ -f "$release_dir/.bundle-sha256" ] && [ "$(cat "$release_dir/.bundle-sha256")" != "$asset_sha" ]; then
  # A rebuilt bundle with the same version never overwrites files a server may be using.
  release_dir="$lib_dir/$release_version-$(printf '%s' "$asset_sha" | cut -c1-12)"
fi
release_name="${release_dir##*/}"
if [ -f "$release_dir/.bundle-sha256" ] && [ "$(cat "$release_dir/.bundle-sha256")" = "$asset_sha" ]; then
  check_ok "$release_dir already holds this bundle"
elif act "download $asset_url, verify SHA-256 $asset_sha, and unpack it into $release_dir"; then
  mkdir -p "$lib_dir"
  work="$(mktemp -d "$lib_dir/.incoming.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  curl -fSL --proto '=https,http,file' --progress-bar -o "$work/bundle.tar.gz" "$asset_url" </dev/null || die "download failed: $asset_url"
  actual_sha="$(sha256_of "$work/bundle.tar.gz")"
  if [ "$actual_sha" != "$asset_sha" ]; then
    die "SHA-256 mismatch for $asset_name: expected $asset_sha, got $actual_sha. Nothing was installed."
  fi
  check_ok "SHA-256 verified"
  mkdir "$work/unpack"
  tar -xzf "$work/bundle.tar.gz" -C "$work/unpack" || die "could not unpack $asset_name"
  unpacked="$work/unpack/yomux-$release_version-$target"
  [ -x "$unpacked/yomux-go" ] || die "the bundle does not contain yomux-$release_version-$target/yomux-go"
  reported="$("$unpacked/yomux-go" --version </dev/null 2>&1 || true)"
  [ "$reported" = "yomux-go $release_version" ] || die "the downloaded server does not run on this machine (it printed: $reported)"
  printf '%s\n' "$asset_sha" > "$unpacked/.bundle-sha256"
  [ ! -e "$release_dir" ] || rm -rf "$release_dir"
  mv "$unpacked" "$release_dir"
  rm -rf "$work"
  trap - EXIT
fi
if act "point $lib_dir/current at $release_name (a running server keeps the files it started with)"; then
  # Build the new link beside the old one, then rename it over: readers see
  # the old or the new version, never a missing link. GNU mv needs -T and BSD
  # mv needs -h so the rename replaces the link instead of moving into its target.
  rm -f "$lib_dir/.current.partial"
  ln -s "$release_name" "$lib_dir/.current.partial"
  if mv -T "$lib_dir/.current.partial" "$lib_dir/current" 2>/dev/null; then
    :
  elif mv -h -f "$lib_dir/.current.partial" "$lib_dir/current" 2>/dev/null; then
    :
  else
    rm -f "$lib_dir/.current.partial"
    die "could not switch $lib_dir/current to $release_name"
  fi
  check_ok "current -> $release_name"
fi
if act "save port $port and the manifest URL in $conf_file"; then
  {
    printf '# Written by the YOmux installer; read by the yomux command and the update checker.\n'
    printf 'port=%s\n' "$port"
    printf 'manifest_url=%s\n' "${YOMUX_MANIFEST_URL:-$DEFAULT_MANIFEST_URL}"
  } > "$conf_file.partial"
  mv -f "$conf_file.partial" "$conf_file"
fi

# --- The yomux command -------------------------------------------------------------------------
# shell_quote prints $1 as one single-quoted shell word, escaping any ' inside.
shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}
write_wrapper() {
  cat <<EOF
#!/bin/sh
# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Generated by the YOmux installer. Daily use: yomux [start|stop|restart|status|open|logs|url|user ...]
lib_dir=$(shell_quote "$lib_dir")
EOF
  cat <<'EOF'
set -eu
conf="$lib_dir/launcher.conf"
port="$(sed -n 's/^port=//p' "$conf" 2>/dev/null | tail -n 1)"
port="${YOMUX_PORT:-${port:-9998}}"
# Resolve current once so a later upgrade never changes files under a running server.
root="$(cd "$lib_dir/current" 2>/dev/null && pwd -P)" || { echo "error: no YOmux install in $lib_dir; run the installer again" >&2; exit 1; }
bin="$root/yomux-go"
log_dir="${XDG_STATE_HOME:-$HOME/.local/state}/yomux"
log="$log_dir/yolomux-$port.log"
url="https://localhost:$port/"
healthy() { curl -ksf --max-time 3 "https://127.0.0.1:$port/healthz" 2>/dev/null | grep -q '"ok":true'; }
start() {
  if healthy; then
    echo "YOmux is running at $url"
    return 0
  fi
  mkdir -p "$log_dir"
  bash "$root/boot.sh" --log-dir "$log_dir" --port "$port" >/dev/null || { echo "error: YOmux did not start; see $log" >&2; return 1; }
  echo "YOmux is running at $url"
  echo "The certificate is self-signed, so the browser asks once before opening the page."
}
stop() {
  if [ "$(uname -s)" = Darwin ]; then
    bash -c '. "$1/tools/startup_common.sh"; yomux_bootout_macos_server "$2"' bash "$root" "$port"
  fi
  pids="$("$bin" --operator listeners --port "$port" 2>/dev/null || true)"
  if [ -z "$pids" ]; then
    echo "YOmux is not running on port $port"
    return 0
  fi
  for pid in $pids; do
    command_name="$(cat "/proc/$pid/comm" 2>/dev/null || ps -p "$pid" -o comm= 2>/dev/null || true)"
    case "$command_name" in
      *yomux-go*) ;;
      *) echo "error: port $port is held by '$command_name' (pid $pid), not YOmux; leaving it alone" >&2; return 1 ;;
    esac
    kill -TERM "$pid" 2>/dev/null || continue
    waited=0
    while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 20 ]; do
      sleep 1
      waited=$((waited + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
  echo "YOmux stopped on port $port"
}
command="${1:-start}"
case "$command" in
  start) start ;;
  stop) stop ;;
  restart) stop && start ;;
  status)
    if healthy; then
      echo "YOmux $("$bin" --version | awk '{print $2}') is running at $url (log: $log)"
    else
      echo "YOmux is not running on port $port; start it with: yomux"
      exit 3
    fi
    ;;
  open)
    start
    if command -v xdg-open >/dev/null 2>&1; then xdg-open "$url" >/dev/null 2>&1 &
    elif command -v open >/dev/null 2>&1; then open "$url"
    else echo "Open $url in a browser"
    fi
    ;;
  logs) [ -f "$log" ] || { echo "No log yet at $log" >&2; exit 1; }; exec tail -n 200 -f "$log" ;;
  url) echo "$url" ;;
  version|--version) exec "$bin" --version ;;
  adduser|passwd|user) exec "$bin" "$@" ;;
  -h|--help|help)
    echo "Usage: yomux [start|stop|restart|status|open|logs|url|version|adduser|passwd|user|help ...]"
    echo "Account setup: yomux passwd (interactive wizard) or yomux passwd <NAME> <PASSWORD> --priv admin|readonly"
    echo "Run 'yomux passwd help' for account command details."
    echo "With no argument, starts YOmux in the background on port $port and prints its URL."
    ;;
  -*) exec "$bin" --launch --root "$root" "$@" ;;
  *) echo "error: unknown command: $command (see yomux --help)" >&2; exit 2 ;;
esac
EOF
}
if act "write $bin_dir/yomux"; then
  mkdir -p "$bin_dir"
  write_wrapper > "$bin_dir/.yomux.partial"
  chmod 755 "$bin_dir/.yomux.partial"
  mv -f "$bin_dir/.yomux.partial" "$bin_dir/yomux"
  check_ok "wrote $bin_dir/yomux"
fi
case ":${PATH:-}:" in
  *":$bin_dir:"*) ;;
  *)
    warn "$bin_dir is not on your PATH. Add this line to your shell startup file (~/.bashrc, ~/.zshrc, or ~/.profile):"
    # shellcheck disable=SC2016 # the literal $PATH is what the user pastes
    printf '  export PATH="%s:$PATH"\n' "$bin_dir" >&2
    ;;
esac

# --- First account and first start ---------------------------------------------------------------
if [ "$no_start" -eq 1 ]; then
  say "Installed YOmux $release_version. Run 'yomux' to start it."
  exit 0
fi
if [ "$dry_run" -eq 1 ]; then
  printf '  [dry-run] would create the first admin account (yomux adduser --priv admin) and start YOmux on port %s\n' "$port"
  exit 0
fi
server_bin="$lib_dir/current/yomux-go"
if [ "$server_running" -eq 1 ]; then
  if [ "$installed_version" = "$release_version" ]; then
    say "YOmux $release_version is already running at https://localhost:$port/"
  else
    say "A YOmux server is already running on port $port. It keeps running on its current files; run 'yomux restart' to switch it to $release_version."
  fi
  exit 0
fi
# A build without the account commands would treat them as a server launch, so
# look for its flag before running it.
if ! LC_ALL=C grep -q 'yomux adduser' "$server_bin"; then
  warn "this YOmux build has no account commands, so no account was created here. On first visit the server prints a one-time setup link in its log ('yomux logs')."
elif (: </dev/tty) 2>/dev/null; then
  say "Create the first YOmux account"
  "$server_bin" adduser --priv admin </dev/tty || die "account setup failed; run '$bin_dir/yomux adduser --priv admin' to try again"
else
  say "No terminal is available for prompts; the server prints a one-time setup link in its log ('yomux logs')."
fi
"$bin_dir/yomux" start </dev/null
say "Daily use: yomux (start), yomux stop, yomux status, yomux open, yomux logs"
