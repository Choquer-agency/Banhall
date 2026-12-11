# Client uploader — dev hand-off checklist

The kit in this folder is what gets zipped and sent to the client.
Windows runs `banhall-uploader.ps1` (stock PowerShell 5.1+), Mac runs
`banhall-uploader.sh` (stock bash/curl/shasum/awk). Both use the uploader
routes in convex/http.ts (`/ingestion/check`, `/ingestion/upload-url`,
`/ingestion/stage`, `/ingestion/skips`; see "Import at scale" below) and
fall back to the old `POST /ingestion/upload` when a deployment answers 404
to `/ingestion/check`. Files land in the Import review queue; nothing
reaches the Brain, a company or a project without approval.

## One-command setup

`setup.sh` auto-provisions everything: fetches the deployment's
INGEST_API_KEY (generating + setting one if missing), resolves the site URL,
writes `uploader-config.json`, and optionally builds the hand-off zip.

    # local testing (dev deployment, URL read from .env.local):
    bash scripts/client-uploader/setup.sh

    # client hand-off (prod key + zip on the Desktop):
    bash scripts/client-uploader/setup.sh --prod \
      --url https://<prod-deployment>.convex.site --zip

The zip excludes setup.sh / dev notes and preserves the Mac launcher's exec
bit (always build it on a Mac; from a Windows-made zip the fallback for a Mac
recipient is `bash banhall-uploader.sh` from Terminal). Send it + tell the
client to read README.txt (double-click, type y).

`root` stays `""` in the config (auto-detects `OneDrive…/Applications`); set
it explicitly only if the client's folder lives somewhere unusual. Any root
under an Applications folder works: the `Client/Fiscal year/…` prefix the
server needs is rebuilt from the root's own absolute path in every mode (see
the root-prefix note below), so a client who picks one client folder, one
fiscal year or a `Submitted` folder still sends correctly labelled paths.

## Local dry-run of the kit

Run `setup.sh` (no flags), point `root` at any folder shaped
`Client/Fiscal year/...` if you don't have OneDrive installed, double-click
`Run-Uploader.command`. Re-runs are idempotent: the resume log skips
finished files, and the server answers "here" for a path whose size and
date match.

## To revoke access

`npx convex env set INGEST_API_KEY "<new random>" --prod` — the old kit's key
stops working immediately. The endpoint refuses to run at all if the key is
unset or shorter than 32 chars.

## Behavior notes

- Files over the size limit (50 MB for PDFs through upload URLs, 15 MB for
  every other type, spreadsheets included, and on the old route), unsupported extensions, `~$` Word temp files, dotfiles, and
  real links are skipped client-side; the server re-validates all of it.
  "Real link" means `LinkType` is `SymbolicLink` or `Junction`. A OneDrive
  Files On-Demand placeholder also carries the `ReparsePoint` attribute but
  has no `LinkType`, so it is kept and hydrated on read — filtering on the
  attribute is what made every mode report `Found 0 document(s)`.
  The rule lives in `uploader-lib.ps1` (pure functions, dot-sourced by
  `banhall-uploader.ps1`, must ship beside it in the kit) and is proved by
  `pwsh -NoProfile -File tests/run-tests.ps1`, which `scripts/loop-verify.sh`
  runs. `tests/` is excluded from the client zip. The harness also parses the
  three `.ps1` files and fails on Windows PowerShell 5.1 incompatibilities
  (ternary, `??`, `-Parallel`, `#Requires -Version 7`) or on a second
  `Get-UploadCandidates` call site, so the client's machine cannot be the
  place where a PS7-only edit is discovered.
- The Mac script has no separate lib: every function sits above a
  `BANHALL_UPLOADER_LIB_ONLY` guard in `banhall-uploader.sh`, so
  `bash tests/run-tests.sh` sources the shipped file itself and calls
  `collect_candidates`, `format_scan_diagnostics`, `root_state`,
  `require_folder`, `under_onedrive`, `sha256_of` and `upload_one` directly —
  no config read, no network, no `upload-log.txt` write. Nothing that reads the
  config or the network may move above that guard. `scripts/loop-verify.sh`
  runs it. The harness re-execs under `/bin/bash` (stock macOS bash 3.2) and
  fails on bash-4 constructs (`declare -A`, `mapfile`, `${x^^}`, `&>>`) and on
  a function defined below the guard, so the client's Mac cannot be where a
  bash-4 edit is discovered.
- `find` never follows symlinks, so the Mac script's old `-type f` filter
  dropped them without counting them. It now walks `-type f -o -type l` and
  classifies each entry in the loop, which is what makes `link` a countable
  skip reason instead of an invisible one.
- A zero-result run is self-diagnosing. `Found 0 document(s)` is followed by
  `Format-ScanDiagnostics` output: files walked, per-reason skip counts, access
  errors, the top 8 extensions seen, and `Under OneDrive sync root:
  yes|no|unknown` (`Test-UnderOneDrive` compares the root against
  `$env:OneDriveCommercial` / `$env:OneDrive` / `$env:OneDriveConsumer`;
  `unknown` means none of the three is set). The same lines go to
  `upload-log.txt` as `SCAN\t…`, so the next zero-result report from the
  client is one file, not a screen share. Counts and extensions only, never a
  document name. The Mac script prints and logs the identical block from
  `format_scan_diagnostics`; its `under_onedrive` compares the root against
  `~/Library/CloudStorage/OneDrive*` and `~/OneDrive*` instead of env vars, and
  returns `unknown` when the machine has neither.
- `upload-log.txt` is cleared by the **first line a run writes**, inside
  `Write-Log`'s `try` (`log_line` on the Mac), not up front: those `SCAN` lines survive the zero-result
  exit, a read-only kit folder still prints the diagnostics instead of dying on
  the truncation, and a run that logs nothing leaves the last real log alone.
  Both closing lines that mention the log are gated on `$script:logWritten`
  (`LOG_WRITTEN` on the Mac), set only after the append returns: when the kit folder is read-only the
  run asks for a screenshot instead of pointing the client at a file that was
  never written.
- Root prefix (Sept 9 bug): `convex/http.ts` rejects a one-segment `?path`;
  for two or more it strips the last segment (the file) and calls
  `classify()` with the directory part, which reads `clientName` from the
  first segment and `fiscalYearLabel` from the second. A two-segment rel
  (`Client/file.docx`) is therefore accepted but has no fiscal year: it lands
  as docKind `unknown` with pair key `Client::?`. Three segments are what
  classification needs. A rel relative to the chosen folder is only right
  when that folder is the Applications folder itself. The client chose a root shaped
  `…\1. Applications\<Client>\2025-03-31\Submitted` and every file came back
  `Invalid or missing ?path`. `Get-RootPrefix` (`uploader-lib.ps1`) and
  `root_prefix` (Mac) now rebuild the `Client/Fiscal year/…/` prefix from the
  root's own absolute path in every mode, not just drag-and-drop: the anchor
  is the last segment containing "applications" (case-insensitive, so
  `1. Applications` and `Applications [2024]` count - kept loose on purpose,
  Sept 9; a client folder whose name contains "applications" would become the
  anchor, a documented risk), the segments after it become the prefix, and the
  Applications folder itself yields an empty prefix so existing uploads keep
  their `local:<rel>` dedupe keys. A root with no anchor also yields an empty
  prefix (it is taken to be the corpus folder, exactly as every run did
  before), and `Get-UploadRefusal` / `upload_refusal` then check that root's
  own rels, counting segments the way the server's `sanitizeRelPath` does
  (trimmed; empty, `.` and `..` dropped): if any rel has fewer than three
  segments, or any *folder* segment of a rel (never the file name) matches
  the anchor pattern - the root sits one or more levels above an Applications
  folder - the run prints guidance naming the folder to choose (every
  matching Applications folder by full path, in the root's own separator),
  logs `REFUSED\t<reason>` and exits before the upload question. An anchored root is never refused: a stray file
  directly in the Applications folder is the server's per-file `REJECTED`,
  not a reason to stop the batch. Before the `y` question the scan prints
  `Labels: <Client> / <Fiscal year> (N files)` for the top five pairs and one
  `Labels: (and N more)` line past that (`Format-LabelSummary` /
  `label_summary`), counts only, never a document name; a rel with fewer than
  three segments is counted under `(missing Client/Fiscal year folders)`. The
  payloads go to `upload-log.txt` as `LABELS\t<Client> / <Fiscal year> (N
  files)` (bare payload after the tab, like every other record), a no-anchor
  root that passed the check as `WARN\t…`, a refusal as `REFUSED\t…`. Row
  order: Windows `Sort-Object` is culture-aware and case-insensitive, the Mac
  sorts with `LC_ALL=C` (byte order); each is deterministic on its own
  platform, and mixed-case ties may order differently between the two. The
  five-row cap is `Get-LabelRowCap` / `LABEL_ROW_CAP`. Both auto-detect
  probes go through `Get-ApplicationsGuess` / `guess_applications_root`
  (exact `Applications` wins, else the first folder containing
  "applications"). Both harnesses also execute the uploader itself in
  folder-argument mode against a throwaway kit with stdin closed, which is
  what surfaced that `Read-Host` returns `$null` on closed stdin and
  `$null -notmatch` is an empty array (falsy): every answer is now compared
  as `"$answer"`, so a closed stdin cancels instead of uploading.
  Operator note: a remembered root that was BELOW the Applications folder
  and previously uploaded two-segment rels successfully (a client folder as
  root gives `FY/file`) will re-stage those files under their corrected
  `Client/FY/file` keys on the next run; expect duplicates in the review
  queue for that population and clear the old `unknown` rows by hand. Both harnesses run
  the screenshot's root shape with placeholder names
  (`C:\Users\writer\Firm Ltd\Production - Documents\1. Applications\Client
  Co\2025-03-31\Submitted`) as a fixture; no real person or client name is
  committed. The Mac `root_segments` turns globbing off around its IFS split
  (a segment `Client [2]` would otherwise match a file `Client 2` in cwd), and
  the Windows lib wraps `Get-RootSegments` in `@()` (a one-segment path comes
  off the pipeline as a string). Both auto-detect probes now use the same
  loose match, so a `1. Applications` folder is offered. Not fixed here: the
  probes only search `$env:OneDrive*` / `$HOME/OneDrive*`, and the client's
  corpus is a SharePoint library synced under `…\<Firm> Ltd\…`, so it is never
  offered and the user always picks manually.
- Corpus-root names hold wildcard characters (`Applications [2024]` is one
  real shape; the same is possible for any client folder below it). Every
  path read parses literally - `Get-Item -LiteralPath`, `Get-FileHash
  -LiteralPath`, `Test-RootUsable` (which uses `Test-Path -LiteralPath`) - and
  `-InFile`, which has no literal twin, is fed a
  `[WildcardPattern]::Escape`d path. A wildcard read of such a folder returns
  nothing rather than failing, so the symptom is an empty root or a null hash,
  not an error. The harness asserts this on the AST.
- Not mirrored on the Mac: the cloud-only pre-warning. macOS exposes no
  cheap per-file dataless flag to `stat`, and the count is a nicety, not a
  diagnostic. Cloud-only files are announced before uploading (`N files are cloud-only and
  will be downloaded by OneDrive while uploading`). `Test-CloudOnly` matches
  the `Offline` attribute or bit `0x400000` (`RecallOnDataAccess`, which has no
  named member on .NET Framework 4.8).
- `Test-RootUsable` (Windows) and `root_state` (Mac) return
  `ok | is_file | missing` and back both root checks: a dropped/argument file is
  skipped with a message, a configured or typed file path exits with `That path
  is a file, not a folder`. On the Mac a run left with no folder at all after
  the argument loop reports the first file argument that way, so one stray file
  alongside real folders still does not kill the run.
- A file that cannot be hashed is logged as `READ_ERROR\t<rel>` and skipped
  without a request: on Windows `Get-FileHash` throws, on the Mac `sha256_of`
  returns nothing (a locked, ACL-denied or failed-to-hydrate file). Sending it
  anyway would put an empty `hash=` in the URL.
- Corrupt/unreadable files land in the Failed tab and are retried on each
  re-run (cheap; visible to the admin).
- Files either script writes beside itself: `upload-log.txt`,
  `skipped-files.csv`, `upload-done-<10 hex>.txt` (the resume log),
  `skips-sent-<10 hex>.txt` (skips Banhall already has) and the
  remembered `root` in `uploader-config.json`. Windows also runs
  `attrib.exe +U -P` on files that were online-only before the run (see
  below); that changes OneDrive's pin state, never a file's contents.

## Import at scale (2026-12-10)

Built for the client's whole Applications folder: about 344 company
folders, 474 GB, 10,000 to 20,000 files, OneDrive online-only files on a
500 GB laptop. A run, on both platforms:

1. Walk the roots (names, sizes, dates; nothing is opened). Files left out
   by the walk (type, junk, company folders named like `excludeFolders`,
   empty, too large) go on the skip list.
2. Drop files already in the resume log `upload-done-<hash of server
   URL>.txt` with the same path, size and mtime (outcomes added, here,
   in_deleted, refused). "refused" is written only for a lasting reason
   (type, size, junk, empty, path, path_taken); a passing one (missing,
   not_this_batch, in_use, bytes_missing, hash) is tried again next run. One file per server URL, same name on both
   platforms (`Get-ResumeLogName` / `resume_log_name`); a torn last line is
   ignored, and so is the byte-order mark Windows PowerShell 5.1 writes.
   Files whose logged outcomes are all "added" or "here" are then asked
   about again (`Split-ResumedEntries` / `recheck_added`, `/ingestion/check`,
   500 a call, no bytes) before the count and the "all or test" question: a
   server that failed to read one answers "changed" or "new", and it goes
   back into the files to send. "in_deleted" is appended to the resume log.
   "here" is not written again: the server also says "here" for a file still
   waiting to be read (staged from the Import page or another kit), and that
   read can still fail, so such a file is asked about again on every run
   (one call per 500 files). Only "in_deleted" and a lasting "refused" are
   final without asking. When the check
   fails (no connection, 404 from an older server, 503), they stay skipped
   and only the log notes it (`RECHECK`).
3. `POST /ingestion/check`, 500 files a call, path + size + mtime, no hash.
   "here" is never opened, so OneDrive never hydrates it. "in_deleted" is
   listed (put it back from Deleted in the app). A 404 on the first call
   means an older deployment: the old one-file route runs instead, first
   five types only, 15 MB.
4. New and changed files: `POST /ingestion/upload-url` (up to 25 links a
   call, fetched just before use), then the bytes go straight to Convex
   storage. Windows reads each file ONCE (`[IO.File]::ReadAllBytes`),
   hashes those bytes and posts the same bytes, in a runspace pool
   (`Invoke-UploadQueue`, `parallel` workers, default 5, 1 to 6). A
   runspace pool, not `ForEach-Object -Parallel`, so 5.1 keeps working; the
   main script raises `ServicePointManager.DefaultConnectionLimit` because
   5.1 allows 2 connections per host by default. The Mac runs `curl` jobs
   in the background, `PARALLEL` at a time. A failed upload is tried 4
   times in all, each with a fresh link.
5. `POST /ingestion/stage`, 25 files a call (Windows also stages after 15 s
   or when nothing else is pending), with `batchKey` = the run id
   (`uploader-<UTC date>-<time>-<8 hex>`) so the run is one batch.
   Outcomes: staged, unchanged, in_deleted, refused (with the server's
   reason). Finished files are appended to the resume log as they finish.
6. `POST /ingestion/skips`, 200 a call, best effort, with reason codes
   file_type, too_large, empty, junk, unreadable, upload_failed, refused,
   in_deleted, excluded_folder. Only skips for the company folders picked
   this run are kept (Windows; the Mac has no pick), and a test batch sends
   none of the walk's skips, only outcomes of the files it sent. Walk
   skips (file_type, junk, excluded_folder, empty, too_large) that the
   server recorded are remembered in `skips-sent-<hash of server URL>.txt`
   and not sent again unless the reason changes. `skipped-files.csv` lists
   the run's rows locally with plain-language reasons.
7. Abort rules: 401/403 (key) and 503 (intake off) stop at once; no answer,
   408, 429 and other 5xx are tried 4 times with 1, 2, 4 s waits. A stopped
   run loses nothing: re-running carries on.

8. Fix round 2 (2026-12-11), both platforms:
   - One run per kit folder. Windows holds a lock file open with
     `FileShare.None` (`Open-RunLock`; the OS lets it go when the process
     ends, so there is no stale lock). The file lives in the temp folder,
     named by a hash of the kit folder (`Get-RunLockPath`), so OneDrive
     never holds it when the kit sits on a synced Desktop; with no temp
     folder it falls back to `.uploader-running` in the kit. The Mac makes the folder
     `.uploader-running` with the pid inside; a lock whose pid is gone, or
     is not a `banhall-uploader` process, is taken over. A read-only kit
     folder runs without a lock.
   - Folders the walk cannot open (access denied, over 260 characters on
     5.1, find errors on the Mac) become skips with reason `unreadable` and
     the folder as the path (`Get-WalkErrorSkips` / `walk_error_skips`),
     plus a warning before the question and a count in the summary.
   - A read that hangs (OneDrive paused) is listed as `read_failed` after
     `Get-ReadLimitSec` / `READ_LIMIT_SEC` (600 s). Windows abandons that
     runspace (BeginStop, the pool grows by one; after `Get-AbandonLimit`
     abandoned in all, at least 12, the run stops as stalled so threads do
     not pile up); the Mac stops the hash
     with `with_time_limit`. As many timeouts in a row as workers (at least
     3) stop the run as `stalled`. curl has connect, stall and total limits.
   - The resume log skips a file without a check only while path, size and
     mtime all match (`drop_resumed` on the Mac). A changed file is asked
     about again. Since fix round 3 an unchanged file logged only as
     "added" is asked about again too (step 2), so a failed server read is
     sent again.
   - Mac only: the walk forks nothing per file (20,000 files in about 14 s),
     reads names NUL separated, lists a name with a tab or line break as an
     `unreadable` skip, hashes from stdin (backslash and leading-dash
     names), rechecks size before upload, retries every 5xx but 503,
     decodes `\uXXXX` in answers, cuts a skip detail before escaping it,
     reads CRLF and rejects run-together lines in the resume and skips
     files, and remembers skips only when the answer has `recorded`.

9. Fix round 3 (2026-12-11):
   - Mac: a name with any control character (a macOS "Icon\r") or broken
     UTF-8 is an `unreadable` skip, never sent, so `/ingestion/check` gets
     valid JSON; a tab or line break anywhere in the full path (the chosen
     folder too) is caught. A lock pid of 0 or of this shell is taken over.
     The stall stop is checked after each wave of `PARALLEL` reads, and what
     was already uploaded is still staged before the run stops. A walk
     error on the chosen folder itself keeps a path.
   - Both: a run that finds nothing to send still writes
     `skipped-files.csv`. Windows: an upload that runs out of time on its
     last try still frees the OneDrive space it used, the closing count of
     unopened folders follows the company pick, and skips count as sent
     only when the answer has `recorded` (as on the Mac).

10. Fix round 4 (2026-12-11, Greptile review of PR #85), both platforms
    unless noted:
   - A file the main check answered "here" for is logged "here" and asked
     about again on later runs, like one logged "added" (step 2).
   - A run with nothing to send ("Nothing new to send", or no documents
     found) still sends its skips to `/ingestion/skips` before it ends,
     with the same remembered-skips rules, under a run id made then
     (`Send-SkipsBeforeExit` / `send_skips_before_exit`). A run that found
     no documents sends them only when every chosen folder is under an
     Applications folder: a folder with no Applications folder above it and
     no documents is most likely the wrong pick. No connection, a bad key or
     a 503 stops the run as a normal run does; a 404 (older server) is only
     logged (`SKIPS`). A cancelled run and a test batch send none, as before.
   - `skipped-files.csv` puts a `'` before a cell that starts with `=`, `+`,
     `-`, `@`, a tab or a carriage return, as the Import page does
     (`csvCell` in `src/lib/components/import/importSkips.ts`), so Excel
     does not run it as a formula.
   - Mac only: the millisecond date in the file list is printed with
     `%.0f` (`meta_rows`). An awk that turns a large number into text with
     CONVFMT would print `1.797e+12`, and a same-size edit minutes later
     would look unchanged.

Windows only:
- `freeUpSpace` (default on): after a file that was online-only at walk time
  (`Test-CloudOnly`: `Offline` or `RecallOnDataAccess`) has been read,
  `attrib.exe +U -P` asks OneDrive to make it online-only again, so a
  474 GB folder never fills the disk. A file pinned to the device is never
  touched. Not on the Mac: OneDrive there uses File Provider and has no
  shell switch for it.
- Company pick: when the scan holds more than one company folder, `a` sends
  all, `p` lists them numbered and takes numbers, ranges and names
  (`Resolve-CompanyPick`). The Mac sends all.

Both: `excludeFolders` in the config (comma list, or `"none"`); the default
is `template, potential, archive` (`potential` covers "Potential client
engagement" without catching a company's "Engagement letters"). Matching is
on the company folder only, any case, as on the Import page's company
checklist: the first folder below an Applications folder
(`Get-ExcludedFolderMatch` / `find_excluded_folder`, given the root
prefix). Folders inside a company are always sent, so a company's own
"Archive" of past PDs is sent. When the chosen folder is a company or a
folder inside one (the prefix is not empty), nothing is left out by name. The Mac `save_root` keeps
`excludeFolders`, `parallel` and `freeUpSpace` when it rewrites the config.

File rules: `Get-AllowedExtensions`, `Get-LargeUploadExtensions` and
`Get-MaxUploadBytes` (Windows), `ALLOWED_EXT`, `LARGE_EXT` and
`max_bytes_for` (Mac) must equal `INGEST_EXTENSIONS`,
`LARGE_FILE_EXTENSIONS`, `MAX_FILE_BYTES` and `MAX_LARGE_FILE_BYTES` in
convex/lib/ingestionClassify.ts. Both harnesses read that file (resolving
`...SPREADSHEET_EXTENSIONS` spreads) and fail on drift.

Tests: `tests/run-tests.ps1` runs a fake Banhall (an `HttpListener` on
127.0.0.1 in its own runspace, the same routes, bodies and status codes)
and drives `Invoke-CheckFiles`, `Invoke-UploadQueue` and `Send-ImportSkips`
against it, then runs `banhall-uploader.ps1` AND `banhall-uploader.sh`
themselves as child processes (answers piped in, the https check switched
off in a temp copy): first run, a resumed second run, and the old-route
fallback. `BANHALL_TEST_VERBOSE=1` prints what the client would see.
Windows PowerShell 5.1 itself cannot run on the dev Mac; 5.1 safety rests
on the AST checks plus the choices above (`-UseBasicParsing`, UTF-8 bodies
sent as bytes and answers decoded from raw bytes, progress bars off inside
workers, no `-Parallel`). Try one real run on a Windows machine before
handing the kit over.
