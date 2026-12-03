// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"context"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
	"gopkg.in/yaml.v3"

	"github.com/keivenchang/yomux/internal/atomicfile"
)

// passwordHashIterations follows the current OWASP PBKDF2-HMAC-SHA256 floor.
const passwordHashIterations = 600000

const minimumPasswordLength = 8

// setupCodeLifetime bounds how long a printed setup link can create the first admin.
const setupCodeLifetime = 30 * time.Minute

// userInitNoTerminalExit tells an installer that no prompt was possible; the
// server prints a one-time setup link on its next start instead.
const userInitNoTerminalExit = 3

var errNoTerminal = errors.New("no terminal is available for a password prompt")

var authUsernamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$`)

// hashPassword produces the exact format passwordMatches verifies: the salt is
// used as its literal ASCII text, and the digest is 32 bytes of hex.
func hashPassword(password string) (string, error) {
	saltBytes := make([]byte, 16)
	if _, err := rand.Read(saltBytes); err != nil {
		return "", err
	}
	salt := hex.EncodeToString(saltBytes)
	digest, err := pbkdf2.Key(sha256.New, password, []byte(salt), passwordHashIterations, 32)
	if err != nil {
		return "", err
	}
	return "pbkdf2_sha256$" + strconv.Itoa(passwordHashIterations) + "$" + salt + "$" + hex.EncodeToString(digest), nil
}

func validateAuthUsername(name string) error {
	if !authUsernamePattern.MatchString(name) {
		return fmt.Errorf("invalid username %q: use 1-64 letters, digits, '.', '_', '@', or '-'", name)
	}
	return nil
}

func validateNewPassword(password string) error {
	if len([]rune(password)) < minimumPasswordLength {
		return fmt.Errorf("password must be at least %d characters", minimumPasswordLength)
	}
	if strings.ContainsAny(password, "\r\n\x00") {
		return errors.New("password must not contain line breaks or NUL")
	}
	return nil
}

func normalizeAuthRole(role string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "admin":
		return "admin", nil
	case "viewer", "readonly":
		return "readonly", nil
	}
	return "", fmt.Errorf("invalid role %q: use admin or viewer", role)
}

func yamlQuote(value string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(value, `\`, `\\`), `"`, `\"`) + `"`
}

const managedAuthConfigHeader = "# YOmux accounts. Manage them with the yomux command:\n#   yomux adduser [<NAME>] [--priv admin|readonly]\n#   yomux passwd [<NAME> [<PASSWORD>]] [--priv admin|readonly]\n#   yomux user list\n#   yomux user remove <NAME>\n# Passwords are stored as PBKDF2-SHA256 hashes. Keep this file private (mode 0600).\n"

func renderAuthYAML(users []authUser) (string, error) {
	var out strings.Builder
	out.WriteString(managedAuthConfigHeader)
	out.WriteString("users:\n")
	for _, account := range users {
		key := "password"
		if strings.HasPrefix(account.password, "pbkdf2_sha256$") {
			key = "password_hash"
		}
		fmt.Fprintf(&out, "  - username: %s\n    %s: %s\n    role: %s\n", yamlQuote(account.username), key, yamlQuote(account.password), yamlQuote(account.role))
	}
	text := out.String()
	// The reader's quoting rules are deliberately small. Refuse any rewrite that
	// would not read back as exactly the accounts intended.
	parsed := parseAuthYAML(text)
	if len(parsed) != len(users) {
		return "", errors.New("auth.yaml rewrite would not round-trip")
	}
	for i := range users {
		if parsed[i] != users[i] {
			return "", fmt.Errorf("auth.yaml rewrite would change account %q", users[i].username)
		}
	}
	return text, nil
}

// verifyAuthYAMLRewritable refuses a rewrite when the small reader saw fewer
// accounts than the file holds (flow style, anchors, missing fields): a rewrite
// would otherwise silently delete the accounts it could not read.
func verifyAuthYAMLRewritable(text string, parsed []authUser) error {
	var document struct {
		Users []any `yaml:"users"`
	}
	if err := yaml.Unmarshal([]byte(text), &document); err != nil {
		return fmt.Errorf("auth.yaml is not valid YAML (%v); repair it before managing accounts with yomux", err)
	}
	if len(document.Users) != len(parsed) {
		return fmt.Errorf("auth.yaml lists %d accounts but only %d use the supported block format (username, password or password_hash, role); edit auth.yaml by hand so no account is lost", len(document.Users), len(parsed))
	}
	return nil
}

// authYAMLLeadingComments returns the comment block that opens the file so a
// rewrite keeps the operator's notes; comments elsewhere are not preserved.
func authYAMLLeadingComments(text string) string {
	var out strings.Builder
	for _, line := range strings.SplitAfter(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, "#") {
			break
		}
		out.WriteString(strings.TrimRight(line, "\r\n") + "\n")
	}
	return out.String()
}

// editAuthUsers serializes account edits from CLI commands and the setup page.
// The server's go-storage lease is held for its whole lifetime, so account
// edits use their own lock beside auth.yaml; readers see only complete files.
func editAuthUsers(ctx context.Context, configDir string, mutate func([]authUser) ([]authUser, error)) error {
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		return err
	}
	lock, err := atomicfile.AcquireLock(ctx, filepath.Join(configDir, "auth.yaml.lock"))
	if err != nil {
		return fmt.Errorf("lock auth config: %w", err)
	}
	defer func() { _ = lock.Close() }()
	path := filepath.Join(configDir, "auth.yaml")
	var current []authUser
	var leadingComments string
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return errors.New("auth config must be a regular file")
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		current = parseAuthYAML(string(data))
		if err := verifyAuthYAMLRewritable(string(data), current); err != nil {
			return err
		}
		leadingComments = authYAMLLeadingComments(string(data))
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	next, err := mutate(append([]authUser(nil), current...))
	if err != nil {
		return err
	}
	text, err := renderAuthYAML(next)
	if err != nil {
		return err
	}
	if leadingComments != "" {
		text = leadingComments + strings.TrimPrefix(text, managedAuthConfigHeader)
	}
	staged, err := atomicfile.Stage(path, []byte(text))
	if err != nil {
		return err
	}
	defer staged.Cleanup()
	if err := staged.Chmod(0o600); err != nil {
		return err
	}
	if err := staged.Commit(); err != nil {
		return err
	}
	directory, err := os.Open(configDir)
	if err != nil {
		return err
	}
	return errors.Join(directory.Sync(), directory.Close())
}

func findAuthUser(users []authUser, name string) int {
	for i, account := range users {
		if account.username == name {
			return i
		}
	}
	return -1
}

// createFirstAdmin succeeds only while setup is still required, so a second
// prompt, CLI run, or setup-page submission cannot add another admin.
func createFirstAdmin(ctx context.Context, configDir, username, password string) error {
	if err := validateAuthUsername(username); err != nil {
		return err
	}
	if err := validateNewPassword(password); err != nil {
		return err
	}
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	return editAuthUsers(ctx, configDir, func(users []authUser) ([]authUser, error) {
		if !authUsersRequireSetup(users) {
			return nil, errAccountExists
		}
		// Setup-required configurations hold nothing or only the retired placeholder.
		return []authUser{{username: username, password: hash, role: "admin"}}, nil
	})
}

var errAccountExists = errors.New("an account already exists")

// passwordTerminal is the prompt surface; tests substitute a scripted terminal.
type passwordTerminal interface {
	io.Writer
	ReadLine() (string, error)
	ReadSecret() (string, error)
}

type ttyTerminal struct {
	in     *os.File
	out    io.Writer
	reader *bufio.Reader
}

func newTTYTerminal(in *os.File, out io.Writer) *ttyTerminal {
	return &ttyTerminal{in: in, out: out, reader: bufio.NewReader(in)}
}

func (t *ttyTerminal) Write(p []byte) (int, error) { return t.out.Write(p) }

func (t *ttyTerminal) ReadLine() (string, error) {
	line, err := t.reader.ReadString('\n')
	if err != nil && (line == "" || !errors.Is(err, io.EOF)) {
		return "", err
	}
	return strings.TrimRight(line, "\r\n"), nil
}

func (t *ttyTerminal) ReadSecret() (string, error) {
	fd := int(t.in.Fd())
	saved, err := unix.IoctlGetTermios(fd, terminalGetAttributes)
	if err != nil {
		return "", errNoTerminal
	}
	quiet := *saved
	quiet.Lflag &^= unix.ECHO
	quiet.Lflag |= unix.ICANON | unix.ECHONL
	if err := unix.IoctlSetTermios(fd, terminalSetAttributes, &quiet); err != nil {
		return "", err
	}
	line, readErr := t.ReadLine()
	restoreErr := unix.IoctlSetTermios(fd, terminalSetAttributes, saved)
	return line, errors.Join(readErr, restoreErr)
}

// isForegroundTerminal admits a prompt only when the process owns the
// terminal's foreground. A backgrounded server reading the terminal would stop
// on SIGTTIN or steal the user's shell input.
func isForegroundTerminal(file *os.File) bool {
	fd := int(file.Fd())
	if _, err := unix.IoctlGetTermios(fd, terminalGetAttributes); err != nil {
		return false
	}
	group, err := unix.IoctlGetInt(fd, unix.TIOCGPGRP)
	return err == nil && group == unix.Getpgrp()
}

func readNewPassword(term passwordTerminal, label string) (string, error) {
	for attempt := 0; attempt < 3; attempt++ {
		fmt.Fprintf(term, "%s: ", label)
		first, err := term.ReadSecret()
		if err != nil {
			return "", err
		}
		if err := validateNewPassword(first); err != nil {
			fmt.Fprintln(term, err)
			continue
		}
		fmt.Fprint(term, "Repeat password: ")
		second, err := term.ReadSecret()
		if err != nil {
			return "", err
		}
		if first != second {
			fmt.Fprintln(term, "Passwords do not match.")
			continue
		}
		return first, nil
	}
	return "", errors.New("password not set after 3 attempts")
}

func defaultLoginName() string {
	if current, err := user.Current(); err == nil && validateAuthUsername(current.Username) == nil {
		return current.Username
	}
	for _, name := range []string{os.Getenv("USER"), os.Getenv("LOGNAME")} {
		if validateAuthUsername(name) == nil {
			return name
		}
	}
	return "admin"
}

// promptFirstAdmin asks for the first admin account and stores its hash.
func promptFirstAdmin(ctx context.Context, term passwordTerminal, configDir string) (string, error) {
	fallback := defaultLoginName()
	fmt.Fprintln(term, "No YOmux account exists yet. Create the first admin account.")
	username := ""
	for attempt := 0; ; attempt++ {
		fmt.Fprintf(term, "Username [%s]: ", fallback)
		line, err := term.ReadLine()
		if err != nil {
			return "", err
		}
		username = strings.TrimSpace(line)
		if username == "" {
			username = fallback
		}
		err = validateAuthUsername(username)
		if err == nil {
			break
		}
		if attempt == 2 {
			return "", err
		}
		fmt.Fprintln(term, err)
	}
	password, err := readNewPassword(term, "Password")
	if err != nil {
		return "", err
	}
	if err := createFirstAdmin(ctx, configDir, username, password); err != nil {
		return "", err
	}
	fmt.Fprintf(term, "Created admin account %q in %s\n", username, filepath.Join(configDir, "auth.yaml"))
	return username, nil
}

func configRequiresSetup(configDir string) bool {
	data, err := os.ReadFile(filepath.Join(configDir, "auth.yaml"))
	if err != nil {
		return true
	}
	return authUsersRequireSetup(parseAuthYAML(string(data)))
}

// promptFirstAdminAtStartup runs before the listener starts when no account
// exists and the server owns a foreground terminal.
func promptFirstAdminAtStartup(ctx context.Context, configDir string, stdin *os.File, out io.Writer) error {
	if !configRequiresSetup(configDir) || !isForegroundTerminal(stdin) {
		return nil
	}
	_, err := promptFirstAdmin(ctx, newTTYTerminal(stdin, out), configDir)
	return err
}

func readPasswordStdin(in io.Reader) (string, error) {
	data, err := io.ReadAll(io.LimitReader(in, 4096))
	if err != nil {
		return "", err
	}
	password := strings.TrimSuffix(strings.TrimSuffix(string(data), "\n"), "\r")
	if err := validateNewPassword(password); err != nil {
		return "", err
	}
	return password, nil
}

type userCommandIO struct {
	stdin  io.Reader
	stdout io.Writer
	stderr io.Writer
	// openTerminal returns the interactive terminal or errNoTerminal.
	openTerminal func() (passwordTerminal, func(), error)
}

func resolveAccountName(positional []string, prompt bool, openTerminal func() (passwordTerminal, error)) (string, error) {
	if len(positional) > 0 {
		return positional[0], nil
	}
	if !prompt {
		return defaultLoginName(), nil
	}
	term, err := openTerminal()
	if err != nil {
		return "", fmt.Errorf("%w; provide NAME on the command line", err)
	}
	fmt.Fprintf(term, "Account name [%s]: ", defaultLoginName())
	name, err := term.ReadLine()
	if err != nil {
		return "", fmt.Errorf("read account name: %w", err)
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = defaultLoginName()
	}
	return name, nil
}

func promptAccountPrivilege(term passwordTerminal, current string) (string, error) {
	if current != "admin" && current != "readonly" {
		current = "readonly"
	}
	fmt.Fprintf(term, "Privilege [admin/readonly, default %s]: ", current)
	choice, err := term.ReadLine()
	if err != nil {
		return "", fmt.Errorf("read account privilege: %w", err)
	}
	choice = strings.ToLower(strings.TrimSpace(choice))
	if choice == "" {
		return "", nil
	}
	if choice == "1" {
		return "admin", nil
	}
	if choice == "2" {
		return "readonly", nil
	}
	return choice, nil
}

func openControllingTerminal() (passwordTerminal, func(), error) {
	tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
	if err != nil {
		return nil, nil, errNoTerminal
	}
	if _, err := unix.IoctlGetTermios(int(tty.Fd()), terminalGetAttributes); err != nil {
		_ = tty.Close()
		return nil, nil, errNoTerminal
	}
	return newTTYTerminal(tty, tty), func() { _ = tty.Close() }, nil
}

const userCommandUsage = `Usage: yomux [start|stop|restart|status|open|logs|url|version|help]

Account commands:
  yomux adduser [<NAME>] [--priv admin|readonly] [--password-stdin] [--config DIR]
  yomux passwd [<NAME> [<PASSWORD>]] [--priv admin|readonly] [--password-stdin] [--config DIR]
  yomux passwd help
  yomux help
  yomux user init [--config DIR]
  yomux user add <NAME> [--role admin|viewer] [--password-stdin] [--config DIR]
  yomux user passwd <NAME> [--password-stdin] [--config DIR]
  yomux user list [--config DIR]
  yomux user remove <NAME> [--config DIR]`

// runUserCommand returns the process exit code.
func runUserCommand(ctx context.Context, args []string, stdio userCommandIO) int {
	if len(args) == 0 {
		fmt.Fprintln(stdio.stderr, userCommandUsage)
		return 2
	}
	verb := args[0]
	if len(args) >= 2 && args[1] == "help" && (verb == "passwd" || verb == "adduser") {
		if verb == "passwd" {
			fmt.Fprintln(stdio.stdout, "yomux passwd [<NAME> [<PASSWORD>]] [--priv admin|readonly] [--password-stdin] [--config DIR]")
			fmt.Fprintln(stdio.stdout, "Without arguments, asks for an account name, password, and privilege. It creates the account or updates the selected account.")
			fmt.Fprintln(stdio.stdout, "For one-line use, provide NAME, PASSWORD, and --priv. A command-line password may be saved in shell history; prefer the hidden prompt or --password-stdin.")
			return 0
		}
		fmt.Fprintln(stdio.stdout, "yomux adduser [<NAME>] [--priv admin|readonly] [--password-stdin] [--config DIR]")
		fmt.Fprintln(stdio.stdout, "Creates a new account. The name defaults to the server OS login and privilege defaults to readonly; use --priv admin for administrator access.")
		fmt.Fprintln(stdio.stdout, "Passwords are prompted twice unless --password-stdin is used.")
		return 0
	}
	if verb == "help" {
		fmt.Fprintln(stdio.stdout, userCommandUsage)
		return 0
	}
	flags := flag.NewFlagSet("user "+verb, flag.ContinueOnError)
	flags.SetOutput(stdio.stderr)
	configDir := flags.String("config", "", "YOmux config directory (default: the server's)")
	roleFlag := flags.String("role", "admin", "account role: admin or viewer")
	privFlag := flags.String("priv", "", "account privilege: admin or readonly")
	passwordStdin := flags.Bool("password-stdin", false, "read the password from standard input")
	// Accept flags before or after the account name.
	var positional []string
	rest := args[1:]
	for {
		if err := flags.Parse(rest); err != nil {
			return 2
		}
		if flags.NArg() == 0 {
			break
		}
		positional = append(positional, flags.Arg(0))
		rest = flags.Args()[1:]
	}
	if *configDir == "" {
		*configDir = defaultConfigDir()
	}
	commandName := "yomux user " + verb
	if verb == "adduser" || verb == "passwd" {
		commandName = "yomux " + verb
	}
	fail := func(err error) int {
		fmt.Fprintln(stdio.stderr, commandName+": "+err.Error())
		return 1
	}
	minNames, maxNames := 0, 0
	switch verb {
	case "init", "list":
	case "adduser":
		maxNames = 1
	case "passwd":
		maxNames = 2
	case "add", "remove":
		minNames, maxNames = 1, 1
	default:
		minNames, maxNames = -1, -1
	}
	if len(positional) < minNames || len(positional) > maxNames {
		fmt.Fprintln(stdio.stderr, userCommandUsage)
		return 2
	}
	seenRole, seenPriv := false, false
	flags.Visit(func(item *flag.Flag) {
		seenRole = seenRole || item.Name == "role"
		seenPriv = seenPriv || item.Name == "priv"
	})
	if (verb == "adduser" || verb == "passwd") && seenRole || verb == "add" && seenPriv {
		fmt.Fprintln(stdio.stderr, userCommandUsage)
		return 2
	}
	var term passwordTerminal
	var closeTerm func()
	openTerminal := func() (passwordTerminal, error) {
		if term != nil {
			return term, nil
		}
		opened, close, err := stdio.openTerminal()
		if err != nil {
			return nil, err
		}
		term, closeTerm = opened, close
		return term, nil
	}
	defer func() {
		if closeTerm != nil {
			closeTerm()
		}
	}()
	newPassword := func(label string) (string, error) {
		if *passwordStdin {
			return readPasswordStdin(stdio.stdin)
		}
		term, err := openTerminal()
		if err != nil {
			return "", fmt.Errorf("%w; use --password-stdin", err)
		}
		return readNewPassword(term, label)
	}
	switch verb {
	case "init":
		if !configRequiresSetup(*configDir) {
			fmt.Fprintln(stdio.stdout, "A YOmux account already exists; nothing to do.")
			return 0
		}
		term, closeTerm, err := stdio.openTerminal()
		if err != nil {
			fmt.Fprintln(stdio.stderr, "No terminal is available. Start YOmux and open the one-time setup link it prints, or run: yomux adduser --priv admin --password-stdin")
			return userInitNoTerminalExit
		}
		defer closeTerm()
		if _, err := promptFirstAdmin(ctx, term, *configDir); err != nil {
			if errors.Is(err, errAccountExists) {
				fmt.Fprintln(stdio.stdout, "A YOmux account already exists; nothing to do.")
				return 0
			}
			return fail(err)
		}
		return 0
	case "list":
		data, err := os.ReadFile(filepath.Join(*configDir, "auth.yaml"))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return fail(err)
		}
		for _, account := range parseAuthYAML(string(data)) {
			role := account.role
			if role == "readonly" {
				role = "viewer"
			}
			storage := "hashed"
			if !strings.HasPrefix(account.password, "pbkdf2_sha256$") {
				storage = "plain-text"
			}
			fmt.Fprintf(stdio.stdout, "%s\t%s\t%s\n", account.username, role, storage)
		}
		return 0
	case "add", "adduser", "passwd":
		nameArgs := positional
		var commandPassword string
		hasCommandPassword := verb == "passwd" && len(positional) == 2
		if hasCommandPassword {
			nameArgs = positional[:1]
			commandPassword = positional[1]
			if *passwordStdin {
				return fail(errors.New("provide PASSWORD as an argument or use --password-stdin, not both"))
			}
			if err := validateNewPassword(commandPassword); err != nil {
				return fail(err)
			}
			if *privFlag == "" {
				return fail(errors.New("a one-line password change requires --priv admin or --priv readonly"))
			}
			fmt.Fprintln(stdio.stderr, "Warning: the password is visible in this command and may be saved in shell history; prefer the hidden prompt or --password-stdin.")
		}
		name, err := resolveAccountName(nameArgs, verb == "passwd" && !*passwordStdin && !hasCommandPassword, openTerminal)
		if err != nil {
			return fail(err)
		}
		if err := validateAuthUsername(name); err != nil {
			return fail(err)
		}
		requestedRole := *privFlag
		if verb == "add" {
			requestedRole = *roleFlag
		}
		if verb != "add" && requestedRole != "" && requestedRole != "admin" && requestedRole != "readonly" {
			return fail(fmt.Errorf("invalid privilege %q: use admin or readonly", requestedRole))
		}
		currentData, readErr := os.ReadFile(filepath.Join(*configDir, "auth.yaml"))
		if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
			return fail(readErr)
		}
		currentUsers := parseAuthYAML(string(currentData))
		currentIndex := findAuthUser(currentUsers, name)
		if requestedRole == "" && verb == "adduser" {
			requestedRole = "readonly"
		}
		if requestedRole == "" {
			fallbackRole := "readonly"
			if currentIndex >= 0 {
				fallbackRole = currentUsers[currentIndex].role
			}
			if !*passwordStdin && commandPassword == "" && verb == "passwd" {
				term, err := openTerminal()
				if err != nil {
					return fail(fmt.Errorf("%w; specify --priv admin or --priv readonly", err))
				}
				requestedRole, err = promptAccountPrivilege(term, fallbackRole)
				if err != nil {
					return fail(err)
				}
			}
		}
		role := ""
		if requestedRole != "" {
			role, err = normalizeAuthRole(requestedRole)
			if err != nil {
				return fail(err)
			}
		}
		password := commandPassword
		if !hasCommandPassword {
			password, err = newPassword("Password for " + name)
			if err != nil {
				return fail(err)
			}
		} else if err := validateNewPassword(password); err != nil {
			return fail(err)
		}
		hash, err := hashPassword(password)
		if err != nil {
			return fail(err)
		}
		created := false
		resultRole := role
		err = editAuthUsers(ctx, *configDir, func(users []authUser) ([]authUser, error) {
			index := findAuthUser(users, name)
			if index >= 0 && (verb == "adduser" || verb == "add") {
				return nil, fmt.Errorf("account %q already exists; use passwd to change its password", name)
			}
			if index < 0 && authUsersRequireSetup(users) {
				// Drop the retired user/password placeholder with the first real account.
				users = nil
			}
			if index >= 0 {
				if resultRole == "" {
					resultRole = users[index].role
				}
				users[index].password = hash
				users[index].role = resultRole
				return users, nil
			}
			if resultRole == "" {
				resultRole = "readonly"
			}
			created = true
			return append(users, authUser{username: name, password: hash, role: resultRole}), nil
		})
		if err != nil {
			return fail(err)
		}
		if created {
			fmt.Fprintf(stdio.stdout, "Added %s account %q.\n", resultRole, name)
		} else {
			fmt.Fprintf(stdio.stdout, "Updated %s account %q.\n", resultRole, name)
		}
		return 0
	case "remove":
		name := positional[0]
		err := editAuthUsers(ctx, *configDir, func(users []authUser) ([]authUser, error) {
			index := findAuthUser(users, name)
			if index < 0 {
				return nil, fmt.Errorf("no account named %q", name)
			}
			return append(users[:index], users[index+1:]...), nil
		})
		if err != nil {
			return fail(err)
		}
		fmt.Fprintf(stdio.stdout, "Removed account %q.\n", name)
		return 0
	}
	return 2
}

// setupCodeState holds the one-time code that admits the browser setup form.
type setupCodeState struct {
	mu      sync.Mutex
	code    string
	expires time.Time
	used    bool
}

// issue returns a fresh code unless an unused, unexpired one exists.
func (state *setupCodeState) issue(now time.Time) (string, bool, error) {
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.code != "" && !state.used && now.Before(state.expires) {
		return state.code, false, nil
	}
	raw := make([]byte, 24)
	if _, err := rand.Read(raw); err != nil {
		return "", false, err
	}
	state.code = hex.EncodeToString(raw)
	state.expires = now.Add(setupCodeLifetime)
	state.used = false
	return state.code, true, nil
}

// redeem consumes the code if it is valid and create succeeds. The lock is held
// across creation so two submissions cannot both use one code.
func (state *setupCodeState) redeem(now time.Time, code string, create func() error) (bool, error) {
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.code == "" || state.used || code == "" || !now.Before(state.expires) || !hmac.Equal([]byte(code), []byte(state.code)) {
		return false, nil
	}
	if err := create(); err != nil {
		return true, err
	}
	state.used = true
	return true, nil
}

func setupDisplayHost(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return addr
	}
	if ip := net.ParseIP(host); host == "" || ip != nil && (ip.IsUnspecified() || ip.IsLoopback()) {
		host = "localhost"
	}
	return net.JoinHostPort(host, port)
}

// announceSetupCode prints the one-time setup link to the terminal and log.
func (s *server) announceSetupCode(out io.Writer, now time.Time) {
	code, fresh, err := s.setupCodes.issue(now)
	if err != nil {
		slog.Error("setup code unavailable", "error", err)
		return
	}
	if !fresh {
		return
	}
	scheme := "https"
	if s.httpMode {
		scheme = "http"
	}
	link := scheme + "://" + setupDisplayHost(net.JoinHostPort(s.host, strconv.Itoa(s.port))) + "/setup?code=" + code
	fmt.Fprintf(out, "\nNo YOmux account exists yet. Open this one-time link within 30 minutes to create the first admin account:\n\n    %s\n\nOr run: yomux adduser --priv admin\n\n", link)
	slog.Warn("YOmux first-run setup link", "url", link, "expires_in", setupCodeLifetime.String())
}

func (s *server) setupFirstAdmin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	// same-origin keeps the code out of cross-site referrers. no-referrer would make the
	// browser send "Origin: null" on the form POST, which the origin check rightly refuses.
	w.Header().Set("Referrer-Policy", "same-origin")
	if r.Method == http.MethodPost && !s.admitBrowserRequest(w, r, true) {
		return
	}
	if !s.authSetupRequired() {
		http.Redirect(w, r, "/login", http.StatusSeeOther)
		return
	}
	if r.Method == http.MethodGet {
		s.writeNativeSetupAuth(w, r, "")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16*1024)
	if err := r.ParseForm(); err != nil {
		jsonResponse(w, http.StatusBadRequest, typedError("invalid setup request", "request.error.invalidForm", false))
		return
	}
	username := strings.TrimSpace(r.PostFormValue("username"))
	password := r.PostFormValue("password")
	message := ""
	if err := validateAuthUsername(username); err != nil {
		message = err.Error()
	} else if err := validateNewPassword(password); err != nil {
		message = err.Error()
	} else if password != r.PostFormValue("password_confirm") {
		message = "Passwords do not match."
	}
	if message != "" {
		w.WriteHeader(http.StatusBadRequest)
		s.writeNativeSetupAuth(w, r, message)
		return
	}
	valid, err := s.setupCodes.redeem(time.Now(), r.PostFormValue("code"), func() error {
		return createFirstAdmin(r.Context(), s.config, username, password)
	})
	if !valid {
		slog.Warn("setup form refused an invalid or expired code", "remote", r.RemoteAddr)
		w.WriteHeader(http.StatusForbidden)
		s.writeNativeSetupAuth(w, r, "This setup link is invalid, used, or expired. Use the link printed in the YOmux server terminal or log.")
		return
	}
	if err != nil {
		if errors.Is(err, errAccountExists) {
			http.Redirect(w, r, "/login", http.StatusSeeOther)
			return
		}
		slog.Error("first admin account creation failed", "error", err)
		http.Error(w, "account creation failed", http.StatusInternalServerError)
		return
	}
	slog.Info("created first admin account from the setup link", "username", username)
	for _, account := range s.users() {
		if account.username == username {
			http.SetCookie(w, &http.Cookie{Name: s.authCookieName(), Value: s.cookieValue(account), Path: "/", MaxAge: 90 * 24 * 60 * 60, HttpOnly: true, SameSite: http.SameSiteLaxMode, Secure: s.secureCookies()})
			break
		}
	}
	http.Redirect(w, r, "/", http.StatusSeeOther)
}
