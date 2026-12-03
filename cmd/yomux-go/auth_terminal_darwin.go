// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import "golang.org/x/sys/unix"

const (
	terminalGetAttributes = unix.TIOCGETA
	terminalSetAttributes = unix.TIOCSETA
)
