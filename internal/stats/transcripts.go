package stats

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/keivenchang/yomux/internal/tailfile"
)

const (
	DefaultTranscriptMaxBytes             int64 = 4 * 1024 * 1024
	DefaultTranscriptMaxRecords                 = 4096
	transcriptParsedTailBytes                   = 64 * 1024
	transcriptPrefixBytes                       = 64 * 1024
	transcriptMaxPendingLineBytes               = 8 * 1024 * 1024
	transcriptDiscardLineTailBytes              = 64 * 1024
	transcriptCodexUsageProjectionBytes         = 64 * 1024
	transcriptDiscardJSONTokenBytes             = 256
	transcriptDiscardJSONMaxDepth               = 128
	maxTranscriptCursorSidecarBytes             = 128 * 1024 * 1024
	maxLegacyTranscriptCursorSidecarBytes       = 128 * 1024 * 1024
	maxTranscriptCursorStates                   = 4096
	maxTranscriptCursorSampleBytes        int64 = 80 * 1024 * 1024
	maxCodexForkRepairFrontierBytes             = 8 * 1024 * 1024
	maxCodexForkRepairPathBytes                 = 4096
	maxCodexForkRepairNameBytes                 = 255
	maxCodexForkRepairPageEntries               = 4096
	maxClaudeMessageIDState                     = 4096
)

type transcriptDiscardJSONFrame struct {
	Kind   byte
	Expect byte
	Path   byte
	Key    string
}

const (
	discardFrameObject byte = iota + 1
	discardFrameArray
)

const (
	discardPathOther byte = iota
	discardPathRoot
	discardPathPayload
)

const (
	discardExpectObjectKeyOrEnd byte = iota + 1
	discardExpectObjectKey
	discardExpectObjectColon
	discardExpectObjectValue
	discardExpectObjectCommaOrEnd
	discardExpectArrayValueOrEnd
	discardExpectArrayValue
	discardExpectArrayCommaOrEnd
)

const (
	discardLexNone byte = iota
	discardLexNumber
	discardLexLiteral
)

const (
	discardNumberMinus byte = iota + 1
	discardNumberZero
	discardNumberInteger
	discardNumberDot
	discardNumberFraction
	discardNumberExponent
	discardNumberExponentSign
	discardNumberExponentDigits
)

// TranscriptSource identifies one provider JSONL transcript and its attribution.
type TranscriptSource struct {
	Path     string
	Provider string
	SourceID string
	ThreadID string
	AgentID  string
	// CodexForkRepairOnly marks a one-time migration scan. It emits tombstones
	// for copied parent history and stops at the explicit child handoff.
	CodexForkRepairOnly bool
	// LiveCandidate identifies a process-owned transcript that may deserve
	// prompt initial Codex scanning before its first durable EOF checkpoint.
	LiveCandidate bool
}

// TranscriptScannerState is the durable cursor for one Claude/Codex JSONL
// source. Prefix and file identity make replacement/truncation detectable;
// usage folds make replay after a crash idempotent.
type TranscriptScannerState struct {
	checkpointRevision int64
	Path               string
	Device             uint64
	Inode              uint64
	// FileSize and FileModTimeNS are retained with the cursor as cheap source
	// metadata, but they are not an integrity proof: a same-size rewrite can
	// preserve a coarse mtime. The scanner therefore still checks the bounded
	// prefix and parsed tail whenever it reuses an offset.
	FileSize      int64
	FileModTimeNS int64
	Offset        int64
	// UsageCommittedEOFSize records the last physical file size fully consumed
	// through a JSONL record boundary. FileSize is only the newest observed size
	// and can include a pending, unterminated record.
	UsageCommittedEOFSize  int64
	UsageCommittedEOFKnown bool
	Prefix                 []byte
	PrefixCompressed       []byte `json:"prefix_compressed,omitempty"`
	PendingLine            []byte
	// DiscardLineBytes advances within an oversized row while Offset remains at
	// its preceding record boundary. The bounded tail validates resumed bytes.
	DiscardingLine   bool
	DiscardLineBytes int64
	DiscardLineTail  []byte
	// Only Codex's direct compacted payload usage record survives the oversized payload.
	DiscardLineProjection     []byte
	DiscardLineProjectionDone bool
	DiscardJSONStack          []transcriptDiscardJSONFrame
	DiscardJSONLexical        byte
	DiscardJSONNumberState    byte
	DiscardJSONLiteral        string
	DiscardJSONLiteralIndex   int
	DiscardJSONString         bool
	DiscardJSONStringIsKey    bool
	DiscardJSONStringKeep     bool
	DiscardJSONStringEscape   bool
	DiscardJSONUnicodeLeft    int
	DiscardJSONStringUTF8     []byte
	DiscardJSONStringRaw      []byte
	DiscardJSONStringLong     bool
	DiscardJSONRootStarted    bool
	DiscardJSONRootDone       bool
	DiscardJSONCompacted      bool
	DiscardJSONCapture        bool
	DiscardJSONCaptureDepth   int
	// ParsedTail is the bounded suffix immediately before Offset. Prefix alone
	// cannot detect an in-place rewrite after the first 64 KiB, which would make
	// the next incremental scan resume from a different record boundary.
	ParsedTail                         []byte
	ParsedTailCompressed               []byte `json:"parsed_tail_compressed,omitempty"`
	ResetCount                         int
	ClaudeUsage                        map[string]UsageCounters
	ClaudeOccurrences                  map[string]int64
	ClaudeMessageOrder                 []string
	ClaudeMessageOrderRebuildDone      bool
	ClaudeMessageOrderRebuildActive    bool
	ClaudeMessageOrderRebuildOffset    int64
	ClaudeMessageOrderRebuildBuffer    []byte
	ClaudeMessageOrderRebuildLine      []byte
	ClaudeMessageOrderRebuildSequence  int64
	ClaudeMessageOrderRebuildOrder     []string
	ClaudeMessageOrderRebuildOrderHead int
	ClaudeMessageOrderRebuildPresent   map[string]struct{}
	ClaudeSequence                     int64
	CodexUsage                         UsageCounters
	CodexUsageDomains                  map[string]UsageCounters
	CodexTurnID                        string
	CodexResponseIDs                   map[string]struct{}
	CodexResponseOrder                 []string
	CodexModel                         string
	CodexModelEvidence                 string
	CodexEffort                        string
	CodexPricingProfile                string
	CodexServiceTier                   string
	CodexSuppressForkHistory           bool
	CodexThreadID                      string
	CodexForkChildThreadID             string
	CodexForkID                        string
	CodexForkRepairComplete            bool
	CodexSequence                      int64
}

type TranscriptScanOptions struct {
	Ingestion           *tailfile.Ingestion
	Context             context.Context
	MaxBytes            int64
	MaxRecords          int
	CodexForkRepairOnly bool
	ForceReset          bool
}

type TranscriptScanResult struct {
	Atoms           []UsageAtom
	Tombstones      []UsageTombstone
	BytesRead       int64
	RecordsParsed   int
	FilesRead       int
	Reset           bool
	BudgetExhausted bool
	Receipt         *TranscriptScanReceipt
}

// TranscriptScanReceipt preserves the rollback/commit seam without persisting
// scanner state. Commit is required before the caller reuses the state.
type TranscriptScanReceipt struct {
	state  *TranscriptScannerState
	before TranscriptScannerState
	after  TranscriptScannerState
	used   bool
}

// transcriptCursorDisk is decoded only while importing legacy committed cursors.

type transcriptCursorDisk struct {
	Version                           int                               `json:"version"`
	Generation                        uint64                            `json:"generation,omitempty"`
	States                            map[string]TranscriptScannerState `json:"states"`
	Pending                           map[string]TranscriptScannerState `json:"pending,omitempty"`
	NextSource                        string                            `json:"next_source,omitempty"`
	PendingNextSource                 string                            `json:"pending_next_source,omitempty"`
	NextHistoricalSource              string                            `json:"next_historical_source,omitempty"`
	PendingNextHistoricalSource       string                            `json:"pending_next_historical_source,omitempty"`
	LiveTranscriptPriorityRuns        int                               `json:"live_transcript_priority_runs,omitempty"`
	PendingLiveTranscriptPriorityRuns int                               `json:"pending_live_transcript_priority_runs,omitempty"`
	CodexForkRepair                   codexForkRepairFrontierState      `json:"codex_fork_repair,omitempty"`
	CodexForkRepairCompletedRoots     []string                          `json:"codex_fork_repair_completed_roots,omitempty"`
}

type transcriptCursorSchedule struct {
	NextSource                 string
	NextHistoricalSource       string
	LiveTranscriptPriorityRuns int
}

type codexForkRepairFrontierState struct {
	NextRoot   string                                 `json:"next_root,omitempty"`
	NextSource string                                 `json:"next_source,omitempty"`
	Roots      map[string]codexForkRepairCatalogState `json:"roots,omitempty"`
}

type codexForkRepairCatalogState struct {
	Root              string                          `json:"root"`
	PendingDirs       []string                        `json:"pending_dirs,omitempty"`
	PendingFiles      []string                        `json:"pending_files,omitempty"`
	BlockedFiles      []string                        `json:"blocked_files,omitempty"`
	Sources           []TranscriptSource              `json:"sources,omitempty"`
	Directory         *codexForkRepairDirectoryState  `json:"directory,omitempty"`
	PausedDirectories []codexForkRepairDirectoryState `json:"paused_directories,omitempty"`
	Blocked           bool                            `json:"blocked,omitempty"`
	Initialized       bool                            `json:"initialized,omitempty"`
	Complete          bool                            `json:"complete,omitempty"`
}

type codexForkRepairDirectoryState struct {
	Path           string   `json:"path"`
	Cookie         int64    `json:"cookie"`
	CursorVersion  int      `json:"cursor_version,omitempty"`
	CursorPlatform string   `json:"cursor_platform,omitempty"`
	Device         uint64   `json:"device,omitempty"`
	Inode          uint64   `json:"inode,omitempty"`
	ModTimeNS      int64    `json:"mtime_ns,omitempty"`
	ChangeTimeNS   int64    `json:"change_time_ns,omitempty"`
	PendingNames   []string `json:"pending_names,omitempty"`
}

func transcriptCursorKey(source TranscriptSource) string {
	if source.CodexForkRepairOnly {
		return "codex-fork-repair\x00" + filepath.Clean(source.Path)
	}
	return source.Provider + "\x00" + filepath.Clean(source.Path)
}

func readLegacyTranscriptCursor(path string, preferredKeys ...string) (transcriptCursorDisk, error) {
	info, statErr := os.Stat(path)
	if statErr != nil && !os.IsNotExist(statErr) {
		return transcriptCursorDisk{}, statErr
	}
	if statErr == nil && info.Size() > maxLegacyTranscriptCursorSidecarBytes {
		return transcriptCursorDisk{}, fmt.Errorf("transcript cursor state exceeds its size bound")
	}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return transcriptCursorDisk{Version: 2, States: map[string]TranscriptScannerState{}, Pending: map[string]TranscriptScannerState{}}, nil
	}
	if err != nil {
		return transcriptCursorDisk{}, err
	}
	var disk transcriptCursorDisk
	if err := json.Unmarshal(data, &disk); err != nil || (disk.Version != 0 && disk.Version != 1 && disk.Version != 2) {
		return transcriptCursorDisk{}, fmt.Errorf("transcript cursor state is malformed")
	}
	disk.Pending = nil
	if disk.Version < 2 {
		// Older writers bounded serialized bytes but did not bound retained
		// cursor count. Prune retired committed sources before enforcing the v2
		// entry limit so source churn does not make a recoverable sidecar unreadable.
		pruneTranscriptCursorStates(&disk, preferredKeys...)
	}
	if len(disk.States)+len(disk.Pending) > maxTranscriptCursorStates {
		return transcriptCursorDisk{}, fmt.Errorf("transcript cursor state exceeds its entry bound")
	}
	remainingSampleBytes := maxTranscriptCursorSampleBytes
	for key, state := range disk.States {
		if err := decodeTranscriptCursorSamples(&state, &remainingSampleBytes); err != nil {
			return transcriptCursorDisk{}, err
		}
		disk.States[key] = state
	}
	if disk.LiveTranscriptPriorityRuns < 0 || disk.LiveTranscriptPriorityRuns > maxConsecutiveLiveTranscriptPriorityRuns {
		return transcriptCursorDisk{}, fmt.Errorf("transcript cursor priority schedule is malformed")
	}
	if disk.States == nil {
		disk.States = make(map[string]TranscriptScannerState)
	}
	if disk.CodexForkRepair.Roots == nil {
		disk.CodexForkRepair.Roots = make(map[string]codexForkRepairCatalogState)
	}
	if err := validateCodexForkRepairFrontier(disk.CodexForkRepair); err != nil {
		return transcriptCursorDisk{}, err
	}
	disk.CodexForkRepairCompletedRoots, err = mergeCodexForkRepairRootIDs(disk.CodexForkRepairCompletedRoots, nil)
	if err != nil {
		return transcriptCursorDisk{}, err
	}
	return disk, nil
}

func validateCodexForkRepairFrontier(frontier codexForkRepairFrontierState) error {
	if len(frontier.Roots) > maxCodexForkRepairCatalogRoots || len(frontier.NextRoot) > maxCodexForkRepairPathBytes || len(frontier.NextSource) > maxCodexForkRepairPathBytes {
		return fmt.Errorf("Codex fork repair frontier exceeds its bound")
	}
	for rootID, catalog := range frontier.Roots {
		if len(rootID) != 64 || len(catalog.Root) == 0 || len(catalog.Root) > maxCodexForkRepairPathBytes || !filepath.IsAbs(catalog.Root) || filepath.Clean(catalog.Root) != catalog.Root || codexForkRepairRootID(catalog.Root) != rootID {
			return fmt.Errorf("Codex fork repair root state is malformed")
		}
		if len(catalog.PendingDirs) > maxCodexForkRepairDirectoryFrontier || len(catalog.PendingFiles)+len(catalog.BlockedFiles) > maxCodexForkRepairFileFrontier || len(catalog.Sources) > maxCodexForkRepairSourcesPerRoot || len(catalog.PausedDirectories) > maxCodexForkRepairDirectoryFrontier {
			return fmt.Errorf("Codex fork repair catalog exceeds its bound")
		}
		for _, path := range catalog.PendingDirs {
			if path == "" || len(path) > maxCodexForkRepairPathBytes || !codexForkRepairPathWithinRoot(catalog.Root, path, true) {
				return fmt.Errorf("Codex fork repair directory path is malformed")
			}
		}
		for _, path := range catalog.PendingFiles {
			if path == "" || len(path) > maxCodexForkRepairPathBytes || !codexForkRepairPathWithinRoot(catalog.Root, path, false) {
				return fmt.Errorf("Codex fork repair file path is malformed")
			}
		}
		for _, path := range catalog.BlockedFiles {
			if path == "" || len(path) > maxCodexForkRepairPathBytes || !codexForkRepairPathWithinRoot(catalog.Root, path, false) {
				return fmt.Errorf("Codex fork repair blocked file path is malformed")
			}
		}
		for _, source := range catalog.Sources {
			if source.Provider != "codex" || !source.CodexForkRepairOnly || len(source.Path) == 0 || len(source.Path) > maxCodexForkRepairPathBytes || !codexForkRepairPathWithinRoot(catalog.Root, source.Path, false) || len(source.SourceID) > maxCodexForkRepairPathBytes || len(source.ThreadID) > maxCodexForkRepairPathBytes || len(source.AgentID) > maxCodexForkRepairPathBytes {
				return fmt.Errorf("Codex fork repair source is malformed")
			}
		}
		if err := validateCodexForkRepairDirectory(catalog.Root, catalog.Directory); err != nil {
			return err
		}
		for index := range catalog.PausedDirectories {
			if err := validateCodexForkRepairDirectory(catalog.Root, &catalog.PausedDirectories[index]); err != nil {
				return err
			}
		}
	}
	data, err := json.Marshal(frontier)
	if err != nil || len(data) > maxCodexForkRepairFrontierBytes {
		return fmt.Errorf("Codex fork repair frontier exceeds its serialized size bound")
	}
	return nil
}

func codexForkRepairPathWithinRoot(root, path string, allowRoot bool) bool {
	if !filepath.IsAbs(root) || !filepath.IsAbs(path) || filepath.Clean(root) != root || filepath.Clean(path) != path {
		return false
	}
	relative, err := filepath.Rel(root, path)
	if err != nil || filepath.IsAbs(relative) || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return false
	}
	return allowRoot || relative != "."
}

func validateCodexForkRepairDirectory(root string, directory *codexForkRepairDirectoryState) error {
	if directory == nil {
		return nil
	}
	if directory.Path == "" || len(directory.Path) > maxCodexForkRepairPathBytes || !codexForkRepairPathWithinRoot(root, directory.Path, true) || directory.Cookie < 0 || directory.CursorVersion < 0 || directory.CursorVersion > 2 || len(directory.CursorPlatform) > 16 || len(directory.PendingNames) > maxCodexForkRepairPageEntries {
		return fmt.Errorf("Codex fork repair directory continuation is malformed")
	}
	for _, name := range directory.PendingNames {
		if name == "" || name == "." || name == ".." || len(name) > maxCodexForkRepairNameBytes || strings.ContainsAny(name, `/\\`) {
			return fmt.Errorf("Codex fork repair directory entry is malformed")
		}
	}
	return nil
}

func decodeTranscriptCursorSamples(state *TranscriptScannerState, remainingBytes *int64) error {
	if len(state.Prefix) > transcriptPrefixBytes || len(state.ParsedTail) > transcriptParsedTailBytes {
		return fmt.Errorf("transcript cursor raw sample exceeds its per-field bound")
	}
	if int64(len(state.Prefix)+len(state.ParsedTail)) > *remainingBytes {
		return fmt.Errorf("transcript cursor samples exceed their aggregate size bound")
	}
	*remainingBytes -= int64(len(state.Prefix) + len(state.ParsedTail))
	if len(state.PrefixCompressed) > 0 {
		decoded, err := gunzipTranscriptCursorSample(state.PrefixCompressed, transcriptPrefixBytes, *remainingBytes)
		if err != nil {
			return fmt.Errorf("transcript cursor prefix sample is malformed: %w", err)
		}
		state.Prefix = decoded
		state.PrefixCompressed = nil
		*remainingBytes -= int64(len(decoded))
	}
	if len(state.ParsedTailCompressed) > 0 {
		decoded, err := gunzipTranscriptCursorSample(state.ParsedTailCompressed, transcriptParsedTailBytes, *remainingBytes)
		if err != nil {
			return fmt.Errorf("transcript cursor parsed-tail sample is malformed: %w", err)
		}
		state.ParsedTail = decoded
		state.ParsedTailCompressed = nil
		*remainingBytes -= int64(len(decoded))
	}
	return nil
}

func gunzipTranscriptCursorSample(sample []byte, maxBytes int, remainingBytes int64) ([]byte, error) {
	aggregateLimit := remainingBytes < int64(maxBytes)
	if remainingBytes < int64(maxBytes) {
		maxBytes = int(remainingBytes)
	}
	reader, err := gzip.NewReader(bytes.NewReader(sample))
	if err != nil {
		return nil, err
	}
	decoded, readErr := io.ReadAll(io.LimitReader(reader, int64(maxBytes)+1))
	closeErr := reader.Close()
	if readErr != nil {
		return nil, readErr
	}
	if closeErr != nil {
		return nil, closeErr
	}
	if len(decoded) > maxBytes {
		if aggregateLimit {
			return nil, fmt.Errorf("transcript cursor aggregate sample size exceeds its bound")
		}
		return nil, fmt.Errorf("decompressed transcript cursor sample exceeds its bound")
	}
	return decoded, nil
}

func pruneTranscriptCursorStates(disk *transcriptCursorDisk, preferredKeys ...string) {
	preferred := make(map[string]struct{}, len(preferredKeys))
	for _, key := range preferredKeys {
		preferred[key] = struct{}{}
	}
	if len(disk.States) > maxTranscriptCursorStates/8 {
		for key, state := range disk.States {
			if state.Path == "" {
				continue
			}
			if _, err := os.Stat(state.Path); os.IsNotExist(err) {
				delete(disk.States, key)
			}
		}
	}
	if len(disk.States)+len(disk.Pending) <= maxTranscriptCursorStates && transcriptCursorSampleBytes(disk) <= maxTranscriptCursorSampleBytes {
		return
	}
	keys := make([]string, 0, len(disk.States))
	for key := range disk.States {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		left, right := disk.States[keys[i]], disk.States[keys[j]]
		if left.FileModTimeNS != right.FileModTimeNS {
			return left.FileModTimeNS < right.FileModTimeNS
		}
		return keys[i] < keys[j]
	})
	for _, key := range keys {
		if len(disk.States)+len(disk.Pending) <= maxTranscriptCursorStates && transcriptCursorSampleBytes(disk) <= maxTranscriptCursorSampleBytes {
			break
		}
		if _, keep := preferred[key]; keep {
			continue
		}
		delete(disk.States, key)
	}
}

func cloneCodexForkRepairDirectory(directory codexForkRepairDirectoryState) codexForkRepairDirectoryState {
	directory.PendingNames = append([]string(nil), directory.PendingNames...)
	return directory
}

func codexForkRepairMarkerPath(cursorPath string) string {
	return cursorPath + ".codex-fork-repair-v1.done"
}

func mergeCodexForkRepairRootIDs(existing, additions []string) ([]string, error) {
	completed := make(map[string]struct{}, len(existing)+len(additions))
	for _, rootID := range append(append([]string(nil), existing...), additions...) {
		if len(rootID) != 64 {
			return nil, fmt.Errorf("Codex fork repair root ID is malformed")
		}
		completed[rootID] = struct{}{}
	}
	ordered := make([]string, 0, len(completed))
	for rootID := range completed {
		ordered = append(ordered, rootID)
	}
	sort.Strings(ordered)
	return ordered, nil
}

func (r *TranscriptScanReceipt) Commit() {
	if r == nil || r.used {
		return
	}
	*r.state = cloneTranscriptState(r.after)
	r.used = true
}

func (r *TranscriptScanReceipt) Rollback() {
	if r == nil || r.used {
		return
	}
	*r.state = cloneTranscriptState(r.before)
	r.used = true
}

func ScanTranscript(source TranscriptSource, state *TranscriptScannerState, options TranscriptScanOptions) (TranscriptScanResult, error) {
	if state == nil {
		return TranscriptScanResult{}, fmt.Errorf("transcript scanner state is required")
	}
	if source.Provider != "claude" && source.Provider != "codex" {
		return TranscriptScanResult{}, fmt.Errorf("unsupported transcript provider %q", source.Provider)
	}
	if source.Path == "" {
		return TranscriptScanResult{}, fmt.Errorf("transcript path is required")
	}
	repairOnly := source.CodexForkRepairOnly || options.CodexForkRepairOnly
	if repairOnly {
		if source.Provider != "codex" {
			return TranscriptScanResult{}, fmt.Errorf("Codex fork repair requires a Codex transcript")
		}
		root := codexSessionsRoot(source.Path)
		if root == "" {
			return TranscriptScanResult{}, fmt.Errorf("Codex fork repair transcript is outside a sessions root")
		}
	}
	if options.Context == nil {
		options.Context = context.Background()
	}
	if err := options.Context.Err(); err != nil {
		return TranscriptScanResult{}, err
	}
	if options.MaxBytes <= 0 {
		options.MaxBytes = DefaultTranscriptMaxBytes
	}
	if options.MaxRecords <= 0 {
		options.MaxRecords = DefaultTranscriptMaxRecords
	}
	if source.CodexForkRepairOnly {
		options.CodexForkRepairOnly = true
	}
	if options.CodexForkRepairOnly && state.CodexForkRepairComplete {
		return TranscriptScanResult{Receipt: &TranscriptScanReceipt{state, cloneTranscriptState(*state), cloneTranscriptState(*state), false}}, nil
	}
	var file *os.File
	var info os.FileInfo
	var err error
	if options.CodexForkRepairOnly {
		root := codexSessionsRoot(source.Path)
		file, info, err = openCodexForkRepairPathNoSymlinks(root, filepath.Clean(source.Path), false)
		if err == nil && !info.Mode().IsRegular() {
			_ = file.Close()
			file = nil
			err = fmt.Errorf("Codex fork repair transcript path is not a regular file")
		}
	} else {
		file, err = os.Open(filepath.Clean(source.Path))
		if err == nil {
			info, err = file.Stat()
		}
	}
	if err != nil {
		if file != nil {
			_ = file.Close()
		}
		return TranscriptScanResult{}, err
	}
	defer file.Close()
	var physical io.ReaderAt = file
	var ingestionSnapshot *tailfile.Snapshot
	if options.Ingestion != nil {
		snapshot, snapshotErr := options.Ingestion.Snapshot(file)
		if snapshotErr != nil {
			return TranscriptScanResult{}, snapshotErr
		}
		physical = snapshot
		ingestionSnapshot = snapshot
	}

	before := cloneTranscriptState(*state)
	after := cloneTranscriptState(*state)
	if after.DiscardingLine {
		if after.DiscardLineBytes <= 0 || len(after.PendingLine) != 0 || len(after.DiscardLineTail) > transcriptDiscardLineTailBytes || len(after.DiscardLineProjection) > transcriptCodexUsageProjectionBytes || len(after.DiscardJSONStack) > transcriptDiscardJSONMaxDepth || len(after.DiscardJSONStringUTF8) >= utf8.UTFMax || len(after.DiscardJSONStringRaw) > transcriptDiscardJSONTokenBytes || after.DiscardJSONLexical > discardLexLiteral || after.DiscardLineProjectionDone && (after.DiscardJSONCapture || len(after.DiscardLineProjection) == 0) || after.DiscardJSONRootDone && len(after.DiscardJSONStack) != 0 {
			return TranscriptScanResult{}, fmt.Errorf("oversized transcript discard checkpoint is malformed")
		}
		for _, frame := range after.DiscardJSONStack {
			if len(frame.Key) > transcriptDiscardJSONTokenBytes {
				return TranscriptScanResult{}, fmt.Errorf("oversized transcript discard checkpoint has an oversized JSON key")
			}
		}
	} else if after.DiscardLineBytes != 0 || len(after.DiscardLineTail) != 0 || len(after.DiscardLineProjection) != 0 || after.DiscardLineProjectionDone || len(after.DiscardJSONStack) != 0 || after.DiscardJSONLexical != discardLexNone || after.DiscardJSONNumberState != 0 || after.DiscardJSONLiteral != "" || after.DiscardJSONLiteralIndex != 0 || after.DiscardJSONString || after.DiscardJSONStringIsKey || after.DiscardJSONStringKeep || after.DiscardJSONStringEscape || after.DiscardJSONUnicodeLeft != 0 || len(after.DiscardJSONStringUTF8) != 0 || len(after.DiscardJSONStringRaw) != 0 || after.DiscardJSONStringLong || after.DiscardJSONRootStarted || after.DiscardJSONRootDone || after.DiscardJSONCompacted || after.DiscardJSONCapture || after.DiscardJSONCaptureDepth != 0 {
		return TranscriptScanResult{}, fmt.Errorf("oversized transcript discard checkpoint has inactive state")
	}
	after.Path = source.Path
	fileSize := info.Size()
	fileModTimeNS := info.ModTime().UnixNano()
	pendingEnd := after.Offset + int64(len(after.PendingLine))
	discardEnd := after.Offset + after.DiscardLineBytes
	reset := options.ForceReset || (before.Path != "" && (after.Path != before.Path || after.Offset > fileSize || (len(after.PendingLine) > 0 && fileSize < pendingEnd) || (after.DiscardingLine && (after.DiscardLineBytes <= 0 || fileSize < discardEnd)) || identityChanged(after, info)))
	if reset {
		resetTranscriptContent(&after)
	} else if before.Path != "" && !after.UsageCommittedEOFKnown {
		if after.Offset == after.FileSize && len(after.PendingLine) == 0 {
			// Upgrade old cursor sidecars using their last complete EOF checkpoint.
			after.UsageCommittedEOFSize = after.Offset
			after.UsageCommittedEOFKnown = true
		} else if after.Offset > 0 && len(after.PendingLine) > 0 {
			// Older sidecars did not retain this watermark. Their committed offset
			// is still the last complete record boundary before the pending tail.
			after.UsageCommittedEOFSize = after.Offset
			after.UsageCommittedEOFKnown = true
		}
	}
	result := TranscriptScanResult{Reset: reset}
	remaining := options.MaxBytes
	readAt := func(offset int64, size int) ([]byte, bool, error) {
		if size <= 0 {
			return nil, true, nil
		}
		if int64(size) > remaining {
			return nil, false, nil
		}
		data := make([]byte, size)
		n, readErr := physical.ReadAt(data, offset)
		result.BytesRead += int64(n)
		remaining -= int64(n)
		if readErr != nil && readErr != io.EOF {
			return nil, true, readErr
		}
		return data[:n], true, nil
	}
	// Small proportional samples preserve the source-replacement checks while
	// charging validation and fingerprint reads to the same aggregate budget as
	// transcript records. Production cycles retain samples up to 64 KiB.
	sampleBytes := options.MaxBytes / 8
	if sampleBytes > transcriptPrefixBytes {
		sampleBytes = transcriptPrefixBytes
	}
	if sampleBytes < 1 {
		sampleBytes = 1
	}
	if !reset && len(after.Prefix) > 0 {
		prefixLength := len(after.Prefix)
		if int64(prefixLength) > sampleBytes {
			prefixLength = int(sampleBytes)
		}
		current, admitted, readErr := readAt(0, prefixLength)
		if readErr != nil {
			return TranscriptScanResult{}, readErr
		}
		if !admitted {
			result.BudgetExhausted = true
			return result, nil
		}
		if !bytes.Equal(current, after.Prefix[:prefixLength]) {
			reset = true
			resetTranscriptContent(&after)
			result.Reset = true
		}
	}
	if !reset && len(after.ParsedTail) > 0 {
		tailLength := len(after.ParsedTail)
		if int64(tailLength) > sampleBytes {
			tailLength = int(sampleBytes)
		}
		current, admitted, readErr := readAt(after.Offset-int64(tailLength), tailLength)
		if readErr != nil {
			return TranscriptScanResult{}, readErr
		}
		if !admitted {
			result.BudgetExhausted = true
			return result, nil
		}
		if !bytes.Equal(current, after.ParsedTail[len(after.ParsedTail)-tailLength:]) {
			reset = true
			resetTranscriptContent(&after)
			result.Reset = true
		}
	}
	if !reset && len(after.PendingLine) > 0 {
		pendingTailLength := len(after.PendingLine)
		if int64(pendingTailLength) > sampleBytes {
			pendingTailLength = int(sampleBytes)
		}
		pendingTailOffset := after.Offset + int64(len(after.PendingLine)-pendingTailLength)
		current, admitted, readErr := readAt(pendingTailOffset, pendingTailLength)
		if readErr != nil {
			return TranscriptScanResult{}, readErr
		}
		if !admitted {
			result.BudgetExhausted = true
			return result, nil
		}
		if !bytes.Equal(current, after.PendingLine[len(after.PendingLine)-pendingTailLength:]) {
			reset = true
			resetTranscriptContent(&after)
			result.Reset = true
		}
	}
	if !reset && after.DiscardingLine && len(after.DiscardLineTail) > 0 {
		tailLength := len(after.DiscardLineTail)
		if int64(tailLength) > sampleBytes {
			tailLength = int(sampleBytes)
		}
		tailOffset := after.Offset + after.DiscardLineBytes - int64(tailLength)
		current, admitted, readErr := readAt(tailOffset, tailLength)
		if readErr != nil {
			return TranscriptScanResult{}, readErr
		}
		if !admitted {
			result.BudgetExhausted = true
			return result, nil
		}
		if !bytes.Equal(current, after.DiscardLineTail[len(after.DiscardLineTail)-tailLength:]) {
			reset = true
			resetTranscriptContent(&after)
			result.Reset = true
		}
	}
	if after.Prefix == nil {
		prefixSize := int(sampleBytes)
		if int64(prefixSize) > fileSize {
			prefixSize = int(fileSize)
		}
		prefix, admitted, readErr := readAt(0, prefixSize)
		if readErr != nil {
			return TranscriptScanResult{}, readErr
		}
		if !admitted {
			result.BudgetExhausted = true
			return result, nil
		}
		after.Prefix = prefix
	}
	if reset {
		after.Path = source.Path
	}
	if !reset && after.Offset > 0 && after.CodexModel != "" {
		// Context preceding a durable cursor is inherited, not re-read. Match
		// Python's explicit provenance for atoms emitted from that resumed state.
		after.CodexModelEvidence = "scan_state.resumed_model"
	}
	after.Device, after.Inode = fileIdentity(info)
	after.FileSize, after.FileModTimeNS = fileSize, fileModTimeNS
	if source.Provider == "claude" {
		if err := validateClaudeMessageOrderRebuildState(after); err != nil {
			return TranscriptScanResult{}, err
		}
	}
	if source.Provider == "claude" && claudeMessageOrderNeedsRebuild(&after) {
		complete, rebuildErr := rebuildLegacyClaudeMessageOrder(physical, &after, options, &remaining, &result)
		if rebuildErr != nil {
			return TranscriptScanResult{}, rebuildErr
		}
		if !complete {
			result.BudgetExhausted = true
			result.FilesRead = 1
			result.Receipt = &TranscriptScanReceipt{state, before, after, false}
			return result, nil
		}
	}
	if source.Provider == "claude" {
		boundClaudeMessageState(&after)
	}
	if after.Offset == fileSize && len(after.PendingLine) == 0 && !after.DiscardingLine {
		after.UsageCommittedEOFSize = fileSize
		after.UsageCommittedEOFKnown = true
		if err := options.Context.Err(); err != nil {
			return TranscriptScanResult{}, err
		}
		if result.BytesRead == 0 {
			result.FilesRead = 0
		}
		result.Receipt = &TranscriptScanReceipt{state, before, after, false}
		return result, nil
	}
	result.FilesRead = 1
	tailBudget := sampleBytes
	tailReserve := int64(0)
	if after.Offset > 0 && remaining > tailBudget {
		remaining -= tailBudget
		tailReserve = tailBudget
	} else if after.Offset > 0 {
		remaining = 0
	}
	contentStart := after.Offset + int64(len(after.PendingLine))
	if after.DiscardingLine {
		contentStart = after.Offset + after.DiscardLineBytes
	}
	snapshotContentLimit := fileSize - contentStart
	if snapshotContentLimit < 0 {
		snapshotContentLimit = 0
	}
	contentLimit := min(remaining, snapshotContentLimit)
	contentSource := &transcriptCountingReader{reader: io.NewSectionReader(physical, contentStart, contentLimit)}
	reader := bufio.NewReader(io.LimitReader(contentSource, contentLimit))
	contentConsumed := int64(0)
	for result.RecordsParsed < options.MaxRecords {
		if err := options.Context.Err(); err != nil {
			return TranscriptScanResult{}, err
		}
		contentRemaining := contentLimit - contentConsumed
		if contentRemaining <= 0 {
			atSnapshotEOF := transcriptReadThroughSnapshotEOF(contentStart+contentConsumed, fileSize)
			if !atSnapshotEOF || len(after.PendingLine) == 0 {
				result.BudgetExhausted = !atSnapshotEOF
				break
			}
		}
		var line []byte
		var lineBytes int64
		var complete, budgetCut bool
		var readErr error
		if ingestionSnapshot != nil {
			line, lineBytes, complete, budgetCut, readErr = options.Ingestion.ReadFrame(options.Context, ingestionSnapshot, contentStart+contentConsumed, contentRemaining)
			contentSource.read += lineBytes
		} else {
			line, lineBytes, complete, budgetCut, readErr = readTranscriptLine(options.Context, reader, contentRemaining)
		}
		if readErr != nil {
			return TranscriptScanResult{}, readErr
		}
		if len(line) == 0 && !complete {
			if len(after.PendingLine) == 0 || budgetCut || !transcriptReadThroughSnapshotEOF(contentStart+contentSource.read, fileSize) {
				break
			}
		}
		// A final CR is the one alternate record terminator accepted by Python.
		// Normalize it before either pending-line or oversized-line processing.
		if !complete && !budgetCut && len(line) > 0 && line[len(line)-1] == '\r' &&
			transcriptReadThroughSnapshotEOF(contentStart+contentSource.read, fileSize) {
			complete = true
		}
		contentConsumed += lineBytes
		if !after.DiscardingLine && len(after.PendingLine)+len(line) > transcriptMaxPendingLineBytes {
			after.DiscardingLine = true
			after.DiscardLineBytes = int64(len(after.PendingLine))
			appendDiscardLineTail(&after, after.PendingLine)
			if source.Provider == "codex" {
				if err := observeDiscardedCodexLine(&after, after.PendingLine); err != nil {
					return TranscriptScanResult{}, err
				}
			}
			after.PendingLine = nil
		}
		if after.DiscardingLine {
			after.DiscardLineBytes += lineBytes
			appendDiscardLineTail(&after, line)
			if source.Provider == "codex" {
				if err := observeDiscardedCodexLine(&after, line); err != nil {
					return TranscriptScanResult{}, err
				}
			}
			if complete {
				if source.Provider == "codex" {
					if finishErr := finishDiscardedCodexLine(source, &after, options, &result); finishErr != nil {
						return TranscriptScanResult{}, finishErr
					}
				} else {
					after.ClaudeSequence++
				}
				result.RecordsParsed++
				after.Offset += after.DiscardLineBytes
				clearDiscardedLine(&after)
				continue
			}
			result.BudgetExhausted = budgetCut || !transcriptReadThroughSnapshotEOF(contentStart+contentSource.read, fileSize)
			break
		}
		line = append(after.PendingLine, line...)
		trimmed := bytes.TrimSpace(line)
		// An EOF snapshot is not a record boundary: the writer may still append
		// bytes, and Python leaves every unterminated JSONL row pending.
		if !complete {
			after.PendingLine = append(after.PendingLine[:0], line...)
			result.BudgetExhausted = budgetCut || !transcriptReadThroughSnapshotEOF(contentStart+contentSource.read, fileSize)
			break
		}
		after.Offset += int64(len(line))
		after.PendingLine = nil
		result.RecordsParsed++
		if !transcriptLineMayContainUsage(source.Provider, trimmed) {
			// Validate without decoding: most lines take this path. Preserve the
			// sequence of valid objects, including a JSON number outside float64
			// range that the usage decoder cannot represent.
			if len(trimmed) > 0 && trimmed[0] == '{' && json.Valid(trimmed) {
				switch source.Provider {
				case "claude":
					after.ClaudeSequence++
				case "codex":
					after.CodexSequence++
				}
			}
			continue
		}
		record := options.Ingestion.Decode(line)
		if record == nil {
			continue
		}
		if source.Provider == "codex" {
			after.CodexSequence++
		} else if source.Provider == "claude" {
			after.ClaudeSequence++
		}
		atoms, err := normalizeTranscriptRecord(source, &after, record)
		if err != nil {
			return TranscriptScanResult{}, err
		}
		if appendNormalizedTranscriptRecord(source, &after, record, options, &result, atoms) {
			break
		}
	}
	if options.CodexForkRepairOnly && after.Offset >= fileSize && len(after.PendingLine) == 0 {
		after.CodexForkRepairComplete = true
	}
	if after.Offset == fileSize && len(after.PendingLine) == 0 && !after.DiscardingLine {
		after.UsageCommittedEOFSize = fileSize
		after.UsageCommittedEOFKnown = true
	}
	result.BytesRead += contentSource.read
	remaining -= contentSource.read
	remaining += tailReserve
	if after.Offset > 0 {
		tailSize := int(sampleBytes)
		if int64(tailSize) > after.Offset {
			tailSize = int(after.Offset)
		}
		if int64(tailSize) <= remaining {
			tail, admitted, readErr := readAt(after.Offset-int64(tailSize), tailSize)
			if readErr != nil {
				return TranscriptScanResult{}, readErr
			}
			if admitted {
				after.ParsedTail = tail
			}
		}
	}
	if (result.RecordsParsed >= options.MaxRecords || result.BytesRead >= options.MaxBytes) &&
		after.Offset+int64(len(after.PendingLine))+after.DiscardLineBytes < fileSize {
		result.BudgetExhausted = true
	}
	if err := options.Context.Err(); err != nil {
		return TranscriptScanResult{}, err
	}
	result.Receipt = &TranscriptScanReceipt{state, before, after, false}
	return result, nil
}

func transcriptReadThroughSnapshotEOF(readThrough, snapshotSize int64) bool {
	return readThrough >= snapshotSize
}

func resetTranscriptContent(state *TranscriptScannerState) {
	state.Offset = 0
	state.UsageCommittedEOFSize = 0
	state.UsageCommittedEOFKnown = false
	state.Prefix = nil
	state.PendingLine = nil
	clearDiscardedLine(state)
	state.ParsedTail = nil
	state.ClaudeUsage = nil
	state.ClaudeOccurrences = nil
	state.ClaudeMessageOrder = nil
	state.ClaudeMessageOrderRebuildDone = false
	state.ClaudeMessageOrderRebuildActive = false
	state.ClaudeMessageOrderRebuildOffset = 0
	state.ClaudeMessageOrderRebuildBuffer = nil
	state.ClaudeMessageOrderRebuildLine = nil
	state.ClaudeMessageOrderRebuildSequence = 0
	state.ClaudeMessageOrderRebuildOrder = nil
	state.ClaudeMessageOrderRebuildOrderHead = 0
	state.ClaudeMessageOrderRebuildPresent = nil
	state.ClaudeSequence = 0
	resetCodexUsageState(state)
	state.CodexModel = ""
	state.CodexModelEvidence = ""
	state.CodexEffort = ""
	state.CodexPricingProfile = ""
	state.CodexServiceTier = ""
	state.CodexSuppressForkHistory = false
	state.CodexThreadID = ""
	state.CodexForkChildThreadID = ""
	state.CodexForkID = ""
	state.CodexForkRepairComplete = false
	state.CodexSequence = 0
	state.ResetCount++
}

type transcriptCountingReader struct {
	reader io.Reader
	read   int64
}

func (r *transcriptCountingReader) Read(buffer []byte) (int, error) {
	n, err := r.reader.Read(buffer)
	r.read += int64(n)
	return n, err
}

// readTranscriptLine returns a bounded prefix when a record crosses the
// caller's remaining budget. The caller persists that prefix and resumes at
// its end on the next cycle; read-ahead beyond the returned prefix is still
// charged through the wrapped reader and may be reread later.
func readTranscriptLine(ctx context.Context, reader *bufio.Reader, maxBytes int64) ([]byte, int64, bool, bool, error) {
	return tailfile.ReadRecord(ctx, reader, maxBytes)
}

func appendDiscardLineTail(state *TranscriptScannerState, data []byte) {
	if len(data) >= transcriptDiscardLineTailBytes {
		state.DiscardLineTail = append(state.DiscardLineTail[:0], data[len(data)-transcriptDiscardLineTailBytes:]...)
		return
	}
	state.DiscardLineTail = append(state.DiscardLineTail, data...)
	if len(state.DiscardLineTail) > transcriptDiscardLineTailBytes {
		state.DiscardLineTail = append(state.DiscardLineTail[:0], state.DiscardLineTail[len(state.DiscardLineTail)-transcriptDiscardLineTailBytes:]...)
	}
}

func clearDiscardedLine(state *TranscriptScannerState) {
	state.DiscardingLine = false
	state.DiscardLineBytes = 0
	state.DiscardLineTail = nil
	state.DiscardLineProjection = nil
	state.DiscardLineProjectionDone = false
	state.DiscardJSONStack = nil
	state.DiscardJSONLexical = discardLexNone
	state.DiscardJSONNumberState = 0
	state.DiscardJSONLiteral = ""
	state.DiscardJSONLiteralIndex = 0
	state.DiscardJSONString = false
	state.DiscardJSONStringIsKey = false
	state.DiscardJSONStringKeep = false
	state.DiscardJSONStringEscape = false
	state.DiscardJSONUnicodeLeft = 0
	state.DiscardJSONStringUTF8 = nil
	state.DiscardJSONStringRaw = nil
	state.DiscardJSONStringLong = false
	state.DiscardJSONRootStarted = false
	state.DiscardJSONRootDone = false
	state.DiscardJSONCompacted = false
	state.DiscardJSONCapture = false
	state.DiscardJSONCaptureDepth = 0
}

func observeDiscardedCodexLine(state *TranscriptScannerState, data []byte) error {
	for _, value := range data {
		if state.DiscardJSONRootDone {
			if !transcriptJSONWhitespace(value) {
				return fmt.Errorf("oversized transcript record has trailing data after its JSON object")
			}
			continue
		}
		if state.DiscardJSONLexical == discardLexNumber {
			consumed, err := consumeDiscardJSONNumber(state, value)
			if err != nil {
				return err
			}
			if consumed {
				if state.DiscardJSONCapture {
					if err := appendDiscardLineProjectionByte(state, value); err != nil {
						return err
					}
				}
				continue
			}
		}
		if state.DiscardJSONLexical == discardLexLiteral {
			if state.DiscardJSONLiteralIndex >= len(state.DiscardJSONLiteral) || value != state.DiscardJSONLiteral[state.DiscardJSONLiteralIndex] {
				return fmt.Errorf("oversized transcript record contains malformed JSON literal")
			}
			if state.DiscardJSONCapture {
				if err := appendDiscardLineProjectionByte(state, value); err != nil {
					return err
				}
			}
			state.DiscardJSONLiteralIndex++
			if state.DiscardJSONLiteralIndex == len(state.DiscardJSONLiteral) {
				state.DiscardJSONLexical = discardLexNone
				state.DiscardJSONLiteral = ""
				state.DiscardJSONLiteralIndex = 0
				if err := completeDiscardJSONValue(state); err != nil {
					return err
				}
			}
			continue
		}
		if state.DiscardJSONString {
			closing := value == '"' && !state.DiscardJSONStringEscape && state.DiscardJSONUnicodeLeft == 0
			if state.DiscardJSONCapture {
				if err := appendDiscardLineProjectionByte(state, value); err != nil {
					return err
				}
			}
			if err := consumeDiscardJSONStringByte(state, value); err != nil {
				return err
			}
			if closing {
				if err := completeDiscardJSONString(state); err != nil {
					return err
				}
			}
			continue
		}
		if transcriptJSONWhitespace(value) {
			continue
		}
		if state.DiscardJSONCapture {
			if err := appendDiscardLineProjectionByte(state, value); err != nil {
				return err
			}
		}
		if state.DiscardJSONLexical == discardLexNumber {
			if err := completeDiscardJSONNumber(state); err != nil {
				return err
			}
		}
		if value == '"' && discardJSONObjectExpectsKey(state) {
			state.DiscardJSONString = true
			state.DiscardJSONStringIsKey = true
			state.DiscardJSONStringKeep = true
			state.DiscardJSONStringRaw = state.DiscardJSONStringRaw[:0]
			state.DiscardJSONStringLong = false
			continue
		}
		handled, err := consumeDiscardJSONStructureByte(state, value)
		if err != nil {
			return err
		}
		if handled {
			continue
		}
		if !canStartDiscardJSONValue(state) {
			return fmt.Errorf("oversized transcript record has malformed JSON structure")
		}
		childPath, target, err := beginDiscardJSONValue(state, value)
		if err != nil {
			return err
		}
		if target {
			if err := appendDiscardLineProjectionByte(state, value); err != nil {
				return err
			}
		}
		switch value {
		case '{':
			if len(state.DiscardJSONStack) == 0 {
				if state.DiscardJSONRootStarted {
					return fmt.Errorf("oversized transcript record has multiple JSON roots")
				}
				state.DiscardJSONRootStarted = true
				childPath = discardPathRoot
			}
			if len(state.DiscardJSONStack) >= transcriptDiscardJSONMaxDepth {
				return fmt.Errorf("oversized transcript record exceeds JSON nesting limit")
			}
			state.DiscardJSONStack = append(state.DiscardJSONStack, transcriptDiscardJSONFrame{Kind: discardFrameObject, Expect: discardExpectObjectKeyOrEnd, Path: childPath})
		case '[':
			if len(state.DiscardJSONStack) == 0 {
				return fmt.Errorf("oversized Codex transcript root is not an object")
			}
			if len(state.DiscardJSONStack) >= transcriptDiscardJSONMaxDepth {
				return fmt.Errorf("oversized transcript record exceeds JSON nesting limit")
			}
			state.DiscardJSONStack = append(state.DiscardJSONStack, transcriptDiscardJSONFrame{Kind: discardFrameArray, Expect: discardExpectArrayValueOrEnd, Path: childPath})
		case '"':
			state.DiscardJSONString = true
			state.DiscardJSONStringIsKey = false
			state.DiscardJSONStringKeep = discardJSONRootTypeValue(state)
			state.DiscardJSONStringRaw = state.DiscardJSONStringRaw[:0]
			state.DiscardJSONStringLong = false
		case 't', 'f', 'n':
			state.DiscardJSONLexical = discardLexLiteral
			switch value {
			case 't':
				state.DiscardJSONLiteral = "true"
			case 'f':
				state.DiscardJSONLiteral = "false"
			case 'n':
				state.DiscardJSONLiteral = "null"
			}
			state.DiscardJSONLiteralIndex = 1
		case '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9':
			state.DiscardJSONLexical = discardLexNumber
			state.DiscardJSONNumberState = startDiscardJSONNumber(value)
		case ':':
			if len(state.DiscardJSONStack) == 0 {
				return fmt.Errorf("oversized transcript record has a misplaced JSON colon")
			}
			frame := &state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
			if frame.Kind != discardFrameObject || frame.Expect != discardExpectObjectColon {
				return fmt.Errorf("oversized transcript record has a misplaced JSON colon")
			}
			frame.Expect = discardExpectObjectValue
		case ',':
			if len(state.DiscardJSONStack) == 0 {
				return fmt.Errorf("oversized transcript record has a misplaced JSON comma")
			}
			frame := &state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
			switch {
			case frame.Kind == discardFrameObject && frame.Expect == discardExpectObjectCommaOrEnd:
				frame.Expect = discardExpectObjectKey
			case frame.Kind == discardFrameArray && frame.Expect == discardExpectArrayCommaOrEnd:
				frame.Expect = discardExpectArrayValue
			default:
				return fmt.Errorf("oversized transcript record has a misplaced JSON comma")
			}
		case '}':
			if len(state.DiscardJSONStack) == 0 {
				return fmt.Errorf("oversized transcript record has a misplaced JSON object close")
			}
			frame := state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
			if frame.Kind != discardFrameObject || frame.Expect != discardExpectObjectKeyOrEnd && frame.Expect != discardExpectObjectCommaOrEnd {
				return fmt.Errorf("oversized transcript record has a malformed JSON object")
			}
			state.DiscardJSONStack = state.DiscardJSONStack[:len(state.DiscardJSONStack)-1]
			if err := completeDiscardJSONValue(state); err != nil {
				return err
			}
		case ']':
			if len(state.DiscardJSONStack) == 0 {
				return fmt.Errorf("oversized transcript record has a misplaced JSON array close")
			}
			frame := state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
			if frame.Kind != discardFrameArray || frame.Expect != discardExpectArrayValueOrEnd && frame.Expect != discardExpectArrayCommaOrEnd {
				return fmt.Errorf("oversized transcript record has a malformed JSON array")
			}
			state.DiscardJSONStack = state.DiscardJSONStack[:len(state.DiscardJSONStack)-1]
			if err := completeDiscardJSONValue(state); err != nil {
				return err
			}
		default:
			return fmt.Errorf("oversized transcript record contains malformed JSON value")
		}
	}
	return nil
}

func transcriptJSONWhitespace(value byte) bool {
	return value == ' ' || value == '\t' || value == '\r' || value == '\n'
}

func discardJSONObjectExpectsKey(state *TranscriptScannerState) bool {
	if len(state.DiscardJSONStack) == 0 {
		return false
	}
	frame := state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
	return frame.Kind == discardFrameObject && (frame.Expect == discardExpectObjectKeyOrEnd || frame.Expect == discardExpectObjectKey)
}

func canStartDiscardJSONValue(state *TranscriptScannerState) bool {
	if len(state.DiscardJSONStack) == 0 {
		return !state.DiscardJSONRootStarted
	}
	frame := state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
	if frame.Kind == discardFrameObject {
		return frame.Expect == discardExpectObjectValue
	}
	return frame.Expect == discardExpectArrayValueOrEnd || frame.Expect == discardExpectArrayValue
}

func consumeDiscardJSONStructureByte(state *TranscriptScannerState, value byte) (bool, error) {
	switch value {
	case ':':
		if len(state.DiscardJSONStack) == 0 {
			return true, fmt.Errorf("oversized transcript record has a misplaced JSON colon")
		}
		frame := &state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
		if frame.Kind != discardFrameObject || frame.Expect != discardExpectObjectColon {
			return true, fmt.Errorf("oversized transcript record has a misplaced JSON colon")
		}
		frame.Expect = discardExpectObjectValue
		return true, nil
	case ',':
		if len(state.DiscardJSONStack) == 0 {
			return true, fmt.Errorf("oversized transcript record has a misplaced JSON comma")
		}
		frame := &state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
		switch {
		case frame.Kind == discardFrameObject && frame.Expect == discardExpectObjectCommaOrEnd:
			frame.Expect = discardExpectObjectKey
		case frame.Kind == discardFrameArray && frame.Expect == discardExpectArrayCommaOrEnd:
			frame.Expect = discardExpectArrayValue
		default:
			return true, fmt.Errorf("oversized transcript record has a misplaced JSON comma")
		}
		return true, nil
	case '}':
		if len(state.DiscardJSONStack) == 0 {
			return true, fmt.Errorf("oversized transcript record has a misplaced JSON object close")
		}
		frame := state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
		if frame.Kind != discardFrameObject || frame.Expect != discardExpectObjectKeyOrEnd && frame.Expect != discardExpectObjectCommaOrEnd {
			return true, fmt.Errorf("oversized transcript record has a malformed JSON object")
		}
		state.DiscardJSONStack = state.DiscardJSONStack[:len(state.DiscardJSONStack)-1]
		return true, completeDiscardJSONValue(state)
	case ']':
		if len(state.DiscardJSONStack) == 0 {
			return true, fmt.Errorf("oversized transcript record has a misplaced JSON array close")
		}
		frame := state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
		if frame.Kind != discardFrameArray || frame.Expect != discardExpectArrayValueOrEnd && frame.Expect != discardExpectArrayCommaOrEnd {
			return true, fmt.Errorf("oversized transcript record has a malformed JSON array")
		}
		state.DiscardJSONStack = state.DiscardJSONStack[:len(state.DiscardJSONStack)-1]
		return true, completeDiscardJSONValue(state)
	default:
		return false, nil
	}
}

func beginDiscardJSONValue(state *TranscriptScannerState, first byte) (byte, bool, error) {
	if len(state.DiscardJSONStack) == 0 {
		if first != '{' {
			return discardPathOther, false, fmt.Errorf("oversized Codex transcript root is not an object")
		}
		return discardJSONContainerPath(state, first), false, nil
	}
	parent := &state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
	if parent.Kind == discardFrameObject && parent.Path == discardPathRoot && parent.Key == "type" {
		state.DiscardJSONCompacted = false
	}
	if parent.Kind == discardFrameObject && parent.Path == discardPathRoot && parent.Key == "payload" {
		state.DiscardLineProjection = nil
		state.DiscardLineProjectionDone = false
		state.DiscardJSONCapture = false
		state.DiscardJSONCaptureDepth = 0
	}
	if parent.Kind == discardFrameObject && parent.Path == discardPathPayload && parent.Key == "latest_token_usage_record" {
		state.DiscardLineProjection = nil
		state.DiscardLineProjectionDone = false
		state.DiscardJSONCapture = true
		state.DiscardJSONCaptureDepth = len(state.DiscardJSONStack)
		return discardPathOther, true, nil
	}
	if first == '{' {
		return discardJSONContainerPath(state, first), false, nil
	}
	return discardPathOther, false, nil
}

func discardJSONRootTypeValue(state *TranscriptScannerState) bool {
	if len(state.DiscardJSONStack) != 1 {
		return false
	}
	frame := state.DiscardJSONStack[0]
	return frame.Kind == discardFrameObject && frame.Path == discardPathRoot && frame.Key == "type"
}

func appendDiscardLineProjectionByte(state *TranscriptScannerState, value byte) error {
	if len(state.DiscardLineProjection) >= transcriptCodexUsageProjectionBytes {
		return fmt.Errorf("oversized Codex latest token usage record exceeds %d-byte projection limit", transcriptCodexUsageProjectionBytes)
	}
	state.DiscardLineProjection = append(state.DiscardLineProjection, value)
	return nil
}

func consumeDiscardJSONStringByte(state *TranscriptScannerState, value byte) error {
	if len(state.DiscardJSONStringUTF8) > 0 {
		state.DiscardJSONStringUTF8 = append(state.DiscardJSONStringUTF8, value)
		if utf8.FullRune(state.DiscardJSONStringUTF8) {
			runeValue, size := utf8.DecodeRune(state.DiscardJSONStringUTF8)
			if runeValue == utf8.RuneError && size == 1 {
				return fmt.Errorf("oversized transcript record contains invalid UTF-8 in a JSON string")
			}
			state.DiscardJSONStringUTF8 = nil
		}
	} else if state.DiscardJSONUnicodeLeft == 0 && !state.DiscardJSONStringEscape && value >= utf8.RuneSelf {
		candidate := []byte{value}
		if utf8.FullRune(candidate) {
			runeValue, size := utf8.DecodeRune(candidate)
			if runeValue == utf8.RuneError && size == 1 {
				return fmt.Errorf("oversized transcript record contains invalid UTF-8 in a JSON string")
			}
		} else {
			state.DiscardJSONStringUTF8 = candidate
		}
	}
	if state.DiscardJSONUnicodeLeft > 0 {
		if !isHexDigit(value) {
			return fmt.Errorf("oversized transcript record has an invalid JSON unicode escape")
		}
		state.DiscardJSONUnicodeLeft--
	} else if state.DiscardJSONStringEscape {
		state.DiscardJSONStringEscape = false
		switch value {
		case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
		case 'u':
			state.DiscardJSONUnicodeLeft = 4
		default:
			return fmt.Errorf("oversized transcript record has an invalid JSON escape")
		}
	} else if value == '\\' {
		state.DiscardJSONStringEscape = true
	} else if value == '"' {
		state.DiscardJSONString = false
	} else if value < 0x20 {
		return fmt.Errorf("oversized transcript record contains an unescaped JSON control byte")
	}
	if value != '"' && state.DiscardJSONStringKeep && !state.DiscardJSONStringLong {
		if len(state.DiscardJSONStringRaw) == transcriptDiscardJSONTokenBytes {
			state.DiscardJSONStringLong = true
			state.DiscardJSONStringRaw = nil
		} else {
			state.DiscardJSONStringRaw = append(state.DiscardJSONStringRaw, value)
		}
	}
	return nil
}

func completeDiscardJSONString(state *TranscriptScannerState) error {
	var value string
	if !state.DiscardJSONStringLong {
		raw := make([]byte, 0, len(state.DiscardJSONStringRaw)+2)
		raw = append(raw, '"')
		raw = append(raw, state.DiscardJSONStringRaw...)
		raw = append(raw, '"')
		if err := json.Unmarshal(raw, &value); err != nil {
			return fmt.Errorf("oversized transcript record has a malformed JSON string")
		}
	}
	if state.DiscardJSONStringIsKey {
		if len(state.DiscardJSONStack) == 0 {
			return fmt.Errorf("oversized transcript record has a JSON key outside an object")
		}
		frame := &state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
		if frame.Kind != discardFrameObject || frame.Expect != discardExpectObjectKeyOrEnd && frame.Expect != discardExpectObjectKey {
			return fmt.Errorf("oversized transcript record has a misplaced JSON key")
		}
		frame.Key = value
		frame.Expect = discardExpectObjectColon
	} else {
		if discardJSONRootTypeValue(state) {
			state.DiscardJSONCompacted = value == "compacted"
		}
		if err := completeDiscardJSONValue(state); err != nil {
			return err
		}
	}
	state.DiscardJSONString = false
	state.DiscardJSONStringIsKey = false
	state.DiscardJSONStringKeep = false
	state.DiscardJSONStringEscape = false
	state.DiscardJSONUnicodeLeft = 0
	if len(state.DiscardJSONStringUTF8) != 0 {
		return fmt.Errorf("oversized transcript record ends a JSON string in incomplete UTF-8")
	}
	state.DiscardJSONStringRaw = nil
	state.DiscardJSONStringLong = false
	return nil
}

func completeDiscardJSONValue(state *TranscriptScannerState) error {
	if len(state.DiscardJSONStack) == 0 {
		state.DiscardJSONRootDone = true
	} else {
		frame := &state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
		switch {
		case frame.Kind == discardFrameObject && frame.Expect == discardExpectObjectValue:
			frame.Expect = discardExpectObjectCommaOrEnd
			frame.Key = ""
		case frame.Kind == discardFrameArray && (frame.Expect == discardExpectArrayValueOrEnd || frame.Expect == discardExpectArrayValue):
			frame.Expect = discardExpectArrayCommaOrEnd
		default:
			return fmt.Errorf("oversized transcript record has malformed JSON value placement")
		}
	}
	if state.DiscardJSONCapture && len(state.DiscardJSONStack) == state.DiscardJSONCaptureDepth {
		state.DiscardJSONCapture = false
		state.DiscardJSONCaptureDepth = 0
		state.DiscardLineProjectionDone = true
	}
	return nil
}

func completeDiscardJSONNumber(state *TranscriptScannerState) error {
	switch state.DiscardJSONNumberState {
	case discardNumberZero, discardNumberInteger, discardNumberFraction, discardNumberExponentDigits:
		state.DiscardJSONLexical = discardLexNone
		state.DiscardJSONNumberState = 0
		return completeDiscardJSONValue(state)
	default:
		return fmt.Errorf("oversized transcript record has an incomplete JSON number")
	}
}

func startDiscardJSONNumber(value byte) byte {
	switch value {
	case '-':
		return discardNumberMinus
	case '0':
		return discardNumberZero
	default:
		return discardNumberInteger
	}
}

func consumeDiscardJSONNumber(state *TranscriptScannerState, value byte) (bool, error) {
	stateValue := state.DiscardJSONNumberState
	switch {
	case value >= '0' && value <= '9':
		switch stateValue {
		case discardNumberMinus:
			if value == '0' {
				state.DiscardJSONNumberState = discardNumberZero
			} else {
				state.DiscardJSONNumberState = discardNumberInteger
			}
		case discardNumberZero:
			return false, fmt.Errorf("oversized transcript record has a leading zero in a JSON number")
		case discardNumberInteger, discardNumberFraction, discardNumberExponentDigits:
		case discardNumberDot:
			state.DiscardJSONNumberState = discardNumberFraction
		case discardNumberExponent, discardNumberExponentSign:
			state.DiscardJSONNumberState = discardNumberExponentDigits
		default:
			return false, fmt.Errorf("oversized transcript record has a malformed JSON number")
		}
		return true, nil
	case value == '.' && (stateValue == discardNumberZero || stateValue == discardNumberInteger):
		state.DiscardJSONNumberState = discardNumberDot
		return true, nil
	case (value == 'e' || value == 'E') && (stateValue == discardNumberZero || stateValue == discardNumberInteger || stateValue == discardNumberFraction):
		state.DiscardJSONNumberState = discardNumberExponent
		return true, nil
	case (value == '+' || value == '-') && stateValue == discardNumberExponent:
		state.DiscardJSONNumberState = discardNumberExponentSign
		return true, nil
	case transcriptJSONWhitespace(value) || value == ',' || value == ']' || value == '}':
		return false, completeDiscardJSONNumber(state)
	default:
		return false, fmt.Errorf("oversized transcript record has a malformed JSON number")
	}
}

func discardJSONContainerPath(state *TranscriptScannerState, first byte) byte {
	if len(state.DiscardJSONStack) == 0 {
		return discardPathRoot
	}
	parent := state.DiscardJSONStack[len(state.DiscardJSONStack)-1]
	if parent.Kind == discardFrameObject && parent.Path == discardPathRoot && parent.Key == "payload" && first == '{' {
		return discardPathPayload
	}
	return discardPathOther
}

func isHexDigit(value byte) bool {
	return value >= '0' && value <= '9' || value >= 'a' && value <= 'f' || value >= 'A' && value <= 'F'
}

func appendNormalizedTranscriptRecord(source TranscriptSource, state *TranscriptScannerState, record map[string]any, options TranscriptScanOptions, result *TranscriptScanResult, atoms []UsageAtom) bool {
	if source.Provider == "codex" {
		sequence := state.CodexSequence - 1
		threadID := transcriptThreadIdentity(source, state)
		for index := range atoms {
			atoms[index].EventID = fmt.Sprintf("codex:%s:%d", threadID, sequence)
		}
	}
	if source.Provider == "codex" && state.CodexSuppressForkHistory {
		for _, atom := range atoms {
			if tombstone, ok := usageAtomTombstone(atom); ok {
				result.Tombstones = append(result.Tombstones, tombstone)
			}
		}
		atoms = nil
	}
	if options.CodexForkRepairOnly {
		atoms = nil
		if codexInterAgentHandoff(record) {
			state.CodexForkRepairComplete = true
			return true
		}
	}
	result.Atoms = append(result.Atoms, atoms...)
	return false
}

func finishDiscardedCodexLine(source TranscriptSource, state *TranscriptScannerState, options TranscriptScanOptions, result *TranscriptScanResult) error {
	if source.Provider != "codex" || !state.DiscardJSONRootDone || len(state.DiscardJSONStack) != 0 || state.DiscardJSONLexical != discardLexNone || state.DiscardJSONString || !state.DiscardJSONCompacted || !state.DiscardLineProjectionDone {
		return fmt.Errorf("oversized transcript record has no valid direct Codex compacted usage projection")
	}
	var record map[string]any
	if err := json.Unmarshal(state.DiscardLineProjection, &record); err != nil {
		return fmt.Errorf("decode oversized Codex latest token usage record: %w", err)
	}
	payload, _ := record["payload"].(map[string]any)
	threadUsage, hasThreadUsage := payload["thread_token_usage"].(map[string]any)
	usage, hasUsage := payload["usage"].(map[string]any)
	current, transition := codexUsageCounters(threadUsage), codexUsageCounters(usage)
	if record["type"] != "token_usage_record" || !hasThreadUsage || !hasUsage || len(current) == 0 || len(transition) == 0 {
		return fmt.Errorf("oversized Codex latest token usage record lacks thread and transition counters")
	}
	if len(codexUsageDomains(state)["thread"]) == 0 {
		baseline := cloneCounters(current)
		for key, value := range transition {
			if value < 0 || current[key] < value {
				return fmt.Errorf("oversized Codex latest token usage record has an invalid transition baseline")
			}
			baseline[key] = current[key] - value
		}
		state.CodexUsageDomains["thread"] = baseline
	}
	state.CodexSequence++
	atoms, err := normalizeTranscriptRecord(source, state, record)
	if err != nil {
		return err
	}
	appendNormalizedTranscriptRecord(source, state, record, options, result, atoms)
	return nil
}

// transcriptLineMayContainUsage is a cheap lexical gate for the JSONL hot
// path. Most Codex rollout lines are progress/event records with no token
// counters, and most Claude lines have no message usage object. We still run
// the full decoder for every candidate, so this only skips provably irrelevant
// records and does not change cursor advancement or malformed-line handling.
func transcriptLineMayContainUsage(provider string, line []byte) bool {
	if provider == "claude" {
		return bytes.Contains(line, []byte(`"usage"`))
	}
	for _, marker := range [][]byte{
		[]byte(`"session_meta"`), []byte(`"turn_context"`), []byte(`"token_usage_record"`),
		[]byte(`"total_token_usage"`), []byte(`"last_token_usage"`), []byte(`"thread_token_usage"`),
		[]byte(`"thread_settings_applied"`), []byte(`"inter_agent_communication_metadata"`),
	} {
		if bytes.Contains(line, marker) {
			return true
		}
	}
	return false
}

// applyCodexContextRecord advances the context that applies to subsequent
// usage records. Codex has emitted both wrapped event_msg records and
// top-level context records over time, so both formats share this transition.
func applyCodexContextRecord(source TranscriptSource, state *TranscriptScannerState, record map[string]any) (bool, error) {
	typeName, _ := record["type"].(string)
	payload, _ := record["payload"].(map[string]any)
	eventType, _ := payload["type"].(string)
	if typeName == "session_meta" {
		if id := codexSessionMetaThreadID(payload); id != "" {
			state.CodexThreadID = id
		}
		if model, ok := payload["model"].(string); ok {
			if strings.TrimSpace(model) != "" {
				state.CodexModel = model
				state.CodexModelEvidence = "session_meta.payload.model"
			}
		}
		updateCodexUsageContext(state, payload, "effort")
		forkParent := ""
		explicitFork := false
		if parent, ok := payload["forked_from_id"].(string); ok {
			if threadSource, ok := payload["thread_source"].(string); ok && strings.EqualFold(strings.TrimSpace(threadSource), "subagent") {
				forkParent = strings.TrimSpace(parent)
				explicitFork = forkParent != ""
			}
		}
		if sourceInfo, ok := payload["source"].(map[string]any); ok {
			if subagent, ok := sourceInfo["subagent"].(map[string]any); ok {
				if spawn, ok := subagent["thread_spawn"].(map[string]any); ok {
					if parent, ok := spawn["parent_thread_id"].(string); ok {
						forkParent = strings.TrimSpace(parent)
					}
				}
			}
		}
		if forkParent != "" {
			state.CodexForkID = forkParent
		}
		if explicitFork {
			state.CodexSuppressForkHistory = true
			if id := codexSessionMetaThreadID(payload); id != "" {
				state.CodexForkChildThreadID = id
			}
		}
		return true, nil
	}
	if typeName == "turn_context" {
		if model, ok := payload["model"].(string); ok {
			if strings.TrimSpace(model) != "" {
				state.CodexModel = model
				state.CodexModelEvidence = "turn_context.payload.model"
			}
		}
		updateCodexUsageContext(state, payload, "effort")
		return true, nil
	}
	if typeName == "inter_agent_communication_metadata" || (typeName == "event_msg" && eventType == "inter_agent_communication_metadata") {
		state.CodexSuppressForkHistory = false
		// Ordinary handoffs keep the transcript UUID; assigning the source fallback would reset cumulative usage.
		if state.CodexForkChildThreadID != "" {
			state.CodexThreadID = state.CodexForkChildThreadID
		} else if state.CodexThreadID == "" && source.ThreadID != "" {
			// Legacy usage records may omit thread_id, so retain the inventory identity only when no transcript ID exists.
			state.CodexThreadID = source.ThreadID
		}
		return true, nil
	}
	if typeName == "event_msg" && eventType == "thread_settings_applied" {
		settings, _ := payload["thread_settings"].(map[string]any)
		if model, ok := settings["model"].(string); ok && strings.TrimSpace(model) != "" {
			state.CodexModel = model
			state.CodexModelEvidence = "thread_settings_applied.thread_settings.model"
		}
		updateCodexUsageContext(state, settings, "reasoning_effort", "effort")
		return true, nil
	}
	return false, nil
}

func codexSessionMetaThreadID(payload map[string]any) string {
	id, _ := payload["id"].(string)
	if strings.TrimSpace(id) == "" {
		id, _ = payload["thread_id"].(string)
	}
	return strings.TrimSpace(id)
}

func codexInterAgentHandoff(record map[string]any) bool {
	typeName, _ := record["type"].(string)
	payload, _ := record["payload"].(map[string]any)
	eventType, _ := payload["type"].(string)
	return typeName == "inter_agent_communication_metadata" ||
		(typeName == "event_msg" && eventType == "inter_agent_communication_metadata")
}

func normalizeTranscriptRecord(source TranscriptSource, state *TranscriptScannerState, record map[string]any) ([]UsageAtom, error) {
	observed := transcriptTimestamp(record["timestamp"])
	metadata := sourceUsageMetadata(source.Provider, "unknown", "unknown", transcriptThreadIdentity(source, state), source.Provider)
	if source.Provider == "codex" {
		// Python's Codex usage atoms use the OpenAI catalog identity even though
		// the source file is a Codex transcript. Keep the execution source and
		// endpoint explicit so materialization resolves the same pricing row and
		// preserves the provider attribution shown by Python.
		metadata.Provider = "openai"
		metadata.ExecutionSource = "codex"
		metadata.Endpoint = "responses"
	}
	if source.Provider == "claude" {
		typeName, _ := record["type"].(string)
		if typeName != "assistant" || observed <= 0 {
			return nil, nil
		}
		metadata.Provider = "anthropic"
		metadata.Endpoint = "messages"
		message, ok := record["message"].(map[string]any)
		if !ok {
			return nil, nil
		}
		usage, _ := message["usage"].(map[string]any)
		counters := claudeRecordUsage(usage)
		if len(counters) == 0 {
			return nil, nil
		}
		if model, ok := message["model"].(string); ok {
			if strings.TrimSpace(model) != "" {
				metadata.Model = model
				metadata.ModelEvidence = "assistant.message.model"
			}
		}
		messageID, _ := message["id"].(string)
		messageID = strings.TrimSpace(messageID)
		if messageID == "" {
			messageID = fmt.Sprintf("line-%d", state.ClaudeSequence-1)
		}
		if len(messageID) > 256 {
			messageID = messageID[:256]
		}
		if state.ClaudeOccurrences == nil {
			state.ClaudeOccurrences = make(map[string]int64)
		}
		previous := state.ClaudeUsage
		if previous == nil {
			previous = make(map[string]UsageCounters)
			state.ClaudeUsage = previous
		}
		occurrence := state.ClaudeOccurrences[messageID]
		if _, hasOccurrence := state.ClaudeOccurrences[messageID]; !hasOccurrence {
			_, hasPreviousUsage := previous[messageID]
			recordSequence := state.ClaudeSequence - 1
			if hasPreviousUsage || recordSequence >= maxClaudeMessageIDState {
				// The bounded cursor may have evicted this ID's local revision count.
				// A global record sequence is persisted across restarts and cannot reuse
				// an earlier per-message revision identity.
				occurrence = recordSequence
			}
		}
		metadata.Effort = "unknown"
		effort, _ := message["effort"].(string)
		if strings.TrimSpace(effort) == "" {
			effort, _ = record["effort"].(string)
		}
		if strings.TrimSpace(effort) != "" {
			metadata.Effort = normalizeTranscriptEffort(effort)
		}
		if _, exists := previous[messageID]; !exists {
			state.ClaudeMessageOrder = append(state.ClaudeMessageOrder, messageID)
			state.ClaudeMessageOrderRebuildDone = true
		}
		delta, _, err := DeltaUsageCounters(previous[messageID], counters)
		if err != nil {
			return nil, err
		}
		state.ClaudeOccurrences[messageID] = occurrence + 1
		previous[messageID] = counters
		for len(state.ClaudeMessageOrder) > maxClaudeMessageIDState {
			retiredMessageID := state.ClaudeMessageOrder[0]
			state.ClaudeMessageOrder = state.ClaudeMessageOrder[1:]
			delete(previous, retiredMessageID)
			delete(state.ClaudeOccurrences, retiredMessageID)
		}
		atoms, err := NormalizeClaudeUsageMap(anyCounters(delta), observed, metadata)
		if err != nil {
			return nil, err
		}
		eventID := fmt.Sprintf("claude:%s:%s", metadata.ThreadID, messageID)
		if occurrence > 0 {
			eventID += fmt.Sprintf(":revision-%d", occurrence)
		}
		for index := range atoms {
			atoms[index].EventID = eventID
		}
		addAgentIDs(atoms, source.AgentIDOrThread())
		return atoms, err
	}
	payload, _ := record["payload"].(map[string]any)
	if handled, err := applyCodexContextRecord(source, state, record); handled || err != nil {
		return nil, err
	}
	if record["type"] == "token_usage_record" {
		// Current Codex rollouts publish per-response usage together with a
		// cumulative thread_token_usage snapshot. Prefer the cumulative thread
		// counter so incremental scans can derive the delta from prior records.
		threadID, _ := payload["thread_id"].(string)
		if threadID != "" {
			if state.CodexThreadID != "" && state.CodexThreadID != threadID {
				resetCodexUsageState(state)
				state.CodexForkID = ""
			}
			state.CodexThreadID = threadID
		}
		if model, ok := payload["model"].(string); ok && model != "" {
			state.CodexModel = model
			state.CodexModelEvidence = "token_usage_record.payload.model"
		}
		updateCodexUsageContext(state, payload, "effort")
		if state.CodexForkChildThreadID != "" {
			metadata.ThreadID = state.CodexForkChildThreadID
		} else if state.CodexThreadID != "" {
			metadata.ThreadID = state.CodexThreadID
		}
		metadata.ForkID = state.CodexForkID
		metadata.Effort = firstNonEmpty(state.CodexEffort, "unknown")
		metadata.PricingProfile = firstNonEmpty(state.CodexPricingProfile, "default")
		metadata.ServiceTier = firstNonEmpty(state.CodexServiceTier, "default")
		metadata.ModelEvidence = firstNonEmpty(state.CodexModelEvidence, "unknown")
		if model := state.CodexModel; model != "" {
			metadata.Model = model
		}
		threadUsage, hasThreadUsage := payload["thread_token_usage"].(map[string]any)
		usage, hasUsage := payload["usage"].(map[string]any)
		turnUsage, hasTurnUsage := payload["turn_token_usage"].(map[string]any)
		responseID, _ := payload["response_id"].(string)
		turnID, _ := payload["turn_id"].(string)
		switch {
		case hasThreadUsage:
			return normalizeCodexUsageSnapshot(source, state, observed, metadata, "thread", codexUsageCounters(threadUsage), codexUsageCounters(threadUsage), true, responseID, codexUsageCounters(usage))
		case hasUsage:
			return normalizeCodexUsageSnapshot(source, state, observed, metadata, "response", codexUsageCounters(usage), nil, false, responseID, nil)
		case hasTurnUsage:
			if turnID == "" {
				turnID = "unknown-turn"
			}
			if state.CodexTurnID != turnID {
				state.CodexTurnID = turnID
				delete(codexUsageDomains(state), "turn")
			}
			return normalizeCodexUsageSnapshot(source, state, observed, metadata, "turn", codexUsageCounters(turnUsage), codexUsageCounters(turnUsage), true, responseID, nil)
		default:
			return nil, nil
		}
	}
	info, _ := payload["info"].(map[string]any)
	total, hasTotal := info["total_token_usage"].(map[string]any)
	last, _ := info["last_token_usage"].(map[string]any)
	if len(total) == 0 && len(last) == 0 {
		return nil, nil
	}
	model := state.CodexModel
	if model == "" {
		model = metadata.Model
	}
	if value, ok := payload["model"].(string); ok {
		model = value
	}
	metadata.Model = model
	if state.CodexForkChildThreadID != "" {
		metadata.ThreadID = state.CodexForkChildThreadID
	} else if state.CodexThreadID != "" {
		metadata.ThreadID = state.CodexThreadID
	}
	metadata.ForkID = state.CodexForkID
	metadata.Effort = firstNonEmpty(state.CodexEffort, "unknown")
	metadata.PricingProfile = firstNonEmpty(state.CodexPricingProfile, "default")
	metadata.ServiceTier = firstNonEmpty(state.CodexServiceTier, "default")
	metadata.ModelEvidence = firstNonEmpty(state.CodexModelEvidence, "unknown")
	usageSource := total
	if !hasTotal {
		usageSource = last
	}
	responseID, _ := info["response_id"].(string)
	domain := "legacy"
	var baseline UsageCounters
	if hasTotal {
		baseline = codexUsageCounters(total)
	} else {
		domain = "last"
	}
	return normalizeCodexUsageSnapshot(source, state, observed, metadata, domain, codexUsageCounters(usageSource), baseline, hasTotal, responseID, codexUsageCounters(last))
}

func boundClaudeMessageState(state *TranscriptScannerState) {
	if len(state.ClaudeUsage) == 0 {
		state.ClaudeMessageOrder = nil
		state.ClaudeMessageOrderRebuildDone = false
		state.ClaudeMessageOrderRebuildActive = false
		state.ClaudeMessageOrderRebuildOffset = 0
		state.ClaudeMessageOrderRebuildBuffer = nil
		state.ClaudeMessageOrderRebuildLine = nil
		state.ClaudeMessageOrderRebuildSequence = 0
		state.ClaudeMessageOrderRebuildOrder = nil
		state.ClaudeMessageOrderRebuildOrderHead = 0
		state.ClaudeMessageOrderRebuildPresent = nil
		state.ClaudeOccurrences = nil
		return
	}
	ordered := make([]string, 0, len(state.ClaudeUsage))
	seen := make(map[string]struct{}, len(state.ClaudeUsage))
	for _, messageID := range state.ClaudeMessageOrder {
		if _, exists := state.ClaudeUsage[messageID]; !exists {
			continue
		}
		if _, exists := seen[messageID]; exists {
			continue
		}
		seen[messageID] = struct{}{}
		ordered = append(ordered, messageID)
	}
	missing := make([]string, 0, len(state.ClaudeUsage)-len(ordered))
	for messageID := range state.ClaudeUsage {
		if _, exists := seen[messageID]; !exists {
			missing = append(missing, messageID)
		}
	}
	// Entries absent from an otherwise complete source-rebuilt order are stale
	// or malformed; keep their fallback deterministic.
	sort.Strings(missing)
	ordered = append(ordered, missing...)
	for len(ordered) > maxClaudeMessageIDState {
		retiredMessageID := ordered[0]
		ordered = ordered[1:]
		delete(state.ClaudeUsage, retiredMessageID)
		delete(state.ClaudeOccurrences, retiredMessageID)
	}
	for messageID := range state.ClaudeOccurrences {
		if _, exists := state.ClaudeUsage[messageID]; !exists {
			delete(state.ClaudeOccurrences, messageID)
		}
	}
	state.ClaudeMessageOrder = ordered
}

const claudeMessageOrderRebuildReadBytes = 64 * 1024

func claudeMessageOrderNeedsRebuild(state *TranscriptScannerState) bool {
	if state.ClaudeMessageOrderRebuildDone || len(state.ClaudeUsage) == 0 {
		return false
	}
	seen := make(map[string]struct{}, len(state.ClaudeMessageOrder))
	for _, messageID := range state.ClaudeMessageOrder {
		if _, exists := state.ClaudeUsage[messageID]; exists {
			seen[messageID] = struct{}{}
		}
	}
	return len(seen) < len(state.ClaudeUsage)
}

func validateClaudeMessageOrderRebuildState(state TranscriptScannerState) error {
	if state.ClaudeMessageOrderRebuildDone && state.ClaudeMessageOrderRebuildActive {
		return fmt.Errorf("Claude message-order rebuild state is inconsistent")
	}
	if !state.ClaudeMessageOrderRebuildActive {
		return nil
	}
	if state.ClaudeMessageOrderRebuildOffset < 0 || state.ClaudeMessageOrderRebuildOffset > state.Offset ||
		state.ClaudeMessageOrderRebuildSequence < 0 ||
		len(state.ClaudeMessageOrderRebuildBuffer) > claudeMessageOrderRebuildReadBytes ||
		len(state.ClaudeMessageOrderRebuildLine) > transcriptMaxPendingLineBytes ||
		len(state.ClaudeMessageOrderRebuildOrder) > maxClaudeMessageIDState ||
		len(state.ClaudeMessageOrderRebuildPresent) != len(state.ClaudeMessageOrderRebuildOrder) ||
		len(state.ClaudeMessageOrderRebuildOrder) == 0 && state.ClaudeMessageOrderRebuildOrderHead != 0 ||
		len(state.ClaudeMessageOrderRebuildOrder) > 0 && (state.ClaudeMessageOrderRebuildOrderHead < 0 || state.ClaudeMessageOrderRebuildOrderHead >= len(state.ClaudeMessageOrderRebuildOrder)) {
		return fmt.Errorf("Claude message-order rebuild state exceeds its bounds")
	}
	seen := make(map[string]struct{}, len(state.ClaudeMessageOrderRebuildOrder))
	for _, messageID := range state.ClaudeMessageOrderRebuildOrder {
		if len(messageID) == 0 || len(messageID) > 256 {
			return fmt.Errorf("Claude message-order rebuild ID is malformed")
		}
		if _, exists := seen[messageID]; exists {
			return fmt.Errorf("Claude message-order rebuild contains duplicate IDs")
		}
		if _, exists := state.ClaudeMessageOrderRebuildPresent[messageID]; !exists {
			return fmt.Errorf("Claude message-order rebuild index is inconsistent")
		}
		seen[messageID] = struct{}{}
	}
	return nil
}

// rebuildLegacyClaudeMessageOrder recovers the insertion order omitted by older
// Go cursor sidecars. It scans only through the already-committed byte offset,
// in the same byte/record budget as ordinary collection, and persists bounded
// progress so large transcripts do not turn an upgrade into one unbounded read.
func rebuildLegacyClaudeMessageOrder(file io.ReaderAt, state *TranscriptScannerState, options TranscriptScanOptions, remaining *int64, result *TranscriptScanResult) (bool, error) {
	if !state.ClaudeMessageOrderRebuildActive {
		state.ClaudeMessageOrderRebuildActive = true
		state.ClaudeMessageOrderRebuildOffset = 0
		state.ClaudeMessageOrderRebuildSequence = 0
		state.ClaudeMessageOrderRebuildBuffer = nil
		state.ClaudeMessageOrderRebuildLine = nil
		state.ClaudeMessageOrderRebuildOrder = nil
		state.ClaudeMessageOrderRebuildOrderHead = 0
		state.ClaudeMessageOrderRebuildPresent = make(map[string]struct{}, len(state.ClaudeUsage))
	}
	if state.ClaudeMessageOrderRebuildPresent == nil {
		state.ClaudeMessageOrderRebuildPresent = make(map[string]struct{}, len(state.ClaudeUsage))
	}
	processLine := func(line []byte) error {
		if len(line) > transcriptMaxPendingLineBytes {
			return fmt.Errorf("transcript record exceeds %d-byte parser limit", transcriptMaxPendingLineBytes)
		}
		result.RecordsParsed++
		record := options.Ingestion.Decode(line)
		if record == nil {
			return nil
		}
		sequence := state.ClaudeMessageOrderRebuildSequence
		state.ClaudeMessageOrderRebuildSequence++
		if messageID, ok := claudeUsageMessageID(record, sequence); ok {
			if _, exists := state.ClaudeMessageOrderRebuildPresent[messageID]; !exists {
				if len(state.ClaudeMessageOrderRebuildOrder) < maxClaudeMessageIDState {
					state.ClaudeMessageOrderRebuildOrder = append(state.ClaudeMessageOrderRebuildOrder, messageID)
				} else {
					oldest := state.ClaudeMessageOrderRebuildOrder[state.ClaudeMessageOrderRebuildOrderHead]
					delete(state.ClaudeMessageOrderRebuildPresent, oldest)
					state.ClaudeMessageOrderRebuildOrder[state.ClaudeMessageOrderRebuildOrderHead] = messageID
					state.ClaudeMessageOrderRebuildOrderHead = (state.ClaudeMessageOrderRebuildOrderHead + 1) % maxClaudeMessageIDState
				}
				state.ClaudeMessageOrderRebuildPresent[messageID] = struct{}{}
			}
		}
		return nil
	}
	for state.ClaudeMessageOrderRebuildOffset < state.Offset || len(state.ClaudeMessageOrderRebuildBuffer) > 0 {
		if err := options.Context.Err(); err != nil {
			return false, err
		}
		for result.RecordsParsed < options.MaxRecords {
			newline := bytes.IndexByte(state.ClaudeMessageOrderRebuildBuffer, '\n')
			if newline < 0 {
				if len(state.ClaudeMessageOrderRebuildBuffer) > 0 {
					state.ClaudeMessageOrderRebuildLine = append(state.ClaudeMessageOrderRebuildLine, state.ClaudeMessageOrderRebuildBuffer...)
					state.ClaudeMessageOrderRebuildBuffer = nil
					if len(state.ClaudeMessageOrderRebuildLine) > transcriptMaxPendingLineBytes {
						return false, fmt.Errorf("transcript record exceeds %d-byte parser limit", transcriptMaxPendingLineBytes)
					}
				}
				break
			}
			line := make([]byte, 0, len(state.ClaudeMessageOrderRebuildLine)+newline+1)
			line = append(line, state.ClaudeMessageOrderRebuildLine...)
			line = append(line, state.ClaudeMessageOrderRebuildBuffer[:newline+1]...)
			state.ClaudeMessageOrderRebuildLine = nil
			state.ClaudeMessageOrderRebuildBuffer = state.ClaudeMessageOrderRebuildBuffer[newline+1:]
			if err := processLine(line); err != nil {
				return false, err
			}
		}
		if result.RecordsParsed >= options.MaxRecords {
			return false, nil
		}
		if len(state.ClaudeMessageOrderRebuildBuffer) > 0 {
			continue
		}
		if state.ClaudeMessageOrderRebuildOffset >= state.Offset {
			break
		}
		if *remaining <= 0 {
			return false, nil
		}
		readSize := int64(claudeMessageOrderRebuildReadBytes)
		if readSize > *remaining {
			readSize = *remaining
		}
		if left := state.Offset - state.ClaudeMessageOrderRebuildOffset; readSize > left {
			readSize = left
		}
		chunk := make([]byte, int(readSize))
		n, err := file.ReadAt(chunk, state.ClaudeMessageOrderRebuildOffset)
		if err != nil && err != io.EOF {
			return false, err
		}
		if n == 0 {
			return false, fmt.Errorf("legacy Claude cursor offset exceeds transcript during order migration")
		}
		chunk = chunk[:n]
		state.ClaudeMessageOrderRebuildOffset += int64(n)
		*remaining -= int64(n)
		result.BytesRead += int64(n)
		result.FilesRead = 1
		state.ClaudeMessageOrderRebuildBuffer = append(state.ClaudeMessageOrderRebuildBuffer, chunk...)
	}
	if len(state.ClaudeMessageOrderRebuildLine) > 0 {
		if json.Valid(bytes.TrimSpace(state.ClaudeMessageOrderRebuildLine)) {
			if result.RecordsParsed >= options.MaxRecords {
				return false, nil
			}
			if err := processLine(state.ClaudeMessageOrderRebuildLine); err != nil {
				return false, err
			}
		}
		state.ClaudeMessageOrderRebuildLine = nil
	}
	state.ClaudeMessageOrder = make([]string, 0, len(state.ClaudeMessageOrderRebuildOrder))
	retained := make(map[string]struct{}, len(state.ClaudeMessageOrderRebuildOrder))
	for index := range state.ClaudeMessageOrderRebuildOrder {
		messageID := state.ClaudeMessageOrderRebuildOrder[(state.ClaudeMessageOrderRebuildOrderHead+index)%len(state.ClaudeMessageOrderRebuildOrder)]
		if _, exists := state.ClaudeUsage[messageID]; !exists {
			continue
		}
		state.ClaudeMessageOrder = append(state.ClaudeMessageOrder, messageID)
		retained[messageID] = struct{}{}
	}
	for messageID := range state.ClaudeUsage {
		if _, exists := retained[messageID]; !exists {
			delete(state.ClaudeUsage, messageID)
			delete(state.ClaudeOccurrences, messageID)
		}
	}
	state.ClaudeSequence = state.ClaudeMessageOrderRebuildSequence
	state.ClaudeMessageOrderRebuildDone = true
	state.ClaudeMessageOrderRebuildActive = false
	state.ClaudeMessageOrderRebuildOffset = 0
	state.ClaudeMessageOrderRebuildBuffer = nil
	state.ClaudeMessageOrderRebuildLine = nil
	state.ClaudeMessageOrderRebuildSequence = 0
	state.ClaudeMessageOrderRebuildOrder = nil
	state.ClaudeMessageOrderRebuildOrderHead = 0
	state.ClaudeMessageOrderRebuildPresent = nil
	return true, nil
}

func claudeUsageMessageID(record map[string]any, sequence int64) (string, bool) {
	typeName, _ := record["type"].(string)
	if typeName != "assistant" || transcriptTimestamp(record["timestamp"]) <= 0 {
		return "", false
	}
	message, ok := record["message"].(map[string]any)
	if !ok {
		return "", false
	}
	usage, _ := message["usage"].(map[string]any)
	if len(claudeRecordUsage(usage)) == 0 {
		return "", false
	}
	messageID, _ := message["id"].(string)
	messageID = strings.TrimSpace(messageID)
	if messageID == "" {
		messageID = fmt.Sprintf("line-%d", sequence)
	}
	if len(messageID) > 256 {
		messageID = messageID[:256]
	}
	return messageID, true
}

func claudeUsageCounters(values map[string]any) UsageCounters {
	result := UsageCounters{}
	for _, key := range []string{"input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"} {
		if value := mapNumber(values, key); value != nil && finite(*value) && *value >= 0 {
			result[key] = *value
		}
	}
	if creation, ok := values["cache_creation"].(map[string]any); ok {
		for key, aliases := range map[string][]string{
			"cache_creation_input_tokens_5m": {"ephemeral_5m_input_tokens", "ephemeral5mInputTokens"},
			"cache_creation_input_tokens_1h": {"ephemeral_1h_input_tokens", "ephemeral1hInputTokens"},
		} {
			for _, alias := range aliases {
				if value := mapNumber(creation, alias); value != nil && finite(*value) && *value >= 0 {
					result[key] = *value
					break
				}
			}
		}
	}
	return result
}

func claudeRecordUsage(values map[string]any) UsageCounters {
	direct := claudeUsageCounters(values)
	if len(direct) > 0 {
		return direct
	}
	iterations, ok := values["iterations"].([]any)
	if !ok {
		return direct
	}
	totals := UsageCounters{}
	for _, item := range iterations {
		usage, ok := item.(map[string]any)
		if !ok {
			continue
		}
		for key, value := range claudeUsageCounters(usage) {
			totals[key] += value
		}
	}
	return totals
}

func codexUsageCounters(values map[string]any) UsageCounters {
	result := UsageCounters{}
	for _, key := range []string{"input_tokens", "cached_input_tokens", "output_tokens"} {
		if value := mapNumber(values, key); value != nil {
			result[key] = *value
		}
	}
	return result
}

func normalizeCodexUsageSnapshot(source TranscriptSource, state *TranscriptScannerState, observed float64, metadata UsageMetadata, domain string, current, baseline UsageCounters, cumulative bool, responseID string, transitionUsage UsageCounters) ([]UsageAtom, error) {
	hasDomainCursor := state.CodexUsageDomains != nil
	domains := codexUsageDomains(state)
	delta := cloneCounters(current)
	if domain == "legacy" && len(domains["thread"]) > 0 {
		// Codex can write a legacy cumulative mirror beside the modern thread
		// total. Once modern totals are present they own the thread baseline.
		return nil, nil
	}
	if cumulative {
		if !hasDomainCursor && len(state.CodexUsage) > 0 {
			// Upgrade a cursor written by the older shared-baseline normalizer.
			// Its source domain is unknown, so seed this domain without turning a
			// format transition into new usage.
			domains[domain] = cloneCounters(current)
			delta = cloneCounters(transitionUsage)
		}
		if domain == "thread" && len(domains["legacy"]) > 0 && len(domains[domain]) == 0 {
			domains[domain] = cloneCounters(baseline)
			delta = cloneCounters(transitionUsage)
		} else {
			var err error
			delta, _, err = DeltaUsageCounters(domains[domain], current)
			if err != nil {
				return nil, err
			}
			domains[domain] = cloneCounters(baseline)
		}
		state.CodexUsage = cloneCounters(baseline)
	}
	if responseID != "" && !cumulative && !rememberCodexResponse(state, responseID) {
		delta = UsageCounters{}
	}
	atoms, err := NormalizeCodexUsageMap(anyCounters(delta), observed, metadata)
	addAgentIDs(atoms, source.AgentIDOrThread())
	return atoms, err
}

const maxCodexResponseIDs = 1024

func codexUsageDomains(state *TranscriptScannerState) map[string]UsageCounters {
	if state.CodexUsageDomains == nil {
		state.CodexUsageDomains = make(map[string]UsageCounters)
	}
	return state.CodexUsageDomains
}

func rememberCodexResponse(state *TranscriptScannerState, responseID string) bool {
	if state.CodexResponseIDs == nil {
		state.CodexResponseIDs = make(map[string]struct{})
	}
	if _, exists := state.CodexResponseIDs[responseID]; exists {
		return false
	}
	state.CodexResponseIDs[responseID] = struct{}{}
	state.CodexResponseOrder = append(state.CodexResponseOrder, responseID)
	if len(state.CodexResponseOrder) > maxCodexResponseIDs {
		delete(state.CodexResponseIDs, state.CodexResponseOrder[0])
		state.CodexResponseOrder = state.CodexResponseOrder[1:]
	}
	return true
}

func resetCodexUsageState(state *TranscriptScannerState) {
	state.CodexUsage = nil
	state.CodexUsageDomains = nil
	state.CodexTurnID = ""
	state.CodexResponseIDs = nil
	state.CodexResponseOrder = nil
}

func transcriptThreadIdentity(source TranscriptSource, state *TranscriptScannerState) string {
	if source.Provider == "claude" {
		return filepath.Clean(source.Path)
	}
	if source.Provider == "codex" {
		if state.CodexForkChildThreadID != "" {
			return state.CodexForkChildThreadID
		}
		if state.CodexThreadID != "" {
			return state.CodexThreadID
		}
		return filepath.Clean(source.Path)
	}
	return source.AgentIDOrThread()
}

func (source TranscriptSource) AgentIDOrThread() string {
	if source.AgentID != "" {
		return source.AgentID
	}
	return source.ThreadID
}

func addAgentIDs(atoms []UsageAtom, agentID string) {
	if agentID == "" {
		return
	}
	for index := range atoms {
		atoms[index].Payload["agent_id"] = agentID
	}
}

func transcriptTimestamp(value any) float64 {
	switch typed := value.(type) {
	case float64:
		return typed
	case int:
		return float64(typed)
	case string:
		value := strings.TrimSpace(typed)
		if value == "" {
			return 0
		}
		if parsed, err := time.Parse(time.RFC3339Nano, value); err == nil {
			return float64(parsed.UnixNano()) / 1e9
		}
		// Python's datetime.fromisoformat accepts naive ISO timestamps and treats
		// them as UTC for transcript accounting. Match that behavior for common
		// ISO date/time forms rather than silently dropping their usage records.
		for _, layout := range []string{
			"2006-01-02T15:04:05.999999999",
			"2006-01-02 15:04:05.999999999",
			"2006-01-02",
		} {
			parsed, err := time.ParseInLocation(layout, value, time.UTC)
			if err == nil {
				return float64(parsed.UnixNano()) / 1e9
			}
		}
	}
	return 0
}

func normalizeTranscriptEffort(value string) string {
	value = boundedTranscriptContext(value)
	if value == "" {
		return "unknown"
	}
	return value
}

func normalizeTranscriptPricingContext(value string) string {
	value = boundedTranscriptContext(value)
	if value == "" {
		return "default"
	}
	return value
}

// boundedTranscriptContext matches Python's transcript context normalizers,
// including their 64-code-point limit rather than a UTF-8 byte limit.
func boundedTranscriptContext(value string) string {
	value = pythonTranscriptLower(strings.TrimSpace(value))
	runes := []rune(value)
	if len(runes) > 64 {
		value = string(runes[:64])
	}
	return value
}

func pythonTranscriptLower(value string) string {
	var lowered strings.Builder
	for _, r := range value {
		if r == '\u0130' {
			// Python's full Unicode lowercase expands LATIN CAPITAL LETTER I
			// WITH DOT ABOVE before applying the transcript's code-point bound.
			lowered.WriteString("i\u0307")
			continue
		}
		lowered.WriteRune(unicode.ToLower(r))
	}
	return lowered.String()
}

func updateCodexUsageContext(state *TranscriptScannerState, payload map[string]any, effortFields ...string) {
	for _, field := range effortFields {
		if value, ok := payload[field]; ok {
			state.CodexEffort = normalizeTranscriptEffort(transcriptContextValue(value))
			break
		}
	}
	if value, ok := codexContextField(payload, "pricing_profile", "profile"); ok {
		state.CodexPricingProfile = normalizeTranscriptPricingContext(transcriptContextValue(value))
	}
	if value, ok := codexContextField(payload, "service_tier", "serviceTier"); ok {
		state.CodexServiceTier = normalizeTranscriptPricingContext(transcriptContextValue(value))
	}
}

func codexContextField(payload map[string]any, primary, fallback string) (any, bool) {
	primaryValue, primaryPresent := payload[primary]
	fallbackValue, fallbackPresent := payload[fallback]
	if !primaryPresent && !fallbackPresent {
		return nil, false
	}
	if transcriptContextTruthy(primaryValue) {
		return primaryValue, true
	}
	if fallbackPresent {
		return fallbackValue, true
	}
	return primaryValue, true
}

func transcriptContextValue(value any) string {
	if !transcriptContextTruthy(value) {
		return ""
	}
	return fmt.Sprint(value)
}

func transcriptContextTruthy(value any) bool {
	if value == nil {
		return false
	}
	switch typed := value.(type) {
	case string:
		return typed != ""
	case bool:
		return typed
	case int:
		return typed != 0
	case int8:
		return typed != 0
	case int16:
		return typed != 0
	case int32:
		return typed != 0
	case int64:
		return typed != 0
	case uint:
		return typed != 0
	case uint8:
		return typed != 0
	case uint16:
		return typed != 0
	case uint32:
		return typed != 0
	case uint64:
		return typed != 0
	case float32:
		return typed != 0
	case float64:
		return typed != 0
	}
	reflected := reflect.ValueOf(value)
	switch reflected.Kind() {
	case reflect.Array, reflect.Map, reflect.Slice, reflect.String:
		return reflected.Len() > 0
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Pointer:
		return !reflected.IsNil()
	default:
		return true
	}
}

func anyCounters(counters UsageCounters) map[string]any {
	values := make(map[string]any, len(counters))
	for key, value := range counters {
		values[key] = value
	}
	return values
}

func cloneTranscriptState(state TranscriptScannerState) TranscriptScannerState {
	copyState := state
	copyState.Prefix = append([]byte(nil), state.Prefix...)
	copyState.PrefixCompressed = append([]byte(nil), state.PrefixCompressed...)
	copyState.PendingLine = append([]byte(nil), state.PendingLine...)
	copyState.DiscardLineTail = append([]byte(nil), state.DiscardLineTail...)
	copyState.DiscardLineProjection = append([]byte(nil), state.DiscardLineProjection...)
	copyState.DiscardJSONStack = append([]transcriptDiscardJSONFrame(nil), state.DiscardJSONStack...)
	copyState.DiscardJSONStringUTF8 = append([]byte(nil), state.DiscardJSONStringUTF8...)
	copyState.DiscardJSONStringRaw = append([]byte(nil), state.DiscardJSONStringRaw...)
	copyState.ParsedTail = append([]byte(nil), state.ParsedTail...)
	copyState.ParsedTailCompressed = append([]byte(nil), state.ParsedTailCompressed...)
	copyState.ClaudeUsage = make(map[string]UsageCounters, len(state.ClaudeUsage))
	for key, counters := range state.ClaudeUsage {
		copyState.ClaudeUsage[key] = cloneCounters(counters)
	}
	copyState.ClaudeOccurrences = make(map[string]int64, len(state.ClaudeOccurrences))
	for key, count := range state.ClaudeOccurrences {
		copyState.ClaudeOccurrences[key] = count
	}
	copyState.ClaudeMessageOrder = append([]string(nil), state.ClaudeMessageOrder...)
	copyState.ClaudeMessageOrderRebuildBuffer = append([]byte(nil), state.ClaudeMessageOrderRebuildBuffer...)
	copyState.ClaudeMessageOrderRebuildLine = append([]byte(nil), state.ClaudeMessageOrderRebuildLine...)
	copyState.ClaudeMessageOrderRebuildOrder = append([]string(nil), state.ClaudeMessageOrderRebuildOrder...)
	if state.ClaudeMessageOrderRebuildPresent != nil {
		copyState.ClaudeMessageOrderRebuildPresent = make(map[string]struct{}, len(state.ClaudeMessageOrderRebuildPresent))
		for key := range state.ClaudeMessageOrderRebuildPresent {
			copyState.ClaudeMessageOrderRebuildPresent[key] = struct{}{}
		}
	}
	copyState.ClaudeSequence = state.ClaudeSequence
	copyState.CodexUsage = cloneCounters(state.CodexUsage)
	if state.CodexUsageDomains != nil {
		copyState.CodexUsageDomains = make(map[string]UsageCounters, len(state.CodexUsageDomains))
		for domain, counters := range state.CodexUsageDomains {
			copyState.CodexUsageDomains[domain] = cloneCounters(counters)
		}
	}
	copyState.CodexResponseIDs = make(map[string]struct{}, len(state.CodexResponseIDs))
	for responseID := range state.CodexResponseIDs {
		copyState.CodexResponseIDs[responseID] = struct{}{}
	}
	copyState.CodexResponseOrder = append([]string(nil), state.CodexResponseOrder...)
	copyState.CodexTurnID = state.CodexTurnID
	copyState.CodexModel = state.CodexModel
	copyState.CodexModelEvidence = state.CodexModelEvidence
	copyState.CodexEffort = state.CodexEffort
	copyState.CodexPricingProfile = state.CodexPricingProfile
	copyState.CodexServiceTier = state.CodexServiceTier
	copyState.CodexSuppressForkHistory = state.CodexSuppressForkHistory
	copyState.CodexThreadID = state.CodexThreadID
	copyState.CodexForkChildThreadID = state.CodexForkChildThreadID
	copyState.CodexForkID = state.CodexForkID
	copyState.CodexForkRepairComplete = state.CodexForkRepairComplete
	copyState.CodexSequence = state.CodexSequence
	return copyState
}

func usageAtomTombstone(atom UsageAtom) (UsageTombstone, bool) {
	provider, _ := atom.Payload["provider"].(string)
	model, _ := atom.Payload["model"].(string)
	threadID, _ := atom.Payload["thread_id"].(string)
	quantity, ok := atom.Payload["quantity"].(float64)
	if provider != "openai" || model == "" || threadID == "" || !ok {
		return UsageTombstone{}, false
	}
	return UsageTombstone{
		EventID: atom.EventID, Direction: atom.Direction, Modality: atom.Modality,
		CacheRole: atom.CacheRole, Unit: atom.Unit, ObservedAt: atom.ObservedAt,
		Quantity: quantity, Provider: provider, Model: model, ThreadID: threadID,
	}, true
}

func cloneCounters(counters UsageCounters) UsageCounters {
	copyCounters := UsageCounters{}
	for key, value := range counters {
		copyCounters[key] = value
	}
	return copyCounters
}

func fileIdentity(info os.FileInfo) (uint64, uint64) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, 0
	}
	return uint64(stat.Dev), uint64(stat.Ino)
}
func identityChanged(state TranscriptScannerState, info os.FileInfo) bool {
	device, inode := fileIdentity(info)
	return state.Device != 0 && (state.Device != device || state.Inode != inode)
}

func transcriptCursorSampleBytes(disk *transcriptCursorDisk) int64 {
	var total int64
	for _, states := range []map[string]TranscriptScannerState{disk.States, disk.Pending} {
		for _, state := range states {
			total += int64(len(state.Prefix) + len(state.ParsedTail))
		}
	}
	return total
}
