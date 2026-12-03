// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/keivenchang/yomux/internal/testsupport"
)

type scriptedTerminal struct {
	lines   []string
	secrets []string
	output  bytes.Buffer
}

func (t *scriptedTerminal) Write(p []byte) (int, error) { return t.output.Write(p) }

func (t *scriptedTerminal) ReadLine() (string, error) {
	if len(t.lines) == 0 {
		return "", io.EOF
	}
	line := t.lines[0]
	t.lines = t.lines[1:]
	return line, nil
}

func (t *scriptedTerminal) ReadSecret() (string, error) {
	if len(t.secrets) == 0 {
		return "", io.EOF
	}
	secret := t.secrets[0]
	t.secrets = t.secrets[1:]
	return secret, nil
}

var storedHashPattern = regexp.MustCompile(`^pbkdf2_sha256\$600000\$[0-9a-f]{32}\$[0-9a-f]{64}$`)

func readAuthFile(t *testing.T, dir string) (string, []authUser) {
	t.Helper()
	path := filepath.Join(dir, "auth.yaml")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("auth.yaml mode = %o, want 600", info.Mode().Perm())
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data), parseAuthYAML(string(data))
}

func TestHashPasswordUsesTheVerifierFormat(t *testing.T) {
	hash, err := hashPassword("pässword-123")
	if err != nil {
		t.Fatal(err)
	}
	if !storedHashPattern.MatchString(hash) {
		t.Fatalf("hash format = %q", hash)
	}
	if !passwordMatches("pässword-123", hash) || passwordMatches("password-123", hash) {
		t.Fatal("passwordMatches disagrees with hashPassword")
	}
	other, err := hashPassword("pässword-123")
	if err != nil || other == hash {
		t.Fatalf("hashes must use fresh salts: %q %q %v", hash, other, err)
	}
}

func TestPromptFirstAdminStoresOnlyAHash(t *testing.T) {
	dir := t.TempDir()
	if err := initializeStarterAuthConfig(filepath.Join(dir, "auth.yaml")); err != nil {
		t.Fatal(err)
	}
	term := &scriptedTerminal{
		lines:   []string{""},
		secrets: []string{"short", "first-password", "different-password", "first-password", "first-password"},
	}
	username, err := promptFirstAdmin(context.Background(), term, dir)
	if err != nil {
		t.Fatalf("prompt failed: %v; output %q", err, term.output.String())
	}
	if username != defaultLoginName() {
		t.Fatalf("username = %q, want the OS user %q", username, defaultLoginName())
	}
	output := term.output.String()
	for _, want := range []string{"Username [" + defaultLoginName() + "]: ", "at least 8 characters", "Passwords do not match."} {
		if !strings.Contains(output, want) {
			t.Fatalf("prompt output missing %q: %q", want, output)
		}
	}
	text, users := readAuthFile(t, dir)
	if strings.Contains(text, "first-password") || len(users) != 1 || users[0].role != "admin" || users[0].username != username {
		t.Fatalf("auth.yaml = %q users = %#v", text, users)
	}
	if !storedHashPattern.MatchString(users[0].password) || !passwordMatches("first-password", users[0].password) {
		t.Fatalf("stored credential %q is not a verifiable hash", users[0].password)
	}
	again := &scriptedTerminal{lines: []string{"other"}, secrets: []string{"second-password", "second-password"}}
	if _, err := promptFirstAdmin(context.Background(), again, dir); !errors.Is(err, errAccountExists) {
		t.Fatalf("second first-admin prompt error = %v, want errAccountExists", err)
	}
	if after, _ := readAuthFile(t, dir); after != text {
		t.Fatal("second first-admin prompt changed auth.yaml")
	}
}

func runUserForTest(t *testing.T, dir, stdin string, term passwordTerminal, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	open := func() (passwordTerminal, func(), error) {
		if term == nil {
			return nil, nil, errNoTerminal
		}
		return term, func() {}, nil
	}
	code := runUserCommand(context.Background(), append(args, "--config", dir), userCommandIO{stdin: strings.NewReader(stdin), stdout: &stdout, stderr: &stderr, openTerminal: open})
	return code, stdout.String(), stderr.String()
}

func TestUserCommandsEditAuthYAML(t *testing.T) {
	dir := t.TempDir()
	if code, _, stderr := runUserForTest(t, dir, "", nil, "init"); code != userInitNoTerminalExit || !strings.Contains(stderr, "setup link") {
		t.Fatalf("init without terminal = %d %q", code, stderr)
	}
	if _, err := os.Stat(filepath.Join(dir, "auth.yaml")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("init without terminal wrote auth.yaml: %v", err)
	}
	if code, _, stderr := runUserForTest(t, dir, "", nil, "add", "alice"); code != 1 || !strings.Contains(stderr, "--password-stdin") {
		t.Fatalf("add without terminal or stdin password = %d %q", code, stderr)
	}
	if code, _, stderr := runUserForTest(t, dir, "alice-password\n", nil, "add", "alice", "--role", "admin", "--password-stdin"); code != 0 {
		t.Fatalf("add alice = %d %q", code, stderr)
	}
	if code, out, _ := runUserForTest(t, dir, "", nil, "init"); code != 0 || !strings.Contains(out, "already exists") {
		t.Fatalf("init with an account = %d %q", code, out)
	}
	viewer := &scriptedTerminal{secrets: []string{"bob-password", "bob-password"}}
	if code, _, stderr := runUserForTest(t, dir, "", viewer, "add", "--role", "viewer", "bob"); code != 0 {
		t.Fatalf("add bob = %d %q", code, stderr)
	}
	if code, _, stderr := runUserForTest(t, dir, "again-password\n", nil, "add", "bob", "--password-stdin"); code != 1 || !strings.Contains(stderr, "already exists") {
		t.Fatalf("duplicate add = %d %q", code, stderr)
	}
	for _, bad := range [][]string{{"add", "x y", "--password-stdin"}, {"add", "carol", "--role", "owner", "--password-stdin"}, {"remove", "nobody"}, {"passwd", "carol", strings.Repeat("x", minimumPasswordLength-1), "--priv", "admin"}} {
		if code, _, _ := runUserForTest(t, dir, "valid-password\n", nil, bad...); code == 0 {
			t.Fatalf("%v succeeded", bad)
		}
	}
	if code, _, _ := runUserForTest(t, dir, "tiny\n", nil, "passwd", "alice", "--password-stdin"); code != 1 {
		t.Fatal("passwd accepted a short password")
	}
	if code, _, stderr := runUserForTest(t, dir, "alice-new-password\n", nil, "passwd", "alice", "--password-stdin"); code != 0 {
		t.Fatalf("passwd = %d %q", code, stderr)
	}
	text, users := readAuthFile(t, dir)
	if strings.Contains(text, "-password") || len(users) != 2 {
		t.Fatalf("auth.yaml = %q", text)
	}
	if users[0].username != "alice" || users[0].role != "admin" || !passwordMatches("alice-new-password", users[0].password) || passwordMatches("alice-password", users[0].password) {
		t.Fatalf("alice = %#v", users[0])
	}
	if users[1].username != "bob" || users[1].role != "readonly" || !passwordMatches("bob-password", users[1].password) {
		t.Fatalf("bob = %#v", users[1])
	}
	if code, out, _ := runUserForTest(t, dir, "", nil, "list"); code != 0 || out != "alice\tadmin\thashed\nbob\tviewer\thashed\n" {
		t.Fatalf("list = %d %q", code, out)
	}
	if code, _, _ := runUserForTest(t, dir, "", nil, "remove", "bob"); code != 0 {
		t.Fatal("remove bob failed")
	}
	if _, users := readAuthFile(t, dir); len(users) != 1 || users[0].username != "alice" {
		t.Fatalf("after remove = %#v", users)
	}
}

func TestPasswdWizardAndOneLineForm(t *testing.T) {
	dir := t.TempDir()
	wizard := &scriptedTerminal{lines: []string{"wizard-user", "admin"}, secrets: []string{"wizard-password", "wizard-password"}}
	if code, _, stderr := runUserForTest(t, dir, "", wizard, "passwd"); code != 0 {
		t.Fatalf("interactive passwd = %d %q", code, stderr)
	}
	_, users := readAuthFile(t, dir)
	if len(users) != 1 || users[0].username != "wizard-user" || users[0].role != "admin" || !passwordMatches("wizard-password", users[0].password) {
		t.Fatalf("wizard account = %#v", users)
	}
	if code, _, stderr := runUserForTest(t, dir, "", nil, "passwd", "named-user", "named-password", "--priv", "readonly"); code != 0 {
		t.Fatalf("one-line passwd = %d %q", code, stderr)
	}
	data, users := readAuthFile(t, dir)
	if len(users) != 2 || users[1].username != "named-user" || users[1].role != "readonly" || !passwordMatches("named-password", users[1].password) || strings.Contains(data, "named-password") {
		t.Fatalf("one-line account = %#v, auth.yaml %q", users, data)
	}
	if code, _, stderr := runUserForTest(t, dir, "", nil, "passwd", "missing-priv", "long-enough-password"); code != 1 || !strings.Contains(stderr, "requires --priv") {
		t.Fatalf("one-line passwd without privilege = %d %q", code, stderr)
	}
	if code, out, _ := runUserForTest(t, dir, "", nil, "passwd", "help"); code != 0 || !strings.Contains(out, "shell history") {
		t.Fatalf("passwd help = %d %q", code, out)
	}
	if code, out, _ := runUserForTest(t, dir, "", nil, "help"); code != 0 || !strings.Contains(out, "yomux passwd") {
		t.Fatalf("general help = %d %q", code, out)
	}
}

func TestLinuxStyleUserCommandsUseDefaultNameAndReadonly(t *testing.T) {
	dir := t.TempDir()
	defaultName := defaultLoginName()
	if code, _, stderr := runUserForTest(t, dir, "default-password\n", nil, "adduser", "--password-stdin"); code != 0 {
		t.Fatalf("adduser default account = %d %q", code, stderr)
	}
	_, users := readAuthFile(t, dir)
	if len(users) != 1 || users[0].username != defaultName || users[0].role != "readonly" || !passwordMatches("default-password", users[0].password) {
		t.Fatalf("default adduser result = %#v", users)
	}
	if code, _, stderr := runUserForTest(t, dir, "changed-password\n", nil, "passwd", "--password-stdin"); code != 0 {
		t.Fatalf("passwd default account = %d %q", code, stderr)
	}
	_, users = readAuthFile(t, dir)
	if len(users) != 1 || !passwordMatches("changed-password", users[0].password) {
		t.Fatalf("default passwd result = %#v", users)
	}
	if code, _, stderr := runUserForTest(t, dir, "named-password\n", nil, "adduser", "named-account", "--priv", "admin", "--password-stdin"); code != 0 {
		t.Fatalf("adduser named admin = %d %q", code, stderr)
	}
	if code, _, stderr := runUserForTest(t, dir, "named-changed\n", nil, "passwd", "named-account", "--password-stdin"); code != 0 {
		t.Fatalf("passwd named account = %d %q", code, stderr)
	}
	_, users = readAuthFile(t, dir)
	if len(users) != 2 || users[1].username != "named-account" || users[1].role != "admin" || !passwordMatches("named-changed", users[1].password) {
		t.Fatalf("named account result = %#v", users)
	}
	if code, _, _ := runUserForTest(t, dir, "ignored\n", nil, "adduser", "third-account", "--priv", "owner", "--password-stdin"); code == 0 {
		t.Fatal("adduser accepted an unsupported privilege")
	}
}

func TestUserCommandsKeepLegacyPlainTextEntries(t *testing.T) {
	dir := t.TempDir()
	legacy := "users:\n  - username: \"keivenc\"\n    password: \"random-password\"\n    role: \"admin\"\n  - username: guest\n    password: 'it''s \"quoted\" \\\\ #x'\n    role: readonly\n"
	if err := os.WriteFile(filepath.Join(dir, "auth.yaml"), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	before := parseAuthYAML(legacy)
	if code, _, stderr := runUserForTest(t, dir, "carol-password\n", nil, "add", "carol", "--role", "viewer", "--password-stdin"); code != 0 {
		t.Fatalf("add = %d %q", code, stderr)
	}
	_, users := readAuthFile(t, dir)
	if len(users) != 3 || users[0] != before[0] || users[1] != before[1] {
		t.Fatalf("legacy entries changed: %#v", users)
	}
	if code, out, _ := runUserForTest(t, dir, "", nil, "list"); code != 0 || !strings.Contains(out, "keivenc\tadmin\tplain-text\n") {
		t.Fatalf("list = %q", out)
	}
}

func TestSetupCodeIsSingleUseAndExpires(t *testing.T) {
	var state setupCodeState
	start := time.Unix(1_800_000_000, 0)
	code, fresh, err := state.issue(start)
	if err != nil || !fresh || len(code) != 48 {
		t.Fatalf("issue = %q %v %v", code, fresh, err)
	}
	if again, fresh, _ := state.issue(start.Add(time.Minute)); again != code || fresh {
		t.Fatal("an unexpired code was replaced")
	}
	calls := 0
	create := func() error { calls++; return nil }
	for _, attempt := range []string{"", "wrong", strings.ToUpper(code)} {
		if valid, _ := state.redeem(start, attempt, create); valid {
			t.Fatalf("redeemed %q", attempt)
		}
	}
	if valid, _ := state.redeem(start.Add(setupCodeLifetime), code, create); valid {
		t.Fatal("expired code redeemed")
	}
	if calls != 0 {
		t.Fatal("refused codes ran account creation")
	}
	renewed, fresh, _ := state.issue(start.Add(setupCodeLifetime))
	if !fresh || renewed == code {
		t.Fatal("expired code was not replaced")
	}
	if valid, err := state.redeem(start.Add(setupCodeLifetime), renewed, func() error { return errors.New("disk full") }); !valid || err == nil {
		t.Fatal("failed creation should report the error")
	}
	if valid, err := state.redeem(start.Add(setupCodeLifetime), renewed, create); !valid || err != nil || calls != 1 {
		t.Fatal("a code whose creation failed should remain usable")
	}
	if valid, _ := state.redeem(start.Add(setupCodeLifetime), renewed, create); valid || calls != 1 {
		t.Fatal("code redeemed twice")
	}
}

func setupTestServer(t *testing.T) *server {
	dir := t.TempDir()
	if err := initializeStarterAuthConfig(filepath.Join(dir, "auth.yaml")); err != nil {
		t.Fatal(err)
	}
	return &server{root: testsupport.RepoRoot(t), config: dir, host: "127.0.0.1", port: 8881, httpMode: true}
}

func postSetup(s *server, values url.Values) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, "/setup", strings.NewReader(values.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response := httptest.NewRecorder()
	s.setupFirstAdmin(response, request)
	return response
}

func TestSetupPageCreatesFirstAdminOnlyWithCode(t *testing.T) {
	s := setupTestServer(t)
	var printed bytes.Buffer
	s.announceSetupCode(&printed, time.Now())
	match := regexp.MustCompile(`http://localhost:8881/setup\?code=([0-9a-f]{48})`).FindStringSubmatch(printed.String())
	if match == nil {
		t.Fatalf("setup link not printed: %q", printed.String())
	}
	code := match[1]
	get := httptest.NewRecorder()
	s.setupFirstAdmin(get, httptest.NewRequest(http.MethodGet, "/setup?code="+code, nil))
	if get.Code != http.StatusOK || !strings.Contains(get.Body.String(), `action="/setup"`) || !strings.Contains(get.Body.String(), `value="`+code+`"`) {
		t.Fatalf("GET /setup = %d %s", get.Code, get.Body.String())
	}
	form := url.Values{"username": {"owner"}, "password": {"owner-password"}, "password_confirm": {"owner-password"}}
	for _, attempt := range []string{"", "0000", strings.Repeat("0", 48)} {
		form.Set("code", attempt)
		if response := postSetup(s, form); response.Code != http.StatusForbidden {
			t.Fatalf("code %q status = %d", attempt, response.Code)
		}
	}
	form.Set("code", code)
	form.Set("password_confirm", "other-password")
	if response := postSetup(s, form); response.Code != http.StatusBadRequest {
		t.Fatalf("mismatched confirmation status = %d", response.Code)
	}
	if !s.authSetupRequired() {
		t.Fatal("refused submissions created an account")
	}
	form.Set("password_confirm", "owner-password")
	response := postSetup(s, form)
	if response.Code != http.StatusSeeOther || response.Header().Get("Location") != "/" {
		t.Fatalf("valid setup = %d %v", response.Code, response.Header())
	}
	cookies := response.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != s.authCookieName() || cookies[0].Value == "" {
		t.Fatalf("setup did not sign in: %#v", cookies)
	}
	text, users := readAuthFile(t, s.config)
	if strings.Contains(text, "owner-password") || len(users) != 1 || users[0].username != "owner" || users[0].role != "admin" || !passwordMatches("owner-password", users[0].password) {
		t.Fatalf("auth.yaml = %q", text)
	}
	form.Set("username", "intruder")
	if response := postSetup(s, form); response.Code != http.StatusSeeOther || response.Header().Get("Location") != "/login" {
		t.Fatalf("reused code status = %d %v", response.Code, response.Header())
	}
	if after, _ := readAuthFile(t, s.config); after != text {
		t.Fatal("reused code changed auth.yaml")
	}
}

func TestSetupPageRefusesWithoutAnIssuedCode(t *testing.T) {
	s := setupTestServer(t)
	form := url.Values{"code": {"anything"}, "username": {"owner"}, "password": {"owner-password"}, "password_confirm": {"owner-password"}}
	if response := postSetup(s, form); response.Code != http.StatusForbidden {
		t.Fatalf("status = %d", response.Code)
	}
	if !s.authSetupRequired() {
		t.Fatal("setup without an issued code created an account")
	}
}

func TestUserCommandsRefuseRewriteThatWouldDropAccounts(t *testing.T) {
	dir := t.TempDir()
	original := "# operator note: keep\nusers:\n  - username: alice\n    password: alice-password\n    role: admin\n  - {username: bob, password: bob-password, role: admin}\n"
	path := filepath.Join(dir, "auth.yaml")
	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := parseAuthYAML(original); len(got) != 1 {
		t.Fatalf("fixture no longer exercises an unreadable account: %#v", got)
	}
	code, _, stderr := runUserForTest(t, dir, "carol-password\n", nil, "add", "carol", "--password-stdin")
	if code == 0 || !strings.Contains(stderr, "edit auth.yaml by hand") {
		t.Fatalf("rewrite that drops bob was not refused: %d %q", code, stderr)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != original {
		t.Fatalf("refused rewrite changed auth.yaml: %q %v", data, err)
	}
	// A readable file keeps its leading comments across a rewrite.
	readable := "# operator note: keep\nusers:\n  - username: alice\n    password: alice-password\n    role: admin\n"
	if err := os.WriteFile(path, []byte(readable), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, _, stderr := runUserForTest(t, dir, "carol-password\n", nil, "add", "carol", "--password-stdin"); code != 0 {
		t.Fatalf("add carol = %d %q", code, stderr)
	}
	text, users := readAuthFile(t, dir)
	if !strings.HasPrefix(text, "# operator note: keep\nusers:\n") || len(users) != 2 {
		t.Fatalf("rewrite lost comments or accounts: %q", text)
	}
}
