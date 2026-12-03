// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package finder

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/keivenchang/yomux/internal/productenv"
)

const (
	MaxWriteBytes        = 5 * 1024 * 1024
	MaxUploadBytes       = 300 * 1024 * 1024
	MaxUploadFiles       = 16
	MaxMutationEntries   = 100_000
	MaxBatchRequests     = 64
	MaxCandidatePaths    = 8
	MaxSearchFiles       = 50_000
	MaxSearchDirectories = 20_000
)

var searchExcludedDirectoryNames = map[string]struct{}{
	".git": {}, ".hg": {}, ".svn": {}, ".jj": {}, ".ssh": {}, ".gnupg": {}, ".aws": {},
	".azure": {}, ".kube": {}, ".docker": {}, ".ngc": {}, ".cache": {}, ".mypy_cache": {},
	".pytest_cache": {}, ".ruff_cache": {}, ".tox": {}, ".venv": {}, ".coverage": {},
	".hypothesis": {}, ".nox": {}, ".pnpm-store": {}, ".yarn": {}, ".vscode": {}, ".idea": {},
	".uploads": {}, "venv": {}, "node_modules": {}, "__pycache__": {}, "dist": {}, "build": {},
	"target": {}, "coverage": {}, "htmlcov": {},
}

func isSearchExcludedDirectory(name string) bool {
	_, excluded := searchExcludedDirectoryNames[name]
	return excluded
}

const defaultUploadFilenameTemplate = "{date:%Y%m%d}-{seq:03d}-{name}{ext}"

type searchSortKey struct {
	score     float64
	minimum   int
	total     int
	negative  int
	depth     int
	length    int
	lowerName string
	lowerBase string
}

func compactSearchText(value string) string {
	return strings.ToLower(strings.Join(strings.Fields(value), ""))
}

func alnumSearchText(value string) string {
	var builder strings.Builder
	for _, value := range strings.ToLower(value) {
		if (value >= 'a' && value <= 'z') || (value >= '0' && value <= '9') {
			builder.WriteRune(value)
		}
	}
	return builder.String()
}

func fuzzySubsequenceSpanPrepared(needle, text string) (int, bool) {
	if needle == "" {
		return 0, true
	}
	haystack := strings.ToLower(text)
	position, start, end := 0, -1, -1
	for _, value := range needle {
		found := strings.IndexRune(haystack[position:], value)
		if found < 0 {
			return 0, false
		}
		if start < 0 {
			start = position + found
		}
		end = position + found
		position = end + 1
	}
	return end - start + 1, true
}

type preparedSearchToken struct {
	needle     string
	doitNeedle string
	doitMode   bool
}

func prepareSearchTokens(tokens []string) []preparedSearchToken {
	prepared := make([]preparedSearchToken, 0, len(tokens))
	for _, token := range tokens {
		needle := compactSearchText(token)
		doitNeedle := alnumSearchText(token)
		doitMode := strings.HasPrefix(doitNeedle, "doit") && len(doitNeedle) >= 4
		if !doitMode {
			doitNeedle = ""
		}
		prepared = append(prepared, preparedSearchToken{needle: needle, doitNeedle: doitNeedle, doitMode: doitMode})
	}
	return prepared
}

func searchTokenNameRank(token, name string) (int, bool) {
	prepared := prepareSearchTokens([]string{token})[0]
	return searchTokenNameRankPrepared(prepared, name)
}

func searchTokenNameRankPrepared(token preparedSearchToken, name string) (int, bool) {
	stemName := strings.TrimSuffix(name, filepath.Ext(name))
	return searchTokenTextsRankPrepared(token, name, stemName)
}

func searchTokenTextsRankPrepared(token preparedSearchToken, name, stemName string) (int, bool) {
	needle := token.needle
	if needle == "" {
		return 0, true
	}
	basename, stem := compactSearchText(name), compactSearchText(stemName)
	doitNeedle := token.doitNeedle
	if doitNeedle != "" {
		basenameAlnum, stemAlnum := alnumSearchText(name), alnumSearchText(stemName)
		if doitNeedle == stemAlnum || doitNeedle == basenameAlnum {
			return 0, true
		}
		if strings.HasPrefix(stemAlnum, doitNeedle) || strings.HasPrefix(basenameAlnum, doitNeedle) {
			return 10, true
		}
		if index := strings.Index(stemAlnum, doitNeedle); index >= 0 {
			return 20 + index, true
		}
		if index := strings.Index(basenameAlnum, doitNeedle); index >= 0 {
			return 30 + index, true
		}
		return 0, false
	}
	if needle == stem || needle == basename {
		return 0, true
	}
	if strings.HasPrefix(stem, needle) || strings.HasPrefix(basename, needle) {
		return 10, true
	}
	if index := strings.Index(stem, needle); index >= 0 {
		return 20 + index, true
	}
	if index := strings.Index(basename, needle); index >= 0 {
		return 30 + index, true
	}
	if span, ok := fuzzySubsequenceSpanPrepared(needle, stem); ok {
		return 50 + span, true
	}
	if span, ok := fuzzySubsequenceSpanPrepared(needle, basename); ok {
		return 60 + span, true
	}
	return 0, false
}

func searchTokenRankPrepared(token preparedSearchToken, name, relative string) (int, bool) {
	prefix, base := splitSearchPath(relative)
	return searchTokenRankSegmentsPrepared(token, name, prefix, base, strings.Count(relative, "/"))
}

func splitSearchPath(relative string) (string, string) {
	if index := strings.LastIndexByte(relative, '/'); index >= 0 {
		return relative[:index+1], relative[index+1:]
	}
	return "", relative
}

func searchTokenRankSegmentsPrepared(token preparedSearchToken, name, directory, base string, depth int) (int, bool) {
	if rank, ok := searchTokenNameRankPrepared(token, name); ok {
		return rank, true
	}
	if strings.Contains(token.needle, "/") {
		path := strings.ToLower(directory + base)
		segmentMatches := func(needle, segment string) bool {
			if strings.Contains(segment, needle) {
				return true
			}
			_, matched := fuzzySubsequenceSpanPrepared(needle, segment)
			return matched
		}
		pathNeedle := strings.TrimLeft(token.needle, "/")
		if pathNeedle == "" {
			if strings.Contains(path, "/") {
				return 90, true
			}
			return 0, false
		}
		if index := strings.Index(path, pathNeedle); index >= 0 {
			return 80 + index, true
		}
		if left, right, hasSeparator := strings.Cut(pathNeedle, "/"); hasSeparator && left != "" && right == "" {
			for index, segment := range strings.Split(strings.Trim(strings.ToLower(directory), "/"), "/") {
				if segmentMatches(left, segment) {
					return 80 + index, true
				}
			}
		}
		if left, right, hasSeparator := strings.Cut(pathNeedle, "/"); hasSeparator && left != "" && right != "" && !strings.Contains(right, "/") {
			segments := strings.Split(path, "/")
			for leftIndex, segment := range segments {
				if !segmentMatches(left, segment) && !segmentMatches(right, segment) {
					continue
				}
				for rightIndex, other := range segments {
					if leftIndex == rightIndex {
						continue
					}
					if (segmentMatches(left, segment) && segmentMatches(right, other)) ||
						(segmentMatches(right, segment) && segmentMatches(left, other)) {
						return 80 + leftIndex + rightIndex, true
					}
				}
			}
		}
		return 0, false
	}
	for _, part := range []string{directory, base} {
		for start := 0; start <= len(part); {
			end := strings.IndexByte(part[start:], '/')
			if end < 0 {
				end = len(part)
			} else {
				end += start
			}
			segment := part[start:end]
			if token.doitMode {
				if index := strings.Index(alnumSearchText(segment), token.doitNeedle); index >= 0 {
					return 90 + index, true
				}
			} else {
				text := compactSearchText(segment)
				if index := strings.Index(text, token.needle); index >= 0 {
					return 90 + index, true
				}
				if span, ok := fuzzySubsequenceSpanPrepared(token.needle, text); ok {
					return 130 + depth*4 + span, true
				}
			}
			if end == len(part) {
				break
			}
			start = end + 1
		}
	}
	return 0, false
}

func searchEntrySortKey(name, relative string, tokens []string) (searchSortKey, bool) {
	return searchEntrySortKeyPrepared(name, relative, prepareSearchTokens(tokens))
}

func searchEntrySortKeyPrepared(name, relative string, tokens []preparedSearchToken) (searchSortKey, bool) {
	directory, base := splitSearchPath(relative)
	return searchEntrySortKeySegmentsPrepared(name, directory, base, tokens)
}

func searchEntrySortKeySegmentsPrepared(name, directory, base string, tokens []preparedSearchToken) (searchSortKey, bool) {
	key := searchSortKey{depth: strings.Count(directory, "/"), length: len(directory) + len(base), lowerName: strings.ToLower(directory), lowerBase: strings.ToLower(base)}
	if len(tokens) == 0 {
		return key, true
	}
	key.minimum = 1 << 30
	for _, token := range tokens {
		rank, ok := searchTokenRankSegmentsPrepared(token, name, directory, base, key.depth)
		if !ok {
			return searchSortKey{}, false
		}
		if rank < key.minimum {
			key.minimum = rank
		}
		key.total += rank
		if rank < 90 {
			key.negative--
		}
	}
	return key, true
}

func compareSearchSortKey(left, right any) bool {
	leftKey, leftOK := left.(searchSortKey)
	rightKey, rightOK := right.(searchSortKey)
	if !leftOK || !rightOK {
		return fmt.Sprint(left) < fmt.Sprint(right)
	}
	if leftKey.score != rightKey.score {
		return leftKey.score > rightKey.score
	}
	if leftKey.minimum != rightKey.minimum {
		return leftKey.minimum < rightKey.minimum
	}
	if leftKey.total != rightKey.total {
		return leftKey.total < rightKey.total
	}
	if leftKey.negative != rightKey.negative {
		return leftKey.negative < rightKey.negative
	}
	if leftKey.depth != rightKey.depth {
		return leftKey.depth < rightKey.depth
	}
	if leftKey.length != rightKey.length {
		return leftKey.length < rightKey.length
	}
	for index := 0; index < min(len(leftKey.lowerName)+len(leftKey.lowerBase), len(rightKey.lowerName)+len(rightKey.lowerBase)); index++ {
		left := searchLexicalByte(leftKey, index)
		right := searchLexicalByte(rightKey, index)
		if left != right {
			return left < right
		}
	}
	return len(leftKey.lowerName)+len(leftKey.lowerBase) < len(rightKey.lowerName)+len(rightKey.lowerBase)
}

func searchLexicalByte(key searchSortKey, index int) byte {
	if index < len(key.lowerName) {
		return key.lowerName[index]
	}
	return key.lowerBase[index-len(key.lowerName)]
}

func generatedUploadName(name string) bool {
	base := filepath.Base(name)
	if len(base) < 13 || base[8] != '-' {
		return false
	}
	for index, value := range base[:8] {
		if value < '0' || value > '9' || index >= 8 {
			return false
		}
	}
	for _, value := range base[9:12] {
		if value < '0' || value > '9' {
			return false
		}
	}
	dot := strings.LastIndexByte(base, '.')
	if dot < 12 || len(base[dot+1:]) < 1 || len(base[dot+1:]) > 12 {
		return false
	}
	if dot > 12 && (base[12] != '-' || dot == 13) {
		return false
	}
	for _, value := range base[dot+1:] {
		if !((value >= 'a' && value <= 'z') || (value >= 'A' && value <= 'Z') || (value >= '0' && value <= '9')) {
			return false
		}
	}
	return true
}

func (s *Service) Mkdir(ctx context.Context, raw string) (map[string]any, *Error) {
	parent, finderErr := s.openMutationParent(raw)
	if finderErr != nil {
		return nil, finderErr
	}
	defer parent.Close()
	requested := parent.requested
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	if _, finderErr := s.requireMutationTarget(parent, true); finderErr != nil {
		return nil, finderErr
	} else if parent.targetIdentity != nil {
		return nil, targetExists(requested)
	}
	if err := mkdirAt(parent.directory, parent.name, 0o755); err != nil {
		if os.IsExist(err) {
			return nil, targetExists(requested)
		}
		return nil, filesystemError(requested, err)
	}
	s.noteChange([]string{requested}, "mkdir")
	return map[string]any{"ok": true, "path": requested, "created": true, "kind": "dir", "operation_id": operationID()}, nil
}

func (s *Service) Write(ctx context.Context, raw, content string, expectedMtime *int64, expectedFileIDs ...string) (map[string]any, *Error) {
	expectedFileID := ""
	if len(expectedFileIDs) > 0 {
		expectedFileID = expectedFileIDs[0]
	}
	return s.write(ctx, raw, content, expectedMtime, nil, expectedFileID, false)
}

func (s *Service) WriteExact(ctx context.Context, raw, content string, expectedMtimeNS int64, expectedFileID string) (map[string]any, *Error) {
	return s.write(ctx, raw, content, nil, &expectedMtimeNS, expectedFileID, false)
}

func (s *Service) CreateFile(ctx context.Context, raw, content string) (map[string]any, *Error) {
	return s.write(ctx, raw, content, nil, nil, "", true)
}

func (s *Service) write(ctx context.Context, raw, content string, expectedMtime, expectedMtimeNS *int64, expectedFileID string, createOnly bool, grants ...*GrantedFile) (map[string]any, *Error) {
	if err := s.openFileMutationMu.LockContext(ctx, s.stop); err != nil {
		return nil, cancelled(raw)
	}
	defer s.openFileMutationMu.Unlock()
	if len([]byte(content)) > MaxWriteBytes {
		return nil, &Error{Status: http.StatusRequestEntityTooLarge, Code: "content_too_large", MessageKey: "fs.error.contentTooLarge", Path: raw, Message: fmt.Sprintf("content is too large (max %d bytes)", MaxWriteBytes)}
	}
	parent, finderErr := s.openMutationParent(raw)
	if finderErr == nil && len(grants) > 0 {
		parent.Close()
		parent, finderErr = grants[0].mutationParent(ctx)
	}
	if finderErr != nil {
		if expectedFileID != "" && finderErr.Status == http.StatusNotFound {
			return nil, changed(raw)
		}
		return nil, finderErr
	}
	defer parent.Close()
	reservation := s.writeReservations[filepath.Join(parent.resolvedParent, parent.name)]
	if reservation != nil && (len(grants) == 0 || grants[0] != reservation) {
		return nil, &Error{Status: 409, Code: "collaboration_owns_save", Message: "Shared editing owns this file's saves"}
	}
	requested := parent.requested
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	existing, finderErr := s.requireMutationTarget(parent, true)
	if finderErr != nil {
		return nil, finderErr
	}
	if createOnly && existing != nil {
		return nil, targetExists(requested)
	}
	if expectedFileID != "" && (existing == nil || fileID(existing) != expectedFileID) {
		return nil, changed(requested)
	}
	if existing != nil && existing.IsDir() {
		return nil, invalid(requested, "path is a directory")
	}
	if existing != nil {
		if failure := contentWriteAccessAt(parent.directory, parent.name, requested, existing); failure != nil {
			return nil, failure
		}
	}
	versionChanged := func(info os.FileInfo) bool {
		if expectedMtimeNS != nil {
			return info == nil || info.ModTime().UnixNano() != *expectedMtimeNS || fileID(info) != expectedFileID
		}
		return expectedMtime != nil && info != nil && !mtimeMatches(*expectedMtime, info.ModTime().UnixNano(), info.ModTime().Unix())
	}
	if versionChanged(existing) {
		return nil, changed(requested)
	}
	mode := uint32(0o600)
	if existing != nil && existing.Mode().Perm() != 0 {
		mode = uint32(existing.Mode().Perm())
	}
	temporaryName := fmt.Sprintf(".yolomux-write-%d-%d", os.Getpid(), time.Now().UnixNano())
	file, err := openAt(parent.directory, temporaryName, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW, mode)
	if err != nil {
		return nil, filesystemError(requested, err)
	}
	removeTemporary := true
	defer func() {
		_ = file.Close()
		if removeTemporary {
			_ = unlinkAt(parent.directory, temporaryName, false)
		}
	}()
	if _, err := io.WriteString(file, content); err != nil {
		return nil, filesystemError(requested, err)
	}
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	if err := file.Sync(); err != nil {
		return nil, filesystemError(requested, err)
	}
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	stat, err := file.Stat()
	if err != nil {
		return nil, filesystemError(requested, err)
	}
	if s.beforeWriteConflictRecheck != nil {
		s.beforeWriteConflictRecheck()
	}
	if existing != nil {
		current, currentErr := s.requireMutationTarget(parent, false)
		if currentErr != nil {
			if expectedFileID != "" && currentErr.Status == http.StatusNotFound {
				return nil, changed(requested)
			}
			return nil, currentErr
		}
		if failure := contentWriteAccessAt(parent.directory, parent.name, requested, current); failure != nil {
			return nil, failure
		}
		if versionChanged(current) {
			return nil, changed(requested)
		}
	}
	if existing == nil {
		if err := publishRegularNoReplace(parent.directory, temporaryName, parent.name); err != nil {
			if errors.Is(err, syscall.EEXIST) {
				return nil, changed(requested)
			}
			return nil, filesystemError(requested, err)
		}
	} else {
		quarantine, quarantineErr := s.quarantineMutationTarget(parent)
		if quarantineErr != nil {
			if expectedFileID != "" && quarantineErr.Status == http.StatusNotFound {
				return nil, changed(requested)
			}
			return nil, quarantineErr
		}
		// Re-read the quarantined name after the namespace move. The initial mtime check can race
		// with an in-place editor write while the temporary file is being filled; device/inode still
		// matches in that case, but the caller's expected content version does not. Restore the
		// original name before returning the typed conflict so the external edit remains authoritative.
		quarantinedInfo, statErr := lstatAt(parent.directory, quarantine)
		if statErr != nil {
			return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, filesystemError(requested, statErr)))
		}
		if failure := contentWriteAccessAt(parent.directory, quarantine, requested, quarantinedInfo); failure != nil {
			return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, failure))
		}
		if versionChanged(quarantinedInfo) {
			return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, changed(requested)))
		}
		if err := ctx.Err(); err != nil {
			return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, cancelled(requested)))
		}
		if err := publishRegularNoReplace(parent.directory, temporaryName, parent.name); err != nil {
			cause := filesystemError(requested, err)
			if errors.Is(err, syscall.EEXIST) || errors.Is(err, syscall.ENOENT) {
				cause = changed(requested)
			}
			return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, cause))
		}
		if err := unlinkAt(parent.directory, quarantine, false); err != nil {
			return nil, filesystemError(requested, err)
		}
	}

	removeTemporary = false
	if err := parent.directory.Sync(); err != nil {
		return nil, filesystemError(requested, err)
	}
	result := map[string]any{"path": requested, "size": stat.Size(), "mtime": stat.ModTime().Unix(), "mtime_ns": stat.ModTime().UnixNano(), "file_id": fileID(stat), "file_identity": "id:" + fileID(stat)}
	addEntryMetadata(result, stat)
	s.addContentWriteMetadata(result, requested, stat)
	if rotationErr := s.rotateOpenFileDescriptors(requested, filepath.Join(parent.resolvedParent, parent.name), existing, file); rotationErr != nil {
		return nil, filesystemError(requested, rotationErr)
	}
	s.advanceGrantedFiles(filepath.Join(parent.resolvedParent, parent.name), existing, stat)
	s.noteChange([]string{requested}, "write")
	return result, nil
}

// preparedRename keeps both authorized parents live through publication.
type preparedRename struct {
	source           *mutationParent
	target           *mutationParent
	replacement      *mutationParent
	replacementToken string
}

func (p *preparedRename) Close() {
	p.source.Close()
	p.target.Close()
	if p.replacement != nil {
		p.replacement.Close()
	}
}

func (s *Service) prepareRename(ctx context.Context, raw, targetPath string) (*preparedRename, *Error) {
	return s.prepareRenameWithReplacement(ctx, raw, targetPath, "")
}

func moveConflictStamp(path string, info os.FileInfo) string {
	stat := info.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%q:%v:%d", path, identityFor(info), statCTime(stat))
}

func (p *preparedRename) conflictToken(source, target os.FileInfo) string {
	from := moveConflictStamp(filepath.Join(p.source.resolvedParent, p.source.name), source)
	to := moveConflictStamp(filepath.Join(p.target.resolvedParent, p.target.name), target)
	return fmt.Sprintf("replace:%x", sha256.Sum256([]byte(from+"\n"+to)))
}

func (s *Service) prepareRenameWithReplacement(ctx context.Context, raw, targetPath string, approval string) (*preparedRename, *Error) {
	parent, finderErr := s.openMutationParent(raw)
	if finderErr != nil {
		return nil, finderErr
	}
	target, finderErr := s.openMutationParent(targetPath)
	if finderErr != nil {
		parent.Close()
		return nil, finderErr
	}
	plan := &preparedRename{source: parent, target: target}
	info, finderErr := s.requireMutationTarget(parent, false)
	if finderErr != nil {
		plan.Close()
		return nil, finderErr
	}
	sourceResolved := filepath.Join(parent.resolvedParent, parent.name)
	targetResolved := filepath.Join(target.resolvedParent, target.name)
	if sourceResolved == targetResolved || (info.IsDir() && strings.HasPrefix(targetResolved, sourceResolved+string(filepath.Separator))) {
		plan.Close()
		return nil, invalid(raw, "cannot move an item into itself or its descendants")
	}
	if target.targetIdentity != nil {
		targetInfo, statErr := s.requireMutationTarget(target, false)
		if statErr != nil {
			plan.Close()
			return nil, statErr
		}
		token := plan.conflictToken(info, targetInfo)
		if approval != token {
			conflict := targetExists(targetPath)
			conflict.Details = map[string]any{
				"path":        targetPath,
				"source":      raw,
				"source_kind": entryKind(info.Mode()),
				"target_kind": entryKind(targetInfo.Mode()),
				"replacement": token,
			}
			plan.Close()
			return nil, conflict
		}
		replacement, replaceErr := s.openMutationParent(targetPath)
		if replaceErr != nil {
			plan.Close()
			return nil, replaceErr
		}
		if replacement.targetIdentity == nil || !sameDescriptorIdentity(*replacement.targetIdentity, *target.targetIdentity) {
			replacement.Close()
			plan.Close()
			return nil, changed(targetPath)
		}
		plan.replacement = replacement
		plan.replacementToken = token
	} else if _, err := lstatAt(target.directory, target.name); err == nil {
		plan.Close()
		return nil, targetExists(targetPath)
	} else if !os.IsNotExist(err) {
		plan.Close()
		return nil, filesystemError(targetPath, err)
	}
	if finderErr := checkGitRenameDestination(ctx, target); finderErr != nil {
		plan.Close()
		return nil, finderErr
	}
	return plan, nil
}

func (s *Service) Rename(ctx context.Context, raw, newName string) (map[string]any, *Error) {
	newName = strings.TrimSpace(newName)
	if newName == "" || newName == "." || newName == ".." || strings.ContainsAny(newName, "/\\\x00\r\n") {
		return nil, invalid(raw, "name contains illegal characters")
	}
	plan, finderErr := s.prepareRename(ctx, raw, filepath.Join(filepath.Dir(raw), newName))
	if finderErr != nil {
		return nil, finderErr
	}
	defer plan.Close()
	return s.commitRename(ctx, plan)
}

func (s *Service) commitRename(ctx context.Context, plan *preparedRename) (map[string]any, *Error) {
	if plan.replacement != nil {
		return s.commitReplacementRename(ctx, plan)
	}
	if err := s.openFileMutationMu.LockContext(ctx, s.stop); err != nil {
		return nil, cancelled(plan.source.requested)
	}
	defer s.openFileMutationMu.Unlock()
	parent, target := plan.source, plan.target
	requested := parent.requested
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	if _, finderErr := s.requireMutationTarget(parent, false); finderErr != nil {
		return nil, finderErr
	}
	gitPlan, err := prepareGitRename(ctx, filepath.Join(parent.resolvedParent, parent.name))
	if err != nil {
		if errors.Is(err, errGitIndexChanged) {
			return nil, gitIndexChanged(requested, err)
		}
		return nil, filesystemError(requested, err)
	}
	defer gitPlan.close()
	// Crossing a repository boundary is a working-tree move, never an index rewrite.
	if gitPlan != nil {
		root, rootErr := gitRenameRoot(ctx, target.resolvedParent)
		if rootErr != nil {
			return nil, filesystemError(target.requested, rootErr)
		}
		if root != gitPlan.root {
			gitPlan.close()
			gitPlan = nil
		}
	}
	if finderErr := checkGitRenameDestination(ctx, target); finderErr != nil {
		return nil, finderErr
	}
	quarantine, finderErr := s.quarantineMutationTarget(parent)
	if finderErr != nil {
		return nil, finderErr
	}
	restore := func(cause *Error) (map[string]any, *Error) {
		return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, cause))
	}
	if err := ctx.Err(); err != nil {
		return restore(cancelled(requested))
	}
	if err := renameBetweenNoReplace(parent.directory, quarantine, target.directory, target.name); err != nil {
		if errors.Is(err, syscall.EEXIST) {
			return restore(targetExists(target.requested))
		}
		if errors.Is(err, syscall.EXDEV) {
			return restore(invalid(target.requested, "moves across filesystems are not supported; source was preserved"))
		}
		return restore(filesystemError(target.requested, err))
	}
	if gitPlan != nil {
		newRelative, relativeErr := filepath.Rel(gitPlan.root, filepath.Join(target.resolvedParent, target.name))
		if relativeErr != nil {
			return nil, filesystemError(target.requested, relativeErr)
		}
		publish := gitPlan.publish
		if s.publishGitRename != nil {
			publish = func(ctx context.Context, path string) error { return s.publishGitRename(ctx, gitPlan, path) }
		}
		if publishErr := publish(ctx, newRelative); publishErr != nil {
			// Cancellation must not prevent restoring an already-mutated filesystem/index.
			rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer cancel()
			rollbackErr := gitPlan.rollback(rollbackCtx, newRelative)
			restoreErr := renameBetweenNoReplace(target.directory, target.name, parent.directory, parent.name)
			if rollbackErr != nil || restoreErr != nil {
				s.noteChange([]string{requested, target.requested}, "rename")
				cause := fmt.Errorf("Git rename failed: %w", publishErr)
				if rollbackErr != nil {
					cause = errors.Join(cause, fmt.Errorf("index rollback: %w", rollbackErr))
				}
				if restoreErr != nil {
					cause = mutationRecoveryFailure(target.requested, errors.Join(cause, fmt.Errorf("filesystem rollback: %w", restoreErr)))
					return nil, filesystemError(requested, cause)
				}
				return nil, detailedFilesystemError(requested, cause)
			}
			if errors.Is(publishErr, errGitIndexChanged) {
				return nil, gitIndexChanged(requested, publishErr)
			}
			return nil, filesystemError(requested, publishErr)
		}
	}
	s.reconcileOpenFilesWithinMutation(plan)
	s.noteChange([]string{requested, target.requested}, "rename")
	return map[string]any{"path": target.requested, "old_path": requested, "name": target.name}, nil
}

func (s *Service) commitReplacementRename(ctx context.Context, plan *preparedRename) (map[string]any, *Error) {
	if err := s.openFileMutationMu.LockContext(ctx, s.stop); err != nil {
		return nil, cancelled(plan.source.requested)
	}
	defer s.openFileMutationMu.Unlock()
	parent, target, replaced := plan.source, plan.target, plan.replacement
	requested := parent.requested
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	if _, finderErr := s.requireMutationTarget(parent, false); finderErr != nil {
		return nil, finderErr
	}
	if _, finderErr := s.requireMutationTarget(replaced, false); finderErr != nil {
		return nil, finderErr
	}
	resolvedReplacement := filepath.Join(replaced.resolvedParent, replaced.name)
	if s.openFilePathRegistered(replaced.requested, resolvedReplacement, *replaced.targetIdentity, replaced.targetIdentity.mode.IsDir()) {
		return nil, &Error{Status: http.StatusConflict, Code: "open_file_conflict", MessageKey: "fs.error.targetExists", Path: replaced.requested, Message: "destination is open in a file editor"}
	}
	gitPlan, err := prepareGitRename(ctx, filepath.Join(parent.resolvedParent, parent.name))
	if err != nil {
		if errors.Is(err, errGitIndexChanged) {
			return nil, gitIndexChanged(requested, err)
		}
		return nil, filesystemError(requested, err)
	}
	defer gitPlan.close()
	if gitPlan != nil {
		root, rootErr := gitRenameRoot(ctx, target.resolvedParent)
		if rootErr != nil {
			return nil, filesystemError(target.requested, rootErr)
		}
		if root != gitPlan.root {
			gitPlan.close()
			gitPlan = nil
		}
	}
	if finderErr := checkGitRenameDestination(ctx, target); finderErr != nil {
		return nil, finderErr
	}
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	sourceInfo, finderErr := s.requireMutationTarget(parent, false)
	if finderErr != nil {
		return nil, finderErr
	}
	targetInfo, finderErr := s.requireMutationTarget(replaced, false)
	if finderErr != nil {
		return nil, finderErr
	}
	if plan.conflictToken(sourceInfo, targetInfo) != plan.replacementToken {
		return nil, changed(target.requested)
	}
	replacedQuarantine, finderErr := s.quarantineMutationTarget(replaced)
	if finderErr != nil {
		return nil, finderErr
	}
	sourceQuarantine, finderErr := s.quarantineMutationTarget(parent)
	if finderErr != nil {
		return nil, filesystemError(requested, restoreMutationFailure(replaced, replacedQuarantine, finderErr))
	}
	restoreBoth := func(cause *Error) (map[string]any, *Error) {
		restoreSource := restoreMutationFailure(parent, sourceQuarantine, cause)
		restoreTarget := restoreMutationFailure(replaced, replacedQuarantine, restoreSource)
		return nil, filesystemError(requested, restoreTarget)
	}
	if err := ctx.Err(); err != nil {
		return restoreBoth(cancelled(requested))
	}
	if err := renameBetweenNoReplace(parent.directory, sourceQuarantine, target.directory, target.name); err != nil {
		if errors.Is(err, syscall.EEXIST) {
			return restoreBoth(targetExists(target.requested))
		}
		if errors.Is(err, syscall.EXDEV) {
			return restoreBoth(invalid(target.requested, "moves across filesystems are not supported; source was preserved"))
		}
		return restoreBoth(filesystemError(target.requested, err))
	}
	if gitPlan != nil {
		newRelative, relativeErr := filepath.Rel(gitPlan.root, filepath.Join(target.resolvedParent, target.name))
		if relativeErr != nil {
			return restoreBoth(filesystemError(target.requested, relativeErr))
		}
		publish := gitPlan.publish
		if s.publishGitRename != nil {
			publish = func(ctx context.Context, path string) error { return s.publishGitRename(ctx, gitPlan, path) }
		}
		if publishErr := publish(ctx, newRelative); publishErr != nil {
			rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer cancel()
			rollbackErr := gitPlan.rollback(rollbackCtx, newRelative)
			moveBackErr := renameBetweenNoReplace(target.directory, target.name, parent.directory, parent.name)
			if rollbackErr != nil || moveBackErr != nil {
				cause := fmt.Errorf("Git rename failed: %w", publishErr)
				if rollbackErr != nil {
					cause = errors.Join(cause, fmt.Errorf("index rollback: %w", rollbackErr))
				}
				if moveBackErr != nil {
					cause = mutationRecoveryFailure(target.requested, errors.Join(cause, fmt.Errorf("filesystem rollback: %w", moveBackErr)))
					return nil, filesystemError(requested, cause)
				}
				if restoreErr := restoreMutationFailure(replaced, replacedQuarantine, cause); restoreErr != nil {
					return nil, filesystemError(requested, restoreErr)
				}
				return nil, filesystemError(requested, cause)
			}
			restoreErr := restoreMutationFailure(replaced, replacedQuarantine, publishErr)
			if restoreErr != nil {
				return nil, filesystemError(requested, restoreErr)
			}
			if errors.Is(publishErr, errGitIndexChanged) {
				return nil, gitIndexChanged(requested, publishErr)
			}
			return nil, filesystemError(requested, publishErr)
		}
	}
	s.reconcileOpenFilesWithinMutation(plan)
	s.noteChange([]string{requested, target.requested}, "rename")
	backup := &mutationParent{directory: replaced.directory, requested: replaced.requested, resolvedParent: replaced.resolvedParent, name: replacedQuarantine, targetIdentity: replaced.targetIdentity}
	cleanup, cleanupErr := (&Deletion{service: s, parent: backup}).Delete(context.WithoutCancel(ctx), true)
	backup.Close()
	if cleanupErr != nil || cleanup["deleted"] != true {
		failure := cleanupErr
		if failure == nil {
			failure = filesystemError(replaced.requested, errors.New("replacement completed but old item cleanup is pending"))
		}
		return map[string]any{"path": target.requested, "old_path": requested, "name": target.name, "replacement_cleanup": replacedQuarantine}, failure
	}
	return map[string]any{"path": target.requested, "old_path": requested, "name": target.name}, nil
}

func (s *Service) openFilePathRegistered(path, resolvedPath string, identity descriptorIdentity, recursive bool) bool {
	path = filepath.Clean(path)
	resolvedPath = filepath.Clean(resolvedPath)
	identityID := fmt.Sprintf("%d:%d", identity.dev, identity.ino)
	matches := func(registered string) bool {
		registered = filepath.Clean(registered)
		return registered == path || (recursive && strings.HasPrefix(registered, path+string(filepath.Separator)))
	}
	matchesResolved := func(registered string) bool {
		registered = filepath.Clean(registered)
		return registered == resolvedPath || (recursive && strings.HasPrefix(registered, resolvedPath+string(filepath.Separator)))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, entry := range s.openFiles {
		registeredResolved := filepath.Join(entry.scope.resolved, filepath.Base(entry.path))
		if relative, err := filepath.Rel(entry.scope.path, entry.path); err == nil && relative != "." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) && relative != ".." {
			registeredResolved = filepath.Join(entry.scope.resolved, relative)
		}
		if entry.fileID == identityID || matches(entry.path) || matches(entry.origin) || matchesResolved(registeredResolved) {
			return true
		}
	}
	for _, watch := range s.watches {
		for _, registered := range watch.OpenFiles {
			if matches(registered) {
				return true
			}
		}
	}
	return false
}

// Move preflights the complete bounded selection before the first namespace mutation.
// Runtime failures stop the batch and retain the successful mappings in its receipt.
func (s *Service) Move(ctx context.Context, paths []string, destination string) (map[string]any, *Error) {
	return s.MoveWithConflictResolutions(ctx, paths, destination, nil)
}

func (s *Service) findAvailableCopyName(ctx context.Context, targetPath string, reserved map[string]bool) (string, *Error) {
	if err := ctx.Err(); err != nil {
		return "", cancelled(targetPath)
	}
	target, finderErr := s.openMutationParent(targetPath)
	if finderErr != nil {
		return "", finderErr
	}
	defer target.Close()
	if target.targetIdentity == nil && !reserved[filepath.Join(target.resolvedParent, target.name)] {
		return target.name, nil
	}
	name := target.name
	extension := filepath.Ext(name)
	stem := strings.TrimSuffix(name, extension)
	if stem == "" {
		stem, extension = name, ""
	}
	for sequence := 1; sequence <= 10000; sequence++ {
		suffix := " copy"
		if sequence > 1 {
			suffix = fmt.Sprintf(" copy %d", sequence)
		}
		candidate := stem + suffix + extension
		if reserved[filepath.Join(target.resolvedParent, candidate)] {
			continue
		}
		if _, err := lstatAt(target.directory, candidate); os.IsNotExist(err) {
			return candidate, nil
		} else if err != nil {
			return "", filesystemError(filepath.Join(filepath.Dir(targetPath), candidate), err)
		}
	}
	return "", filesystemError(targetPath, errors.New("unable to find an available copy name"))
}

// MoveWithConflictResolutions applies a user's explicit choice to each source path.
// A missing choice stops at the first destination collision.
func (s *Service) MoveWithConflictResolutions(ctx context.Context, paths []string, destination string, resolutions map[string]string) (map[string]any, *Error) {
	if len(paths) == 0 || len(paths) > MaxBatchRequests {
		return nil, invalid(destination, "invalid move selection size")
	}
	plans := make([]*preparedRename, 0, len(paths))
	defer func() {
		for _, plan := range plans {
			plan.Close()
		}
	}()
	seen := make(map[string]bool)
	reservedTargets := make(map[string]bool)
	reservedRequestedTargets := make(map[string]bool)
	var conflict *Error
	replacements := make(map[string]string)
	for _, path := range paths {
		if !filepath.IsAbs(path) || !filepath.IsAbs(destination) {
			return nil, invalid(path, "move paths must be absolute")
		}
		path = filepath.Clean(path)
		if seen[path] {
			continue
		}
		seen[path] = true
		covered := false
		for _, other := range paths {
			if filepath.Clean(other) != path && strings.HasPrefix(path, filepath.Clean(other)+string(filepath.Separator)) {
				covered = true
				break
			}
		}
		if covered {
			continue
		}
		targetName := filepath.Base(path)
		resolution := resolutions[path]
		replace := strings.HasPrefix(resolution, "replace:")
		if resolution == "keep_both" {
			var nameErr *Error
			targetName, nameErr = s.findAvailableCopyName(ctx, filepath.Join(destination, targetName), reservedTargets)
			if nameErr != nil {
				return nil, nameErr
			}
		} else if resolution != "" && !replace {
			return nil, invalid(path, "unsupported move conflict resolution")
		} else if replace && reservedRequestedTargets[filepath.Join(destination, targetName)] {
			var nameErr *Error
			targetName, nameErr = s.findAvailableCopyName(ctx, filepath.Join(destination, targetName), reservedTargets)
			if nameErr != nil {
				return nil, nameErr
			}
		}
		plan, finderErr := s.prepareRenameWithReplacement(ctx, path, filepath.Join(destination, targetName), resolution)
		if finderErr != nil {
			if token, ok := finderErr.Details["replacement"].(string); ok {
				if conflict == nil {
					conflict = finderErr
				}
				replacements[path] = token
				continue
			}
			return nil, finderErr
		}
		reservedTargets[filepath.Join(plan.target.resolvedParent, plan.target.name)] = true
		reservedRequestedTargets[filepath.Join(destination, targetName)] = true
		plans = append(plans, plan)
	}
	if conflict != nil {
		conflict.Details["replacements"] = replacements
		return nil, conflict
	}
	// Different source directories can contain the same basename.
	targets := make(map[string]bool)
	for _, plan := range plans {
		key := filepath.Join(plan.target.resolvedParent, plan.target.name)
		if targets[key] {
			return nil, targetExists(plan.target.requested)
		}
		targets[key] = true
	}
	moved := make([]map[string]any, 0, len(plans))
	for index, plan := range plans {
		result, finderErr := s.commitRename(ctx, plan)
		if finderErr != nil {
			if result != nil && result["old_path"] != nil && result["path"] != nil {
				moved = append(moved, result)
			}
			unattempted := make([]string, 0, len(plans)-index-1)
			for _, pending := range plans[index+1:] {
				unattempted = append(unattempted, pending.source.requested)
			}
			return map[string]any{"moved": moved, "failed": finderErr.Payload(), "unattempted": unattempted, "complete": false}, nil
		}
		moved = append(moved, result)
	}
	return map[string]any{"moved": moved, "complete": true, "unattempted": []string{}}, nil
}

func (s *Service) Delete(ctx context.Context, raw string, recursive ...bool) (map[string]any, *Error) {
	deletion, finderErr := s.PrepareDeletion(ctx, raw)
	if finderErr != nil {
		return nil, finderErr
	}
	defer deletion.Close()
	return deletion.Delete(ctx, len(recursive) > 0 && recursive[0])
}

// Deletion retains the authorized parent and target generation across the
// bounded-rmdir to bulk-recursion handoff. Callers serialize use and close it
// only after the final worker has returned.
type Deletion struct {
	service *Service
	parent  *mutationParent
	target  *os.File
}

func (s *Service) PrepareDeletion(ctx context.Context, raw string) (*Deletion, *Error) {
	if ctx.Err() != nil {
		return nil, cancelled(raw)
	}
	parent, finderErr := s.openMutationParent(raw)
	if finderErr != nil {
		return nil, finderErr
	}
	deletion := &Deletion{service: s, parent: parent}
	if parent.targetIdentity != nil && parent.targetIdentity.mode.IsDir() {
		// Metadata-only access keeps unreadable directories deletable while
		// retaining the inode against reuse throughout a queued continuation.
		file, err := openAt(parent.directory, parent.name, platformMetadataOpenFlags()|syscall.O_DIRECTORY, 0)
		if err != nil {
			deletion.Close()
			return nil, filesystemError(raw, err)
		}
		deletion.target = file
		info, err := file.Stat()
		if err != nil {
			deletion.Close()
			return nil, filesystemError(raw, err)
		}
		if !sameDescriptorIdentity(identityFor(info), *parent.targetIdentity) {
			deletion.Close()
			return nil, changed(raw)
		}
	}
	return deletion, nil
}

func (deletion *Deletion) Close() {
	if deletion.target != nil {
		_ = deletion.target.Close()
	}
	deletion.parent.Close()
}

func (deletion *Deletion) Delete(ctx context.Context, recursive bool) (map[string]any, *Error) {
	s, parent := deletion.service, deletion.parent
	requested := parent.requested
	mutated := false
	defer func() {
		// A restored directory can still have lost children before cancellation
		// or a bounded-walk failure. Publish only after restoration has settled.
		if mutated {
			s.noteChange([]string{requested}, "delete")
		}
	}()
	info, finderErr := s.requireMutationTarget(parent, false)
	if finderErr != nil {
		return nil, finderErr
	}
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	quarantine, quarantineErr := s.quarantineMutationTarget(parent)
	if quarantineErr != nil {
		return nil, quarantineErr
	}
	if err := ctx.Err(); err != nil {
		return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, cancelled(requested)))
	}
	if info.IsDir() && !recursive {
		if err := unlinkAt(parent.directory, quarantine, true); err != nil {
			if errors.Is(err, syscall.ENOTEMPTY) || errors.Is(err, syscall.EEXIST) {
				if restoreErr := restoreMutationFailure(parent, quarantine, nil); restoreErr != nil {
					return nil, filesystemError(requested, restoreErr)
				}
				return map[string]any{"path": requested, "deleted": false, "kind": "dir", "pending": "subtree"}, nil
			}
			return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, filesystemError(requested, err)))
		}
		mutated = true
		return map[string]any{"path": requested, "deleted": true, "kind": "dir"}, nil
	}
	if info.IsDir() {
		directory, err := openAt(parent.directory, quarantine, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
		if err != nil {
			return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, filesystemError(requested, err)))
		}
		deleted := make([]string, 0)
		deleteErr := s.deleteDirectoryContents(ctx, directory, requested, &deleted)
		mutated = len(deleted) > 0
		_ = directory.Close()
		if deleteErr != nil {
			deleteErr = restoreMutationFailure(parent, quarantine, deleteErr)
			var recovery *mutationRestoreError
			if errors.As(deleteErr, &recovery) {
				failure := filesystemError(requested, deleteErr)
				failure.Partial, failure.DeleteReason, failure.DeletedPaths = len(deleted) > 0, "restoration_failed", deleted
				return nil, failure
			}
			if stopped, ok := deleteErr.(recursiveDeleteError); ok {
				return nil, partialDelete(requested, stopped.reason, stopped.failedPath, deleted)
			}
			if errors.Is(deleteErr, context.Canceled) || errors.Is(deleteErr, context.DeadlineExceeded) {
				return nil, partialDelete(requested, deleteReason(deleteErr), requested, deleted)
			}
			if _, limited := deleteErr.(fsWalkLimitError); limited {
				return nil, partialDelete(requested, "limit_exceeded", requested, deleted)
			}
			if len(deleted) > 0 {
				return nil, partialDelete(requested, "entry_failed", requested, deleted)
			}
			return nil, filesystemError(requested, deleteErr)
		}
		if err := unlinkAt(parent.directory, quarantine, true); err != nil {
			cause := filesystemError(requested, err)
			if len(deleted) > 0 {
				cause = partialDelete(requested, "entry_failed", requested, deleted)
			}
			return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, cause))
		}
		mutated = true
		return map[string]any{"path": requested, "deleted": true, "kind": "dir"}, nil
	}
	if err := unlinkAt(parent.directory, quarantine, false); err != nil {
		return nil, filesystemError(requested, restoreMutationFailure(parent, quarantine, filesystemError(requested, err)))
	}
	mutated = true
	return map[string]any{"path": requested, "deleted": true, "kind": "file"}, nil
}

func (s *Service) deleteDirectoryContents(ctx context.Context, directory *os.File, requestedRoot string, deleted *[]string) error {
	entries, err := directory.ReadDir(MaxDirectoryEntries + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return recursiveDeleteError{reason: "entry_failed", failedPath: requestedRoot, err: err}
	}
	if len(entries) > MaxDirectoryEntries {
		return recursiveDeleteError{reason: "limit_exceeded", failedPath: requestedRoot, err: fsWalkLimitError{}}
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	for _, entry := range entries {
		select {
		case <-ctx.Done():
			return recursiveDeleteError{reason: deleteReason(ctx.Err()), failedPath: childPathForDelete(requestedRoot, entry.Name()), err: ctx.Err()}
		default:
		}
		if len(*deleted) >= MaxMutationEntries {
			return recursiveDeleteError{reason: "limit_exceeded", failedPath: requestedRoot, err: fsWalkLimitError{}}
		}
		name := entry.Name()
		childPath := filepath.Join(requestedRoot, name)
		linkInfo, statErr := lstatAt(directory, name)
		if statErr != nil {
			if os.IsNotExist(statErr) {
				continue
			}
			return recursiveDeleteError{reason: "entry_failed", failedPath: childPath, err: statErr}
		}
		quarantine, quarantineErr := quarantineDeleteEntry(directory, name, identityFor(linkInfo), childPath)
		if quarantineErr != nil {
			return recursiveDeleteError{reason: "changed_on_disk", failedPath: childPath, err: quarantineErr}
		}
		quarantinedInfo, infoErr := lstatAt(directory, quarantine)
		if infoErr != nil {
			return recursiveDeleteError{reason: "entry_failed", failedPath: childPath, err: restoreMutationFailure(&mutationParent{directory: directory, name: name, requested: childPath}, quarantine, infoErr)}
		}
		if quarantinedInfo.Mode()&os.ModeSymlink != 0 || !quarantinedInfo.IsDir() {
			if err := unlinkAt(directory, quarantine, false); err != nil {
				return recursiveDeleteError{reason: "entry_failed", failedPath: childPath, err: restoreMutationFailure(&mutationParent{directory: directory, name: name, requested: childPath}, quarantine, err)}
			}
			*deleted = append(*deleted, childPath)
			continue
		}
		child, openErr := openAt(directory, quarantine, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
		if openErr != nil {
			return recursiveDeleteError{reason: "entry_failed", failedPath: childPath, err: restoreMutationFailure(&mutationParent{directory: directory, name: name, requested: childPath}, quarantine, openErr)}
		}
		childErr := s.deleteDirectoryContents(ctx, child, childPath, deleted)
		_ = child.Close()
		if childErr != nil {
			return restoreMutationFailure(&mutationParent{directory: directory, name: name, requested: childPath}, quarantine, childErr)
		}
		if err := unlinkAt(directory, quarantine, true); err != nil {
			return recursiveDeleteError{reason: "entry_failed", failedPath: childPath, err: restoreMutationFailure(&mutationParent{directory: directory, name: name, requested: childPath}, quarantine, err)}
		}
		*deleted = append(*deleted, childPath)
	}
	return nil
}

func childPathForDelete(root, name string) string { return filepath.Join(root, name) }

func quarantineDeleteEntry(directory *os.File, name string, expected descriptorIdentity, requested string) (string, error) {
	// Threat-model boundary: the service does not grant unrelated principals write access to this
	// directory, so the checked quarantine name is protected from ordinary path replacement races.
	// Linux has no unlink-by-file-descriptor primitive; a same-UID actor that can concurrently
	// mutate this directory could still replace the quarantine name after this check. Closing that
	// residual requires a private quarantine namespace with stronger access isolation or a
	// platform-specific inode-removal primitive, neither of which is available in this phase.
	for sequence := 0; sequence < 1000; sequence++ {
		quarantine := fmt.Sprintf(".yolomux-delete-%d-%d-%d", os.Getpid(), time.Now().UnixNano(), sequence)
		if err := renameNoReplace(directory, name, quarantine); err != nil {
			if errors.Is(err, syscall.EEXIST) {
				continue
			}
			return "", err
		}
		info, err := lstatAt(directory, quarantine)
		if err == nil && sameDescriptorIdentity(identityFor(info), expected) {
			return quarantine, nil
		}
		if err == nil {
			err = errChangedOnDisk
		}
		return "", restoreMutationFailure(&mutationParent{directory: directory, name: name, requested: requested}, quarantine, err)
	}
	return "", errors.New("unable to reserve recursive delete entry")
}

type recursiveDeleteError struct {
	reason     string
	failedPath string
	err        error
}

func (e recursiveDeleteError) Error() string { return e.err.Error() }

func (e recursiveDeleteError) Unwrap() error { return e.err }

func deleteReason(err error) string {
	if errors.Is(err, context.DeadlineExceeded) {
		return "deadline_exceeded"
	}
	if errors.Is(err, context.Canceled) {
		return "cancelled"
	}
	return "entry_failed"
}

func partialDelete(path, reason, failedPath string, deleted []string) *Error {
	return &Error{
		Status: http.StatusConflict, Code: "filesystem_error", MessageKey: "fs.error.operationFailed", Path: path,
		Retryable: true, Message: fmt.Sprintf("recursive delete stopped at %s", failedPath), Partial: len(deleted) > 0,
		DeleteReason: reason, FailedPath: failedPath, DeletedPaths: append([]string(nil), deleted...),
	}
}

func (s *Service) ResolveCandidates(ctx context.Context, values []string) (map[string]any, *Error) {
	if len(values) == 0 || len(values) > MaxCandidatePaths {
		return nil, invalid("", fmt.Sprintf("paths must contain 1 to %d items", MaxCandidatePaths))
	}
	misses := make([]any, 0)
	seen := make(map[string]struct{}, len(values))
	for _, value := range values {
		if value == "" {
			return nil, invalid(value, "path is required")
		}
		if _, exists := seen[value]; exists {
			return nil, invalid(value, "paths must be unique strings")
		}
		seen[value] = struct{}{}
	}
	for _, value := range values {
		info, finderErr := s.Info(ctx, value, false)
		if finderErr != nil {
			if finderErr.Status == http.StatusNotFound {
				misses = append(misses, map[string]any{"path": value, "status": http.StatusNotFound})
				continue
			}
			return nil, finderErr
		}
		if info["kind"] == "file" {
			return map[string]any{"path": info["path"], "info": info, "misses": misses}, nil
		}
		misses = append(misses, map[string]any{"path": value, "status": http.StatusNotFound})
	}
	return map[string]any{"path": "", "info": nil, "misses": misses}, nil
}

type SearchChunkPublisher func(files []map[string]any, coverage map[string]any) error

type SearchOptions struct {
	Cursor                 string
	IndexedOnly            bool
	Indexed                bool
	MaxFiles               int
	MaxBytes               int64
	RefreshSec             int
	Background             bool
	ChangedPaths           []string
	ForceRefresh           bool
	DemandScoped           bool
	ExcludeDirs            []string
	ExcludePaths           []string
	SettingsRevision       uint64
	LegacySettingsRevision uint64
}

func (s *Service) Search(ctx context.Context, root, query string, limit int, recursive, directOnly, minimal bool) (map[string]any, *Error) {
	return s.SearchWithOptions(ctx, root, query, limit, recursive, directOnly, minimal, SearchOptions{})
}

func (s *Service) SearchWithOptions(ctx context.Context, root, query string, limit int, recursive, directOnly, minimal bool, options SearchOptions) (map[string]any, *Error) {
	return s.search(ctx, root, query, limit, recursive, directOnly, minimal, options, nil)
}

func (s *Service) SearchStream(ctx context.Context, root, query string, limit int, recursive, directOnly, minimal bool, publish SearchChunkPublisher) (map[string]any, *Error) {
	return s.search(ctx, root, query, limit, recursive, directOnly, minimal, SearchOptions{}, publish)
}

func (s *Service) SearchStreamWithOptions(ctx context.Context, root, query string, limit int, recursive, directOnly, minimal bool, options SearchOptions, publish SearchChunkPublisher) (map[string]any, *Error) {
	return s.search(ctx, root, query, limit, recursive, directOnly, minimal, options, publish)
}

func (s *Service) SetSearchIndexWorker(worker *SearchIndexWorkerClient) {
	s.searchIndex = worker
}

func (s *Service) QueueIndexRepair(root string, options SearchOptions, onScheduled func()) {
	if s.searchIndex == nil || !options.Indexed {
		return
	}
	directory, requested, _, finderErr := s.open(root, true)
	if finderErr != nil {
		return
	}
	defer directory.Close()
	info, err := directory.Stat()
	if err != nil {
		return
	}
	s.searchIndex.QueueRepair(indexRequest{
		Action: "repair", Root: requested, Identity: fileID(info), MaxFiles: options.MaxFiles, MaxBytes: options.MaxBytes,
		RefreshSec: options.RefreshSec, Background: options.Background, ChangedPaths: options.ChangedPaths, ForceRefresh: options.ForceRefresh, DemandScoped: options.DemandScoped, ExcludeDirs: options.ExcludeDirs, ExcludePaths: options.ExcludePaths, SettingsRevision: options.SettingsRevision,
	}, onScheduled)
}

func (s *Service) search(ctx context.Context, root, query string, limit int, recursive, directOnly, minimal bool, options SearchOptions, publish SearchChunkPublisher) (map[string]any, *Error) {
	if limit < 1 {
		limit = 1
	} else if limit > MaxSearchResults {
		limit = MaxSearchResults
	}
	directory, requested, resolved, finderErr := s.open(root, true)
	if finderErr != nil {
		return nil, finderErr
	}
	defer directory.Close()
	query = strings.TrimSpace(strings.ToLower(query))
	names := make(map[string]struct{}, len(options.ExcludeDirs))
	for _, name := range options.ExcludeDirs {
		names[name] = struct{}{}
	}
	policy, policyErr := compileSearchPolicyResolved(requested, resolved, names, options.ExcludePaths)
	if policyErr != nil {
		return nil, filesystemError(requested, policyErr)
	}
	if recursive && !directOnly && s.searchIndex != nil && options.Indexed {
		rootInfo, statErr := directory.Stat()
		if statErr != nil {
			return nil, filesystemError(requested, statErr)
		}
		indexed, indexErr := s.searchIndex.Request(ctx, indexRequest{
			Action: "search", Root: requested, Identity: fileID(rootInfo), Query: query, Limit: limit, Cursor: options.Cursor,
			MaxFiles: options.MaxFiles, MaxBytes: options.MaxBytes, RefreshSec: options.RefreshSec, Background: options.Background, ChangedPaths: options.ChangedPaths, ForceRefresh: options.ForceRefresh, DemandScoped: options.DemandScoped, ExcludeDirs: options.ExcludeDirs, ExcludePaths: options.ExcludePaths, SettingsRevision: options.SettingsRevision,
		})
		if indexErr == nil && indexed["indexed"] == true {
			files, _ := indexed["files"].([]any)
			verified := make([]map[string]any, 0, len(files))
			bareCache := make(map[string]bool)
			for _, value := range files {
				row, ok := value.(map[string]any)
				if !ok {
					continue
				}
				path, _ := row["path"].(string)
				relative, relErr := filepath.Rel(resolved, path)
				if relErr != nil || !indexRootWithin(resolved, path) {
					continue
				}
				file, openErr := openIndexedSearchFile(directory, relative, policy, bareCache)
				if openErr != nil {
					continue
				}
				info, infoErr := file.Stat()
				_ = file.Close()
				indexedIdentity, _ := row["file_identity"].(string)
				indexedIdentity = strings.TrimPrefix(indexedIdentity, "id:")
				if infoErr != nil || (indexedIdentity != "" && fileID(info) != indexedIdentity) {
					continue
				}
				row["file_id"], row["file_identity"] = fileID(info), "id:"+fileID(info)
				row["size"], row["mtime"], row["mtime_ns"] = info.Size(), info.ModTime().Unix(), info.ModTime().UnixNano()
				row["path"] = filepath.Join(requested, relative)
				if minimal {
					row = map[string]any{"path": filepath.Join(requested, relative), "name": row["name"], "relative_path": row["relative_path"], "kind": row["kind"]}
				}
				verified = append(verified, row)
			}
			indexed["files"], indexed["count"] = verified, len(verified)
			indexed["root"] = requested
			if len(verified) < len(files) {
				indexed["complete"] = false
				indexed["coverage_reason"] = "retained snapshot filtered under current filesystem and exclusion policy"
			}
			if publish != nil {
				for start := 0; start < len(verified); start += 64 {
					end := start + 64
					if end > len(verified) {
						end = len(verified)
					}
					if err := publish(verified[start:end], indexed["progressive_coverage"].(map[string]any)); err != nil {
						return nil, cancelled(requested)
					}
				}
				indexed["files"] = []map[string]any{}
			}
			return indexed, nil
		}
		if indexErr != nil && (options.Indexed || options.IndexedOnly) {
			return nil, &Error{Status: http.StatusServiceUnavailable, Code: "index_worker_unavailable", MessageKey: "common.requestFailed", Path: requested, Retryable: true, Message: indexErr.Error()}
		}
		if options.Indexed || options.IndexedOnly {
			if indexed == nil {
				indexed = map[string]any{}
			}
			indexed["root"], indexed["query"], indexed["files"], indexed["count"] = requested, query, []map[string]any{}, 0
			indexed["limit"], indexed["complete"], indexed["truncated"], indexed["recursive"] = limit, false, false, true
			indexed["indexed"] = false
			if indexed["index_state"] != "error" {
				indexed["index_state"] = "warming"
			}
			indexed["index_coverage"] = "pending"
			indexed["cursor"], indexed["generation"] = "0", 0
			indexed["progressive_coverage"] = map[string]any{"full_coverage": false}
			return indexed, nil
		}
	}
	if options.IndexedOnly {
		return map[string]any{
			"root": requested, "query": query, "limit": limit,
			"files": []map[string]any{}, "count": 0, "complete": false, "truncated": false,
			"recursive": recursive, "indexed": false, "index_state": "not_indexed", "index_coverage": "pending",
			"progressive_coverage": map[string]any{"full_coverage": false, "visited_files": 0, "visited_directories": 0},
		}, nil
	}
	if options.Cursor != "" {
		return map[string]any{
			"root": requested, "query": query, "limit": limit,
			"rebase_required": true, "reason": "index_unavailable", "indexed": false,
		}, nil
	}
	tokens := strings.Fields(query)
	files := make([]map[string]any, 0, limit)
	matchedFiles := 0
	visitedFiles := 0
	visitedDirs := 0
	match := func(name, relative string) (searchSortKey, bool) {
		return searchEntrySortKey(name, relative, tokens)
	}
	appendEntry := func(walked walkedEntry, countVisited ...bool) error {
		count := true
		if len(countVisited) > 0 {
			count = countVisited[0]
		}
		if walked.IsDir {
			if count {
				visitedDirs++
			}
			if count && visitedDirs > MaxSearchDirectories {
				return errWalkStop
			}
			return nil
		}
		if count {
			visitedFiles++
		}
		if (count && visitedFiles > MaxSearchFiles) || matchedFiles >= limit {
			return errWalkStop
		}
		sortKey, matched := match(walked.Name, walked.Relative)
		if !matched {
			return nil
		}
		info := walked.Info
		row := map[string]any{"path": walked.Path, "name": walked.Name, "relative_path": walked.Relative, "kind": "file", "size": info.Size(), "mtime": info.ModTime().Unix(), "mtime_ns": info.ModTime().UnixNano(), "realpath": walked.Resolved, "file_id": fileID(info), "file_identity": "id:" + fileID(info), "uploaded": generatedUploadName(walked.Name), "_sort_key": sortKey}
		if minimal {
			row = map[string]any{"path": walked.Path, "name": walked.Name, "relative_path": walked.Relative, "kind": "file"}
		}
		matchedFiles++
		if publish != nil {
			streamRow := make(map[string]any, len(row)-1)
			for key, value := range row {
				if key != "_sort_key" {
					streamRow[key] = value
				}
			}
			if err := publish([]map[string]any{streamRow}, map[string]any{"visited_files": visitedFiles, "visited_directories": visitedDirs}); err != nil {
				return err
			}
		} else {
			files = append(files, row)
		}
		return nil
	}
	var walkErr error
	truncated := false
	if directOnly || !recursive {
		if policy.excludedSearchRoot() || bareSearchRepository(directory) {
			return map[string]any{"root": requested, "query": query, "files": []map[string]any{}, "count": 0, "complete": true, "truncated": false}, nil
		}
		entries, err := directory.ReadDir(MaxDirectoryEntries + 1)
		if err != nil && !errors.Is(err, io.EOF) {
			return nil, filesystemError(requested, err)
		}
		if len(entries) > MaxDirectoryEntries {
			entries = entries[:MaxDirectoryEntries]
			truncated = true
		}
		for _, entry := range entries {
			entryInfo, infoErr := entry.Info()
			if infoErr != nil || entry.Type()&os.ModeSymlink != 0 || (!entryInfo.Mode().IsRegular() && !entryInfo.IsDir()) {
				continue
			}
			if policy.excludedPath(filepath.Join(requested, entry.Name())) || (entryInfo.IsDir() && hasName(policy.names, entry.Name())) {
				continue
			}
			if entryInfo.IsDir() {
				visitedDirs++
				if visitedDirs > MaxSearchDirectories {
					truncated = true
					break
				}
			} else {
				visitedFiles++
				if visitedFiles > MaxSearchFiles {
					truncated = true
					break
				}
			}
			relative := filepath.ToSlash(entry.Name())
			sortKey, matched := match(entry.Name(), relative)
			if !matched {
				continue
			}
			child, err := openAt(directory, entry.Name(), syscall.O_RDONLY|syscall.O_NOFOLLOW, 0)
			if err != nil {
				continue
			}
			info, infoErr := child.Stat()
			if infoErr == nil {
				excluded := false
				if info.IsDir() {
					excluded = bareSearchRepository(child)
				} else {
					excluded, infoErr = excludedSearchFile(entry.Name(), child)
				}
				if excluded || infoErr != nil {
					child.Close()
					continue
				}
			}
			if infoErr == nil && (info.Mode().IsRegular() || info.IsDir()) && sameDescriptorIdentity(identityFor(entryInfo), identityFor(info)) {
				if info.IsDir() {
					if !directOnly {
						_ = child.Close()
						continue
					}
					if matchedFiles >= limit {
						truncated = true
						_ = child.Close()
						break
					}
					row := map[string]any{"path": filepath.Join(requested, entry.Name()), "name": entry.Name(), "relative_path": relative, "kind": "dir", "_sort_key": sortKey}
					if minimal {
						row = map[string]any{"path": filepath.Join(requested, entry.Name()), "name": entry.Name(), "relative_path": relative, "kind": "dir", "_sort_key": sortKey}
					}
					if publish != nil {
						streamRow := make(map[string]any, len(row)-1)
						for key, value := range row {
							if key != "_sort_key" {
								streamRow[key] = value
							}
						}
						if err := publish([]map[string]any{streamRow}, map[string]any{"visited_files": visitedFiles, "visited_directories": visitedDirs}); err != nil {
							walkErr = err
						}
					} else {
						files = append(files, row)
					}
					matchedFiles++
				} else {
					walkErr = appendEntry(walkedEntry{Name: entry.Name(), Relative: relative, Path: filepath.Join(requested, entry.Name()), Resolved: filepath.Join(resolved, entry.Name()), File: child, Info: info}, false)
				}
			}
			_ = child.Close()
			if walkErr != nil {
				break
			}
		}
	} else {
		walkErr = walkSearchDescriptors(ctx, directory, requested, resolved, policy, func(walked walkedEntry) error {
			if walked.IsDir && isSearchExcludedDirectory(walked.Name) {
				return errWalkSkipDirectory
			}
			return appendEntry(walked)
		})
	}
	if walkErr != nil {
		if walkErr == context.Canceled || walkErr == context.DeadlineExceeded {
			return nil, cancelled(requested)
		}
		if errors.Is(walkErr, errWalkDirectoryLimit) {
			truncated = true
		} else if !errors.Is(walkErr, errWalkStop) {
			return nil, filesystemError(requested, walkErr)
		}
	}
	sort.SliceStable(files, func(i, j int) bool { return compareSearchSortKey(files[i]["_sort_key"], files[j]["_sort_key"]) })
	for _, row := range files {
		delete(row, "_sort_key")
	}
	truncated = truncated || matchedFiles >= limit || visitedFiles > MaxSearchFiles || visitedDirs > MaxSearchDirectories
	return map[string]any{"root": requested, "query": query, "files": files, "count": matchedFiles, "limit": limit, "complete": !truncated, "truncated": truncated, "recursive": recursive, "indexed": false, "index_state": "on_demand", "progressive_coverage": map[string]any{"full_coverage": recursive && !truncated, "visited_files": visitedFiles, "visited_directories": visitedDirs}}, nil
}

func (s *Service) IndexStatus(ctx context.Context, root string) (map[string]any, *Error) {
	directory, requested, _, finderErr := s.open(root, true)
	if finderErr != nil {
		return nil, finderErr
	}
	defer directory.Close()
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	if s.searchIndex != nil {
		info, statErr := directory.Stat()
		if statErr == nil {
			if payload, workerErr := s.searchIndex.Request(ctx, indexRequest{Action: "status", Root: requested, Identity: fileID(info)}); workerErr == nil && payload != nil {
				payload["root"] = requested
				return payload, nil
			}
		}
	}
	return map[string]any{"root": requested, "status": "on_demand", "index_state": "not_indexed", "indexed": false, "ready": false, "stale": false, "refresh_pending": false, "progressive_coverage": map[string]any{"full_coverage": false}}, nil
}

func (s *Service) EnsureIndex(ctx context.Context, root string, options SearchOptions) (map[string]any, *Error) {
	if s.searchIndex == nil || !options.Indexed {
		return nil, nil
	}
	directory, requested, _, finderErr := s.open(root, true)
	if finderErr != nil {
		return nil, finderErr
	}
	defer directory.Close()
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	info, err := directory.Stat()
	if err != nil {
		return nil, filesystemError(requested, err)
	}
	payload, err := s.searchIndex.Request(ctx, indexRequest{
		Action: "ensure", Root: requested, Identity: fileID(info), MaxFiles: options.MaxFiles, MaxBytes: options.MaxBytes,
		RefreshSec: options.RefreshSec, Background: options.Background, ChangedPaths: options.ChangedPaths, ForceRefresh: options.ForceRefresh, DemandScoped: options.DemandScoped, ExcludeDirs: options.ExcludeDirs, ExcludePaths: options.ExcludePaths, SettingsRevision: options.SettingsRevision,
	})
	if err != nil {
		return nil, filesystemError(requested, err)
	}
	if payload != nil {
		payload["root"] = requested
	}
	return payload, nil
}

// Unindex is intentionally idempotent while Go uses bounded on-demand search. It still
// authorizes and pins the requested directory so the route has the same root and permission
// contract as the eventual persistent-index owner.
func (s *Service) Unindex(ctx context.Context, root string) (map[string]any, *Error) {
	directory, requested, _, finderErr := s.open(root, true)
	if finderErr != nil {
		return nil, finderErr
	}
	defer directory.Close()
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	if s.searchIndex != nil {
		if err := s.searchIndex.Unindex(ctx, requested); err != nil {
			return nil, &Error{Status: http.StatusServiceUnavailable, Code: "index_worker_unavailable", MessageKey: "common.requestFailed", Path: requested, Retryable: true, Message: err.Error()}
		}
	}
	return map[string]any{"root": requested, "ok": true, "indexed": false, "index_state": "not_indexed"}, nil
}

func (s *Service) Count(ctx context.Context, raw string) (map[string]any, *Error) {
	directory, requested, resolved, finderErr := s.open(raw, true)
	if finderErr != nil {
		return nil, finderErr
	}
	defer directory.Close()
	count := 0
	walkErr := s.walkDescriptors(ctx, directory, requested, resolved, func(entry walkedEntry) error {
		if !entry.IsDir {
			count++
			if count > MaxMutationEntries {
				return fsWalkLimitError{}
			}
		}
		return nil
	})
	if walkErr != nil {
		if walkErr == context.Canceled || walkErr == context.DeadlineExceeded {
			return nil, cancelled(requested)
		}
		if _, limited := walkErr.(fsWalkLimitError); limited || errors.Is(walkErr, errWalkDirectoryLimit) {
			return nil, tooLarge(requested, int64(count), MaxMutationEntries)
		}
		return nil, filesystemError(requested, walkErr)
	}
	return map[string]any{"path": requested, "kind": "dir", "files": count, "recursive": true}, nil
}

func (s *Service) Zip(ctx context.Context, raw string, transferLimit ...int64) ([]byte, string, *Error) {
	directory, requested, resolved, finderErr := s.open(raw, true)
	if finderErr != nil {
		return nil, "", finderErr
	}
	defer directory.Close()
	maxBytes := int64(MaxRawBytes)
	if len(transferLimit) > 0 && transferLimit[0] > 0 {
		maxBytes = transferLimit[0]
	}
	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	count := 0
	rootName := filepath.Base(requested)
	if rootName == "." || rootName == string(filepath.Separator) || rootName == "" {
		rootName = "root"
	}
	rootHeader := &zip.FileHeader{Name: rootName + "/", Method: zip.Store}
	if _, err := archive.CreateHeader(rootHeader); err != nil {
		return nil, "", filesystemError(requested, err)
	}
	sourceBytes := int64(0)
	walkErr := s.walkDescriptors(ctx, directory, requested, resolved, func(entry walkedEntry) error {
		if entry.IsDir {
			header := &zip.FileHeader{Name: filepath.ToSlash(filepath.Join(rootName, entry.Relative)) + "/", Method: zip.Store}
			_, err := archive.CreateHeader(header)
			return err
		}
		data, err := readDescriptorContext(ctx, entry.File, maxBytes)
		if err != nil {
			return err
		}
		sourceBytes += int64(len(data))
		if sourceBytes > maxBytes {
			return fsWalkLimitError{}
		}
		header := &zip.FileHeader{Name: filepath.ToSlash(filepath.Join(rootName, entry.Relative)), Method: zip.Deflate}
		header.SetMode(entry.Info.Mode())
		writer, err := archive.CreateHeader(header)
		if err != nil {
			return err
		}
		if _, err := writer.Write(data); err != nil {
			return err
		}
		count++
		return nil
	})
	if walkErr != nil {
		_ = archive.Close()
		if walkErr == context.Canceled || walkErr == context.DeadlineExceeded {
			return nil, "", cancelled(requested)
		}
		if _, limited := walkErr.(fsWalkLimitError); limited || errors.Is(walkErr, errWalkDirectoryLimit) {
			return nil, "", tooLarge(requested, int64(buffer.Len()), maxBytes)
		}
		return nil, "", filesystemError(requested, walkErr)
	}
	if err := archive.Close(); err != nil {
		return nil, "", filesystemError(requested, err)
	}
	if int64(buffer.Len()) > maxBytes {
		return nil, "", tooLarge(requested, int64(buffer.Len()), maxBytes)
	}
	return buffer.Bytes(), rootName + ".zip", nil
}

func (s *Service) checkMutationTarget(path, resolved string) *Error {
	if path == s.root || resolved == s.root {
		return forbidden(path, "fs.error.rootMutationBlocked", "the Finder service root cannot be mutated")
	}
	return nil
}

func (s *Service) noteChange(paths []string, reason string) {
	s.recordChange(paths, reason)
}

func operationID() string { return fmt.Sprintf("fs-%d", time.Now().UnixNano()) }

func targetExists(path string) *Error {
	return &Error{Status: http.StatusConflict, Code: "target_exists", MessageKey: "fs.error.targetExists", Path: path, Message: "target already exists"}
}

func gitIndexChanged(path string, err error) *Error {
	message := "Git index changed during rename"
	if err != nil && err.Error() != "" {
		message = err.Error()
	}
	return &Error{Status: http.StatusConflict, Code: "filesystem_error", MessageKey: "fs.error.gitRepositoryChanged", Path: path, Retryable: true, Message: message}
}

func mtimeMatches(expected, actualNS, actualLegacy int64) bool {
	if expected == actualLegacy {
		return true
	}
	const tolerance = int64(10 * time.Millisecond)
	return expected >= 1_000_000_000_000_000 && absInt64(expected-actualNS) <= tolerance
}

func absInt64(value int64) int64 {
	if value < 0 {
		return -value
	}
	return value
}

type fsWalkLimitError struct{}

func (fsWalkLimitError) Error() string { return "filesystem operation exceeded its bound" }

type UploadFile struct {
	Name string
	Data []byte
}

type mutationParent struct {
	directory      *os.File
	requested      string
	resolvedParent string
	name           string
	targetIdentity *descriptorIdentity
}

func (p *mutationParent) Close() { _ = p.directory.Close() }

func (s *Service) openMutationParent(raw string) (*mutationParent, *Error) {
	requested, resolved, finderErr := s.authorize(raw, true)
	if finderErr != nil {
		return nil, finderErr
	}
	if finderErr = s.checkMutationTarget(requested, resolved); finderErr != nil {
		return nil, finderErr
	}
	parentRequested := filepath.Dir(requested)
	parentResolved, err := filepath.EvalSymlinks(parentRequested)
	if err != nil {
		return nil, filesystemError(parentRequested, err)
	}
	parentResolved, err = filepath.Abs(parentResolved)
	if err != nil {
		return nil, filesystemError(parentRequested, err)
	}
	identities, err := captureResolvedIdentities(parentResolved)
	if err != nil {
		return nil, filesystemError(parentRequested, err)
	}
	directory, err := openResolvedDescriptor(parentResolved, true, identities)
	if err != nil {
		if errors.Is(err, errChangedOnDisk) {
			return nil, changed(requested)
		}
		return nil, filesystemError(parentRequested, err)
	}
	result := &mutationParent{directory: directory, requested: requested, resolvedParent: parentResolved, name: filepath.Base(requested)}
	if info, statErr := lstatAt(directory, result.name); statErr == nil {
		identity := identityFor(info)
		result.targetIdentity = &identity
	} else if !os.IsNotExist(statErr) {
		result.Close()
		return nil, filesystemError(requested, statErr)
	}
	return result, nil
}

func (s *Service) requireMutationTarget(parent *mutationParent, allowMissing bool) (os.FileInfo, *Error) {
	info, err := lstatAt(parent.directory, parent.name)
	if err != nil {
		if allowMissing && os.IsNotExist(err) {
			return nil, nil
		}
		return nil, filesystemError(parent.requested, err)
	}
	if parent.targetIdentity != nil && !sameDescriptorIdentity(identityFor(info), *parent.targetIdentity) {
		return nil, changed(parent.requested)
	}
	return info, nil
}

// quarantineMutationTarget atomically moves the name being mutated to a private sibling and
// verifies that the moved inode is still the one authorized by openMutationParent.  The final
// mutation can then install, rename, or remove that sibling without overwriting a replacement
// that won the check-to-mutate race.
func (s *Service) quarantineMutationTarget(parent *mutationParent) (string, *Error) {
	if parent.targetIdentity == nil {
		return "", notFound(parent.requested)
	}
	for sequence := 0; sequence < 1000; sequence++ {
		name := fmt.Sprintf(".yolomux-mutation-%d-%d-%d", os.Getpid(), time.Now().UnixNano(), sequence)
		if err := renameNoReplace(parent.directory, parent.name, name); err != nil {
			if errors.Is(err, syscall.EEXIST) {
				continue
			}
			if errors.Is(err, syscall.ENOENT) {
				return "", changed(parent.requested)
			}
			return "", filesystemError(parent.requested, err)
		}
		info, err := lstatAt(parent.directory, name)
		if err == nil && sameDescriptorIdentity(identityFor(info), *parent.targetIdentity) {
			return name, nil
		}
		cause := changed(parent.requested)
		if err != nil {
			cause = filesystemError(parent.requested, err)
		}
		return "", filesystemError(parent.requested, restoreMutationFailure(parent, name, cause))
	}
	return "", filesystemError(parent.requested, errors.New("unable to reserve mutation target"))
}

func restoreMutationTarget(parent *mutationParent, name string) error {
	return renameNoReplace(parent.directory, name, parent.name)
}

// Restoration never replaces a competing name or discards the retained source.
func restoreMutationFailure(parent *mutationParent, name string, cause error) error {
	if err := restoreMutationTarget(parent, name); err != nil {
		path := filepath.Join(filepath.Dir(parent.requested), name)
		return mutationRecoveryFailure(path, errors.Join(cause, err))
	}
	return cause
}

func mutationRecoveryFailure(path string, cause error) error {
	return &mutationRestoreError{path: path, cause: fmt.Errorf("source restoration failed (retained as %s): %w", path, cause)}
}

type mutationRestoreError struct {
	path  string
	cause error
}

func (e *mutationRestoreError) Error() string { return e.cause.Error() }
func (e *mutationRestoreError) Unwrap() error { return e.cause }

func (s *Service) Upload(ctx context.Context, session, username, editorPath, baseDir string, files []UploadFile) (map[string]any, *Error) {
	uploadLimits := s.currentUploadLimits()
	if len(files) == 0 {
		return nil, invalid("", "no files supplied")
	}
	if len(files) > uploadLimits.MaxFiles {
		return nil, &Error{Status: http.StatusRequestEntityTooLarge, Code: "too_many_files", MessageKey: "upload.error.tooManyFiles", Message: fmt.Sprintf("too many files; limit is %d", uploadLimits.MaxFiles)}
	}
	var totalBytes int64
	for _, file := range files {
		totalBytes += int64(len(file.Data))
		if totalBytes > uploadLimits.MaxBytes {
			return nil, tooLarge(file.Name, totalBytes, uploadLimits.MaxBytes)
		}
	}
	targetDir := ""
	targetSource := "central_user_uploads"
	var target *os.File
	baseDir = strings.TrimSpace(baseDir)
	if editorPath != "" || baseDir != "" {
		targetBase := baseDir
		if editorPath != "" {
			parent, finderErr := s.openMutationParent(editorPath)
			if finderErr != nil {
				return nil, finderErr
			}
			info, targetErr := s.requireMutationTarget(parent, true)
			requested := parent.requested
			parent.Close()
			if targetErr != nil {
				return nil, targetErr
			}
			if info != nil && info.IsDir() {
				return nil, invalid(requested, "editor path is a directory")
			}
			if targetBase == "" {
				targetBase = filepath.Dir(requested)
			}
		}
		base, baseRequested, _, baseErr := s.open(targetBase, true)
		if baseErr != nil {
			return nil, baseErr
		}
		targetDir = baseRequested
		if editorPath != "" {
			targetName := strings.TrimSuffix(filepath.Base(editorPath), filepath.Ext(editorPath))
			if targetName == "" || targetName == "." || targetName == ".." {
				_ = base.Close()
				return nil, invalid(editorPath, "editor path has no usable file stem")
			}
			targetDir = filepath.Join(targetDir, targetName)
			targetSource = "editor_file_directory"
			var targetErr error
			target, targetErr = openAt(base, targetName, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
			if targetErr != nil && errors.Is(targetErr, os.ErrNotExist) {
				if mkdirErr := mkdirAt(base, targetName, 0o700); mkdirErr != nil && !errors.Is(mkdirErr, syscall.EEXIST) {
					_ = base.Close()
					return nil, filesystemError(targetDir, mkdirErr)
				}
				target, targetErr = openAt(base, targetName, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
			}
			baseErr = nil
			if targetErr != nil {
				baseErr = filesystemError(targetDir, targetErr)
			}
		} else {
			targetSource = "editor_base_directory"
			target = base
			base = nil
		}
		if base != nil {
			_ = base.Close()
		}
		if baseErr != nil {
			return nil, filesystemError(targetDir, baseErr)
		}
	} else {
		user := uploadPathComponent(username, "default")
		name := uploadPathComponent(session, "session")
		targetDir = filepath.Join(os.TempDir(), fmt.Sprintf("yolomux-server-%d", os.Getuid()), "shared", "yolomux."+user, "uploads", name)
		var err error
		target, err = ensurePrivateUploadTree(targetDir)
		if err != nil {
			return nil, filesystemError(targetDir, err)
		}
	}
	if target == nil {
		return nil, filesystemError(targetDir, errors.New("upload target directory is unavailable"))
	}
	defer target.Close()
	saved := make([]any, 0, len(files))
	for _, file := range files {
		if err := ctx.Err(); err != nil {
			return nil, cancelled(targetDir)
		}
		var savedName, altName string
		var err error
		if editorPath != "" && isEditorImageUpload(file.Name) {
			savedName, altName, err = saveEditorImageUploadAt(ctx, target, file.Name, file.Data)
		} else {
			template := uploadLimits.FilenameTemplate
			if template == "" {
				template = productenv.Value("UPLOAD_FILENAME_TEMPLATE")
			}
			savedName, err = saveUploadAtWithTemplate(ctx, target, file.Name, file.Data, template)
		}
		if err != nil {
			return nil, filesystemError(filepath.Join(targetDir, sanitizeUploadFilename(file.Name)), err)
		}
		candidate := filepath.Join(targetDir, savedName)
		relative := savedName
		if editorPath != "" {
			relative = filepath.Base(targetDir) + "/" + savedName
		}
		entry := map[string]any{"name": file.Name, "saved_name": savedName, "path": candidate, "relative_path": relative, "size": len(file.Data)}
		if altName != "" {
			entry["alt_name"] = altName
		}
		saved = append(saved, entry)
	}
	resultBaseDir := baseDir
	if resultBaseDir == "" && editorPath != "" {
		resultBaseDir = filepath.Dir(editorPath)
	}
	return map[string]any{"session": session, "target_dir": targetDir, "target_source": targetSource, "base_dir": resultBaseDir, "files": saved}, nil
}

func uploadPathComponent(value, fallback string) string {
	original := strings.TrimSpace(value)
	if original == "" {
		return fallback
	}
	value = original
	var builder strings.Builder
	for _, runeValue := range value {
		if runeValue == '.' || runeValue == '_' || runeValue == '-' || runeValue >= 'a' && runeValue <= 'z' || runeValue >= 'A' && runeValue <= 'Z' || runeValue >= '0' && runeValue <= '9' {
			builder.WriteRune(runeValue)
		} else {
			builder.WriteByte('_')
		}
	}
	result := strings.Trim(builder.String(), "._-")
	if result == "" || result == "." || result == ".." {
		return fallback
	}
	if result != original {
		digest := sha256.Sum256([]byte(original))
		hexDigest := fmt.Sprintf("%x", digest[:])[:10]
		if len(result) > 69 {
			result = result[:69]
		}
		result += "-" + hexDigest
	}
	if len(result) > 80 {
		result = result[:80]
	}
	return result
}

func sanitizeUploadFilename(filename string) string {
	name := filepath.Base(strings.ReplaceAll(filename, "\\", "/"))
	var builder strings.Builder
	for _, runeValue := range name {
		if runeValue == '.' || runeValue == '_' || runeValue == '-' || runeValue == ' ' || runeValue >= 'a' && runeValue <= 'z' || runeValue >= 'A' && runeValue <= 'Z' || runeValue >= '0' && runeValue <= '9' {
			builder.WriteRune(runeValue)
		} else {
			builder.WriteByte('_')
		}
	}
	name = strings.Join(strings.Fields(builder.String()), " ")
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == ".." {
		return "upload.bin"
	}
	if len(name) > 180 {
		name = name[:180]
	}
	return name
}

func ensurePrivateUploadTree(path string) (*os.File, error) {
	privateRoot := filepath.Join(os.TempDir(), fmt.Sprintf("yolomux-server-%d", os.Getuid()), "shared")
	cleanPath := filepath.Clean(path)
	privateRelative, err := filepath.Rel(privateRoot, cleanPath)
	if err != nil || privateRelative == ".." || strings.HasPrefix(privateRelative, ".."+string(os.PathSeparator)) || filepath.IsAbs(privateRelative) {
		return nil, errors.New("upload target escaped private root")
	}
	relative, err := filepath.Rel(os.TempDir(), cleanPath)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) || filepath.IsAbs(relative) {
		return nil, errors.New("upload target escaped private root")
	}
	current, err := os.Open(os.TempDir())
	if err != nil {
		return nil, err
	}
	for _, part := range strings.Split(relative, string(os.PathSeparator)) {
		if part == "" || part == "." {
			continue
		}
		child, openErr := openAt(current, part, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
		if errors.Is(openErr, os.ErrNotExist) {
			if mkdirErr := mkdirAt(current, part, 0o700); mkdirErr != nil && !errors.Is(mkdirErr, syscall.EEXIST) {
				_ = current.Close()
				return nil, mkdirErr
			}
			child, openErr = openAt(current, part, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
		}
		if openErr != nil {
			_ = current.Close()
			return nil, openErr
		}
		info, statErr := child.Stat()
		if statErr != nil {
			_ = child.Close()
			_ = current.Close()
			return nil, statErr
		}
		if !info.IsDir() {
			_ = child.Close()
			_ = current.Close()
			return nil, errors.New("unsafe private upload directory")
		}
		if stat, ok := info.Sys().(*syscall.Stat_t); !ok || stat.Uid != uint32(os.Geteuid()) {
			_ = child.Close()
			_ = current.Close()
			return nil, errors.New("unsafe private upload directory")
		}
		if chmodErr := child.Chmod(0o700); chmodErr != nil {
			_ = child.Close()
			_ = current.Close()
			return nil, chmodErr
		}
		_ = current.Close()
		current = child
	}
	return current, nil
}

func saveUploadAt(ctx context.Context, directory *os.File, original string, data []byte) (string, error) {
	return saveUploadAtWithTemplate(ctx, directory, original, data, productenv.Value("UPLOAD_FILENAME_TEMPLATE"))
}

// UploadExact saves one file into baseDir under exactly its sanitized name (Save As from an editor
// picture). It never replaces an existing entry: the caller chose the name and must choose again.
func (s *Service) UploadExact(ctx context.Context, baseDir string, file UploadFile) (map[string]any, *Error) {
	uploadLimits := s.currentUploadLimits()
	if int64(len(file.Data)) > uploadLimits.MaxBytes {
		return nil, tooLarge(file.Name, int64(len(file.Data)), uploadLimits.MaxBytes)
	}
	name := sanitizeUploadFilename(file.Name)
	base, baseRequested, _, baseErr := s.open(strings.TrimSpace(baseDir), true)
	if baseErr != nil {
		return nil, baseErr
	}
	defer base.Close()
	target := filepath.Join(baseRequested, name)
	if err := writeUploadAt(ctx, base, name, file.Data); err != nil {
		if errors.Is(err, syscall.EEXIST) {
			return nil, targetExists(target)
		}
		return nil, filesystemError(target, err)
	}
	s.recordChange([]string{baseRequested, target}, "upload")
	entry := map[string]any{"name": file.Name, "saved_name": name, "path": target, "relative_path": name, "size": len(file.Data)}
	return map[string]any{"files": []any{entry}, "target_dir": baseRequested}, nil
}

func saveUploadAtWithTemplate(ctx context.Context, directory *os.File, original string, data []byte, template string) (string, error) {
	safeName := sanitizeUploadFilename(original)
	template = strings.TrimSpace(template)
	if template == "" {
		template = defaultUploadFilenameTemplate
	}
	date := time.Now().Format("20060102")
	base := strings.TrimSuffix(safeName, filepath.Ext(safeName))
	extension := filepath.Ext(safeName)
	for sequence := 1; sequence < 1000; sequence++ {
		candidate := safeName
		if pasteDate, pasteSequence, pasteSuffix, ok := parsePasteUploadName(safeName); ok && template == defaultUploadFilenameTemplate {
			candidate = fmt.Sprintf("%s-%03d%s", pasteDate, pasteSequence+sequence-1, pasteSuffix)
		} else {
			candidate = strings.ReplaceAll(template, "{date:%Y%m%d}", date)
			candidate = strings.ReplaceAll(candidate, "{date}", date)
			candidate = strings.ReplaceAll(candidate, "{seq:03d}", fmt.Sprintf("%03d", sequence))
			candidate = strings.ReplaceAll(candidate, "{seq}", fmt.Sprint(sequence))
			candidate = strings.ReplaceAll(candidate, "{name}", base)
			candidate = strings.ReplaceAll(candidate, "{ext}", extension)
			candidate = sanitizeUploadFilename(candidate)
		}
		err := writeUploadAt(ctx, directory, candidate, data)
		if errors.Is(err, syscall.EEXIST) {
			continue
		}
		if err != nil {
			return "", err
		}
		return candidate, nil
	}
	return "", errors.New("unable to reserve upload filename")
}

func writeUploadAt(ctx context.Context, directory *os.File, name string, data []byte) error {
	file, err := openAt(directory, name, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	for offset := 0; offset < len(data) && err == nil; {
		if contextErr := ctx.Err(); contextErr != nil {
			err = contextErr
			break
		}
		end := offset + 64*1024
		if end > len(data) {
			end = len(data)
		}
		var count int
		count, err = file.Write(data[offset:end])
		offset += count
		if err == nil && count == 0 {
			err = io.ErrShortWrite
		}
	}
	if err == nil {
		if contextErr := ctx.Err(); contextErr != nil {
			err = contextErr
		} else {
			err = file.Sync()
		}
	}
	if err == nil {
		err = ctx.Err()
	}
	closeErr := file.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return errors.Join(err, unlinkAt(directory, name, false))
	}
	return nil
}

func saveEditorImageUploadAt(ctx context.Context, directory *os.File, original string, data []byte) (string, string, error) {
	safeName := sanitizeUploadFilename(original)
	base := strings.TrimSuffix(safeName, filepath.Ext(safeName))
	extension := filepath.Ext(safeName)
	if isGenericEditorImageName(safeName) {
		return saveEditorIndexedImageAt(ctx, directory, extension, data)
	}
	for sequence := 1; sequence < 1000; sequence++ {
		candidate := safeName
		if sequence > 1 {
			candidate = fmt.Sprintf("%s-%d%s", base, sequence, extension)
		}
		err := writeUploadAt(ctx, directory, candidate, data)
		if errors.Is(err, syscall.EEXIST) {
			continue
		}
		if err != nil {
			return "", "", err
		}
		return candidate, base, nil
	}
	return "", "", errors.New("unable to reserve editor image filename")
}

func isEditorImageUpload(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif", ".heic", ".heif":
		return true
	default:
		return false
	}
}

func isGenericEditorImageName(name string) bool {
	stem := strings.TrimSuffix(strings.ToLower(filepath.Base(name)), strings.ToLower(filepath.Ext(name)))
	if stem == "" || stem == "blob" || stem == "upload" || stem == "clipboard" || stem == "clipboard image" || stem == "upload image" {
		return true
	}
	for _, prefix := range []string{"image", "pasted image", "pasted-image", "clipboard-image"} {
		if stem == prefix {
			return true
		}
		rest := strings.TrimPrefix(stem, prefix)
		if len(rest) > 0 && (rest[0] == ' ' || rest[0] == '-' || rest[0] == '_') {
			digits := strings.TrimLeft(rest[1:], "0123456789")
			if digits == "" && rest[1:] != "" {
				return true
			}
		}
	}
	return strings.EqualFold(name, "upload.bin")
}

func saveEditorIndexedImageAt(ctx context.Context, directory *os.File, extension string, data []byte) (string, string, error) {
	lock, err := openAt(directory, ".yomux-editor-image-index.lock", syscall.O_RDWR|syscall.O_CREAT|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return "", "", err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return "", "", errors.Join(err, lock.Close())
	}
	defer func() {
		_ = syscall.Flock(int(lock.Fd()), syscall.LOCK_UN)
		_ = lock.Close()
	}()
	if err := ctx.Err(); err != nil {
		return "", "", err
	}
	entriesDir, err := openAt(directory, ".", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return "", "", err
	}
	entries, readErr := entriesDir.ReadDir(-1)
	closeErr := entriesDir.Close()
	if readErr != nil || closeErr != nil {
		return "", "", errors.Join(readErr, closeErr)
	}
	next := 1
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(strings.ToLower(name), "img") {
			continue
		}
		dot := strings.IndexByte(name, '.')
		if dot < 4 {
			continue
		}
		index, parseErr := strconv.Atoi(name[3:dot])
		if parseErr == nil && index >= next {
			next = index + 1
		}
	}
	for attempt := 0; attempt < 10_000; attempt++ {
		if err := ctx.Err(); err != nil {
			return "", "", err
		}
		candidate := fmt.Sprintf("img%d%s", next, extension)
		err := writeUploadAt(ctx, directory, candidate, data)
		if errors.Is(err, syscall.EEXIST) {
			next++
			continue
		}
		if err != nil {
			return "", "", err
		}
		return candidate, fmt.Sprintf("img%d", next), nil
	}
	return "", "", errors.New("unable to reserve editor image index")
}

func parsePasteUploadName(name string) (string, int, string, bool) {
	if len(name) < 13 || name[8] != '-' || name[12] != '.' {
		return "", 0, "", false
	}
	for index, value := range name {
		if index < 8 && (value < '0' || value > '9') {
			return "", 0, "", false
		}
	}
	sequence, err := strconv.Atoi(name[9:12])
	if err != nil || sequence < 0 {
		return "", 0, "", false
	}
	suffix := name[12:]
	if len(suffix) < 2 || len(suffix) > 9 {
		return "", 0, "", false
	}
	return name[:8], sequence, suffix, true
}
