# Changelog

Release tags published to origin determine this list. Each entry uses the tagged commit's message.

## v0.11.1

Commit `b333d7f76114693cbc185c0016d151345a19e61c`.

YOmux 0.11.1 Share manager, HTML Split editing, Differ attribution, PDF cache

Version: 0.11.1

Features
- Add a share manager under File, YO!Share to create shares and change an active share's tabs, write access, expiry, and browser limit
- Give guests the normal workspace with Tabber, pane controls, editor toolbar, Find, Edit, View, and Split, a countdown, and a resizable YO!Chat
- Edit shared text in one server collaboration session per file with colored carets and selections; the server alone saves
- Publish the host's compiled PDF for shared TeX files, compiling only files a live share includes
- Edit visible HTML text in place in ViewEdit, mapping clicks, carets, selections, and scroll through edits made since the page rendered
- Line up carets and mirror selections between the two sides of Split for Markdown and HTML, and link HTML Split scrolling
- Add Markdown ViewEdit Enter rules for lists, checklists, code blocks, and tables, table row and column editing, and Edit URL for links
- Show ViewEdit problems and page errors behind a red status icon with Copy details, and in YO!Stats Logs
- Show the agents' last activity in Differ when nothing changed in the last 24 hours
- Serve app text files gzip-compressed from an in-memory cache sized in Preferences (64 MB default), and cache compiled TeX and Office PDFs there
- Show GitHub pull request and GitLab merge request chips in tab metadata
- Add YO!Chat, YO!Agent, and YO!Info behind the experimental features preference, and add a YO!Stats pop-out
- Create auth.yaml with a commented admin account and generated password on first startup

Fixes
- Differ lists only repositories that the session's live agents touched and attributes commands in the newer Codex exec format
- Rebuild old Differ attribution rows after a parser change and skip folders Git cannot open with a warning
- Show a refused share join reason and keep the editor working
- Keep the first ViewEdit click on a busy browser and retry a failed editor download at 3, 10, and 30 seconds
- Safari repaints the HTML preview after edits so pages no longer stay partly blank
- An HTML file saved with CRLF line endings no longer reloads its preview on every render
- Claude and Codex panes respond to the first small wheel movement, and tmux popup keys work
- YO!Stats keeps its scroll position across refreshes and host collectors recover from a backward clock jump
- Only admins start Update & restart, and a leftover writer slot from a crash no longer blocks later updates
- Malformed settings return an error instead of crashing the server
- Differ judges completeness from the attribution snapshot of each request, so an old indexing gap no longer marks a complete view as partial
- Differ marks a view partial when a live agent's transcript is missing, deleted, or evicted, and keeps that state when combining sessions
- A cached Differ response now reports the preparation state it was built with
- The browser treats a server version change as part of self-update only while an update reload is pending, so an update job alone no longer suppresses the version-change handling
- Update preparation failures report the last concrete log line instead of a trailing Verification line
- Update setup explains when the update directory has too-open permissions and asks for 0700 instead of a generic error
- Shared files with lone carriage returns are reported as unsupported instead of unavailable
- A share journal failure no longer stops the shared TeX compile, and recovery keeps a compile running for a file that is still shared
- A failed disk history read no longer blocks the next disk usage sample

Performance
- Resolve Differ folders with one parallel Git lookup per repository and answer session switches from the server cache
- Share one transcript reader across stats, attribution, and agent status, with a size-bounded decode cache
- Skip rereading shared files whose identity, size, and times are unchanged
- Foreground and background TeX compiles share one cache and compiler lock path
- A TeX dependency whose timestamp moved but whose content matches refreshes its cached file info, so later reloads skip rehashing
- Transcript projections are memoized only when their memory cost is known and fits the cache budget

Docs
- Shorten the README with a quickstart and six animated demos, and move the full guide to docs/USAGE.md
- Describe required browser tests and the update verifier's base tag selection in docs/DEVELOPMENT.md
- Describe the new release commit subject and body format in docs/DEVELOPMENT.md

Tests and tooling
- Update test fixtures and digests for renamed sample data, and pin the refactor characterization baseline to a Git tree ID
- The upgrade verifier picks the newest release tag below the candidate, or one given with --base-tag, checks required tools, and times out stuck steps after 1200 seconds
- Stop prebuilding the Go test server in pytest configuration; tests that need it build it themselves
- Add a shared owner login helper for share browser tests and write test Codex transcripts with the shared mocker
- Add Go tests for share line endings, TeX dependency refresh, update diagnostics, Differ partial state, and disk history failure
- Accept release commit subjects of the form `YOmux <version> <highlights>` through one shared check used by the gate and tests
- Reject subjects with a different version or the old `Release YOmux` prefix
- Update test fixtures to the new release subject format

Internal
- Cache entries are removed only if they are still the entry that was checked, avoiding a race with a newer store

## v0.11.0

Commit `d58483f0830db917913aafbb1a7fb48162ad03e5`.

YOmux 0.11.0 YO!Share invitations, saved-file reviews, new file previews

Version: 0.11.0

Features
- Add YO!Share invitations for selected file and tmux tabs, with live source collaboration, named carets, draft recovery, and guest YO!Chat
- Manage active shares with live permissions, expiry, and browser limits, and show connected guests, their browser versions, and a countdown
- Restore the guest's tab and scroll position on reload
- Add saved-file reviews with fixed and rolling comparisons, safe merging of external edits, and live detached text and PDF tabs
- Add Graphviz, SQLite, and Linux DOCX and PPTX previews, with SQLite controls that stay stable through file changes
- Share TeX compiler installation and package caches and synchronize source and PDF navigation
- Resolve Finder move conflicts with Keep Both or a confirmed Replace
- Show hosted pull or merge request and per-pane Git context in Tabber and Info
- Confirm before killing a terminal

Fixes
- Keep the PDF position during updates and reloads
- Keep open buffers through Finder moves and fix Info path copying
- Improve Repo Diff access, wrapped commit details, row alignment, and scrolling, and keep selection, focus, and loaded history on refresh
- Unify pane and tab controls and keep terminal focus during editor refresh
- Handle wrapped Codex approval commands cautiously and recover from temporary Codex server errors

## v0.10.16

Commit `2385ef935bf9576cfa6c9d713bfce1c87bafdd8a`.

YOmux 0.10.16 Codex colors, hidden-tab polling pause, Finder tab actions

Version: 0.10.16

Features
- Add TeX editing, math rendering, sandboxed PDF previews, and compiler setup
- Improve live file pop-outs, HTML preview updates, PDF sizing, and examples
- Add configurable automatic Tabber descriptions, pin parity, and hover paths
- Prepare verified browser dependencies outside Git and support offline startup and updates
- Warn about low Linux inotify limits and affected tmux and glibc versions
- Add Finder actions to editor and viewer tabs and close a tab after its file is deleted
- Recognize Codex local approval prompts and explain manual approval in the YO tooltip
- Report client and end-to-end ping separately

Fixes
- Restore Codex terminal colors and apply tmux status and cursor styles once per focus change, keeping application cursor overrides
- Render inline HTML code in Markdown ViewEdit
- Keep Experimental features shown or hidden consistently across menus, Tabber, and Quick Open
- Recover Tabber settings, refresh Markdown images on Reload, and keep editor state across settings updates
- Fix terminal refresh, split-up input, resize ownership, and activity metadata
- Keep tab recency and focus through reconnects and stale blur events
- Keep terminal context menus from scrolling away from URL targets and keep Repo Diff retries
- Harden native startup, empty session discovery, and macOS launch ownership
- Keep authorized filesystem state during recursive deletion

Performance
- Pause background polling while the browser tab is hidden

Tests and tooling
- Harden test gate fixtures

## v0.10.15

Commit `dc145a1956447b67a9092276a9b2a33ee68e4ebc`.

YOmux 0.10.15 TeX editing, PDF previews, Tabber descriptions, offline updates

Version: 0.10.15

Features
- Add TeX editing, math rendering, sandboxed PDF previews, and compiler setup
- Improve live file pop-outs, HTML preview updates, PDF sizing, and examples
- Add configurable automatic Tabber descriptions, pin parity, and hover paths
- Prepare verified browser dependencies outside Git and support offline startup and updates
- Warn about low Linux inotify limits and affected tmux and glibc versions

Fixes
- Keep Experimental features shown or hidden consistently across menus, Tabber, and Quick Open
- Recover Tabber settings and keep editor state across settings updates
- Refresh Markdown images on Reload
- Fix terminal refresh, split-up input, resize ownership, and activity metadata
- Keep tab recency and focus through reconnects and stale blur events
- Keep terminal context menus from scrolling away from URL targets and keep Repo Diff retries
- Harden native startup, empty session discovery, and macOS launch ownership
- Keep authorized filesystem state during recursive deletion

Tests and tooling
- Harden test gate fixtures

## v0.10.14

Commit `37612b79e00fdb4ecbd3525521984be4e36ae7fe`.

YOmux 0.10.14 Safer Finder moves, verified updates, stats repairs

Version: 0.10.14

Features
- Confirm Finder drag-and-drop moves, create new files exclusively, and show cancellable directory size progress
- Verify pinned update binaries and browser assets before offering an upgrade
- Closing a Finder preview returns to the previously active tab

Fixes
- Keep open tabs, unsaved editor buffers, caret positions, and comparison refs through file moves, renames, external deletion, atomic saves, and late watcher updates
- Keep original file bytes recoverable when a competing change blocks rollback and report where they were saved
- Handle hardlinks, permissions, and target metadata safely during Finder operations
- Apply editor appearance and preferences to open editors without discarding pending edits
- Align theme, wrap, gutter, Markdown defaults, search, media previews, clipboard conversion, and relative dates across editors
- Keep Markdown source intact through unsupported HTML, image paste, and asynchronous rendering
- Keep Differ history, refresh state, and requested comparisons consistent, and fill in partial rows later
- Keep Repo Diff scroll position, text selection, focus, and loaded history through folder clicks and background refreshes
- Protect Git snapshots, search index updates, deletions, and subprocess cancellation across concurrent requests
- Repair stats retention, migration reports, collector health, transcript reading, token counts, and pricing inputs
- Clear stale green Play markers without a reload by publishing agent status as soon as the collector commits
- Reject malformed provider records without damaging stored history
- Keep update preparation errors visible and reject an outdated ready state before confirming or activating an update
- Keep installation, checkout, listener, and version identity through update preparation and restart, including on macOS

Tests and tooling
- Repair test gate discovery, worker isolation, failure propagation, and cached result identity
- Add negative controls for failures the gate used to accept
- Compare all 23 Python and native asset outputs byte for byte

Internal
- Reuse shared numeric, transport, cleanup, state, rendering, and fixture code
- Remove reviewed retired Python runtime paths and orphan helpers

## v0.10.13

Commit `4d22f4660e494020c117206286a64f68f5f1e222`.

YOmux 0.10.13 Combined latency chart, new model prices, disk usage warning

Version: 0.10.13

Features
- Show ping round-trip time, API duration, and event publication age in one chart with separate millisecond and second axes and labeled units
- Show disk usage above 90 percent in bold red
- Add current OpenAI and Anthropic model prices and price Sonnet 5 separately from Sonnet 4.6 while keeping earlier dated rates

Fixes
- Recalculate cached usage costs when a newer bundled price list replaces an older cache, including at offline startup
- Recover empty authentication files with mode 0600, keep populated read-only configurations, and reject symlinks and special files

## v0.10.12

Commit `7107e0c53423e48e113c838a9c6c4015b2a81651`.

YOmux 0.10.12 Wrapped terminal links, notification cards, ping charts

Version: 0.10.12

Features
- Open complete wrapped terminal file paths and URLs, including query strings, fragments, explicit hyperlinks, and Codex and Claude continuation lines
- Show yellow notification cards below pane headers in both themes and hide repeated passive notices for 30 seconds
- Chart ping round-trip time separately from API duration and event publication age, keep past measurements, and trace request and input timing

Fixes
- Honor the active keyboard layout for terminal copy and Markdown shortcuts
- Keep activity dates and agent indicators current during streaming turns
- Keep ASK markers for questions visible until the prompt is submitted, ignoring wrapped URL query characters, quoted questions, and code blocks

## v0.10.11

Commit `2ee54b99e87845d644fc25c0abd656946849a2fd`.

YOmux 0.10.11 Markdown formatting controls, first-run auth, agent recovery

Version: 0.10.11

Features
- Add Markdown formatting controls

Fixes
- Improve editor, preview, and file panel behavior
- Improve first-run authentication, native filesystem and TLS handling, and Update & restart errors
- Improve agent controls, approval and capacity recovery, event delivery, and activity status
- Improve Finder search and the freshness and timing of stats updates

Tests and tooling
- Make the test gate more reliable with bounded container CPU and per-action Bazel temporary storage

## v0.10.10

Commit `8dcf8a24ddd36cb8ef33f0d4f49b863922155adb`.

YOmux 0.10.10 Symlinked Finder roots, shared UI controls, ViewEdit fixes

Version: 0.10.10

Features
- Support symlinked Finder roots
- Share UI controls and editor state across layouts, tabs, commands, and file editing

Fixes
- Keep Sync expansion separate per session and repository, and limit path and watch growth
- Improve session selection and recovery
- Fix Enter in Markdown ViewEdit and keep paragraph breaks through source sync and saves

Performance
- Batch session event writes and cut repeated debug and statistics work

## v0.10.9

Commit `91930c0239ff7980936446937d8faebc2e45abba`.

YOmux 0.10.9 Responsive large Finder listings, capacity blocked status

Version: 0.10.9

Features
- Show a model capacity failure as a blocked agent status
- Add an opt-in diagnostic that compares Git history loading methods

Fixes
- Align Dirty worktree summaries with commit rows
- Keep Finder startup and restore updates tied to the current view
- Keep large Finder listings responsive and ignore outdated paint callbacks
- Remove duplicate server status refreshes while keeping local acknowledgements and timers current

Docs
- Clarify optional scratch storage for qualified native checks

Tests and tooling
- Keep browser failure evidence and separate latency certification from functional checks

## v0.10.8

Commit `6366bc073ba999465303da7e7fde8a7fe3ac20c2`.

YOmux 0.10.8 Go-only runtime, Python server retired, scroll fixes

Version: 0.10.8

Features
- Run setup, build, installation, managed launch, asset generation, and self-update through the Go tools
- Serve all supported pages, settings, terminals, Finder and Differ, stats, chat, and agent workflows from the Go server

Fixes
- Keep the Codex prompt visible while scrolling and keep native Claude terminal scrolling
- Keep Tabber selected after interactions and center its startup tip arrows

Internal
- Retire the Python server and the server selection options
- Remove login escalation, hosted pull request and issue enrichment, watched pull requests, Search & Runs, and background activity summaries

## v0.10.7

Commit `ef11b87c63fc919ea12b800762f3553f8aed206f`.

YOmux 0.10.7 Tabber kill actions, status shapes, admin Update & restart

Version: 0.10.7

Features
- Add per-window kill actions to Tabber and keep window descriptions through renames
- Track terminal input, editor changes, and Repo Diff activity across reloads, and refresh Recent ordering every ten seconds
- Show Play, Pause, and Stop status shapes with contrast outlines and keep mixed-color markers
- Restore release checks and the admin Update & restart action in the Go server, with persistent progress and launcher diagnostics

Fixes
- Keep hover and popup targets while Recent ordering refreshes
- Fix Tabber colors, labels, and header styling
- Remove the YOLO toggle notice once it completes while keeping pending feedback and errors
- Use desktop pane button sizes and styling on mobile and touch screens
- Fix Finder shutdown

Tests and tooling
- Improve browser failure diagnostics and shared-state coverage
- Add prepared native test runs with one sandbox policy per test process tree and explicit platform qualification

## v0.10.6

Commit `d11b611da3a3f262468e8f7abdeb23a2dd3ebd9c`.

YOmux 0.10.6 Unified Tabber rows, Finder cache repairs, pricing refresh

Version: 0.10.6

Features
- Show Normal and Advanced Tabber window rows and agent status the same way
- Add New Chat and per-window kill actions to Tabber and list Recent first in the sort menu
- Save the Tabber mode in Preferences
- Keep YO!stats pop-out windows live, restore their layout, show only YO!stats, and hide controls that do not apply there

Fixes
- Keep distinct session identities and stable window action targets, and ignore outdated Lookback responses
- Keep hover targets, keyboard selection, Advanced dragging, and restored layouts in Tabber
- Align mobile minimize controls with neighboring header controls
- Resize terminals again after a manual refresh
- Repair Finder cache reuse and stream cancellation, and keep pending listings through filesystem updates
- Use one file limit for the Quick Open index and improve Finder search
- Keep wrapped Codex report URLs complete when status text follows them
- Keep the editor position when tall image details collapse, and let new preview input cancel an older scroll restore, including in embedded HTML
- Refresh provider pricing manually and on a schedule again, with offline cache restore and the last complete stats snapshot shown while rebuilding
- Report failed or malformed macOS memory readings as unavailable
- Keep slow-starting local services across readiness retries without starting replacement copies

Performance
- Avoid repeated JSON decoding and hashing while collecting OpenCode usage

Docs
- Require Python 3.11 in installation checks and documentation

Tests and tooling
- Synchronize stats stream tests with their ready event
- Reject definitions that shadow names in an outer scope in the architecture check

Internal
- Correct Go server concurrency ownership
- Remove the abandoned Tabber hierarchy, the session files cache, unused Go and editor helpers, duplicate Python code and tests, and repeated CSS rules

## v0.10.5

Commit `fc8345dfa7f3f4cc54e55c9a4335e80ccbffc7c8`.

Add Tabber mode preference, live YO!stats pop-outs, Finder search fixes

Features
- Save the Tabber mode in Preferences
- Keep YO!stats pop-out windows live and restore their layout
- Show YO!stats alone in its pop-out window and hide the minimize control there
- Advance Go Tabber, Finder, and pane workflows

Fixes
- Use one file limit for the Quick Open index
- Improve Finder search and Tabber runtime behavior
- Keep wrapped Codex report URLs complete when status text follows them

Internal
- Regenerate the Tabber locale bundles

## v0.10.4

Commit `254ed6c28a800d37d0ae926ef33fb507adc01b4a`.

YOmux 0.10.4 Steadier agent status, Go-owned YO approvals, faster tabs

Version: 0.10.4

Features
- Group BLK and TEST badges beside agent activity and align queued ASK, OFF, and YO markers with the status indicator
- Record Go server lifecycle events in the health and debug views
- Move YO approval and recovery into the Go server, including guarded Claude and Codex approval, dry runs, and capacity-notice recovery

Fixes
- Track Codex status changes with stable identity and saved acknowledgements, reading the current pane lines and treating the Worked-for footer as completion unless newer errors, approvals, or work appear
- Keep a working agent's status through metadata refreshes
- Make Finder index discovery and recovery prefer the right index and ignore late status from older workers
- Acknowledge ASK and BLK the same way across server routes, terminal transport, and the browser
- Keep agent history refill warnings visible across refreshes and make them clearer
- Stop showing a false TEST badge when a display label contains test-command words

Performance
- Activate Dockview tabs faster and skip redundant deferred header refreshes

Tests and tooling
- Mark retired Python server tests for explicit maintenance and align Go tmux topology and migration coverage
- Give the Dockview stress browser tests more parallel headroom and update browser, Go, and layout regressions

## v0.10.3

Commit `5ad4dd3b9e9b9deb26558d15d2d98edbdcaed3a0`.

YOmux 0.10.3 Disk and GPU memory charts, cost reports, editor fixes

Version: 0.10.3

Features
- Add per-mount space usage and GPU memory charts
- Add host and Go process CPU and memory telemetry
- Sample filesystems every five minutes with stable mount identities and visible gaps
- Add YO!stats cost reports

Fixes
- Make history refill retries and large session file listings use bounded work that ignores outdated results
- Harden Go authentication, audit errors, runtime startup and leases, event handling, Finder jobs, macOS path reads, and environment variable migration
- Fix Markdown links and image panning
- Fix ViewEdit image scrolling in Split mode
- Fix rename submission and reconciliation
- Fix Dirty row layout

Tests and tooling
- Run Linux Go tests hermetically in Docker with pinned build inputs and AppArmor admission checks
- Keep pytest worker and memory limits while letting pytest containers borrow idle CPU
- Keep explicit native diagnostics without silent fallback

## v0.10.2

Commit `e2cd748f341e8e2fd68f5d057eb01ff498261246`.

YOmux 0.10.2 Responsive terminal input, steadier Finder trees, stats refill

Version: 0.10.2

Features
- Add an administrator-only Agent Stats control that refills the last 24 hours of history, with confirmation and shared job progress
- Extend the Go server to Finder repository history, stats storage and refill, and managed process ownership on Linux and macOS

Fixes
- Keep terminal input available during resize, attach, and secondary pane updates
- Switch tabs before Finder or Differ work starts and show the pending tab color until the terminal renders
- Keep Finder and Differ session data separate
- Preserve Finder tree rows, expansion, selection, and scroll position through refreshes
- Keep existing stats data when a history refill fails

Performance
- Yield between visible tree updates so keyboard and pointer input can run

Tests and tooling
- Update the Bazel and Go toolchain pins
- Run Go tests in isolated Docker containers with their own runtime resources

## v0.10.1

Commit `60f793589a6b7ca2f27728f506a8d92fa5a60b37`.

YOmux 0.10.1 Native macOS Go server, cross-platform startup checks

Version: 0.10.1

Features
- Run the Go server natively on macOS

Tests and tooling
- Carry startup, host telemetry, Finder, and layout checks across Linux and macOS
- The full development gate passed; native macOS host execution was not available for this release

## v0.10.0

Commit `f4470feff2c7b97ca9967c7e42918b494547a237`.

YOmux 0.10.0 Rebrand to YOmux, Go startup by default, streamed Git history

Version: 0.10.0

Features
- Rename the product to YOmux across the display name, command, modules, package, assets, and locale catalogs
- Migrate existing roots, browser data, cookies, and historical statistics from the previous name
- Start the Go server by default from the launcher
- Load Git history progressively and stream it to the browser
- Allow read-only Repo Diff
- Match the Python tab naming in the Go server
- Share YO!stats Daemons chart controls and interactions with the other charts
- Read GPU metrics through generic Linux sources

Fixes
- Fix slow Dockview tab switching, tab activation, and editor state after a switch
- Fix Markdown ViewEdit reporting unsaved changes when nothing changed
- Recover from stale saved Git history cursors
- Fix Go session rename and Go tmux roster convergence
- Fix YO!stats history and charts
- Fix Repo Diff layout and Dirty worktree summary alignment and wrapping
- Finish server-sent event streams cleanly

Performance
- Cache immutable commit counts, repository products, and session files
- Unify streaming responses
- Speed up Go YO!stats collection and graph serving

Docs
- Consolidate outdated documentation and clarify the Go defaults

Tests and tooling
- Make test certification explicit and warn on line counts
- Split the Changes editor and align client regression tests
- Add memory diagnostics and roster coverage for YO!stats

Internal
- Stop tracking generated frontend bundles and ignore the root binary

## v0.9.3

Commit `4f5c74fd31f6fe177c480d0970f5565681680685`.

YOLOmux 0.9.3 Go settings and uploads, tmux window fix, stable colors

Version: 0.9.3

Features
- The Go backend supports settings and Finder uploads
- The version hover shows the Go runtime version and platform

Fixes
- Selecting a tmux window works on the Go backend
- Old settings payloads no longer undo color changes

Tests and tooling
- Chromium test covers the Go tmux window selection route

## v0.9.2

Commit `f3eae85b5903e4efd387b206c6af11381c7f528e`.

YOLOmux 0.9.2 Go backend, Mermaid previews, link editing, YO!cost rewrite

Version: 0.9.2

Features
- Experimental Go backend covering terminals, events, Finder, the editor, and YO!stats, including OpenCode context and token collection plus runtime diagnostics
- Differ and Finder show interactive Git history, dirty files, and branch details, and respond well to touch
- Mermaid diagrams render as read-only previews
- Add, edit, and remove links in the view editor
- Rewritten YO!cost report
- The version badge shows release status, and its hover shows the backend runtime
- ViewEditor supports Markdown comments and superscript, and rich View content can be copied

Fixes
- macOS filesystem watching, Finder roots, and symlink handling work correctly
- Editor saves are reliable, and autosave no longer reloads from its own write
- ViewEditor no longer gets stuck in DOM update loops
- Editor and app themes are kept separate
- Go startup, tmux resize, file-menu launches, session and transcript routes, and iPad menu sizing are fixed
- OpenCode token charts are labeled by tmux session, and statsd now owns token collection
- Dockview shows a single drop preview, tab hover popovers are gone, and split view search stays open
- The startup gate accounts for antivirus load
- Markdown image previews load

Performance
- Metadata refreshes are merged and stay single-flight across reconnects and restarts
- The Tabs roster refreshes faster

Tests and tooling
- Bazel, Dockerized Chromium, Node, and backend test coverage for the Go backend

## v0.7.29

Commit `27d3393ed39dc7fcb133d665271213d6a317dc2d`.

YOLOmux 0.7.29 OpenCode support, faster Finder diffs, quicker file opens

Version: 0.7.29

Features
- OpenCode panes get full support: detection, status, usage attribution, reusable captures, and client capabilities
- Preferences settings are reorganized
- Directory Diff fills the viewport and prefetches two more pages
- YO!stats shows which resolution AUTO actually picked for the charts

Fixes
- Files open even when Git cannot describe them, and a Git time budget refusal is no longer reported as an oversized file
- Finder paints repository diff actions immediately and no longer sends a redundant Diff request
- A worktree writer slot left behind by a killed writer is reclaimed
- jobd status stays available after its executor shuts down
- Filesystem and session-file requests start and finish cleanly
- Pricing catalog entries, the OpenCode icon, native terminal behavior, and touch scrolling are fixed
- The yolomux.py web CPU line shows on the daemon chart again
- The startup load gate is less strict on development hosts

Performance
- Git views reuse cached loose objects and start object workers only when needed
- Finder diff history loads incrementally
- Interactive file reads run separately from batch work and skip the job queue

Internal
- Rename the job broker from jobd to batchd

Docs
- Release evidence for v0.7.16 through v0.7.29, and dead P0 queues archived

## v0.7.15

Commit `2ffa1c5940c718550a4074b4bdfa0c618bfda354`.

YOLOmux 0.7.15 tmux watcher races, metadata convergence, layout fixes

Version: 0.7.15

Fixes
- The tmux watcher waits for its own attached transition instead of an earlier signal from another process
- Starting a tmux control client can no longer race with stopping it, and the healthy state clears when the client stops
- A refused layout change stays visible when terminal connection status refreshes before the next paint
- Metadata refreshes queue behind the older request already in flight, so roster and context revisions agree

Tests and tooling
- The authenticated route sweep no longer launches a real agent while testing create-session refusal
- New regression tests for watcher races, metadata convergence, status surfaces, and fixture process isolation
- Gate fixtures let pending filesystem work finish within the Git deadline before teardown

Docs
- Release scope and verification evidence for v0.7.15

## v0.7.14

Commit `14c7acbb57ae1bea9983ea08cb75aae6d9c8b80e`.

YOLOmux 0.7.14 Safer file operations, exact process claims, stats range fixes

Version: 0.7.14

Fixes
- Filesystem and Git permission checks are tied to the opened file, so changing where a path points cannot redirect an approved operation
- Session-files requests track their own operation and completion through cancellation and concurrent activity
- Process leases keep their identity, process claims only adopt the exact PID, and escalation stops when a PID has been reused
- Watchd reports the exact failed generation while idle and starting states stay separate from failure
- YO!stats tracks freshness per selected range, so switching views no longer hides history

Internal
- Listener, filesystem batch, jobd, and certification ownership are deterministic

Docs
- Indexed release evidence for each version

## v0.7.13

Commit `620c60fe2f95c35d53de61b313f010a1b426adab`.

YOLOmux 0.7.13 Accurate watchd status, faster YO!stats repaint, Finder fixes

Version: 0.7.13

Fixes
- Idle and starting watchd states are kept apart from real scan failures, so the System indicator no longer turns yellow by mistake while real errors still show
- YO!stats repaints new data right away and redraws charts after zoom and range-slider gestures
- Saved YO!stats ring positions stay per resolution, and fallback views no longer roll back to older data
- Concurrent Finder and Differ session-files requests each keep their own destination and no longer abort with status 0
- Growing Codex transcripts stay up to date while the older repair backlog still gets a bounded share of work
- Session roster metadata updates through one owner, and normal web mode keeps publishing transcripts to the browser

Docs
- Include the closeout notes for the abandoned v0.7.12 queues

## v0.7.12

Commit `2e9f3e68fab82fb8fbadb32de933dc1eef3e88a1`.

YOLOmux 0.7.12 Service lifetime owner, Stats cost fixes, calmer System status

Version: 0.7.12

Features
- The System status triangle now matches the Daemons view and shows a healthy state as a subtle green

Fixes
- Local-service lifetime and process identity have one owner, and local-service failures go through one classifier so tmux reaping cannot hit the wrong process
- Stats range-cost reconciliation no longer drops an existing bucket's own components or freezes after two untouched rounds
- Statsd ring buffers stop invalidating over and over
- The watchd bridge shows as starting during startup instead of unhealthy

Performance
- Client-event payloads are encoded outside the broker's ordering lock, reducing lock contention
- YO!stats health checks no longer take a lock, and current transcripts are processed before the repair backlog

Tests and tooling
- Broker backlog tests run in the serial test lane

## v0.7.11

Commit `7fd7d6570c44989082e8a659ea0cced23480ba9f`.

YOLOmux 0.7.11 streamed YO!Stats history, auto resolution, Finder fixes

Version: 0.7.11

Features
- YO!Stats history streams through one request that sends a snapshot and then live updates in size-based chunks, instead of replaying all history on every update
- Auto resolution shows detailed data for 5-minute and 15-minute views and lighter data for longer ranges
- Process CPU is drawn as stable stacked areas

Fixes
- Stats storage migrates to schema 8 with bounded migration, repair on restart, and checks that keep real zeros and reported gaps intact
- Finder and Diff stay in sync on macOS, including cached expand and collapse, list errors, context menus, touch long-press, and attention acknowledgements
- Recursive filesystem deletes are bounded, and running out of watch capacity is reported instead of failing silently

Tests and tooling
- Lifecycle checks for jobd, the stats daemon, and the second test host are more reliable

## v0.7.10

Commit `592d360e5206f27b266d93f723f70527be0bc5f6`.

YOLOmux 0.7.10 lower stats daemon CPU and SQLite write load

Version: 0.7.10

Performance
- The stats daemon uses less CPU and writes less to SQLite by coalescing materialization, bounding computation caches, compressing ring rows, and making migration diagnostics cheaper

Tests and tooling
- New performance tests for the stats service, coverage, process memory, and pricing

Co-Authored-By: OpenAI Codex <noreply@openai.com>

## v0.7.9

Commit `db28e2f7b1d0c48a77ac58d0d182e441708d8a13`.

YOLOmux 0.7.9 Finder repo history, per-binary CPU charts, safer tmux

Version: 0.7.9

Features
- Finder Diff gains a read-only repo history viewer, file context actions, and Preview and Diff tabs pinned to a historical ref
- Finder always shows live changes from HEAD to the working tree, while choosing FROM and TO refs stays in Differ
- YO!Stats groups token throughput by tmux session and adds per-binary CPU and memory charts with CPU topology and the current server highlighted
- YO!Stats shows cost in its own subtab, daemon load with minimum, maximum, and average, and easier navigation between views
- Responsive layout for phones and narrow screens, plus Markdown preview updates

Fixes
- tmux sessions are addressed by exact target, so a missing name cannot select a session with a similar prefix
- The server closes connections that leave a request body unread and refuses ambiguous or folded HTTP framing, so leftover bytes cannot become another request
- macOS launches no longer inherit leftover tmux environment, and an unwritable log file is rejected before startup
- Bounded deletes run separately from recursive bulk work, and filesystem access fails closed when descriptor-based authorization cannot be kept
- Zombie and orphaned local service daemons are recovered or cleaned up
- Stats snapshot requests back off after a 401, and stale coverage churn during retention is gone
- Markdown task lists continue correctly, and the working detector survives agent footer changes
- Product root safety checks keep a relative product root from leaking into file and state paths

Performance
- Stats coverage gap checks use indexed per-source lookups
- Refresh fan-out, activity summaries, and stats log retention use less background CPU

Docs
- Release evidence for 0.7.7 and 0.7.8 and effort levels on every backlog queue

## v0.7.7

Commit `9a61f794667aec73058897657d79428cf7472374`.

YOLOmux 0.7.7 docs audit, priority work queues, spec corrections

Version: 0.7.7

Docs
- Every Markdown file and active work queue is audited, finished items are archived, and the old docs/TODO.md backlog is retired
- All remaining open items move into 42 prioritized work queues holding 331 pending requirements, with STATUS-REPORT.md as the single release ledger
- Specs that had drifted from the code are corrected for the API, backend, editor, filesystem, GUI, recovery, search, restart, and tmux
- A new guide lists known differences between the specs and the code so later work can resolve them
- Documentation maps, DONE records, release evidence, links, and workflow guidance now match the new queue layout
- Release evidence for 0.7.5 and 0.7.6 is added and the 0.7.6 release records are closed
- The planned 0.7.8 items are folded into the backlog instead of living in a separate plan file

## v0.7.6

Commit `27bacfe1a86539d9809c1477440ab2410ba9a702`.

YOLOmux 0.7.6 calmer pane capture, stable window strips, Quick Open fix

Version: 0.7.6

Fixes
- Layout changes wait a bounded time for completion, and a tmux rename that succeeded on the server counts as success even if the browser has moved on
- tmux window strips stay visible when an update briefly reports no windows, and the silent empty case is now logged
- Quick Open matches external indexed files only on the file name, its stem, or one path segment, instead of letters scattered across unrelated folders
- YO!Stats ring charts ignore stale responses, so an old request cannot overwrite the current result

Performance
- The status daemon captures panes of quiet sessions less often and switches a session to fast capture as soon as it becomes active, cutting capture calls from 315 to 87 per minute in the measured workload

Tests and tooling
- Test runs use at most half the CPU cores on shared hosts while keeping latency certification exclusive
- Functional gate evidence is recorded against the exact commit that was tested

## v0.7.5

Commit `663b8cbe97adf5ef4e1cd359c92b3f35315333b1`.

YOLOmux 0.7.5 background daemons, service metrics, faster Finder

Version: 0.7.5

Features
- Finder shows names and dates first from a fast one-level listing, then fills in Git details in small batches
- YO!stats adds a model output tokens chart and splits cache-write cost into 5-minute and 1-hour parts
- Browser errors are shown, attributed to their source, and block a release
- Each local service reports real metrics, a down service says why, and Daemons and system status share one service roster

Fixes
- Markdown preview images load when the server requires login, and large raw files transfer in bounded pieces
- macOS runtime ownership, paths, process identity, and terminal behavior are fixed
- First-launch agent authentication, availability states, and setup branding are fixed
- Finder no longer over-polls with two clients open, and cost accounting is aligned
- Every daemon and session metadata transition is time-bounded, and security gaps are closed

Performance
- The web process is taken off the request path, with file watching, status, and jobs handled by local daemons

Tests and tooling
- Reduce duplicate check load and run timing-sensitive checks in the final serial lane
- Add a Docker test image, live browser soak, and latency certification on a qualified host

Internal
- Remove the retired collaboration feature and YO!share, and finish the architecture cleanup with updated backend docs

## v0.6.5

Commit `c2d17254aac7f32f83382916a94ab10cb3af0880`.

YOLOmux 0.6.5 YO cost tab, new stats backend, login rate limiting

Version: 0.6.5

Features
- YO cost tab with a displayed-range cost summary, per-agent billable tokens, seeded model pricing, and external pricing links
- YO!stats streams live samples over SSE, serves exact-resolution history, and adds Daemons and Logs views, servers load history, and per-session agent charts
- Drag-to-zoom and tap-to-read work on touch devices, and the mobile terminal keyboard is reworked
- Login attempts are throttled with a token bucket and per-username backoff
- Quick Open highlights contiguous matches, JSONL previews render as tables, and uploads go to private per-user folders
- Finder Sync remembers its cursor per session and shows Sync stars in row popovers

Fixes
- Finder renders its starting path, header order, Sync-off root pinning, and incremental refreshes consistently
- Stale stats daemons are recovered across web restarts, and recoverable read locks are told apart from fatal writer locks
- Switching tmux windows is as fast as native tmux, and host charts are no longer blank on long ranges
- Status dots no longer stick on RUN, and clicking a pane tab acknowledges its alert

Performance
- Heavy work, including transcripts, session files, and Tabber activity, moves out of the web server into local background services
- Stats history uses one durable bucket table and one history stream, and the cost backlog catches up in seconds

Tests and tooling
- Add golden pipeline, coverage chaos and soak, range matrix, and login throttle tests, and scale test workers by core count

## v0.6.1

Commit `df34693ff92c62e6ed41e49b76a9a57f614001da`.

YOLOmux 0.6.1 model token charts, live pane paths, Quick Open fixes

Version: 0.6.1

Features
- YO!stats offers opt-in model token charts, with nested agent sessions attributed to their parent session
- Terminal tab hover details show each pane's live working directory

Fixes
- A second development server no longer starts on the same setup, and the Quick Open indexer stops re-indexing unchanged trees
- Stale attention notifications clear, and Finder exclusion preferences are simpler
- YO!agent activity stays in order with the conversation, and panes keep their roles and accurate live-shell state
- Quick Open uses the correct indexed search roots, path resolution, exclusions, and saved child-index results
- YO!stats hover and Info Bar metadata are clearer
- Persistent indexer ownership works on macOS

Tests and tooling
- The large SQLite follower performance test now runs on 8-core macOS runners

## v0.6.0

Commit `d5b988121e583a58c087be197d35b780be21d008`.

YOLOmux 0.6.0 Tabber, Differ, YO!stats, vertical side panes

Version: 0.6.0

Features
- Browser workspace for tmux sessions with login, optional HTTPS, draggable Dockview panes, pinned tabs, and left and right vertical side panes
- YOLO auto-approval answers agent prompts with a rule engine, command extraction, and a hard safety floor
- File editor with split, diff, blame, and Markdown and Mermaid previews, plus Quick Open with a persistent SQLite index and path, glob, and regex exclusions
- Finder, Differ, and Tabber panes with shared rows, macOS-style keyboard navigation, and a live tmux session tree
- YO!agent summaries and orchestration with model intents and loop, wait, review, and task workflows
- YO!stats graphs for agent status, token rates, and per-server CPU, shared across servers with retained history
- Text clients, global YO chat, in-app and system notifications, and attention acknowledgements synced across servers
- YO!share replay, hourly update checks with admin update-and-restart, and an OSC 52 terminal copy bridge
- UI available in about 20 languages with right-to-left support, light mode, and mobile and iPad layouts

Fixes
- Dismissed YO!chat reminders persist, and acknowledgements are scoped to each signed-in user so clients do not clear each other's notices
- Agent completion and long-running status no longer show stale or early states when glyphs change or tmux panes are reused
- Editor selection, cursor, and scroll survive autosave, file watch, and background refreshes
- Quick Open fuzzy matching, exclusion inheritance, and stale cache handling are fixed, and the index no longer indexes itself
- macOS and custom-port setups use portable tmux sockets and clean up a partly started server after a bind failure

Performance
- Background polling, refresh payloads, and session metadata traffic are reduced, and browser and server work runs only when needed

Tests and tooling
- Broader Node, backend, browser, share replay, layout, indexing, macOS, and chat regression coverage, with a parallel check gate
