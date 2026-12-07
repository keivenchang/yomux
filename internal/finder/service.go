// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package finder

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"html"
	"io"
	"maps"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"runtime/pprof"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"weak"

	"github.com/keivenchang/yomux/internal/cache"
	"github.com/keivenchang/yomux/internal/work"
)

const (
	MaxDirectoryEntries       = 1000
	MaxReadBytes              = 20 * 1024 * 1024
	MaxRawBytes               = 100 * 1024 * 1024
	MaxSearchResults          = 2_000
	MaxWatchRoots             = 128
	MaxWatchFiles             = 128
	maxWatchSignatureEntries  = 4096
	watchPollInterval         = 500 * time.Millisecond
	watchDegradedPollInterval = 5 * time.Second
	watchLeaseDuration        = 300 * time.Second
	watchHistoryLimit         = 128
	watchEventCoalesceWindow  = time.Second
)

type EventPublisher func(kind string, payload map[string]any) error

type UploadLimits struct {
	MaxBytes         int64
	MaxFiles         int
	FilenameTemplate string
}

type Error struct {
	Status        int
	Code          string
	MessageKey    string
	MessageParams map[string]any
	Details       map[string]any
	Origin        string
	Stack         []map[string]any
	Path          string
	Retryable     bool
	Message       string
	Partial       bool
	DeleteReason  string
	FailedPath    string
	DeletedPaths  []string
}

func (e *Error) Error() string { return e.Message }

func (e *Error) Payload() map[string]any {
	payload := map[string]any{
		"error":       e.Message,
		"error_code":  e.Code,
		"message_key": e.MessageKey,
		"retryable":   e.Retryable,
		"status":      e.Status,
	}
	if e.Path != "" {
		payload["path"] = e.Path
	}
	if e.DeleteReason != "" || e.FailedPath != "" || e.DeletedPaths != nil {
		payload["partial"] = e.Partial
		payload["delete_reason"] = e.DeleteReason
		payload["failed_path"] = e.FailedPath
		payload["deleted_paths"] = append([]string(nil), e.DeletedPaths...)
	}
	return payload
}

func invalid(path, message string) *Error {
	return &Error{Status: http.StatusBadRequest, Code: "invalid_request", MessageKey: "request.error.invalid", Path: path, Message: message}
}

func forbidden(path, messageKey, message string) *Error {
	return &Error{Status: http.StatusForbidden, Code: "forbidden", MessageKey: messageKey, Path: path, Message: message}
}

func notFound(path string) *Error {
	return &Error{Status: http.StatusNotFound, Code: "path_not_found", MessageKey: "common.pathNotFound", Path: path, Message: "path not found"}
}

func tooLarge(path string, size, limit int64) *Error {
	return SizeLimitError(path, "file", size, limit)
}

func SizeLimitError(path, label string, size, limit int64) *Error {
	return &Error{Status: http.StatusRequestEntityTooLarge, Code: "too_large", MessageKey: "fs.error.tooLarge", Path: path,
		MessageParams: map[string]any{"path": path, "label": label, "size": size, "max": limit},
		Message:       fmt.Sprintf("%s is too large (%d bytes; max %d)", label, size, limit)}
}

func changed(path string) *Error {
	return &Error{Status: http.StatusConflict, Code: "changed_on_disk", MessageKey: "fs.error.changedOnDisk", Path: path, Message: "file changed on disk"}
}

type Service struct {
	grantRegistryMu    sync.Mutex
	grantedFiles       map[string][]weak.Pointer[GrantedFile]
	root               string
	uploadMu           sync.RWMutex
	uploadLimits       UploadLimits
	publish            EventPublisher
	mu                 sync.Mutex
	nativeMu           work.ContextMutex
	watches            map[string]watchRecord
	watchStreams       map[string]int
	reviewClock        func() time.Time
	reviews            map[string]*fileReview
	openFiles          map[string]*openFileRecord
	openFileSequence   uint64
	openFileMutationMu work.ContextMutex
	writeReservations  map[string]*GrantedFile
	watchGeneration    uint64
	epoch              string
	revision           uint64
	changes            []watchChange
	native             nativeWatchController
	nativeStatus       nativeWatchStatus
	nativeEventsClosed bool
	// nativeRoots remembers the last healthy configuration to avoid rebuilding the same watch tree.
	nativeRoots                []string
	nativeScopes               map[string]bool
	demandChanged              chan struct{}
	signatureScans             uint64
	registrationRebuilds       uint64
	publishGitRename           func(context.Context, *gitRenamePlan, string) error
	beforeWriteConflictRecheck func()
	beforeBrokenSymlinkRecheck func()
	watchContext               context.Context
	watchCancel                context.CancelFunc
	stop                       chan struct{}
	done                       chan struct{}
	stopOnce                   sync.Once

	attributionIndex       *AttributionIndex
	attributionUnavailable error
	lastChangeAt           time.Time
	lastChangeGenerations  map[string]string
	gitProductMu           sync.Mutex
	gitHistoryCache        *cache.LRU[string, map[string]any]
	gitCommitCache         *cache.LRU[string, map[string]any]
	gitReachabilityCache   *cache.LRU[string, struct{}]
	gitHistoryStatsCache   *cache.LRU[string, gitHistoryStatsInfo]
	gitObjectLayouts       gitObjectLayoutCache
	gitSnapshots           *darwinGitSnapshotCache
	searchIndex            *SearchIndexWorkerClient
}

type watchRecord struct {
	OpenFiles           map[string]string
	Roots               []string
	RootScopes          []openFileScope
	SearchRoots         []string
	SignaturePaths      []string
	Files               []string
	BackgroundFiles     []string
	RootSurfaces        []map[string]any
	RootSurfacesVersion int
	ContextItems        []map[string]any
	SessionFiles        []map[string]any
	ActivitySummary     map[string]any
	Signatures          map[string]string
	UpdatedAt           time.Time
	ExpiresAt           time.Time
	DisconnectedAt      time.Time
	Admission           *watchAdmission
	Generation          uint64
}

type watchAdmission struct {
	previous *watchRecord
	done     chan struct{}
}

func (record watchRecord) pendingNewClient() bool {
	return record.Admission != nil && record.Admission.previous == nil
}

func (record watchRecord) committed() (watchRecord, bool) {
	if record.Admission == nil {
		return record, true
	}
	if record.Admission.previous == nil {
		return watchRecord{}, false
	}
	return *record.Admission.previous, true
}

type watchChange struct {
	revision     uint64
	paths        []string
	removedRoots []string
}

type walkedEntry struct {
	Name     string
	Relative string
	Path     string
	Resolved string
	File     *os.File
	Info     os.FileInfo
	IsDir    bool
}

// walkDescriptors keeps every child operation relative to the already-pinned parent descriptor.
// The callback runs while a child descriptor is live; the walker closes it immediately afterward.
func (s *Service) walkDescriptors(ctx context.Context, root *os.File, requestedRoot, resolvedRoot string, callback func(walkedEntry) error) error {
	var walk func(*os.File, string) error
	walk = func(directory *os.File, relative string) error {
		entries, err := directory.ReadDir(MaxDirectoryEntries + 1)
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		directoryLimited := len(entries) > MaxDirectoryEntries
		if directoryLimited {
			entries = entries[:MaxDirectoryEntries]
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		for _, entry := range entries {
			select {
			case <-ctx.Done():
				return ctx.Err()
			default:
			}
			name := entry.Name()
			childRelative := filepath.Join(relative, name)
			requested := filepath.Join(requestedRoot, childRelative)
			linkInfo, statErr := lstatAt(directory, name)
			if statErr != nil || linkInfo.Mode()&os.ModeSymlink != 0 {
				continue
			}
			if !linkInfo.Mode().IsRegular() && !linkInfo.IsDir() {
				continue
			}
			if name == ".git" {
				continue
			}
			child, openErr := openAt(directory, name, syscall.O_RDONLY, 0)
			if openErr != nil {
				continue
			}
			info, infoErr := child.Stat()
			if infoErr != nil {
				_ = child.Close()
				continue
			}
			if !sameDescriptorIdentity(identityFor(linkInfo), identityFor(info)) {
				_ = child.Close()
				continue
			}
			resolved := filepath.Join(resolvedRoot, childRelative)
			walked := walkedEntry{Name: name, Relative: filepath.ToSlash(childRelative), Path: requested, Resolved: resolved, File: child, Info: info, IsDir: info.IsDir()}
			callbackErr := callback(walked)
			if closeErr := child.Close(); callbackErr == nil && closeErr != nil {
				callbackErr = closeErr
			}
			if errors.Is(callbackErr, errWalkSkipDirectory) {
				continue
			}
			if callbackErr != nil {
				return callbackErr
			}
			if info.IsDir() {
				// Re-open the directory relative to the authorized parent, without following a
				// replacement symlink.  The name can be changed after the first descriptor was
				// consumed, so verify that this descriptor is still the same directory before
				// recursing into it.
				child, openErr = openAt(directory, name, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
				if openErr != nil {
					continue
				}
				reopenedInfo, statErr := child.Stat()
				if statErr != nil || !reopenedInfo.IsDir() || !sameDescriptorIdentity(identityFor(reopenedInfo), identityFor(info)) {
					_ = child.Close()
					continue
				}
				if err := walk(child, childRelative); err != nil {
					_ = child.Close()
					return err
				}
				_ = child.Close()
			}
		}
		if directoryLimited {
			return errWalkDirectoryLimit
		}
		return nil
	}
	return walk(root, "")
}

func New(root string, publish EventPublisher) (*Service, error) {
	return NewWithLimits(root, publish, UploadLimits{MaxBytes: MaxUploadBytes, MaxFiles: MaxUploadFiles})
}

func NewWithLimits(root string, publish EventPublisher, uploadLimits UploadLimits) (*Service, error) {
	if root == "" {
		return nil, errors.New("finder root is empty")
	}
	canonical, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, fmt.Errorf("finder root: %w", err)
	}
	canonical, err = filepath.Abs(canonical)
	if err != nil {
		return nil, err
	}
	native, nativeStatus := newNativeWatcher()
	if uploadLimits.MaxBytes <= 0 {
		uploadLimits.MaxBytes = MaxUploadBytes
	}
	if uploadLimits.MaxFiles <= 0 {
		uploadLimits.MaxFiles = MaxUploadFiles
	}
	s := newService(canonical, publish, native, nativeStatus, uploadLimits)
	return s, nil
}

func newService(root string, publish EventPublisher, native nativeWatchController, nativeStatus nativeWatchStatus, uploadLimits UploadLimits) *Service {
	watchContext, watchCancel := context.WithCancel(context.Background())
	s := &Service{
		watchContext: watchContext, watchCancel: watchCancel,
		root: root, uploadLimits: uploadLimits, publish: publish, watches: make(map[string]watchRecord), watchStreams: make(map[string]int), openFiles: make(map[string]*openFileRecord),
		native: native, nativeStatus: nativeStatus, epoch: fmt.Sprintf("finder-%d", time.Now().UnixNano()),
		demandChanged: make(chan struct{}, 1), stop: make(chan struct{}), done: make(chan struct{}),
		gitHistoryCache:      cache.NewLRU[string, map[string]any](maxGitProductCacheEntries),
		gitCommitCache:       cache.NewLRU[string, map[string]any](maxGitProductCacheEntries),
		gitReachabilityCache: cache.NewLRU[string, struct{}](maxGitHistoryStatsCacheEntries),
		gitHistoryStatsCache: cache.NewLRU[string, gitHistoryStatsInfo](maxGitHistoryStatsCacheEntries),
		gitSnapshots:         newDarwinGitSnapshotCache(),
	}
	go s.watchLoop()
	return s
}

func (s *Service) Close() {
	s.stopOnce.Do(func() {
		close(s.stop)
		s.watchCancel()
		s.gitSnapshots.close()
		if s.native != nil {
			s.nativeMu.Lock()
			s.native.Close()
			s.nativeMu.Unlock()
		}
	})
	<-s.done
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reviews = nil
	for id, entry := range s.openFiles {
		entry.file.Close()
		delete(s.openFiles, id)
	}
}

func (s *Service) Root() string { return s.root }

// SetUploadLimits applies settings changes to uploads already served by this
// process. The settings file is shared with Python, but the Finder service
// keeps its upload policy in memory for the duration of an upload request.
func (s *Service) SetUploadLimits(uploadLimits UploadLimits) {
	if uploadLimits.MaxBytes <= 0 {
		uploadLimits.MaxBytes = MaxUploadBytes
	}
	if uploadLimits.MaxFiles <= 0 {
		uploadLimits.MaxFiles = MaxUploadFiles
	}
	s.uploadMu.Lock()
	s.uploadLimits = uploadLimits
	s.uploadMu.Unlock()
}

func (s *Service) currentUploadLimits() UploadLimits {
	s.uploadMu.RLock()
	defer s.uploadMu.RUnlock()
	return s.uploadLimits
}

func (s *Service) WatchStatus() (available, degraded bool, reason string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.nativeStatus.available, s.nativeStatus.degraded, s.nativeStatus.reason
}

func (s *Service) authorize(raw string, allowMissing bool) (string, string, *Error) {
	if raw == "" || !filepath.IsAbs(raw) || strings.ContainsRune(raw, 0) {
		return "", "", invalid(raw, "path must be an absolute path")
	}
	requested := filepath.Clean(raw)
	resolved, err := filepath.EvalSymlinks(requested)
	if err != nil {
		if !allowMissing || !errors.Is(err, os.ErrNotExist) {
			if errors.Is(err, os.ErrNotExist) {
				return "", "", notFound(requested)
			}
			return "", "", &Error{Status: http.StatusInternalServerError, Code: "filesystem_error", MessageKey: "fs.error.operationFailed", Path: requested, Retryable: true, Message: err.Error()}
		}
		parent, parentErr := filepath.EvalSymlinks(filepath.Dir(requested))
		if parentErr != nil {
			return "", "", notFound(requested)
		}
		resolved = filepath.Join(parent, filepath.Base(requested))
	}
	resolved, err = filepath.Abs(resolved)
	if err != nil {
		return "", "", &Error{Status: http.StatusInternalServerError, Code: "filesystem_error", MessageKey: "fs.error.operationFailed", Path: requested, Retryable: true, Message: err.Error()}
	}
	return requested, filepath.Clean(resolved), nil
}

func (s *Service) open(raw string, directory bool) (*os.File, string, string, *Error) {
	file, requested, resolved, authErr := s.openAny(raw)
	if authErr != nil {
		return nil, "", "", authErr
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, "", "", filesystemError(requested, err)
	}
	if directory && !info.IsDir() {
		_ = file.Close()
		return nil, "", "", invalid(requested, "path is not a directory")
	}
	if !directory && info.IsDir() {
		_ = file.Close()
		return nil, "", "", invalid(requested, "path is a directory")
	}
	if !directory && !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, "", "", invalid(requested, "path is not a regular file")
	}
	return file, requested, resolved, nil
}

// openAny authorizes and consumes one descriptor without imposing a file/directory kind. Info
// needs this shared path because Python's path_info exposes both capabilities, while list/read
// impose their kind after the descriptor has been pinned.
func (s *Service) openAny(raw string) (*os.File, string, string, *Error) {
	requested, resolved, authErr := s.authorize(raw, false)
	if authErr != nil {
		return nil, "", "", authErr
	}
	identities, err := captureResolvedIdentities(resolved)
	if err != nil {
		return nil, "", "", filesystemError(requested, err)
	}
	file, err := openResolvedDescriptor(resolved, false, identities)
	if err != nil {
		if errors.Is(err, errChangedOnDisk) {
			return nil, "", "", changed(requested)
		}
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", "", notFound(requested)
		}
		if errors.Is(err, syscall.ELOOP) {
			return nil, "", "", changed(requested)
		}
		if errors.Is(err, os.ErrPermission) {
			return nil, "", "", forbidden(requested, "fs.error.permissionDenied", "permission denied")
		}
		return nil, "", "", &Error{Status: http.StatusInternalServerError, Code: "filesystem_error", MessageKey: "fs.error.operationFailed", Path: requested, Retryable: true, Message: err.Error()}
	}
	if _, err := file.Stat(); err != nil {
		file.Close()
		return nil, "", "", &Error{Status: http.StatusInternalServerError, Code: "filesystem_error", MessageKey: "fs.error.operationFailed", Path: requested, Retryable: true, Message: err.Error()}
	}
	if err := verifyOpenedChain(file, resolved, identities); err != nil {
		_ = file.Close()
		if errors.Is(err, errChangedOnDisk) {
			return nil, "", "", changed(requested)
		}
		return nil, "", "", filesystemError(requested, err)
	}
	return file, requested, resolved, nil
}

func (s *Service) FastList(ctx context.Context, raw string) (map[string]any, *Error) {
	return s.listWithEntryInfo(ctx, raw, func(directory *os.File, requestedDir, resolvedDir string, entry os.DirEntry) (map[string]any, bool) {
		return fastEntryInfoAt(directory, resolvedDir, entry)
	}, "")
}

// FastListNameQuery matches a path-mode filename query across the whole directory before applying
// the ordinary entry cap, so a large temporary directory cannot hide a requested completion.
func (s *Service) FastListNameQuery(ctx context.Context, raw, query string) (map[string]any, *Error) {
	return s.listWithEntryInfo(ctx, raw, func(directory *os.File, requestedDir, resolvedDir string, entry os.DirEntry) (map[string]any, bool) {
		return fastEntryInfoAt(directory, resolvedDir, entry)
	}, query)
}

func (s *Service) List(ctx context.Context, raw string) (map[string]any, *Error) {
	return s.list(ctx, raw, true)
}

func (s *Service) ListWithOptions(ctx context.Context, raw string, includeRepo bool) (map[string]any, *Error) {
	return s.list(ctx, raw, includeRepo)
}

func (s *Service) list(ctx context.Context, raw string, includeRepo bool) (map[string]any, *Error) {
	return s.listWithEntryInfo(ctx, raw, func(directory *os.File, requestedDir, resolvedDir string, entry os.DirEntry) (map[string]any, bool) {
		return s.entryInfoAt(directory, requestedDir, resolvedDir, entry.Name(), includeRepo)
	}, "")
}

func (s *Service) listWithEntryInfo(ctx context.Context, raw string, entryInfo func(*os.File, string, string, os.DirEntry) (map[string]any, bool), nameQuery string) (map[string]any, *Error) {
	directory, requested, resolved, authErr := s.open(raw, true)
	if authErr != nil {
		return nil, authErr
	}
	defer directory.Close()
	nameQuery = strings.TrimFunc(nameQuery, searchWhitespace)
	tokens := prepareFilenameSearchTokens(nameQuery)
	var best rankedIndexHeap
	if nameQuery != "" {
		best = make(rankedIndexHeap, 0, MaxDirectoryEntries)
	}
	truncated := false
	result := make([]map[string]any, 0, MaxDirectoryEntries)
	processEntry := func(entry os.DirEntry) (bool, *Error) {
		select {
		case <-ctx.Done():
			return false, &Error{Status: http.StatusRequestTimeout, Code: "cancelled", MessageKey: "request.error.cancelled", Path: requested, Retryable: true, Message: "directory listing cancelled"}
		default:
		}
		var key searchSortKey
		if nameQuery != "" {
			var matched bool
			key, matched = searchFilenameSortKey(entry.Name(), tokens)
			if !matched {
				return true, nil
			}
			// Once an extra valid row proved truncation, a worse key cannot
			// affect either coverage or the shortlist. Retained rows still
			// pass the ordinary metadata and symlink checks below.
			if truncated && !canRetainRankedIndexEntry(best, key, MaxDirectoryEntries) {
				return true, nil
			}
		}
		row, include := entryInfo(directory, requested, resolved, entry)
		if !include {
			return true, nil
		}
		if nameQuery != "" {
			if len(best) == MaxDirectoryEntries {
				truncated = true
			}
			retainRankedIndexEntry(&best, rankedIndexEntry{key: key, row: row}, MaxDirectoryEntries)
			return true, nil
		}
		if len(result) == MaxDirectoryEntries {
			truncated = true
			return false, nil
		}
		result = append(result, row)
		return true, nil
	}
	if nameQuery == "" {
		entries, err := directory.ReadDir(MaxDirectoryEntries + 1)
		if err != nil && !errors.Is(err, io.EOF) {
			return nil, &Error{Status: http.StatusInternalServerError, Code: "filesystem_error", MessageKey: "fs.error.operationFailed", Path: requested, Retryable: true, Message: err.Error()}
		}
		truncated = len(entries) > MaxDirectoryEntries
		if truncated {
			entries = entries[:MaxDirectoryEntries]
		}
		for _, entry := range entries {
			keepGoing, finderErr := processEntry(entry)
			if finderErr != nil {
				return nil, finderErr
			}
			if !keepGoing {
				break
			}
		}
	} else {
		for {
			entries, err := directory.ReadDir(MaxDirectoryEntries)
			if err != nil && !errors.Is(err, io.EOF) {
				return nil, &Error{Status: http.StatusInternalServerError, Code: "filesystem_error", MessageKey: "fs.error.operationFailed", Path: requested, Retryable: true, Message: err.Error()}
			}
			for _, entry := range entries {
				keepGoing, finderErr := processEntry(entry)
				if finderErr != nil {
					return nil, finderErr
				}
				if !keepGoing {
					break
				}
			}
			if errors.Is(err, io.EOF) {
				break
			}
		}
		for _, candidate := range best {
			result = append(result, candidate.row)
		}
	}
	sort.Slice(result, func(i, j int) bool {
		leftDir := result[i]["kind"] == "dir"
		rightDir := result[j]["kind"] == "dir"
		if leftDir != rightDir {
			return leftDir
		}
		return strings.ToLower(fmt.Sprint(result[i]["name"])) < strings.ToLower(fmt.Sprint(result[j]["name"]))
	})
	var parent any = filepath.Dir(requested)
	if requested == string(filepath.Separator) {
		parent = nil
	}
	return map[string]any{"path": requested, "parent": parent, "entries": result, "truncated": truncated, "entry_limit": MaxDirectoryEntries}, nil
}

// fastEntryInfoAt is intentionally a metadata snapshot.  FastList is the first-paint route: it
// must not reopen every child through the full descriptor authorization chain or inspect Git for
// every directory.  Actions that consume a selected path still re-authorize it through Info or a
// mutation, and the deferred INFO wave supplies repository metadata after the rows are visible.
func fastEntryInfoAt(directory *os.File, resolvedDir string, entry os.DirEntry) (map[string]any, bool) {
	linkInfo, err := entry.Info()
	if err != nil {
		if linkInfo != nil && entry.Type()&os.ModeSymlink != 0 {
			return brokenSymlinkEntry(directory, entry.Name(), linkInfo)
		}
		return nil, false
	}
	isSymlink := linkInfo.Mode()&os.ModeSymlink != 0
	targetInfo := linkInfo
	resolved := filepath.Join(resolvedDir, entry.Name())
	if isSymlink {
		targetInfo, err = statAt(directory, entry.Name())
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return brokenSymlinkEntry(directory, entry.Name(), linkInfo)
			}
			return nil, false
		}
		resolved, err = resolvedChildPath(directory, entry.Name())
		if err != nil {
			return nil, false
		}
		resolved, err = filepath.Abs(resolved)
		if err != nil {
			return nil, false
		}
	}
	kind := "other"
	if targetInfo.IsDir() {
		kind = "dir"
	} else if targetInfo.Mode().IsRegular() {
		kind = "file"
	}
	size := targetInfo.Size()
	if kind == "dir" {
		size = 0
	}
	row := map[string]any{
		"name": entry.Name(), "kind": kind, "size": size, "mtime": linkInfo.ModTime().Unix(),
		"mtime_ns": linkInfo.ModTime().UnixNano(), "is_symlink": isSymlink, "realpath": resolved,
		"file_id": fileID(targetInfo), "file_identity": "id:" + fileID(targetInfo),
	}
	addEntryMetadata(row, linkInfo)
	if isSymlink {
		if target, targetErr := readlinkAt(directory, entry.Name()); targetErr == nil {
			row["symlink_target"] = target
		}
	}
	if kind == "dir" {
		// Match Python's fast listing contract: the descriptor-relative repository marker probe is
		// cheap enough for first paint, while branch/status/history metadata stays in the later INFO
		// wave. Do not mark ordinary directories for enrichment; a large tree otherwise turns one
		// fast listing into an INFO request for every child directory.
		if isSymlink {
			// A symlinked directory needs the full target-aware probe so FastList preserves the
			// existing repository marker contract; ordinary directories take the cheap parent-FD path.
			row["is_repo"] = isRepositoryDescriptor(directory, entry.Name())
		} else {
			row["is_repo"] = isRepositoryMarkerAt(directory, entry.Name())
		}
		if row["is_repo"] == true {
			row["repo_info_deferred"] = true
		}
	}
	return row, true
}

// entryInfoAt consumes a directory entry relative to the directory descriptor that was already
// authorized.  In particular, it never turns the entry name back into an absolute pathname for a
// second authorization/open operation.
func (s *Service) entryInfoAt(directory *os.File, requestedDir, resolvedDir, name string, includeRepo bool) (map[string]any, bool) {
	child, linkInfo, targetInfo, resolved, err := openDescriptorEntry(directory, name)
	if err != nil {
		if linkInfo != nil && linkInfo.Mode()&os.ModeSymlink != 0 && errors.Is(err, os.ErrNotExist) {
			return brokenSymlinkEntry(directory, name, linkInfo)
		}
		return nil, false
	}
	if targetInfo == nil {
		if linkInfo != nil && linkInfo.Mode()&os.ModeSymlink != 0 {
			return brokenSymlinkEntry(directory, name, linkInfo)
		}
		return nil, false
	}
	if child == nil || linkInfo == nil {
		return nil, false
	}
	defer child.Close()
	isSymlink := linkInfo.Mode()&os.ModeSymlink != 0
	actualResolved, resolveErr := resolvedDescriptorPath(child)
	if resolveErr != nil {
		return nil, false
	}
	actualResolved, resolveErr = filepath.Abs(actualResolved)
	if resolveErr != nil {
		return nil, false
	}
	resolved = actualResolved
	kind := "other"
	if targetInfo.IsDir() {
		kind = "dir"
	} else if targetInfo.Mode().IsRegular() {
		kind = "file"
	}
	size := targetInfo.Size()
	if kind == "dir" {
		size = 0
	}
	row := map[string]any{
		"name": name, "kind": kind, "size": size, "mtime": linkInfo.ModTime().Unix(),
		"mtime_ns": linkInfo.ModTime().UnixNano(), "is_symlink": isSymlink, "realpath": resolved,
		"file_id": fileID(targetInfo), "file_identity": "id:" + fileID(targetInfo),
	}
	addEntryMetadata(row, linkInfo)
	if isSymlink {
		if target, targetErr := readlinkAt(directory, name); targetErr == nil {
			row["symlink_target"] = target
		}
	}
	if kind == "dir" {
		row["is_repo"] = isRepositoryDescriptor(directory, name)
		if !includeRepo && row["is_repo"] == true {
			row["repo_info_deferred"] = true
		}
	}
	return row, true
}

func brokenSymlinkEntry(directory *os.File, name string, linkInfo os.FileInfo) (map[string]any, bool) {
	row := map[string]any{"name": name, "kind": "symlink-broken", "size": 0, "mtime": linkInfo.ModTime().Unix(), "mtime_ns": linkInfo.ModTime().UnixNano(), "is_symlink": true}
	addEntryMetadata(row, linkInfo)
	if target, targetErr := readlinkAt(directory, name); targetErr == nil {
		row["symlink_target"] = target
	}
	return row, true
}

func (s *Service) Read(ctx context.Context, raw string, includeGit ...bool) (map[string]any, *Error) {
	file, requested, resolved, authErr := s.open(raw, false)
	if authErr != nil {
		return nil, authErr
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, filesystemError(requested, err)
	}
	if info.Size() > MaxReadBytes {
		return nil, tooLarge(requested, info.Size(), MaxReadBytes)
	}
	data, err := readDescriptorContext(ctx, file, MaxReadBytes)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, cancelled(requested)
		}
		return nil, &Error{Status: http.StatusInternalServerError, Code: "filesystem_error", MessageKey: "fs.error.operationFailed", Path: requested, Retryable: true, Message: err.Error()}
	}
	if len(data) > MaxReadBytes {
		return nil, tooLarge(requested, int64(len(data)), MaxReadBytes)
	}
	if !s.pathStillStable(file, info) {
		return nil, changed(requested)
	}
	if bytesLookBinary(data) {
		return nil, &Error{Status: http.StatusUnsupportedMediaType, Code: "binary", MessageKey: "fs.error.binary", Path: requested, Message: "file appears to be binary"}
	}
	select {
	case <-ctx.Done():
		return nil, &Error{Status: http.StatusRequestTimeout, Code: "cancelled", MessageKey: "request.error.cancelled", Path: requested, Retryable: true, Message: "file read cancelled"}
	default:
	}
	result := map[string]any{"path": requested, "realpath": resolved, "size": info.Size(), "mtime": info.ModTime().Unix(), "mtime_ns": info.ModTime().UnixNano(), "content": string(data), "extension": strings.ToLower(filepath.Ext(requested)), "is_text_extension": isTextPath(requested), "file_id": fileID(info), "file_identity": "id:" + fileID(info), "git_root": "", "git_tracked": false, "git_history": []any{}, "git_has_history": false, "git_enrichment": map[string]any{"available": false, "reason": "deferred"}}
	addEntryMetadata(result, info)
	s.addContentWriteMetadata(result, requested, info)
	if len(includeGit) > 0 && includeGit[0] {
		s.addGitMetadata(ctx, result, requested, resolved, file)
		if ctx.Err() != nil {
			return nil, cancelled(requested)
		}
		if !s.pathStillStable(file, info) {
			return nil, changed(requested)
		}
	}
	return result, nil
}

func (s *Service) Info(ctx context.Context, raw string, includeGit ...bool) (map[string]any, *Error) {
	metadata, err := s.entryMetadata(raw)
	if err != nil {
		return nil, err
	}
	result, legacyErr := s.contentInfo(ctx, raw, includeGit...)
	if legacyErr != nil {
		if ctx.Err() != nil {
			return nil, cancelled(raw)
		}
		metadata["content_info_error"] = legacyErr.Message
		return metadata, nil
	}
	if metadata["is_symlink"] != true && result["file_id"] != metadata["metadata_identity"] {
		return nil, changed(raw)
	}
	metadata["metadata_kind"] = metadata["kind"]
	for key, value := range metadata {
		if metadata["is_symlink"] == true && (key == "kind" || key == "size" || key == "realpath") {
			continue
		}
		result[key] = value
	}
	return result, nil
}

func (s *Service) contentInfo(ctx context.Context, raw string, includeGit ...bool) (map[string]any, *Error) {
	select {
	case <-ctx.Done():
		return nil, &Error{Status: http.StatusRequestTimeout, Code: "cancelled", MessageKey: "request.error.cancelled", Path: raw, Retryable: true, Message: "file info cancelled"}
	default:
	}
	file, requested, resolved, openErr := s.openAny(raw)
	if openErr != nil {
		if openErr.Status != http.StatusNotFound {
			return nil, openErr
		}
		// A broken symlink has no target descriptor to consume. Probe the entry relative to its
		// authorized parent descriptor so this exceptional metadata path does not re-open the raw
		// absolute pathname after authorization.
		requested, _, authErr := s.authorize(raw, true)
		if authErr != nil {
			return nil, authErr
		}
		parentResolved, err := filepath.EvalSymlinks(filepath.Dir(requested))
		if err != nil {
			return nil, openErr
		}
		identities, err := captureResolvedIdentities(parentResolved)
		if err != nil {
			return nil, filesystemError(filepath.Dir(requested), err)
		}
		parent, err := openResolvedDescriptor(parentResolved, true, identities)
		if err != nil {
			return nil, filesystemError(filepath.Dir(requested), err)
		}
		defer parent.Close()
		if s.beforeBrokenSymlinkRecheck != nil {
			s.beforeBrokenSymlinkRecheck()
		}
		child, linkInfo, targetInfo, childResolved, err := openDescriptorEntry(parent, filepath.Base(requested))
		if child != nil {
			defer child.Close()
		}
		if err != nil || linkInfo == nil || linkInfo.Mode()&os.ModeSymlink == 0 || targetInfo != nil {
			return nil, openErr
		}
		return map[string]any{
			"path": requested, "name": filepath.Base(requested), "kind": "symlink-broken", "size": nil,
			"mtime": nil, "mtime_ns": nil, "preview_mime": "", "diff_capable": false, "repo_root": "",
			"git_tracked": false, "git_has_history": false, "relative_path": "", "repo": nil,
			"git_enrichment": map[string]any{"available": false, "reason": "deferred"},
			"realpath":       childResolved,
		}, nil
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, filesystemError(requested, err)
	}
	if info.IsDir() {
		result := map[string]any{"path": requested, "name": filepath.Base(requested), "kind": "dir", "size": nil, "mtime": nil, "mtime_ns": nil, "realpath": resolved, "file_id": fileID(info), "file_identity": "id:" + fileID(info), "preview_mime": "", "diff_capable": false, "repo_root": "", "git_tracked": false, "git_has_history": false, "relative_path": "", "repo": nil, "git_enrichment": map[string]any{"available": false, "reason": "deferred"}}
		if len(includeGit) > 0 && includeGit[0] {
			s.addGitMetadata(ctx, result, requested, resolved, file)
			if ctx.Err() != nil {
				return nil, cancelled(requested)
			}
			if !s.pathStillStable(file, info) {
				return nil, changed(requested)
			}
		}
		return result, nil
	}
	if !info.Mode().IsRegular() {
		return nil, invalid(requested, "path is not a regular file")
	}
	sample, err := readDescriptorContext(ctx, file, 512)
	if err != nil {
		return nil, filesystemError(requested, err)
	}
	preview := sniffContentType(sample, requested)
	diffCapable := info.Size() <= MaxReadBytes && preview == "" && !bytesLookBinary(sample)
	result := map[string]any{"path": requested, "name": filepath.Base(requested), "kind": "file", "size": info.Size(), "mtime": info.ModTime().Unix(), "mtime_ns": info.ModTime().UnixNano(), "realpath": resolved, "file_id": fileID(info), "file_identity": "id:" + fileID(info), "preview_mime": preview, "diff_capable": diffCapable, "repo_root": "", "git_tracked": false, "git_has_history": false, "relative_path": "", "repo": nil, "git_enrichment": map[string]any{"available": false, "reason": "deferred"}}
	if len(includeGit) > 0 && includeGit[0] {
		s.addGitMetadata(ctx, result, requested, resolved, file)
		if ctx.Err() != nil {
			return nil, cancelled(requested)
		}
		if !s.pathStillStable(file, info) {
			return nil, changed(requested)
		}
	} else if !s.pathStillStable(file, info) {
		return nil, changed(requested)
	}
	return result, nil
}

// HTMLPreview returns a sandboxed document matching the Python preview owner. The source is
// escaped before it enters srcdoc, and the iframe has no same-origin capability.
func (s *Service) HTMLPreview(ctx context.Context, raw, locale string, transferLimit ...int64) ([]byte, *Error) {
	extension := strings.ToLower(filepath.Ext(raw))
	if extension != ".html" && extension != ".htm" {
		return nil, &Error{Status: http.StatusBadRequest, Code: "invalid_request", MessageKey: "fs.error.htmlFileRequired", Path: raw, Message: "path must be an HTML file"}
	}
	maxBytes := int64(MaxRawBytes)
	if len(transferLimit) > 0 && transferLimit[0] > 0 {
		maxBytes = transferLimit[0]
	}
	data, _, _, finderErr := s.Raw(ctx, raw, maxBytes)
	if finderErr != nil {
		return nil, finderErr
	}
	code := strings.TrimSpace(strings.SplitN(locale, ",", 2)[0])
	if code == "" {
		code = "en"
	}
	for index, value := range code {
		if !(value == '-' || value == '_' || value >= 'a' && value <= 'z' || value >= 'A' && value <= 'Z') || index > 15 {
			code = "en"
			break
		}
	}
	direction := "ltr"
	if strings.HasPrefix(strings.ToLower(code), "ar") {
		direction = "rtl"
	}
	title := html.EscapeString(filepath.Base(raw))
	if title == "" || title == "." {
		title = "HTML Preview"
	}
	escapedSource := html.EscapeString(string(data))
	document := fmt.Sprintf(`<!doctype html>
<html lang="%s" dir="%s">
<head>
  <meta charset="utf-8">
  <title>%s</title>
  <style>
    html, body, iframe { width: 100%%; height: 100%%; margin: 0; border: 0; background: #fff; }
    iframe { display: block; }
  </style>
</head>
<body>
  <iframe title="%s" sandbox="allow-scripts allow-forms allow-popups" srcdoc="%s"></iframe>
</body>
</html>`, html.EscapeString(code), direction, title, title, escapedSource)
	return []byte(document), nil
}

func (s *Service) Raw(ctx context.Context, raw string, maxBytes int64) ([]byte, string, string, *Error) {
	if maxBytes <= 0 {
		maxBytes = MaxRawBytes
	}
	file, requested, _, authErr := s.open(raw, false)
	if authErr != nil {
		return nil, "", "", authErr
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, "", "", filesystemError(requested, err)
	}
	if info.Size() > maxBytes {
		return nil, "", "", tooLarge(requested, info.Size(), maxBytes)
	}
	data, err := readDescriptorContext(ctx, file, maxBytes)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, "", "", cancelled(requested)
		}
		return nil, "", "", &Error{Status: http.StatusInternalServerError, Code: "filesystem_error", MessageKey: "fs.error.operationFailed", Path: requested, Retryable: true, Message: err.Error()}
	}
	if int64(len(data)) > maxBytes {
		return nil, "", "", tooLarge(requested, int64(len(data)), maxBytes)
	}
	if !s.pathStillStable(file, info) {
		return nil, "", "", changed(requested)
	}
	select {
	case <-ctx.Done():
		return nil, "", "", &Error{Status: http.StatusRequestTimeout, Code: "cancelled", MessageKey: "request.error.cancelled", Path: requested, Retryable: true, Message: "raw read cancelled"}
	default:
	}
	contentType := mime.TypeByExtension(strings.ToLower(filepath.Ext(requested)))
	if contentType == "" {
		contentType = http.DetectContentType(data)
	}
	if contentType == "application/octet-stream" && len(data) == 0 {
		contentType = "application/octet-stream"
	}
	return data, contentType, filepath.Base(requested), nil
}

func (s *Service) RawRange(ctx context.Context, raw string, maxBytes, start, end int64) ([]byte, string, string, int64, *Error) {
	if start < 0 || end < start {
		return nil, "", "", 0, invalid(raw, "invalid byte range")
	}
	if maxBytes <= 0 {
		maxBytes = MaxRawBytes
	}
	file, requested, _, authErr := s.open(raw, false)
	if authErr != nil {
		return nil, "", "", 0, authErr
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, "", "", 0, filesystemError(requested, err)
	}
	if info.Size() > maxBytes {
		return nil, "", "", info.Size(), tooLarge(requested, info.Size(), maxBytes)
	}
	if start >= info.Size() && info.Size() > 0 {
		return nil, "", "", info.Size(), &Error{Status: http.StatusRequestedRangeNotSatisfiable, Code: "range_not_satisfiable", MessageKey: "fs.error.rangeNotSatisfiable", Path: requested, Message: "byte range is outside the file"}
	}
	if info.Size() == 0 {
		return nil, "", "", info.Size(), &Error{Status: http.StatusRequestedRangeNotSatisfiable, Code: "range_not_satisfiable", MessageKey: "fs.error.rangeNotSatisfiable", Path: requested, Message: "byte range is outside the file"}
	} else if end >= info.Size() {
		end = info.Size() - 1
	}
	length := int64(0)
	if end >= start {
		length = end - start + 1
		if _, err := file.Seek(start, io.SeekStart); err != nil {
			return nil, "", "", info.Size(), filesystemError(requested, err)
		}
	}
	data := make([]byte, length)
	if length > 0 {
		if err := readFullDescriptorContext(ctx, file, data); err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return nil, "", "", info.Size(), cancelled(requested)
			}
			return nil, "", "", info.Size(), filesystemError(requested, err)
		}
	}
	if !s.pathStillStable(file, info) {
		return nil, "", "", info.Size(), changed(requested)
	}
	select {
	case <-ctx.Done():
		return nil, "", "", info.Size(), cancelled(requested)
	default:
	}
	contentType := mime.TypeByExtension(strings.ToLower(filepath.Ext(requested)))
	if contentType == "" {
		contentType = http.DetectContentType(data)
	}
	return data, contentType, filepath.Base(requested), info.Size(), nil
}

func (s *Service) WatchRoots(ctx context.Context, payload map[string]any) (map[string]any, *Error) {
	clientID, _ := payload["client_id"].(string)
	if clientID == "" {
		clientID = "legacy"
	}
	roots, err := stringList(payload["roots"], MaxWatchRoots)
	if err != nil {
		return nil, invalid("", err.Error())
	}
	searchRoots, err := stringList(payload["search_roots"], MaxWatchRoots)
	if err != nil {
		return nil, invalid("", err.Error())
	}
	normalizedSearchRoots := make([]string, 0, len(searchRoots))
	for _, raw := range searchRoots {
		requested, _, authErr := s.authorize(raw, false)
		if authErr != nil {
			if authErr.Status == http.StatusNotFound && s.retainedOpenFileWatchPath(clientID, raw, true) {
				continue
			}
			return nil, authErr
		}
		normalizedSearchRoots = append(normalizedSearchRoots, requested)
	}
	searchRoots = normalizedSearchRoots
	files, err := stringList(payload["files"], MaxWatchFiles)
	if err != nil {
		return nil, invalid("", err.Error())
	}
	normalized := make([]string, 0, len(roots))
	rootScopes := make([]openFileScope, 0, len(roots))
	omittedRoots := map[string]bool{}
	for _, raw := range roots {
		requested, resolved, authErr := s.authorize(raw, false)
		if authErr != nil {
			if authErr.Status == http.StatusNotFound && s.retainedOpenFileWatchPath(clientID, raw, true) {
				omittedRoots[filepath.Clean(raw)] = true
				continue
			}
			return nil, authErr
		}
		normalized = append(normalized, requested)
		rootScopes = append(rootScopes, openFileScope{path: requested, resolved: resolved})
	}
	normalizedFiles := make([]string, 0, len(files))
	for _, raw := range files {
		requested, _, authErr := s.authorize(raw, true)
		if authErr != nil {
			// Parent relocation can remove hot paths while retained documents
			// still need their lease and reconnect snapshot.
			if authErr.Status == http.StatusNotFound && s.retainedOpenFileWatchPath(clientID, raw, false) {
				continue
			}
			return nil, authErr
		}
		normalizedFiles = append(normalizedFiles, requested)
	}
	files = normalizedFiles
	watchPayload, payloadErr := s.normalizeWatchPayload(payload, normalized, files, omittedRoots)
	if payloadErr != nil {
		return nil, payloadErr
	}
	if err := ctx.Err(); err != nil {
		return nil, cancelled("")
	}
	signaturePaths := watchSignaturePaths(normalized, files, watchPayload.BackgroundFiles)
	signatures := make(map[string]string, len(signaturePaths))
	s.mu.Lock()
	for pending := s.watches[clientID].Admission; pending != nil && pending.done != nil; pending = s.watches[clientID].Admission {
		s.mu.Unlock()
		select {
		case <-pending.done:
		case <-ctx.Done():
			return nil, cancelled("")
		}
		s.mu.Lock()
	}
	if ctx.Err() != nil {
		s.mu.Unlock()
		return nil, cancelled("")
	}
	s.pruneExpiredReservationsLocked(time.Now())
	installed, exists := s.watches[clientID]
	previous, hadPrevious := installed.committed()
	hadPrevious = hadPrevious && exists
	for _, path := range signaturePaths {
		if signature, exists := installed.Signatures[path]; exists {
			signatures[path] = signature
		}
	}
	activeClients := 0
	activeRoots := 0
	activeFiles := 0
	for existingID, record := range s.watches {
		if existingID != clientID && !s.disconnectedWatchLocked(existingID, record) {
			activeClients++
			committed, _ := record.committed()
			// A tentative reduction cannot make room until it can no longer roll back.
			activeRoots += max(len(record.Roots), len(committed.Roots))
			activeFiles += max(len(record.Files)+len(record.BackgroundFiles), len(committed.Files)+len(committed.BackgroundFiles))
		}
	}
	if !hadPrevious && activeClients >= maxActiveWatchClients {
		s.mu.Unlock()
		return nil, watchCapacityExceeded("watch client capacity exceeded")
	}
	if activeRoots+len(normalized) > maxActiveWatchRoots {
		s.mu.Unlock()
		return nil, watchCapacityExceeded("watch root capacity exceeded")
	}
	if activeFiles+len(files)+len(watchPayload.BackgroundFiles) > maxActiveWatchFiles {
		s.mu.Unlock()
		return nil, watchCapacityExceeded("watch file capacity exceeded")
	}
	admission := installed.Admission
	if admission == nil {
		admission = &watchAdmission{}
		if hadPrevious {
			admission.previous = &previous
		}
		if !hadPrevious || !previous.DisconnectedAt.IsZero() {
			// Let same-client requests wait for a new or reconnecting lease
			// to settle. Ordinary active updates can still supersede.
			admission.done = make(chan struct{})
			defer close(admission.done)
		}
	}
	// Journal changes from the installed demand. The committed record is
	// the rollback and capacity baseline for competing registrations.
	removedRoots := removedWatchRoots(installed.Roots, normalized)
	rootsChanged := exists && !sameWatchRoots(installed.Roots, normalized)
	now := time.Now()
	s.watchGeneration++
	generation := s.watchGeneration
	s.watches[clientID] = watchRecord{
		OpenFiles: previous.OpenFiles, Roots: normalized, RootScopes: rootScopes, SearchRoots: searchRoots, SignaturePaths: signaturePaths, Files: files, BackgroundFiles: watchPayload.BackgroundFiles,
		RootSurfacesVersion: watchPayload.RootSurfacesVersion, RootSurfaces: watchPayload.RootSurfaces, ContextItems: watchPayload.ContextItems,
		SessionFiles: watchPayload.SessionFiles, ActivitySummary: watchPayload.ActivitySummary,
		Signatures: signatures, UpdatedAt: now, ExpiresAt: now.Add(watchLeaseDuration), Admission: admission, Generation: generation,
	}
	s.mu.Unlock()
	if err := s.reconfigureNative(ctx, false); err != nil {
		s.mu.Lock()
		current, exists := s.watches[clientID]
		if exists && current.Generation == generation {
			if hadPrevious {
				s.watches[clientID] = previous
			} else {
				delete(s.watches, clientID)
			}
		}
		s.mu.Unlock()
		// SetRoots may have applied a partial registration before observing cancellation. Restore
		// the native state for the surviving watch set before returning the cancelled request.
		_ = s.reconfigureNative(context.Background(), true)
		s.notifyDemandChanged()
		return nil, cancelled("")
	}
	s.establishWatchBaselines(ctx, clientID, generation)
	s.mu.Lock()
	s.pruneExpiredReservationsLocked(time.Now())
	// Registration can yield to a newer request for this client. Only the surviving
	// generation may journal removals or publish a root replacement.
	current, exists := s.watches[clientID]
	ownsGeneration := exists && current.Generation == generation
	if !ownsGeneration {
		removedRoots = []string{}
	}
	var rootChangePayload map[string]any

	if ownsGeneration {
		refs, openErr := s.registerOpenFilesLocked(ctx, clientID, payload["open_files"])
		if openErr != nil {
			if hadPrevious {
				s.watches[clientID] = previous
			} else {
				delete(s.watches, clientID)
			}
			s.releaseUnusedOpenFilesLocked()
			s.mu.Unlock()
			_ = s.reconfigureNative(context.Background(), true)
			s.notifyDemandChanged()
			return nil, openErr
		}
		current.OpenFiles = refs
		current.Admission = nil
		s.watches[clientID] = current
		s.releaseUnusedOpenFilesLocked()
	}
	if ownsGeneration && rootsChanged {
		s.revision++
		changedRoots := append(append([]string{}, installed.Roots...), normalized...)
		changedRoots = uniqueWatchPaths(changedRoots)
		s.changes = append(s.changes, watchChange{revision: s.revision, paths: changedRoots, removedRoots: append([]string(nil), removedRoots...)})
		if len(s.changes) > watchHistoryLimit {
			s.changes = s.changes[len(s.changes)-watchHistoryLimit:]
		}
		rootChangePayload = map[string]any{
			"paths": changedRoots, "roots": normalized, "removed_roots": removedRoots,
			"client_id": clientID, "reason": "watch-roots-replaced", "token": s.watchTokenLocked(), "revision": s.revision,
		}
	}
	// Respond with the surviving registration even when this request was superseded.
	result := map[string]any{
		"ok": true, "roots": append([]string{}, current.Roots...), "files": append([]string{}, current.Files...),
		"background_files": append([]string{}, current.BackgroundFiles...), "removed_roots": removedRoots,
		"root_surfaces_version": current.RootSurfacesVersion, "root_surfaces": append([]map[string]any{}, current.RootSurfaces...),
		"context_items": append([]map[string]any{}, current.ContextItems...), "session_files": append([]map[string]any{}, current.SessionFiles...),
		"activity_summary": map[string]any{},
		"open_files":       s.openFileSnapshotLocked(current.OpenFiles),
	}
	result["mode"] = s.watchModeLocked()
	result["ttl_seconds"] = int(watchLeaseDuration / time.Second)
	result["watch_token"] = s.watchTokenLocked()
	result["revision"] = s.revision
	result["watch_status"] = s.watchStatusPayloadLocked()
	result["watch_degraded"] = s.nativeStatus.degraded
	result["watch_degradation_reason"] = s.nativeStatus.reason
	s.mu.Unlock()
	s.notifyDemandChanged()
	if rootChangePayload != nil && s.publish != nil {
		_ = s.publish("fs_changed", rootChangePayload)
		_ = s.publish("files_changed", rootChangePayload)
	}
	return result, nil
}

func sameWatchRoots(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	for index, value := range left {
		if value != right[index] {
			return false
		}
	}
	return true
}

func removedWatchRoots(previous, current []string) []string {
	currentSet := make(map[string]struct{}, len(current))
	for _, root := range current {
		currentSet[root] = struct{}{}
	}
	removed := make([]string, 0)
	for _, root := range previous {
		if _, present := currentSet[root]; !present {
			removed = append(removed, root)
		}
	}
	return removed
}

func uniqueWatchPaths(paths []string) []string {
	seen := make(map[string]struct{}, len(paths))
	unique := make([]string, 0, len(paths))
	for _, path := range paths {
		if path == "" {
			continue
		}
		if _, present := seen[path]; present {
			continue
		}
		seen[path] = struct{}{}
		unique = append(unique, path)
	}
	return unique
}

// Keep every explicit root and file because a recursive signature can truncate; deduplicate only
// exact paths before the request and polling loop compute the same signature set.
func watchSignaturePaths(roots, files, backgroundFiles []string) []string {
	paths := append([]string(nil), roots...)
	paths = append(paths, files...)
	paths = append(paths, backgroundFiles...)
	paths = uniqueWatchPaths(paths)
	sort.Strings(paths)
	return paths
}

func (s *Service) WatchDiff(ctx context.Context, since string, forceFull bool) (map[string]any, *Error) {
	s.pruneExpiredWatches(time.Now())
	if err := ctx.Err(); err != nil {
		return nil, cancelled("")
	}
	s.mu.Lock()
	epoch := s.epoch
	oldRevision, oldEpoch, validToken := parseWatchToken(since)
	full := forceFull || since == "" || !validToken || oldEpoch != epoch
	if !full && len(s.changes) > 0 && oldRevision < s.changes[0].revision-1 {
		full = true
	}
	changed := make([]string, 0)
	removedRoots := make([]string, 0)
	if !full {
		seen := map[string]bool{}
		seenRemovedRoots := map[string]bool{}
		for _, change := range s.changes {
			if change.revision <= oldRevision {
				continue
			}
			for _, path := range change.paths {
				if !seen[path] {
					seen[path] = true
					changed = append(changed, path)
				}
			}
			for _, root := range change.removedRoots {
				if !seenRemovedRoots[root] {
					seenRemovedRoots[root] = true
					removedRoots = append(removedRoots, root)
				}
			}
		}
	}
	watchRoots := make([]string, 0)
	watchFiles := make([]string, 0)
	seenRoots := map[string]bool{}
	seenFiles := map[string]bool{}
	for _, record := range s.watches {
		for _, path := range record.Roots {
			if !seenRoots[path] {
				seenRoots[path] = true
				watchRoots = append(watchRoots, path)
			}
		}
		for _, path := range record.Files {
			if !seenFiles[path] {
				seenFiles[path] = true
				watchFiles = append(watchFiles, path)
			}
		}
		for _, path := range record.BackgroundFiles {
			if !seenFiles[path] {
				seenFiles[path] = true
				watchFiles = append(watchFiles, path)
			}
		}
	}
	token := s.watchTokenLocked()
	s.mu.Unlock()
	sort.Strings(watchRoots)
	sort.Strings(watchFiles)
	if full {
		changed = append([]string(nil), watchRoots...)
	}
	if !full && len(changed) == 0 {
		s.mu.Lock()
		watchStatus := s.watchStatusPayloadLocked()
		watchDegraded := s.nativeStatus.degraded
		watchReason := s.nativeStatus.reason
		s.mu.Unlock()
		return map[string]any{"ok": true, "token": token, "watch_token": token, "mode": "delta", "directories": []any{}, "files": []any{}, "removed_paths": []string{}, "removed_roots": []string{}, "refresh": false, "change_summary": map[string]any{"paths_changed": 0, "roots_changed": 0}, "watch_status": watchStatus, "watch_degraded": watchDegraded, "watch_degradation_reason": watchReason}, nil
	}
	directories := make([]any, 0)
	directoryPaths := map[string]bool{}
	if full {
		for _, root := range watchRoots {
			directoryPaths[root] = true
		}
	} else {
		for _, path := range changed {
			if seenRoots[path] {
				directoryPaths[path] = true
				continue
			}
			directoryPaths[filepath.Dir(path)] = true
		}
	}
	for path := range directoryPaths {
		select {
		case <-ctx.Done():
			return nil, cancelled(path)
		default:
		}
		payload, finderErr := s.FastList(ctx, path)
		if finderErr != nil {
			if finderErr.Status == http.StatusNotFound {
				continue
			}
			return nil, finderErr
		}
		directories = append(directories, map[string]any{"path": path, "data": payload, "ok": true, "status": http.StatusOK})
	}
	sort.Slice(directories, func(i, j int) bool {
		return fmt.Sprint(directories[i].(map[string]any)["path"]) < fmt.Sprint(directories[j].(map[string]any)["path"])
	})
	files := make([]any, 0)
	filePaths := watchFiles
	if !full {
		filePaths = filePaths[:0]
		for _, path := range watchFiles {
			for _, changedPath := range changed {
				if path == changedPath {
					filePaths = append(filePaths, path)
					break
				}
			}
		}
	}
	for _, path := range filePaths {
		signature, signatureErr := s.watchSignature(ctx, path)
		if signatureErr != nil {
			return nil, signatureErr
		}
		files = append(files, map[string]any{"path": path, "signature": signature})
	}
	removed := make([]string, 0)
	for _, path := range changed {
		// Absence needs the exact descriptor open, not a recursive content
		// signature of every watched directory from every client.
		file, _, _, finderErr := s.openAny(path)
		if finderErr == nil {
			file.Close()
		} else if finderErr.Status == http.StatusNotFound {
			removed = append(removed, path)
		}
	}
	s.mu.Lock()
	watchStatus := s.watchStatusPayloadLocked()
	watchDegraded := s.nativeStatus.degraded
	watchReason := s.nativeStatus.reason
	s.mu.Unlock()
	return map[string]any{"ok": true, "token": token, "watch_token": token, "mode": map[bool]string{true: "full", false: "delta"}[full], "directories": directories, "files": files, "removed_paths": removed, "removed_roots": removedRoots, "refresh": full, "change_summary": map[string]any{"paths_changed": len(changed), "roots_changed": len(directoryPaths), "full": full}, "watch_status": watchStatus, "watch_degraded": watchDegraded, "watch_degradation_reason": watchReason}, nil
}

func (s *Service) watchTokenLocked() string { return fmt.Sprintf("%s:%d", s.epoch, s.revision) }

func parseWatchToken(value string) (uint64, string, bool) {
	parts := strings.Split(value, ":")
	if len(parts) != 2 || parts[0] == "" {
		return 0, "", false
	}
	revision, err := strconv.ParseUint(parts[1], 10, 64)
	return revision, parts[0], err == nil
}

func (s *Service) watchSignature(ctx context.Context, raw string) ([]any, *Error) {
	file, requested, _, finderErr := s.openAny(raw)
	if finderErr != nil {
		if finderErr.Status == http.StatusNotFound {
			// WatchDiff supplies an already registered path. Its parent may
			// also have disappeared; reporting absence needs no new authorization.
			return []any{filepath.Clean(raw), "missing"}, nil
		}
		return nil, finderErr
	}
	defer file.Close()
	return s.descriptorWatchSignature(ctx, file, requested), nil
}

func (s *Service) WatchSignature(ctx context.Context, raw string) ([]any, *Error) {
	file, requested, _, finderErr := s.openAny(raw)
	if finderErr != nil {
		return nil, finderErr
	}
	defer file.Close()
	if err := ctx.Err(); err != nil {
		return nil, cancelled(requested)
	}
	return s.descriptorWatchSignature(ctx, file, requested), nil
}

func (s *Service) watchLoop() {
	defer close(s.done)
	ticker := time.NewTicker(watchPollInterval)
	defer ticker.Stop()
	var nativeEvents <-chan nativeWatchEvent
	var lastFallbackPoll time.Time
	var lastOpenFilePoll time.Time
	if s.native != nil {
		nativeEvents = s.native.Events()
	}
	for {
		select {
		case <-s.stop:
			return
		case <-ticker.C:
			now := time.Now()
			s.pruneExpiredWatches(now)
			if lastOpenFilePoll.IsZero() || now.Sub(lastOpenFilePoll) >= time.Second {
				s.reconcileOpenFiles()
				lastOpenFilePoll = now
			}
			mode := s.pollingFallbackMode()
			if mode.interval > 0 && (lastFallbackPoll.IsZero() || now.Sub(lastFallbackPoll) >= mode.interval) {
				if mode.uncoveredOnly {
					s.pollUncoveredWatches()
				} else {
					s.pollWatches()
				}
				lastFallbackPoll = now
			} else if mode.interval == 0 {
				lastFallbackPoll = time.Time{}
			}
		case event, ok := <-nativeEvents:
			if !ok {
				s.markNativeEventStreamClosed()
				nativeEvents = nil
				continue
			}
			s.handleNativeEvent(event)
		}
	}
}

type watchFallbackMode struct {
	interval      time.Duration
	uncoveredOnly bool
}

func (s *Service) pollingFallbackMode() watchFallbackMode {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.nativeStatus.available {
		return watchFallbackMode{interval: watchPollInterval}
	}
	if s.nativeStatus.degraded {
		_, scoped := s.native.(scopedNativeWatchController)
		return watchFallbackMode{interval: watchDegradedPollInterval, uncoveredOnly: scoped && !s.nativeEventsClosed}
	}
	for _, record := range s.watches {
		for _, path := range record.SignaturePaths {
			if !s.pathNativelyCoveredLocked(path) {
				return watchFallbackMode{interval: watchPollInterval, uncoveredOnly: true}
			}
		}
	}
	return watchFallbackMode{}
}

func watchPathCoveredByRoots(path string, roots []string) bool {
	for _, root := range roots {
		if path == root || strings.HasPrefix(path, root+string(os.PathSeparator)) {
			return true
		}
	}
	return false
}

func (s *Service) markNativeEventStreamClosed() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nativeEventsClosed = true
	if s.nativeStatus.available && !s.nativeStatus.degraded {
		s.nativeStatus.degraded = true
		s.nativeStatus.reason = "native-event-stream-closed"
	}
}

func (s *Service) handleNativeEvent(event nativeWatchEvent) {
	if watcher, ok := s.native.(interface{ Status() nativeWatchStatus }); ok {
		s.nativeMu.Lock()
		status := watcher.Status()
		s.mu.Lock()
		if !s.nativeEventsClosed {
			s.nativeStatus = status
		}
		s.mu.Unlock()
		s.nativeMu.Unlock()
	}
	s.mu.Lock()
	roots := s.activeWatchRootsLocked()
	if event.overflow && event.root == "" {
		for root := range s.activeNativeScopesLocked() {
			roots = append(roots, root)
		}
	}
	paths := make([]string, 0, 1)
	if event.overflow {
		if event.root != "" {
			paths = append(paths, event.root)
		} else {
			paths = append(paths, roots...)
		}
	} else if event.path != "" {
		if s.eventDemandedLocked(event.path) {
			paths = append(paths, event.path)
		}
	}
	s.mu.Unlock()
	if len(paths) == 0 {
		return
	}
	reason := "native-event"
	if event.overflow {
		reason = "native-overflow"
	}
	s.reconcileOpenFiles()
	s.recordChange(paths, reason)
	// The native watcher admits newly created directories while consuming the event. Rebuilding
	// every registration for ordinary file changes makes a high-churn tree spend its event reader
	// doing repeated full walks; overflow is the explicit signal that requires reconciliation.
	if event.overflow {
		if scoped, ok := s.native.(interface{ InvalidateRoot(string) }); ok && event.root != "" {
			scoped.InvalidateRoot(event.root)
			s.mu.Lock()
			s.nativeRoots = nil
			s.mu.Unlock()
			_ = s.reconfigureNative(context.Background(), false)
		} else {
			s.reconfigureNative(context.Background(), true)
		}
	}
}

func (s *Service) pollWatches() {
	s.pollWatchesFiltered(false)
}

func (s *Service) pollUncoveredWatches() {
	s.pollWatchesFiltered(true)
}

func (s *Service) pollWatchesFiltered(uncoveredOnly bool) {
	pprof.SetGoroutineLabels(pprof.WithLabels(context.Background(), pprof.Labels("phase", "signature-polling")))
	defer pprof.SetGoroutineLabels(context.Background())
	s.mu.Lock()
	snapshots := make(map[string]watchRecord, len(s.watches))
	for clientID, record := range s.watches {
		signatures := make(map[string]string, len(record.Signatures))
		for path, signature := range record.Signatures {
			signatures[path] = signature
		}
		record.Signatures = signatures
		snapshots[clientID] = record
	}
	s.mu.Unlock()
	events := make([]map[string]any, 0)
	sharedSignatures := map[string]string{}
	for clientID, record := range snapshots {
		changedPaths := []string{}
		for _, path := range record.SignaturePaths {
			if uncoveredOnly && s.pathNativelyCovered(path) {
				continue
			}
			key := path
			for _, root := range record.Roots {
				if root == path && !recursiveWatchRoot(record, root) {
					key += "\x00listing"
					break
				}
			}
			signature, scanned := sharedSignatures[key]
			if !scanned {
				signature = s.watchPathSignature(s.watchContext, path, record)
				sharedSignatures[key] = signature
			}
			if previous := record.Signatures[path]; previous != signature {
				record.Signatures[path] = signature
				changedPaths = append(changedPaths, path)
			}
		}
		if len(changedPaths) == 0 {
			continue
		}
		s.mu.Lock()
		current, exists := s.watches[clientID]
		if !exists || !current.UpdatedAt.Equal(record.UpdatedAt) {
			s.mu.Unlock()
			continue
		}
		current.Signatures = record.Signatures
		s.watches[clientID] = current
		s.revision++
		s.changes = append(s.changes, watchChange{revision: s.revision, paths: append([]string(nil), changedPaths...)})
		if len(s.changes) > watchHistoryLimit {
			s.changes = s.changes[len(s.changes)-watchHistoryLimit:]
		}
		events = append(events, map[string]any{"paths": changedPaths, "roots": current.Roots, "client_id": clientID, "reason": "filesystem-change", "token": s.watchTokenLocked(), "revision": s.revision})
		s.mu.Unlock()
	}
	if s.publish == nil {
		return
	}
	for _, payload := range events {
		if err := s.publish("fs_changed", payload); err == nil {
			_ = s.publish("files_changed", payload)
		}
	}
}

func (s *Service) activeWatchRootsLocked() []string {
	seen := map[string]bool{}
	roots := make([]string, 0)
	for _, record := range s.watches {
		for _, root := range record.Roots {
			if !seen[root] {
				seen[root] = true
				roots = append(roots, root)
			}
		}
	}
	sort.Strings(roots)
	return roots
}

func (s *Service) removeWatchLocked(clientID string) {
	delete(s.watches, clientID)
	for id, review := range s.reviews {
		if review.client == clientID {
			delete(s.reviews, id)
		}
	}
	s.watchGeneration++
}

func watchCapacityExceeded(message string) *Error {
	return &Error{Status: http.StatusTooManyRequests, Code: "watch_capacity_exceeded", MessageKey: "fs.error.watchCapacity", Retryable: true, Message: message}
}

func (s *Service) pruneExpiredReservationsLocked(now time.Time) {
	// Released leases have no native scopes to reconfigure. Leave hot
	// watch expiry to the regular sweeper, which also updates those scopes.
	if s.pruneExpiredWatchesLocked(now, true) {
		s.releaseUnusedOpenFilesLocked()
		s.notifyDemandChanged()
	}
}

func (s *Service) pruneExpiredWatchesLocked(now time.Time, reservationsOnly bool) bool {
	removed := false
	for clientID, record := range s.watches {
		if (!reservationsOnly || !record.DisconnectedAt.IsZero()) && !record.ExpiresAt.IsZero() && !record.ExpiresAt.After(now) {
			s.removeWatchLocked(clientID)
			removed = true
		}
	}
	return removed
}

func (s *Service) pruneExpiredWatches(now time.Time) {
	s.mu.Lock()
	removed := s.pruneExpiredWatchesLocked(now, false)
	s.releaseUnusedOpenFilesLocked()
	s.mu.Unlock()
	if removed {
		s.notifyDemandChanged()
		s.reconfigureNative(context.Background(), false)
	}
}

func (s *Service) reconfigureNative(ctx context.Context, force bool) error {
	pprof.SetGoroutineLabels(pprof.WithLabels(ctx, pprof.Labels("phase", "watch-registration")))
	defer pprof.SetGoroutineLabels(context.Background())
	if s.native == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithCancel(ctx)
	stopCancellation := context.AfterFunc(s.watchContext, cancel)
	defer func() { stopCancellation(); cancel() }()
	if err := s.nativeMu.LockContext(ctx, s.stop); err != nil {
		return err
	}
	defer s.nativeMu.Unlock()
	s.mu.Lock()
	if s.nativeEventsClosed {
		s.mu.Unlock()
		return nil
	}
	roots := s.activeWatchRootsLocked()
	scopes := s.activeNativeScopesLocked()
	status := s.nativeStatus
	changed := !sameWatchRoots(s.nativeRoots, roots) || !sameNativeScopes(s.nativeScopes, scopes)
	s.mu.Unlock()
	if !force && !changed && status.available {
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		return nil
	}
	if scoped, ok := s.native.(scopedNativeWatchController); ok {
		status = scoped.SetScopes(ctx, scopes, force)
	} else {
		status = s.native.SetRoots(ctx, roots)
	}
	s.mu.Lock()
	if s.nativeEventsClosed {
		status.degraded = true
		status.reason = "native-event-stream-closed"
	}
	s.nativeStatus = status
	s.registrationRebuilds++
	s.nativeRoots = append([]string(nil), roots...)
	s.nativeScopes = scopes
	s.mu.Unlock()
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	return nil
}

func (s *Service) watchModeLocked() string {
	if s.nativeStatus.available && !s.nativeStatus.degraded {
		return "native"
	}
	if s.nativeStatus.available {
		return "native-degraded"
	}
	return "polling-fallback"
}

func (s *Service) committedWatchClientsLocked() int {
	count := 0
	for _, record := range s.watches {
		if !record.pendingNewClient() {
			count++
		}
	}
	return count
}

func (s *Service) watchStatusPayloadLocked() map[string]any {
	return map[string]any{
		"available":             s.nativeStatus.available,
		"degraded":              s.nativeStatus.degraded,
		"reason":                s.nativeStatus.reason,
		"registrations":         s.nativeStatus.registrations,
		"uncovered_paths":       s.nativeStatus.uncovered,
		"directories_visited":   s.nativeStatus.directoriesVisited,
		"signature_scans":       s.signatureScans,
		"registration_rebuilds": s.registrationRebuilds,
		"lease_seconds":         int(watchLeaseDuration / time.Second),
		"active_clients":        s.committedWatchClientsLocked(),
		"active_roots":          len(s.activeWatchRootsLocked()),
	}
}

func (s *Service) recordChange(paths []string, reason string) {
	unique := make([]string, 0, len(paths))
	seen := map[string]bool{}
	for _, path := range paths {
		if path != "" && !seen[path] {
			seen[path] = true
			unique = append(unique, path)
		}
	}
	if len(unique) == 0 {
		return
	}
	generations := make(map[string]string, len(unique))
	for _, path := range unique {
		generation, known := watchChangeGeneration(path)
		if !known {
			generations = nil
			break
		}
		generations[path] = generation
	}
	s.mu.Lock()
	now := time.Now()
	if generations != nil && !s.lastChangeAt.IsZero() && now.Sub(s.lastChangeAt) <= watchEventCoalesceWindow && maps.Equal(generations, s.lastChangeGenerations) {
		s.mu.Unlock()
		return
	}
	s.revision++
	s.changes = append(s.changes, watchChange{revision: s.revision, paths: unique})
	if len(s.changes) > watchHistoryLimit {
		s.changes = s.changes[len(s.changes)-watchHistoryLimit:]
	}
	s.lastChangeAt = now
	s.lastChangeGenerations = generations
	payload := map[string]any{"paths": unique, "reason": reason, "token": s.watchTokenLocked(), "revision": s.revision}
	s.mu.Unlock()
	if s.publish != nil {
		_ = s.publish("fs_changed", payload)
		_ = s.publish("files_changed", payload)
	}
}

func watchChangeGeneration(path string) (string, bool) {
	stamp := func(info os.FileInfo) (string, bool) {
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || info.IsDir() {
			// A directory's own metadata cannot establish that its descendants
			// stayed unchanged. Overflow/root invalidations must reach readers.
			return "", false
		}
		return fmt.Sprintf("%v:%d", identityFor(info), statCTime(stat)), true
	}
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "missing", true
	}
	if err != nil {
		return "", false
	}
	generation, known := stamp(info)
	if !known || info.Mode()&os.ModeSymlink == 0 {
		return generation, known
	}
	target, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return generation + ":missing", true
	}
	if err != nil {
		return "", false
	}
	targetGeneration, known := stamp(target)
	return generation + ":" + targetGeneration, known
}

func (s *Service) signature(ctx context.Context, path string) string {
	file, _, _, finderErr := s.openAny(path)
	if finderErr != nil {
		if finderErr.Status == http.StatusNotFound {
			return "missing"
		}
		return "error:" + finderErr.Code
	}
	defer file.Close()
	return s.descriptorSignature(ctx, file, path)
}

func (s *Service) descriptorWatchSignature(ctx context.Context, file *os.File, path string) []any {
	if ctx != nil && ctx.Err() != nil {
		return []any{path, "cancelled"}
	}
	info, err := file.Stat()
	if err != nil {
		return []any{path, "missing"}
	}
	kind := "other"
	if info.IsDir() {
		kind = "dir"
	} else if info.Mode().IsRegular() {
		kind = "file"
	}
	if !info.IsDir() {
		return []any{path, kind, info.ModTime().UnixNano(), info.Size(), numericMode(info.Mode()), fileID(info)}
	}
	entries, err := file.ReadDir(maxWatchSignatureEntries + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return []any{path, kind, info.ModTime().UnixNano(), info.Size()}
	}
	directoryLimited := len(entries) > maxWatchSignatureEntries
	if directoryLimited {
		entries = entries[:maxWatchSignatureEntries]
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	children := make([]any, 0, minFinderInt(len(entries), 512))
	for _, entry := range entries {
		if len(children) >= 512 {
			break
		}
		if ctx != nil {
			select {
			case <-ctx.Done():
				return []any{path, "cancelled"}
			default:
			}
		}
		row, include := s.entryInfoAt(file, path, path, entry.Name(), false)
		if !include {
			continue
		}
		childKind, _ := row["kind"].(string)
		childMtime, _ := row["mtime_ns"].(int64)
		childSize, _ := row["size"].(int64)
		children = append(children, []any{entry.Name(), childKind, childMtime, childSize})
	}
	if directoryLimited {
		children = append(children, []any{"!truncated", "", int64(0), int64(0)})
	}
	return []any{path, kind, info.ModTime().UnixNano(), info.Size(), children}
}

func (s *Service) descriptorSignature(ctx context.Context, file *os.File, path string) string {
	info, err := file.Stat()
	if err != nil {
		return "missing"
	}
	hash := sha256.New()
	_, _ = fmt.Fprintf(hash, "%d:%d:%d:%s", info.Mode(), info.Size(), info.ModTime().UnixNano(), fileID(info))
	if !info.IsDir() {
		return hex.EncodeToString(hash.Sum(nil))
	}
	entries := 0
	walkErr := s.walkDescriptors(ctx, file, path, path, func(entry walkedEntry) error {
		if entries >= maxWatchSignatureEntries {
			_, _ = io.WriteString(hash, "!truncated")
			return errWalkStop
		}
		_, _ = fmt.Fprintf(hash, "%q:%d:%d:%d:%s", entry.Relative, entry.Info.Mode(), entry.Info.Size(), entry.Info.ModTime().UnixNano(), fileID(entry.Info))
		entries++
		return nil
	})
	if walkErr != nil && !errors.Is(walkErr, errWalkStop) && !errors.Is(walkErr, errWalkDirectoryLimit) {
		_, _ = fmt.Fprintf(hash, "!walk-error:%v", walkErr)
	}
	if errors.Is(walkErr, errWalkDirectoryLimit) {
		_, _ = io.WriteString(hash, "!directory-truncated")
	}
	return hex.EncodeToString(hash.Sum(nil))
}

func (s *Service) addGitMetadata(ctx context.Context, result map[string]any, requested, resolved string, file *os.File) {
	result["git_enrichment"] = map[string]any{"available": false, "reason": "not_git_repo"}
	info, err := file.Stat()
	if err != nil {
		return
	}
	gitDirectory := file
	var parent *os.File
	if !info.IsDir() {
		parentResolved := filepath.Dir(resolved)
		identities, identityErr := captureResolvedIdentities(parentResolved)
		if identityErr != nil {
			return
		}
		parent, err = openResolvedDescriptor(parentResolved, true, identities)
		if err != nil {
			return
		}
		defer parent.Close()
		gitDirectory = parent
	}
	gitMetadataTimeout := 400 * time.Millisecond
	if runtime.GOOS == "darwin" {
		gitMetadataTimeout = 10 * time.Second
	}
	gitCtx, cancel := context.WithTimeout(ctx, gitMetadataTimeout)
	defer cancel()
	workingDirectory := filepath.Dir(resolved)
	if info.IsDir() {
		workingDirectory = resolved
	}
	var root string
	var namespace *gitNamespace
	var namespaceErr *Error
	if runtime.GOOS == "darwin" {
		namespace, namespaceErr = s.openGitNamespaceContext(gitCtx, gitDirectory, workingDirectory, requested)
		if namespaceErr != nil {
			return
		}
		root = namespace.workTreePath
	} else {
		rootBytes, _, gitErr := runGitBounded(gitCtx, gitDirectory, nil, []string{"rev-parse", "--show-toplevel"}, 4096)
		if gitErr != nil {
			return
		}
		root = filepath.Clean(strings.TrimSpace(string(rootBytes)))
		root, err = filepath.Abs(root)
		if err != nil {
			return
		}
		namespace, namespaceErr = s.openGitNamespaceContext(gitCtx, gitDirectory, workingDirectory, requested)
	}
	if namespaceErr != nil {
		return
	}
	defer namespace.close()
	relative, err := filepath.Rel(root, resolved)
	if err != nil || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
		return
	}
	rootDirectory, rootErr := openGitRootDescriptor(gitCtx, root, requested)
	if rootErr != nil {
		return
	}
	defer rootDirectory.Close()
	gitDirectory = rootDirectory
	run := func(args ...string) ([]byte, error) {
		output, _, commandErr := runGitBounded(gitCtx, gitDirectory, nil, args, 64*1024, namespace)
		return output, commandErr
	}
	rootPath := relative == "."
	displayRoot := displayGitRootPath(requested, relative, root)
	if rootPath {
		relative = ""
	}
	repo := map[string]any{"root": displayRoot, "name": filepath.Base(displayRoot), "branch": "", "detached": false, "head_sha": "", "upstream": "", "dirty_count": 0, "ahead": 0, "behind": 0}
	if branch, branchErr := run("symbolic-ref", "--short", "HEAD"); branchErr == nil {
		repo["branch"] = strings.TrimSpace(string(branch))
	} else {
		repo["detached"] = true
	}
	if head, headErr := run("rev-parse", "HEAD"); headErr == nil {
		repo["head_sha"] = strings.TrimSpace(string(head))
	}
	if status, statusErr := run("status", "--porcelain", "--untracked-files=no"); statusErr == nil {
		repo["dirty_count"] = len(nonEmptyLines(string(status)))
	}
	history := []any{}
	tracked := false
	if !rootPath {
		trackedArgs := []string{"ls-files", "--error-unmatch"}
		trackedArgs = append(trackedArgs, historyPathArgs(filepath.ToSlash(relative))...)
		trackedOutput, trackedErr := run(trackedArgs...)
		tracked = trackedErr == nil && strings.TrimSpace(string(trackedOutput)) != ""
		if tracked {
			logArgs := []string{"log", "-n", "60", "--format=%H%x1f%h%x1f%s%x1f%an%x1e"}
			logArgs = append(logArgs, historyPathArgs(filepath.ToSlash(relative))...)
			if logOutput, logErr := run(logArgs...); logErr == nil {
				for _, record := range strings.Split(string(logOutput), "\x1e") {
					fields := strings.Split(strings.TrimSpace(record), "\x1f")
					if len(fields) < 4 || fields[0] == "" {
						continue
					}
					history = append(history, map[string]any{"ref": fields[0], "sha": fields[0], "short": fields[1], "subject": fields[2], "author": fields[3]})
				}
			}
		}
	}
	result["git_root"] = displayRoot
	result["repo_root"] = displayRoot
	result["relative_path"] = filepath.ToSlash(relative)
	result["git_tracked"] = tracked
	result["git_history"] = history
	result["git_has_history"] = len(history) > 0
	result["repo"] = repo
	result["git_enrichment"] = map[string]any{"available": true, "reason": ""}
	_ = requested
}

func (s *Service) pathStillStable(file *os.File, before os.FileInfo) bool {
	if file == nil || before == nil {
		return false
	}
	after, err := file.Stat()
	if err != nil {
		return false
	}
	left, right := identityFor(before), identityFor(after)
	stable := sameDescriptorIdentity(left, right) && left.size == right.size && left.mtimeNS == right.mtimeNS
	return stable
}

func nonEmptyLines(value string) []string {
	lines := strings.Split(strings.TrimSpace(value), "\n")
	result := make([]string, 0, len(lines))
	for _, line := range lines {
		if strings.TrimSpace(line) != "" {
			result = append(result, line)
		}
	}
	return result
}

func filesystemError(path string, err error) *Error {
	var recovery *mutationRestoreError
	if errors.As(err, &recovery) {
		failure := detailedFilesystemError(path, err)
		failure.Code, failure.Retryable = "restoration_failed", false
		failure.Details = map[string]any{"recovery_path": recovery.path}
		return failure
	}
	var typed *Error
	if errors.As(err, &typed) {
		return typed
	}
	if errors.Is(err, os.ErrPermission) {
		return forbidden(path, "fs.error.permissionDenied", "permission denied")
	}
	if errors.Is(err, os.ErrNotExist) {
		return notFound(path)
	}
	return &Error{Status: http.StatusInternalServerError, Code: "filesystem_error", MessageKey: "fs.error.operationFailed", Path: path, Retryable: true, Message: err.Error()}
}

func detailedFilesystemError(path string, err error) *Error {
	return &Error{Status: http.StatusInternalServerError, Code: "filesystem_error", MessageKey: "common.errorDetail", MessageParams: map[string]any{"error": err.Error()}, Path: path, Retryable: true, Message: err.Error()}
}

func cancelled(path string) *Error {
	return &Error{Status: http.StatusRequestTimeout, Code: "cancelled", MessageKey: "request.error.cancelled", Path: path, Retryable: true, Message: "filesystem operation cancelled"}
}

func stringList(value any, limit int) ([]string, error) {
	if value == nil {
		return []string{}, nil
	}
	values, ok := value.([]any)
	if !ok {
		return nil, errors.New("value must be a list")
	}
	if len(values) > limit {
		return nil, fmt.Errorf("list contains more than %d items", limit)
	}
	result := make([]string, 0, len(values))
	seen := map[string]bool{}
	for _, value := range values {
		text, ok := value.(string)
		if !ok || text == "" || seen[text] {
			if !ok || text == "" {
				return nil, errors.New("list contains an invalid path")
			}
			continue
		}
		seen[text] = true
		result = append(result, text)
	}
	return result, nil
}

func fileID(info os.FileInfo) string {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return fmt.Sprintf("%d:%d", stat.Dev, stat.Ino)
	}
	return fmt.Sprintf("0:%d", info.ModTime().UnixNano())
}

func bytesLookBinary(data []byte) bool {
	if len(data) > 8192 {
		data = data[:8192]
	}
	for _, value := range data {
		if value == 0 {
			return true
		}
	}
	return false
}

func sniffContentType(data []byte, path string) string {
	if len(data) >= 8 && string(data[:8]) == "\x89PNG\r\n\x1a\n" {
		return "image/png"
	}
	if len(data) >= 3 && string(data[:3]) == "\xff\xd8\xff" {
		return "image/jpeg"
	}
	if len(data) >= 6 && (string(data[:6]) == "GIF87a" || string(data[:6]) == "GIF89a") {
		return "image/gif"
	}
	if len(data) >= 5 && string(data[:5]) == "%PDF-" {
		return "application/pdf"
	}
	if len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return "image/webp"
	}
	if len(data) >= 4 && string(data[:4]) == "PK\x03\x04" {
		return "application/zip"
	}
	return previewMime(path)
}

func isTextPath(path string) bool {
	name := strings.ToLower(filepath.Base(path))
	ext := strings.ToLower(filepath.Ext(path))
	if ext == "" {
		return name == "makefile" || name == "dockerfile" || name == "license" || name == "readme"
	}
	for _, value := range []string{".txt", ".md", ".markdown", ".tex", ".ltx", ".dtx", ".cls", ".sty", ".ins", ".bbl", ".bib", ".bst", ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".go", ".py", ".js", ".ts", ".tsx", ".jsx", ".css", ".html", ".htm", ".sh", ".bash", ".rs", ".c", ".h", ".cpp", ".java", ".sql"} {
		if ext == value {
			return true
		}
	}
	return false
}

func previewMime(path string) string {
	ext := strings.ToLower(filepath.Ext(path))
	for _, value := range []string{".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".pdf", ".mp3", ".wav", ".mp4", ".webm", ".mov"} {
		if ext == value {
			if value == ".jpg" || value == ".jpeg" {
				return "image/jpeg"
			}
			if value == ".svg" {
				return "image/svg+xml"
			}
			return mime.TypeByExtension(ext)
		}
	}
	return ""
}
