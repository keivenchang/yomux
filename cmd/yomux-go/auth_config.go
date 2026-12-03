// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

const starterAuthConfigHeader = "# YOmux has no account yet; login stays closed until one exists.\n"

// The starter never holds a credential. Accounts are created by the terminal
// prompt, the one-time setup link, or the user command, all of which hash.
const starterAuthConfigContent = starterAuthConfigHeader + "# Create the first admin account with:\n#   yomux adduser --priv admin\n# or open the one-time setup link the server prints at startup.\n"

func initializeStarterAuthConfig(path string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	content := starterAuthConfigContent
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	created := err == nil
	if errors.Is(err, os.ErrExist) {
		// Populated configurations need only read access. Nonblocking inspection
		// also rejects special files without waiting for a FIFO writer.
		file, err = os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		info, statErr := file.Stat()
		if statErr != nil {
			_ = file.Close()
			return statErr
		}
		if !info.Mode().IsRegular() {
			_ = file.Close()
			return fmt.Errorf("auth config must be a regular file")
		}
		if info.Size() != 0 {
			return file.Close()
		}
		if err := file.Chmod(0o600); err != nil {
			_ = file.Close()
			return err
		}
		if err := file.Close(); err != nil {
			return err
		}
		file, err = os.OpenFile(path, os.O_WRONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		current, statErr := file.Stat()
		if statErr != nil || !os.SameFile(info, current) {
			_ = file.Close()
			return errors.Join(fmt.Errorf("auth config changed during recovery"), statErr)
		}
		if current.Size() != 0 {
			return file.Close()
		}
	}
	if err != nil {
		return err
	}
	cleanup := func() {
		_ = file.Close()
		if created {
			_ = os.Remove(path)
		} else {
			_ = os.Truncate(path, 0)
		}
	}
	if _, err := file.WriteString(content); err != nil {
		cleanup()
		return err
	}
	if err := file.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := file.Close(); err != nil {
		if created {
			_ = os.Remove(path)
		} else {
			_ = os.Truncate(path, 0)
		}
		return err
	}
	directory, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	return errors.Join(directory.Sync(), directory.Close())
}

// These scalar rules mirror tools.auth's deliberately small YAML contract.
func stripYAMLComment(line string) string {
	single, double, escaped := false, false, false
	for i, c := range line {
		if escaped {
			escaped = false
			continue
		}
		if c == '\\' && double {
			escaped = true
			continue
		}
		if c == '"' && !single {
			double = !double
			continue
		}
		if c == '\'' && !double {
			single = !single
			continue
		}
		if c == '#' && !single && !double {
			return line[:i]
		}
	}
	return line
}

func yamlValue(value string) string {
	value = strings.TrimSpace(value)
	if len(value) >= 2 {
		if value[0] == '"' && value[len(value)-1] == '"' {
			return strings.ReplaceAll(strings.ReplaceAll(value[1:len(value)-1], `\"`, `"`), `\\`, `\`)
		}
		if value[0] == '\'' && value[len(value)-1] == '\'' {
			return strings.ReplaceAll(value[1:len(value)-1], "''", "'")
		}
	}
	return value
}

func parseAuthYAML(text string) []authUser {
	var users []authUser
	var current map[string]string
	inUsers := false
	publish := func() {
		username := strings.TrimSpace(current["username"])
		password := current["password_hash"]
		if password == "" {
			password = current["password"]
		}
		role, exists := current["role"]
		if !exists {
			role = current["access"]
		}
		role = strings.ToLower(strings.TrimSpace(role))
		if role != "admin" {
			role = "readonly"
		}
		if username != "" && password != "" {
			users = append(users, authUser{username: username, password: password, role: role})
		}
	}
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimSpace(stripYAMLComment(raw))
		if line == "" {
			continue
		}
		if line == "users:" {
			publish()
			current = nil
			inUsers = true
			continue
		}
		if !inUsers {
			continue
		}
		if strings.HasPrefix(line, "- ") {
			publish()
			current = map[string]string{}
			line = strings.TrimSpace(line[2:])
		} else if current == nil && strings.HasSuffix(line, ":") {
			current = map[string]string{"username": yamlValue(strings.TrimSuffix(line, ":"))}
			continue
		}
		if current == nil {
			continue
		}
		key, value, ok := strings.Cut(line, ":")
		if ok && strings.TrimSpace(key) != "" {
			current[strings.TrimSpace(key)] = yamlValue(value)
		}
	}
	publish()
	return users
}
