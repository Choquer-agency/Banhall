#!/bin/bash
# Test harness for the scan/upload helpers in banhall-uploader.sh. Plain bash,
# no framework.
#
#   bash scripts/client-uploader/tests/run-tests.sh
#
# Exits 1 if any case fails. Sources the uploader with
# BANHALL_UPLOADER_LIB_ONLY=1, so the config is never read, the network is
# never touched and the real upload-log.txt is never written (LOG is repointed
# at a temp file). Re-execs under /bin/bash: the client's Mac ships bash 3.2, so
# a bash-4-only construct has to fail here rather than on their machine.
#
# --inject-failure adds one always-failing case. The AC5 fail-path case re-runs
# this file with that switch to prove a failing case really fails the gate.

if [ -x /bin/bash ] && [ "${BANHALL_HARNESS_REEXEC:-0}" != "1" ]; then
  export BANHALL_HARNESS_REEXEC=1
  exec /bin/bash "$0" "$@"
fi

set -u

INJECT=0
[ "${1:-}" = "--inject-failure" ] && INJECT=1

HERE="$(cd "$(dirname "$0")" && pwd)"
KIT="$(dirname "$HERE")"
REPO="$(cd "$KIT/../.." && pwd)"
UPLOADER="$KIT/banhall-uploader.sh"

SANDBOX="$(mktemp -d)"
# A space and a non-ASCII character in every path: client folders have both,
# and an unquoted expansion has to fail here.
TMP="$SANDBOX/uploader tests ünï"
mkdir -p "$TMP/bin"
trap 'chmod -R u+rwX "$SANDBOX" 2>/dev/null; rm -rf "$SANDBOX"' EXIT

BANHALL_UPLOADER_LIB_ONLY=1 . "$UPLOADER"

# collect_candidates and format_scan_diagnostics write through these; the
# uploader sets them below the guard, so the harness owns them here.
FILELIST="$TMP/filelist.tsv"
EXTLIST="$TMP/extlist.txt"
LOG="$TMP/upload-log.txt"

pass=0
fail=0

# Each case is a function that echoes a problem (or nothing when it passes).
check() {
  local name="$1" fn="$2" problem rc
  problem="$("$fn" 2>&1)"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    fail=$((fail + 1)); echo "FAIL  $name - exited $rc: $problem"
  elif [ -n "$problem" ]; then
    fail=$((fail + 1)); echo "FAIL  $name - $problem"
  else
    pass=$((pass + 1)); echo "ok    $name"
  fi
}

expect() {
  [ "$2" = "$3" ] || echo "$1 expected '$2', got '$3'"
}

case_injected_failure() { echo "injected on purpose"; }
[ "$INJECT" -eq 1 ] && check "AC5 injected failing case (self-test only)" case_injected_failure

# --- fixtures ---------------------------------------------------------------
CORPUS="$TMP/corpus"
TREE="$CORPUS/Client A/Fiscal 2024"
mkdir -p "$TREE"
echo a > "$TREE/report.docx"
echo b > "$TREE/REPORT2.DOCX"
echo c > "$TREE/notes.md"
echo d > "$TREE/~\$temp.docx"
echo e > "$TREE/.hidden.docx"
ln -s "$TREE/report.docx" "$TREE/link.docx"
mkdir -p "$CORPUS/Client Ünïcode/Fiscal 2024"
echo f > "$CORPUS/Client Ünïcode/Fiscal 2024/résumé.pdf"

ZERO="$TMP/zero"; mkdir -p "$ZERO"
echo x > "$ZERO/notes.md"; echo x > "$ZERO/readme.md"; echo x > "$ZERO/data.json"

EMPTY="$TMP/empty"; mkdir -p "$EMPTY"

HIST="$TMP/hist"; mkdir -p "$HIST"
for n in 1 2 3; do echo x > "$HIST/f$n.aa"; done
for n in 1 2; do echo x > "$HIST/g$n.bb"; echo x > "$HIST/h$n.cc"; done
for e in dd ee ff gg hh ii; do echo x > "$HIST/one.$e"; done

# --- AC1 + AC4: classification and per-reason counts -------------------------
case_collect() {
  : > "$FILELIST"
  collect_candidates "$CORPUS" ""
  local rels
  rels="$(cut -f1 "$FILELIST" | LC_ALL=C sort | tr '\n' '|')"
  (expect "walked" 7 "$SCAN_WALKED"
   expect "link" 1 "$SCAN_LINK"
   expect "temp" 1 "$SCAN_TEMP"
   expect "dotfile" 1 "$SCAN_DOTFILE"
   expect "extension" 1 "$SCAN_EXTENSION"
   expect "errors" 0 "$SCAN_ERRORS"
   expect "candidates" 3 "$(wc -l < "$FILELIST" | tr -d ' ')"
   expect "rels" "Client A/Fiscal 2024/REPORT2.DOCX|Client A/Fiscal 2024/report.docx|Client Ünïcode/Fiscal 2024/résumé.pdf|" "$rels") | head -1
}
check "AC1 walk classifies link/temp/dotfile/extension and keeps 3 candidates" case_collect

case_symlink_is_link() {
  : > "$FILELIST"
  collect_candidates "$TREE" ""
  (expect "link count" 1 "$SCAN_LINK"
   expect "link is not a candidate" 0 "$(grep -c 'link\.docx' "$FILELIST" | tr -d ' ')") | head -1
}
check "AC4 symlink to an allowed file is skipped and counted under link" case_symlink_is_link

case_prefix() {
  : > "$FILELIST"
  collect_candidates "$TREE" "Client A/Fiscal 2024/"
  expect "prefixed rel" "Client A/Fiscal 2024/report.docx" "$(cut -f1 "$FILELIST" | grep 'report.docx$' | head -1)"
}
check "AC1 argument prefix is prepended to the relative path" case_prefix

# --- AC1: the zero-result diagnostics block ---------------------------------
case_zero_diagnostics() {
  : > "$FILELIST"
  collect_candidates "$ZERO" ""
  local block
  block="$(format_scan_diagnostics no)"
  (expect "candidates" 0 "$(wc -l < "$FILELIST" | tr -d ' ')"
   expect "walked" "Walked: 3 files" "$(echo "$block" | sed -n 1p)"
   expect "link" "Skipped - link: 0" "$(echo "$block" | sed -n 2p)"
   expect "temp" "Skipped - temp: 0" "$(echo "$block" | sed -n 3p)"
   expect "dotfile" "Skipped - dotfile: 0" "$(echo "$block" | sed -n 4p)"
   expect "extension" "Skipped - extension: 3" "$(echo "$block" | sed -n 5p)"
   expect "errors" "Access errors: 0" "$(echo "$block" | sed -n 6p)"
   expect "extensions" "Extensions seen: .md (2), .json (1)" "$(echo "$block" | sed -n 7p)"
   expect "onedrive" "Under OneDrive sync root: no" "$(echo "$block" | sed -n 8p)") | head -1
}
check "AC1 zero-result block reports walked, per-reason skips, extensions, OneDrive" case_zero_diagnostics

case_empty_folder() {
  : > "$FILELIST"
  collect_candidates "$EMPTY" ""
  local block
  block="$(format_scan_diagnostics unknown)"
  (expect "walked" "Walked: 0 files" "$(echo "$block" | sed -n 1p)"
   expect "extensions" "Extensions seen: none" "$(echo "$block" | sed -n 7p)") | head -1
}
check "edge empty folder reports zeros and 'Extensions seen: none'" case_empty_folder

case_histogram_top8() {
  : > "$FILELIST"
  collect_candidates "$HIST" ""
  expect "top 8, ties alphabetical" \
    "Extensions seen: .aa (3), .bb (2), .cc (2), .dd (1), .ee (1), .ff (1), .gg (1), .hh (1)" \
    "$(format_scan_diagnostics no | sed -n 7p)"
}
check "AC1 extension histogram is capped at 8, ties broken alphabetically" case_histogram_top8

case_ext_of() {
  (expect "plain" ".docx" "$(ext_of "report.docx")"
   expect "uppercase" ".docx" "$(ext_of "REPORT.DOCX")"
   expect "dotfile without a second dot" "(none)" "$(ext_of ".hidden")"
   expect "dotfile with an extension" ".docx" "$(ext_of ".hidden.docx")"
   expect "no extension" "(none)" "$(ext_of "Makefile")") | head -1
}
check "edge ext_of matches .NET GetExtension for dotfiles and bare names" case_ext_of

# --- AC3: a file where a folder belongs -------------------------------------
case_root_state() {
  (expect "folder" "ok" "$(root_state "$TREE")"
   expect "file" "is_file" "$(root_state "$TREE/report.docx")"
   expect "missing" "missing" "$(root_state "$TMP/nope")"
   expect "empty" "missing" "$(root_state "")") | head -1
}
check "AC3 root_state answers ok / is_file / missing" case_root_state

case_require_folder_file() {
  local out rc
  out="$( (require_folder "$TREE/report.docx") </dev/null 2>&1 )"
  rc=$?
  (expect "exit code" 1 "$rc"
   expect "message" "That path is a file, not a folder: $TREE/report.docx" "$(echo "$out" | sed -n 1p)") | head -1
}
check "AC3 a file path prints 'That path is a file, not a folder' and exits 1" case_require_folder_file

case_require_folder_ok_and_missing() {
  local out rc
  out="$( (require_folder "$TREE") </dev/null 2>&1 )"
  rc=$?
  local mout mrc
  mout="$( (require_folder "$TMP/nope") </dev/null 2>&1 )"
  mrc=$?
  (expect "folder exit code" 0 "$rc"
   expect "folder is silent" "" "$out"
   expect "missing exit code" 1 "$mrc"
   expect "missing message" "That folder does not exist: $TMP/nope" "$(echo "$mout" | sed -n 1p)") | head -1
}
check "AC3 a folder passes and a missing path reports 'does not exist'" case_require_folder_ok_and_missing

# --- AC2: an unreadable file never reaches the endpoint ----------------------
CURLLOG="$TMP/curl-calls.txt"
cat > "$TMP/bin/curl" <<STUB
#!/bin/bash
printf '%s\n' "\$*" >> "$CURLLOG"
echo 200
STUB
chmod +x "$TMP/bin/curl"
PATH="$TMP/bin:$PATH"

READDIR="$TMP/read"; mkdir -p "$READDIR"
echo secret > "$READDIR/locked.docx"
echo open > "$READDIR/open.docx"
chmod 000 "$READDIR/locked.docx"

case_read_error() {
  if [ "$(id -u)" = "0" ] || [ -r "$READDIR/locked.docx" ]; then
    echo "cannot make a file unreadable here (running as root?)"
    return 0
  fi
  : > "$CURLLOG"; : > "$LOG"
  LOG_STARTED=0; LOG_WRITTEN=0; FAILED=0; STAGED=0
  APP_URL="https://example.invalid"; KEY="harness"
  upload_one "read/locked.docx" "$READDIR/locked.docx" >/dev/null
  (expect "log line" "READ_ERROR	read/locked.docx" "$(sed -n 1p "$LOG")"
   expect "no endpoint call" 0 "$(wc -l < "$CURLLOG" | tr -d ' ')"
   expect "counted as failed" 1 "$FAILED") | head -1
}
check "AC2 an unreadable file logs READ_ERROR and never calls the endpoint" case_read_error

case_readable_file_does_call() {
  : > "$CURLLOG"; : > "$LOG"
  LOG_STARTED=0; LOG_WRITTEN=0; FAILED=0; STAGED=0
  APP_URL="https://example.invalid"; KEY="harness"
  upload_one "read/open.docx" "$READDIR/open.docx" >/dev/null
  (expect "staged" 1 "$STAGED"
   expect "endpoint called once" 1 "$(wc -l < "$CURLLOG" | tr -d ' ')"
   expect "log line" "STAGED	read/open.docx	" "$(sed -n 1p "$LOG")") | head -1
}
check "AC2 control: a readable file does reach the stubbed endpoint" case_readable_file_does_call

case_sha256_of() {
  if [ "$(id -u)" = "0" ] || [ -r "$READDIR/locked.docx" ]; then
    echo "cannot make a file unreadable here (running as root?)"
    return 0
  fi
  local good
  good="$(sha256_of "$READDIR/open.docx")"
  (expect "readable file hashes to 64 hex chars" 64 "${#good}"
   expect "unreadable file yields nothing" "" "$(sha256_of "$READDIR/locked.docx")"
   expect "missing file yields nothing" "" "$(sha256_of "$TMP/nope.docx")") | head -1
}
check "AC2 sha256_of returns nothing for an unreadable or missing file" case_sha256_of

# --- OneDrive detection -----------------------------------------------------
FAKEHOME="$TMP/home"
mkdir -p "$FAKEHOME/Library/CloudStorage/OneDrive-Banhall/Applications"
NOHOME="$TMP/nohome"; mkdir -p "$NOHOME"

case_under_onedrive() {
  local od="$FAKEHOME/Library/CloudStorage/OneDrive-Banhall"
  (expect "root itself" "yes" "$(HOME="$FAKEHOME" under_onedrive "$od")"
   expect "inside the root" "yes" "$(HOME="$FAKEHOME" under_onedrive "$od/Applications")"
   expect "outside the root" "no" "$(HOME="$FAKEHOME" under_onedrive "$ZERO")"
   expect "no OneDrive on the machine" "unknown" "$(HOME="$NOHOME" under_onedrive "$ZERO")") | head -1
}
check "AC1 under_onedrive answers yes / no / unknown" case_under_onedrive

# --- root prefix: the Client/Fiscal year ancestry of any chosen folder -------
# The Sept 9 bug: a folder chosen below the client level sent bare file names
# and the server rejected all of them. The prefix now comes from the root's
# own absolute path in every mode. Each expectation is one line of the spec's
# I/O matrix; the second has the exact shape of the root in the screenshot
# with placeholder names, a Windows path the Mac helper has to read the same
# way the Windows lib does. No real person or client name is committed here.
SCREENSHOT_ROOT='C:\Users\writer\Firm Ltd\Production - Documents\1. Applications\Client Co\2025-03-31\Submitted'
case_root_prefix_matrix() {
  (expect "the Applications folder itself" "" "$(root_prefix 'C:\Users\writer\Firm Ltd\Production - Documents\1. Applications')"
   expect "screenshot-shaped root below the client level" "Client Co/2025-03-31/Submitted/" "$(root_prefix "$SCREENSHOT_ROOT")"
   expect "loose anchor" "Client Co/2025-03-31/" "$(root_prefix 'C:\Users\writer\Production - Documents\1. Applications\Client Co\2025-03-31')"
   expect "bracketed anchor" "Client/FY2024/" "$(root_prefix 'C:\Users\writer\OneDrive - Firm\Applications [2024]\Client\FY2024')"
   expect "two anchors, last wins" "Client/FY2023/" "$(root_prefix 'C:\Users\writer\Applications\Archive\1. Applications\Client\FY2023')"
   expect "one-segment root" "" "$(root_prefix 'D:\Applications')"
   expect "no anchor, root is a corpus folder" "" "$(root_prefix 'D:\SRED Files')"
   expect "no anchor, root below the client level" "" "$(root_prefix 'D:\Scans\Client\FY2025')"
   expect "no anchor, root one level above Applications" "" "$(root_prefix 'C:\Users\writer\Firm Ltd\Production - Documents')"
   expect "dragged client folder" "Client Co/" "$(root_prefix 'C:\Users\writer\Production - Documents\1. Applications\Client Co')") | head -1
}
check "root-prefix I/O matrix on Windows-shaped paths" case_root_prefix_matrix

case_root_prefix_mac_paths() {
  (expect "below the client level" "Client Co/2025-03-31/Submitted/" "$(root_prefix '/Users/writer/Library/CloudStorage/OneDrive-Firm/1. Applications/Client Co/2025-03-31/Submitted')"
   expect "the Applications folder itself" "" "$(root_prefix '/Users/writer/OneDrive/Applications')"
   expect "upper-case anchor" "Client/FY2024/" "$(root_prefix '/Users/writer/APPLICATIONS/Client/FY2024')"
   expect "trailing slash" "Client/" "$(root_prefix '/Users/writer/Applications/Client/')"
   expect "no anchor" "" "$(root_prefix '/Volumes/Scans/Client/FY2025')"
   expect "empty path" "" "$(root_prefix '')") | head -1
}
check "root-prefix I/O matrix on Mac-shaped paths" case_root_prefix_mac_paths

# With IFS='/' the unquoted segment loop is also glob-expanded against cwd:
# "Client [2]" is a character class that matches a file named "Client 2".
GLOBDIR="$TMP/cwd with a match"; mkdir -p "$GLOBDIR"; : > "$GLOBDIR/Client 2"
# bash 3.2 cannot parse a case pattern's ")" inside $( ), so the probe is a
# named function.
glob_state() { case $- in *f*) echo off ;; *) echo on ;; esac; }
case_root_prefix_glob_safe() {
  local out state
  out="$(cd "$GLOBDIR" && root_prefix '/x/Applications [2024]/Client [2]/FY2024')"
  state="$(cd "$GLOBDIR" && root_prefix '/x/Applications [2024]/Client [2]/FY2024' >/dev/null; glob_state)"
  (expect "prefix with a matching file in cwd" "Client [2]/FY2024/" "$out"
   expect "globbing is restored afterwards" "on" "$state") | head -1
}
check "root-prefix a bracketed folder is not glob-expanded against the working directory" case_root_prefix_glob_safe

case_root_segments_drive_and_rel_sanitizing() {
  (expect "first segment dropped" "Applications|Client|" "$(root_segments 'C:\Applications\Client' | tr '\n' '|')"
   expect "a folder named X: deeper in a Mac path is kept" "Volumes|X:|Applications|Client|" "$(root_segments '/Volumes/X:/Applications/Client' | tr '\n' '|')"
   expect "prefix through it" "Client/" "$(root_prefix '/Volumes/X:/Applications/Client')"
   expect "a bare drive is no segment" "" "$(root_segments 'C:')"
   expect "rel segments trimmed, dot and dot-dot dropped, backslashes read" "Client / FY (1 file)|Client / FY2025 (1 file)|Client / FY2026 (1 file)|" \
     "$(printf '%s\n' ' Client / FY2025 /./x.docx' 'Client/../FY/x.docx' 'Client\FY2026\x.docx' | label_summary | tr '\n' '|')") | head -1
}
check "root-prefix a drive letter is dropped only as the first segment and rels count like sanitizeRelPath" case_root_segments_drive_and_rel_sanitizing

case_root_anchor_index() {
  (expect "screenshot-shaped root" 4 "$(root_anchor_index "$SCREENSHOT_ROOT")"
   expect "one-segment root" 0 "$(root_anchor_index 'D:\Applications')"
   expect "no anchor" -1 "$(root_anchor_index 'D:\Scans\Client\FY2025')"
   expect "empty path" -1 "$(root_anchor_index '')"
   expect "last of two" 4 "$(root_anchor_index 'C:\Users\writer\Applications\Archive\1. Applications\Client\FY2023')") | head -1
}
check "root-prefix root_anchor_index is -1 only when no segment contains 'applications'" case_root_anchor_index

# --- root prefix: the label summary printed before the y ---------------------
case_label_summary_order() {
  local out
  out="$(printf '%s\n' \
    "Beta Ltd/FY2023/PDs/a.docx" \
    "Client Co/2025-03-31/Submitted/x.docx" \
    "Client Co/2025-03-31/Submitted/y.docx" \
    "Client Co/2024-03-31/z.pdf" \
    "Beta Ltd/FY2023/b.docx" \
    "Client Co/2025-03-31/w.txt" | label_summary)"
  (expect "lines" 3 "$(echo "$out" | wc -l | tr -d ' ')"
   expect "first" "Client Co / 2025-03-31 (3 files)" "$(echo "$out" | sed -n 1p)"
   expect "second" "Beta Ltd / FY2023 (2 files)" "$(echo "$out" | sed -n 2p)"
   expect "third" "Client Co / 2024-03-31 (1 file)" "$(echo "$out" | sed -n 3p)") | head -1
}
check "root-prefix label_summary tallies Client / Fiscal year payloads, biggest first, ties by label" case_label_summary_order

case_label_summary_cap() {
  local out n
  out="$( (for n in 0 1 2 3 4 5 6 7; do echo "Client $n/FY/file.docx"; done; echo "Client 3/FY/second.docx") | label_summary)"
  (expect "cap is five" 5 "$LABEL_ROW_CAP"
   expect "cap rows plus the tail" $((LABEL_ROW_CAP + 1)) "$(echo "$out" | wc -l | tr -d ' ')"
   expect "biggest first" "Client 3 / FY (2 files)" "$(echo "$out" | sed -n 1p)"
   expect "then alphabetical" "Client 0 / FY (1 file)" "$(echo "$out" | sed -n 2p)"
   expect "tail" "(and 3 more)" "$(echo "$out" | sed -n "$((LABEL_ROW_CAP + 1))p")"
   expect "exactly cap has no tail" "$LABEL_ROW_CAP" "$( (for n in 0 1 2 3 4; do echo "Client $n/FY/f.docx"; done) | label_summary | wc -l | tr -d ' ')"
   expect "nothing found prints nothing" "" "$(printf '' | label_summary)") | head -1
}
check "root-prefix label_summary prints LABEL_ROW_CAP rows then 'and N more', nothing for no rels" case_label_summary_cap

case_label_summary_byte_order_and_empty_fields() {
  local out
  out="$(printf '%s\n' "beta/FY/a.docx" "Alpha/FY/b.docx" "/Volumes/Client/x.docx" | LC_ALL=en_US.UTF-8 label_summary)"
  (expect "ties break in byte order regardless of locale" "Alpha / FY (1 file)" "$(echo "$out" | sed -n 1p)"
   expect "then Volumes" "Volumes / Client (1 file)" "$(echo "$out" | sed -n 2p)"
   expect "then lower-case" "beta / FY (1 file)" "$(echo "$out" | sed -n 3p)") | head -1
}
check "root-prefix label_summary ties break in byte order and a leading slash is not a segment" case_label_summary_byte_order_and_empty_fields

case_label_summary_never_names_a_file() {
  local out
  out="$(printf '%s\n' "secret-client-memo.docx" "Client/secret-client-memo.docx" "Client/FY2024/ok.docx" | label_summary)"
  case "$out" in *secret-client*) echo "leaked a file name: $out"; return 0 ;; esac
  (expect "lines" 2 "$(echo "$out" | wc -l | tr -d ' ')"
   expect "short rels bucket" "(missing Client/Fiscal year folders) (2 files)" "$(echo "$out" | sed -n 1p)") | head -1
}
check "root-prefix a rel with a file name where a folder belongs never prints the file name" case_label_summary_never_names_a_file

# --- root prefix: the pre-upload check for a root with no anchor -------------
case_upload_refusal_ok() {
  (expect "corpus folder" "" "$(printf '%s\n' "Client/FY2025/x.docx" "Client/FY2025/PDs/y.pdf" | upload_refusal 'D:\SRED Files')"
   expect "1-segment flat folder space-separated PD" "" "$(printf '%s\n' "01 3GAMarine 2025-12-31 T0.LR.ES.IM FerryRetrofit.docx" | upload_refusal 'D:\Sample PDs')"
   expect "1-segment flat folder dash-separated PD" "" "$(printf '%s\n' "01 NorthwindCorp - 2025-08-31 - R0. DW. ProtoplastRegeneration.docx" | upload_refusal 'D:\Sample PDs')"
   expect "2-segment flat folder space-separated PD" "" "$(printf '%s\n' "Sample PDs/01 3GAMarine 2025-12-31 T0.LR.ES.IM FerryRetrofit.docx" | upload_refusal 'D:\Sample PDs')"
   expect "2-segment flat folder dash-separated PD" "" "$(printf '%s\n' "Sample PDs/01 NorthwindCorp - 2025-08-31 - R0. DW. ProtoplastRegeneration.docx" | upload_refusal 'D:\Sample PDs')"
   expect "no rels" "" "$(printf '' | upload_refusal 'D:\SRED Files')") | head -1
}
check "root-prefix upload_refusal accepts a no-anchor corpus folder whose files have Client and Fiscal-year folders" case_upload_refusal_ok

case_upload_refusal_short() {
  local out
  out="$(printf '%s\n' "secret-memo.docx" "Client/secret-memo.docx" "Client/FY2025/ok.docx" | upload_refusal 'D:\Scans\Client\FY2025')"
  case "$out" in *secret-memo*) echo "leaked a file name: $out"; return 0 ;; esac
  (expect "reason" '2 of 3 files under D:\Scans\Client\FY2025 would be sent without Client and Fiscal-year folders' "$(echo "$out" | sed -n 1p)"
   expect "guidance lines" 2 "$(echo "$out" | sed -n '2,$p' | wc -l | tr -d ' ')"
   expect "names the Applications folder" 1 "$(echo "$out" | grep -c 'Choose your Applications folder' | tr -d ' ')") | head -1
}
check "root-prefix upload_refusal refuses short rels with guidance naming the Applications folder and no document name" case_upload_refusal_short

case_upload_refusal_above() {
  local out root='/Users/writer/Firm Ltd/Production - Documents/'
  out="$(printf '%s\n' "1. Applications/Client Co/2025-03-31/x.docx" "1. Applications/Other/FY/y.docx" | upload_refusal "$root")"
  (expect "reason" "root sits above an Applications folder: $root (1 found)" "$(echo "$out" | sed -n 1p)"
   expect "names the child, trailing slash absorbed" "Choose this folder instead: /Users/writer/Firm Ltd/Production - Documents/1. Applications" "$(echo "$out" | sed -n 3p)"
   expect "child wins over short rels" "root sits above an Applications folder: $root (1 found)" "$(printf '%s\n' "1. Applications/x.docx" | upload_refusal "$root" | sed -n 1p)") | head -1
}
check "root-prefix upload_refusal refuses a root one level above Applications and names the child folder" case_upload_refusal_above

# A one-segment rel whose FILE NAME contains "applications" is a short rel,
# not a child Applications folder: the last segment is never a folder.
case_upload_refusal_file_name_is_not_a_child() {
  local out
  out="$(printf '%s\n' "SRED applications summary.docx" "Client/FY2025/ok.docx" | upload_refusal '/Volumes/Scans')"
  case "$out" in *summary.docx*) echo "leaked a file name: $out"; return 0 ;; esac
  (expect "short-rel refusal" "1 of 2 files under /Volumes/Scans would be sent without Client and Fiscal-year folders" "$(echo "$out" | sed -n 1p)"
   expect "two-segment file name is not a child either" "1 of 1 files under /x would be sent without Client and Fiscal-year folders" "$(printf '%s\n' "Client/applications notes.docx" | upload_refusal '/x' | sed -n 1p)") | head -1
}
check "root-prefix a file name containing 'applications' never becomes a child folder in the guidance" case_upload_refusal_file_name_is_not_a_child

# The check looks at every folder segment, not just the first: a root two
# levels above Applications is a wrong pick too, every matching folder is
# listed, and the paths mirror the root's own separator.
case_upload_refusal_deep_and_multiple() {
  local out root='C:\Users\writer'
  out="$(printf '%s\n' \
    "Firm Ltd/Production - Documents/1. Applications/Client Co/2025-03-31/x.docx" \
    "Firm Ltd/Archive/Applications [2023]/Old/FY/y.docx" \
    "Firm Ltd/Production - Documents/1. Applications/Other/FY/z.docx" | upload_refusal "$root")"
  (expect "reason" "root sits above an Applications folder: $root (2 found)" "$(echo "$out" | sed -n 1p)"
   expect "client named" 1 "$(echo "$out" | sed -n 2p | grep -c 'client "Firm Ltd"' | tr -d ' ')"
   expect "list header" "Choose one of these folders instead:" "$(echo "$out" | sed -n 3p)"
   expect "first path, backslashes" '  C:\Users\writer\Firm Ltd\Production - Documents\1. Applications' "$(echo "$out" | sed -n 4p)"
   expect "second path" '  C:\Users\writer\Firm Ltd\Archive\Applications [2023]' "$(echo "$out" | sed -n 5p)"
   expect "lines" 5 "$(echo "$out" | wc -l | tr -d ' ')") | head -1
}
check "root-prefix a root two levels above Applications is refused and every matching folder is listed" case_upload_refusal_deep_and_multiple

# --- root prefix: the auto-detect probe -------------------------------------
OD1="$TMP/od1"; OD2="$TMP/od2"
mkdir -p "$OD1/1. Applications" "$OD2/Applications Archive" "$OD2/Applications" "$OD2/Documents/Other"
case_guess_applications_root() {
  (expect "loose only" "$OD1/1. Applications" "$(guess_applications_root "$OD1")"
   expect "exact beats loose" "$OD2/Applications" "$(guess_applications_root "$OD2")"
   expect "nothing there" "" "$(guess_applications_root "$TMP/nope")"
   expect "empty root" "" "$(guess_applications_root "")") | head -1
}
check "root-prefix guess_applications_root offers a loosely named folder and prefers an exact one" case_guess_applications_root

# --- root prefix: the log records ---------------------------------------------
# announce_labels / warn_line / refuse_upload are what the wiring below the
# guard calls, so the record shapes and the log flags are proved here.
case_announce_labels_logs() {
  : > "$LOG"; LOG_STARTED=0; LOG_WRITTEN=0
  local out
  out="$(printf '%s\n' "Client Co/2025-03-31/x.docx" "Client Co/2025-03-31/y.docx" | announce_labels)"
  # Not a pipe this time: a pipeline stage is a subshell and the flags would
  # not come back. The next log_line must append, not truncate.
  announce_labels < <(printf '%s\n' "Client Co/2025-03-31/x.docx" "Client Co/2025-03-31/y.docx") >/dev/null
  log_line "SCAN	after"
  (expect "screen line" "  Labels: Client Co / 2025-03-31 (2 files)" "$out"
   expect "log flag reaches the caller" 1 "$LOG_WRITTEN"
   expect "log record is the bare payload" "LABELS	Client Co / 2025-03-31 (2 files)" "$(sed -n 1p "$LOG")"
   expect "later lines append" "SCAN	after" "$(sed -n 2p "$LOG")") | head -1
}
check "root-prefix announce_labels prints the lines and logs them as LABELS without re-truncating" case_announce_labels_logs

case_warn_line_logs() {
  : > "$LOG"; LOG_STARTED=0; LOG_WRITTEN=0
  local out
  out="$(warn_line 'No "Applications" folder above /x - treating it as the corpus folder')"
  (expect "screen line" '  ! No "Applications" folder above /x - treating it as the corpus folder' "$out"
   expect "log record" 'WARN	No "Applications" folder above /x - treating it as the corpus folder' "$(sed -n 1p "$LOG")") | head -1
}
check "root-prefix warn_line prints the note and logs it as WARN" case_warn_line_logs

case_refuse_upload_exits() {
  : > "$LOG"; LOG_STARTED=0; LOG_WRITTEN=0
  local out rc
  out="$( (refuse_upload "reason one
reason two" "guide a
guide b") </dev/null 2>&1 )"
  rc=$?
  (expect "exit code" 1 "$rc"
   expect "guidance printed" "  ! guide a|  ! guide b|" "$(echo "$out" | grep '^  ! ' | tr '\n' '|')"
   expect "nothing uploaded" 1 "$(echo "$out" | grep -c '^Nothing was uploaded' | tr -d ' ')"
   expect "one REFUSED record per reason" "REFUSED	reason one|REFUSED	reason two|" "$(tr '\n' '|' < "$LOG")") | head -1
}
check "root-prefix refuse_upload prints the guidance, logs REFUSED per reason and exits 1" case_refuse_upload_exits

# --- root prefix: a real tree in the screenshot's shape -----------------------
# Scanned below the client level, at the dragged-client level, from a
# no-anchor corpus folder, from a no-anchor folder below the client level and
# from one level above the Applications folder, with the rel composed exactly
# the way the uploader composes it (collect_candidates with root_prefix), so a
# regression in either half shows here.
ABOVE="$TMP/Production - Documents"
APPS="$ABOVE/1. Applications"
SUBMITTED="$APPS/Client Co/2025-03-31/Submitted"
mkdir -p "$SUBMITTED"
echo x > "$SUBMITTED/x.docx"
echo y > "$SUBMITTED/y.pdf"
SRED="$TMP/SRED Files"; mkdir -p "$SRED/Client/FY2025"; echo x > "$SRED/Client/FY2025/x.docx"
SCANS="$TMP/Scans/Client/FY2025"; mkdir -p "$SCANS"; echo x > "$SCANS/secret-memo.docx"

case_prefix_below_client_level() {
  : > "$FILELIST"
  collect_candidates "$SUBMITTED" "$(root_prefix "$SUBMITTED")"
  local rels short
  rels="$(cut -f1 "$FILELIST" | LC_ALL=C sort | tr '\n' '|')"
  short="$(cut -f1 "$FILELIST" | awk -F'/' 'NF < 3' | wc -l | tr -d ' ')"
  (expect "rels" "Client Co/2025-03-31/Submitted/x.docx|Client Co/2025-03-31/Submitted/y.pdf|" "$rels"
   expect "rels shorter than 3 segments" 0 "$short"
   expect "summary payload" "Client Co / 2025-03-31 (2 files)" "$(cut -f1 "$FILELIST" | label_summary | sed -n 1p)") | head -1
}
check "root-prefix a root below the client level sends Client/Fiscal year/... rels with 3+ segments" case_prefix_below_client_level

case_prefix_dragged_and_apps_root_agree() {
  local dragged apps
  : > "$FILELIST"
  collect_candidates "$APPS/Client Co" "$(root_prefix "$APPS/Client Co")"
  dragged="$(cut -f1 "$FILELIST" | LC_ALL=C sort | sed -n 1p)"
  : > "$FILELIST"
  collect_candidates "$APPS" "$(root_prefix "$APPS")"
  apps="$(cut -f1 "$FILELIST" | LC_ALL=C sort | sed -n 1p)"
  (expect "dragged client" "Client Co/2025-03-31/Submitted/x.docx" "$dragged"
   expect "Applications folder" "Client Co/2025-03-31/Submitted/x.docx" "$apps"
   expect "Applications prefix stays empty" "" "$(root_prefix "$APPS")") | head -1
}
check "root-prefix a dragged client folder and the Applications folder itself yield the same rels" case_prefix_dragged_and_apps_root_agree

case_no_anchor_corpus_folder_unchanged() {
  : > "$FILELIST"
  collect_candidates "$SRED" "$(root_prefix "$SRED")"
  (expect "anchor" -1 "$(root_anchor_index "$SRED")"
   expect "rel" "Client/FY2025/x.docx" "$(cut -f1 "$FILELIST")"
   expect "label payload" "Client / FY2025 (1 file)" "$(cut -f1 "$FILELIST" | label_summary)"
   expect "no refusal" "" "$(cut -f1 "$FILELIST" | upload_refusal "$SRED")") | head -1
}
check "root-prefix a no-anchor corpus folder keeps its rels, labels and no refusal, as before this fix" case_no_anchor_corpus_folder_unchanged

case_no_anchor_below_client_refused() {
  : > "$FILELIST"
  collect_candidates "$SCANS" "$(root_prefix "$SCANS")"
  local out
  out="$(cut -f1 "$FILELIST" | upload_refusal "$SCANS")"
  case "$out" in *secret-memo*) echo "leaked a file name: $out"; return 0 ;; esac
  (expect "rel is bare" "secret-memo.docx" "$(cut -f1 "$FILELIST")"
   expect "reason" "1 of 1 files under $SCANS would be sent without Client and Fiscal-year folders" "$(echo "$out" | sed -n 1p)") | head -1
}
check "root-prefix a no-anchor folder below the client level is refused without naming the document" case_no_anchor_below_client_refused

case_above_applications_refused() {
  : > "$FILELIST"
  collect_candidates "$ABOVE" "$(root_prefix "$ABOVE")"
  local out
  out="$(cut -f1 "$FILELIST" | upload_refusal "$ABOVE")"
  (expect "first segment is the child" 2 "$(cut -f1 "$FILELIST" | grep -c '^1\. Applications/' | tr -d ' ')"
   expect "reason" "root sits above an Applications folder: $ABOVE (1 found)" "$(echo "$out" | sed -n 1p)"
   expect "child named" "Choose this folder instead: $APPS" "$(echo "$out" | sed -n 3p)") | head -1
}
check "root-prefix a root one level above the Applications folder is refused and the child is named" case_above_applications_refused

TWO_ABOVE="$TMP/two above"; mkdir -p "$TWO_ABOVE"; mv "$ABOVE" "$TWO_ABOVE/"
ABOVE="$TWO_ABOVE/Production - Documents"; APPS="$ABOVE/1. Applications"; SUBMITTED="$APPS/Client Co/2025-03-31/Submitted"
case_two_above_applications_refused() {
  : > "$FILELIST"
  collect_candidates "$TWO_ABOVE" "$(root_prefix "$TWO_ABOVE")"
  local out
  out="$(cut -f1 "$FILELIST" | upload_refusal "$TWO_ABOVE")"
  (expect "reason" "root sits above an Applications folder: $TWO_ABOVE (1 found)" "$(echo "$out" | sed -n 1p)"
   expect "child named" "Choose this folder instead: $APPS" "$(echo "$out" | sed -n 3p)") | head -1
}
check "root-prefix a root two levels above the Applications folder is refused too" case_two_above_applications_refused

# --- executed runs: the uploader main path with folder arguments -------------
# Everything above proves the helpers; this runs banhall-uploader.sh itself
# against a throwaway kit (copied script, fake config, its own upload-log.txt)
# with stdin from /dev/null, so every prompt reads EOF and the run can only
# cancel. `read -p` prints its prompt only when stdin is a terminal, so
# "reached the prompt" is asserted through the cancel line that follows it.
KITTMP="$TMP/kit"; mkdir -p "$KITTMP"
cp "$UPLOADER" "$KITTMP/banhall-uploader.sh"
printf '{\n  "url": "https://example.invalid",\n  "key": "%s",\n  "root": ""\n}\n' "$(printf 'k%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40)" > "$KITTMP/uploader-config.json"
KITLOG="$KITTMP/upload-log.txt"
echo stray > "$APPS/stray.docx"
RUN_OUT=""; RUN_RC=0
run_uploader() {
  rm -f "$KITLOG"
  RUN_OUT="$(/bin/bash "$KITTMP/banhall-uploader.sh" "$1" </dev/null 2>&1)"
  RUN_RC=$?
}
case_exec_below_client_refused() {
  run_uploader "$SCANS"
  case "$RUN_OUT" in *"Scanning (read-only)"*) ;; *) echo "did not run: $RUN_OUT"; return 0 ;; esac
  (expect "exit" 1 "$RUN_RC"
   expect "REFUSED record" 1 "$(grep -c "^REFUSED	1 of 1 files under " "$KITLOG" | tr -d ' ')"
   expect "no document name in the log" 0 "$(grep -c 'secret-memo' "$KITLOG" | tr -d ' ')"
   expect "prompt never reached" 0 "$(printf '%s' "$RUN_OUT" | grep -c 'Cancelled\. Nothing was uploaded' | tr -d ' ')"
   expect "refused" 1 "$(printf '%s' "$RUN_OUT" | grep -c '^Nothing was uploaded\.' | tr -d ' ')") | head -1
}
check "executed a no-anchor folder below the client level exits 1 with a REFUSED record and never reaches the prompt" case_exec_below_client_refused

case_exec_corpus_folder_warns_and_prompts() {
  run_uploader "$SRED"
  (expect "exit" 0 "$RUN_RC"
   expect "LABELS payload" 1 "$(grep -c '^LABELS	Client / FY2025 (1 file)$' "$KITLOG" | tr -d ' ')"
   expect "WARN record" 1 "$(grep -c '^WARN	No "Applications" folder above ' "$KITLOG" | tr -d ' ')"
   expect "no REFUSED" 0 "$(grep -c '^REFUSED	' "$KITLOG" | tr -d ' ')"
   expect "prompt reached, cancelled on EOF" 1 "$(printf '%s' "$RUN_OUT" | grep -c 'Cancelled\. Nothing was uploaded' | tr -d ' ')") | head -1
}
check "executed a no-anchor corpus folder logs WARN, reaches the prompt and cancels on EOF" case_exec_corpus_folder_warns_and_prompts

case_exec_above_applications_refused() {
  run_uploader "$ABOVE"
  (expect "exit" 1 "$RUN_RC"
   expect "REFUSED record" 1 "$(grep -c '^REFUSED	root sits above an Applications folder: ' "$KITLOG" | tr -d ' ')"
   expect "child named on screen" 1 "$(printf '%s' "$RUN_OUT" | grep -c "Choose this folder instead: $APPS\$" | tr -d ' ')"
   expect "prompt never reached" 0 "$(printf '%s' "$RUN_OUT" | grep -c 'Cancelled\. Nothing was uploaded' | tr -d ' ')") | head -1
}
check "executed a root above the Applications folder exits 1 with REFUSED naming the child" case_exec_above_applications_refused

case_exec_anchored_stray_not_refused() {
  run_uploader "$APPS"
  (expect "exit" 0 "$RUN_RC"
   expect "no REFUSED" 0 "$(grep -c '^REFUSED	' "$KITLOG" | tr -d ' ')"
   expect "no WARN" 0 "$(grep -c '^WARN	' "$KITLOG" | tr -d ' ')"
   expect "stray counted without its name" 1 "$(grep -c '^LABELS	(missing Client/Fiscal year folders) (1 file)$' "$KITLOG" | tr -d ' ')"
   expect "no file name in the log" 0 "$(grep -c 'stray' "$KITLOG" | tr -d ' ')"
   expect "prompt reached, cancelled on EOF" 1 "$(printf '%s' "$RUN_OUT" | grep -c 'Cancelled\. Nothing was uploaded' | tr -d ' ')") | head -1
}
check "executed an anchored root with a stray file directly inside Applications is not refused and reaches the prompt" case_exec_anchored_stray_not_refused

# --- import at scale: file rules match the server ---------------------------
# The server's list is INGEST_EXTENSIONS in convex/lib/ingestionClassify.ts.
# These cases fail when the uploader and the server drift apart.
CLASSIFY="$REPO/convex/lib/ingestionClassify.ts"
# The ".ext" list of the Set constant $1 in the TypeScript file $2, sorted,
# with spreads of earlier sets ("...SPREADSHEET_EXTENSIONS") resolved.
server_set() {
  awk -v want="$1" '
    { buf = buf $0 "\n" }
    END {
      while (match(buf, /const [A-Z_]+[^=;]*= *new Set\(\[[^]]*\]/)) {
        chunk = substr(buf, RSTART, RLENGTH); buf = substr(buf, RSTART + RLENGTH)
        name = chunk; sub(/^const /, "", name); sub(/[^A-Z_].*$/, "", name)
        body = chunk; sub(/^[^[]*\[/, "", body); sub(/\]$/, "", body)
        out = ""; n = split(body, parts, ",")
        for (i = 1; i <= n; i++) {
          p = parts[i]; gsub(/[ \t\n"]/, "", p)
          if (p == "") continue
          if (substr(p, 1, 3) == "...") out = out sets[substr(p, 4)]; else out = out "." tolower(p) "\n"
        }
        sets[name] = out
      }
      printf "%s", sets[want]
    }' "$2" | LC_ALL=C sort | tr '\n' ' '
}
server_mb() {
  sed -nE "s/.*[^A-Z_]$1[[:space:]]*=[[:space:]]*([0-9]+)[[:space:]]*\*[[:space:]]*1024[[:space:]]*\*[[:space:]]*1024.*/\1/p" "$2" | head -1
}
case_scale_ext_drift() {
  expect "extensions" "$(server_set INGEST_EXTENSIONS "$CLASSIFY")" "$(printf '%s\n' $ALLOWED_EXT | LC_ALL=C sort | tr '\n' ' ')"
}
check "scale the uploader's file types match INGEST_EXTENSIONS in ingestionClassify.ts" case_scale_ext_drift

# Once the server takes spreadsheets it must also name the 50 MB limit and
# the types allowed it; both have to match the uploader.
case_scale_limit_drift() {
  local small large
  small="$(server_mb MAX_FILE_BYTES "$CLASSIFY")"
  [ -n "$small" ] || { echo "MAX_FILE_BYTES not found"; return 0; }
  [ "$((small * 1024 * 1024))" = "$MAX_BYTES" ] || { echo "MAX_FILE_BYTES is $small MB, the uploader has $MAX_BYTES bytes"; return 0; }
  case " $(server_set INGEST_EXTENSIONS "$CLASSIFY") " in *" .xlsx "*) ;; *) return 0 ;; esac
  large="$(server_mb MAX_LARGE_FILE_BYTES "$CLASSIFY")"
  (expect "MAX_LARGE_FILE_BYTES" "$LARGE_MAX_BYTES" "$((${large:-0} * 1024 * 1024))"
   expect "LARGE_FILE_EXTENSIONS" "$(server_set LARGE_FILE_EXTENSIONS "$CLASSIFY")" "$(printf '%s\n' $LARGE_EXT | LC_ALL=C sort | tr '\n' ' ')") | head -1
}
check "scale the size limits and the 50 MB types match ingestionClassify.ts" case_scale_limit_drift

case_scale_drift_reader() {
  printf '%s\n' 'export const SPREADSHEET_EXTENSIONS: ReadonlySet<string> = new Set(["xlsx", "xls", "csv"]);' \
    'export const INGEST_EXTENSIONS: ReadonlySet<string> = new Set([' '  "docx",' '  "pdf",' '  ...SPREADSHEET_EXTENSIONS,' ']);' \
    'export const MAX_LARGE_FILE_BYTES = 50 * 1024 * 1024;' > "$TMP/classify-sample.ts"
  (expect "ingest" ".csv .docx .pdf .xls .xlsx " "$(server_set INGEST_EXTENSIONS "$TMP/classify-sample.ts")"
   expect "large MB" 50 "$(server_mb MAX_LARGE_FILE_BYTES "$TMP/classify-sample.ts")") | head -1
}
check "scale the drift reader resolves spreads in a multi-line Set" case_scale_drift_reader

case_scale_limits() {
  (expect "pdf through upload URLs" 52428800 "$(max_bytes_for .pdf 1)"
   expect "csv through upload URLs" 15728640 "$(max_bytes_for .csv 1)"
   expect "xlsx through upload URLs" 15728640 "$(max_bytes_for .xlsx 1)"
   expect "xls through upload URLs" 15728640 "$(max_bytes_for .xls 1)"
   expect "words" "Too large (over 15 MB, or 50 MB for PDFs)" "$(skip_reason_text too_large)"
   expect "docx through upload URLs" 15728640 "$(max_bytes_for .docx 1)"
   expect "pdf on the old route" 15728640 "$(max_bytes_for .pdf 0)"
   expect "old route types" ".docx .doc .pdf .txt .vtt" "$OLD_ROUTE_EXT") | head -1
}
check "scale size limits: 50 MB for PDFs through upload URLs, 15 MB for spreadsheets and everything else" case_scale_limits

# --- import at scale: helpers -------------------------------------------------
case_scale_json_results() {
  printf '%s' '{"results":[{"path":"Société \"A\"/2026/x.pdf","state":"here"},{"state":"new","path":"B/1/y.pdf"},{"path":"C","outcome":"refused","reason":"Bad, very bad"}]}' > "$TMP/r.json"
  (expect "first" "$(printf 'Société "A"/2026/x.pdf\there')" "$(json_results state "$TMP/r.json" | sed -n 1p)"
   expect "key order" "$(printf 'B/1/y.pdf\tnew')" "$(json_results state "$TMP/r.json" | sed -n 2p)"
   expect "reason with a comma" "$(printf 'C\tBad, very bad')" "$(json_results reason "$TMP/r.json" | sed -n 3p)") | head -1
}
check "scale json_results reads path and one field from every answer" case_scale_json_results

case_scale_join_answers() {
  printf 'b\there\na\tnew\n' > "$TMP/ans.tsv"; printf 'a\tA\nb\tB\n' > "$TMP/sent.tsv"
  printf 'x\there\ny\tnew\n' > "$TMP/ans2.tsv"
  printf 'x\there\n' > "$TMP/ans3.tsv"
  (expect "by path" "$(printf 'a\tA\tnew\nb\tB\there')" "$(join_answers "$TMP/ans.tsv" "$TMP/sent.tsv")"
   expect "by position" "$(printf 'a\tA\there\nb\tB\tnew')" "$(join_answers "$TMP/ans2.tsv" "$TMP/sent.tsv")"
   expect "no guess" "$(printf 'a\tA\t\nb\tB\t')" "$(join_answers "$TMP/ans3.tsv" "$TMP/sent.tsv")") | head -1
}
check "scale answers are matched by path, then by position when the counts agree" case_scale_join_answers

case_scale_json_urls() {
  printf '%s' '{"urls":["https://a.convex.cloud/u/1","https://a.convex.cloud/u/2"]}' > "$TMP/u.json"
  expect "urls" "$(printf 'https://a.convex.cloud/u/1\nhttps://a.convex.cloud/u/2')" "$(json_urls "$TMP/u.json")"
}
check "scale json_urls reads the upload links" case_scale_json_urls

case_scale_excluded() {
  (expect "template" "Client Template" "$(excluded_folder_match "Client Template/2026/x.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "any case" "ARCHIVE 2019" "$(excluded_folder_match "Halden Foods/ARCHIVE 2019/x.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "file name only" "" "$(excluded_folder_match "Halden Foods/2026/archive notes.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "engagement letters kept" "" "$(excluded_folder_match "Halden Foods/Engagement letters/l.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "loose file" "" "$(excluded_folder_match "x.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "nocasematch restored" 1 "$(shopt -q nocasematch && echo 0 || echo 1)") | head -1
}
check "scale left-out folders match folder names below the chosen folder, any case" case_scale_excluded

case_scale_collect_lists_skips() {
  local dir="$TMP/skips tree"
  mkdir -p "$dir/Halden Foods/2026/Client Template" "$dir/Halden Foods/2026/Submitted"
  echo a > "$dir/Halden Foods/2026/Submitted/PD.pdf"
  echo b > "$dir/Halden Foods/2026/Submitted/photo.png"
  echo c > "$dir/Halden Foods/2026/Client Template/t.docx"
  : > "$FILELIST"; SKIPLIST="$TMP/skiplist.tsv"; : > "$SKIPLIST"; EXCLUDED_COUNT=0
  collect_candidates "$dir" ""
  local skips sizes
  skips="$(cut -f1,3 "$SKIPLIST" | LC_ALL=C sort | tr '\t\n' '=;')"
  sizes="$(cut -f2 "$SKIPLIST" | tr '\n' ';')"
  SKIPLIST=""
  (expect "candidate" "Halden Foods/2026/Submitted/PD.pdf" "$(cut -f1 "$FILELIST")"
   expect "skips" "Halden Foods/2026/Client Template/t.docx=excluded_folder;Halden Foods/2026/Submitted/photo.png=file_type;" "$skips"
   expect "unknown size is a placeholder, never an empty field" "-;-;" "$sizes"
   expect "excluded count" 1 "$EXCLUDED_COUNT") | head -1
}
check "scale the walk lists every file it leaves out, with the reason" case_scale_collect_lists_skips

case_scale_resume() {
  local f="$TMP/done.txt"
  { resume_line 'Société "A"/x.pdf' 10 20 added https://h
    resume_line "B/y.pdf" 1 2 upload_failed https://h
    resume_line "C/z.pdf" 3 4 here https://other
    printf '%s\n' '{"path":"torn'; } > "$f"
  (expect "keys" "$(printf 'Société \\"A\\"/x.pdf\t10\t20')" "$(resume_keys "$f" https://h)"
   expect "same name as Windows" "upload-done-c2db70767e.txt" "$(resume_log_name "https://halden.convex.site/")") | head -1
}
check "scale the resume log keeps finished files for one server, named like the Windows one" case_scale_resume

# An empty size must not shift the reason into the size column: IFS=$'\t'
# read treats a run of tabs as one.
case_scale_skip_list_columns() {
  local saved_dir="$SCRIPT_DIR" csv
  SCRIPT_DIR="$TMP/skip columns"; mkdir -p "$SCRIPT_DIR"
  SKIPLIST="$TMP/skip-columns.tsv"
  printf 'Halden Foods/2026/scan.png\t-\tfile_type\textension\nHalden Foods/2026/~$x.docx\t\tjunk\ttemp\nCedarline Systems/2025/PD.pdf\t12\tupload_failed\t\n' > "$SKIPLIST"
  write_skip_list
  csv="$(cat "$SCRIPT_DIR/skipped-files.csv")"
  SKIPLIST=""; SCRIPT_DIR="$saved_dir"
  (expect "placeholder" '"Halden Foods/2026/scan.png",,"This type of file is not taken in",file_type,"extension"' "$(echo "$csv" | sed -n 2p)"
   expect "empty field" '"Halden Foods/2026/~$x.docx",,"A system, temporary or link file",junk,"temp"' "$(echo "$csv" | sed -n 3p)"
   expect "size kept" '"Cedarline Systems/2025/PD.pdf",12,"Could not be sent after 4 tries",upload_failed,""' "$(echo "$csv" | sed -n 4p)") | head -1
}
check "scale skipped-files.csv keeps every column when the size is unknown" case_scale_skip_list_columns

case_scale_lasting_refusal() {
  local r bad=""
  for r in type size junk empty path path_taken; do is_lasting_refusal "$r" || bad="$bad $r"; done
  for r in missing not_this_batch in_use bytes_missing hash "" Type other; do ! is_lasting_refusal "$r" || bad="$bad '$r'"; done
  expect "misclassified" "" "$bad"
}
check "scale only a lasting refusal counts as finished; a passing one is tried again" case_scale_lasting_refusal

case_scale_sent_skip_keys() {
  local f="$TMP/sent.txt"
  { printf '%s\n' '{"path":"Société \"A\"/2026/x.png","reason":"file_type","server":"https://h"}'
    printf '%s\n' '{"path":"B/2026/y.pdf","reason":"empty","server":"https://other"}'
    printf '%s\n' '{"path":"C/2026/z.png","reas'; } > "$f"
  (expect "keys" "$(printf 'Société \\"A\\"/2026/x.png\tfile_type')" "$(sent_skip_keys "$f" https://h)"
   expect "same name as Windows" "skips-sent-c2db70767e.txt" "$(skips_sent_name "https://halden.convex.site/")"
   expect "resume log unchanged" "upload-done-c2db70767e.txt" "$(resume_log_name "https://halden.convex.site/")") | head -1
}
check "scale remembered skips are read for one server, named like the Windows file" case_scale_sent_skip_keys

# send_skips against a stand-in api_post: walk skips go once, are remembered,
# and are not sent again unless the reason changes; outcomes always go.
case_scale_send_skips_once() {
  local posts="$TMP/posts.log" i
  WORK="$TMP/work skips"; mkdir -p "$WORK"; : > "$posts"
  APP_URL="https://halden.convex.site"; BATCH_KEY="uploader-test"
  SKIPS_DONE="$TMP/skips-sent.txt"; rm -f "$SKIPS_DONE"
  SKIPLIST="$TMP/send-skips.tsv"; : > "$SKIPLIST"
  STUB_STATUS=200
  # Banhall answers {"recorded":N}; only that answer marks skips as sent.
  api_post() { cat "$2" >> "$TMP/posts.log"; printf '{"recorded":1}' > "$3"; printf '%s' "$STUB_STATUS"; }
  i=0; while [ "$i" -lt 400 ]; do printf 'Halden Foods/2026/scan %s.png\t-\tfile_type\textension\n' "$i" >> "$SKIPLIST"; i=$((i + 1)); done
  printf 'Société "A"/2026/x.png\t-\tjunk\ttemp\n' >> "$SKIPLIST"
  printf 'Halden Foods/2026/PD.pdf\t9\trefused\tin_use\n' >> "$SKIPLIST"
  SKIPS_SENT=0; send_skips
  local first_posts first_rows first_done
  first_posts="$(wc -l < "$posts" | tr -d ' ')"
  first_rows="$(grep -o '"reason":' "$posts" | wc -l | tr -d ' ')"
  first_done="$(wc -l < "$SKIPS_DONE" | tr -d ' ')"
  : > "$posts"; SKIPS_SENT=0; send_skips
  local second
  second="$(grep -o '"path":"[^"]*\(\\"[^"]*\)*","reason":"[a-z_]*"' "$posts" | tr '\n' ';')"
  sed -i.bak 's/^\(Halden Foods\/2026\/scan 7.png.\)-.file_type/\116777216\ttoo_large/' "$SKIPLIST"
  : > "$posts"; SKIPS_SENT=0; send_skips
  local third
  third="$(grep -o '"reason":"[a-z_]*"' "$posts" | tr '\n' ';')"
  : > "$posts"; STUB_STATUS=500; rm -f "$SKIPS_DONE"; SKIPS_SENT=0; send_skips
  local failed_done=0
  [ ! -f "$SKIPS_DONE" ] || failed_done="$(wc -l < "$SKIPS_DONE" | tr -d ' ')"
  SKIPLIST=""
  (expect "groups of 200" 3 "$first_posts"
   expect "every row sent" 402 "$first_rows"
   expect "walk skips remembered, outcomes not" 401 "$first_done"
   expect "second run" '"path":"Halden Foods/2026/PD.pdf","reason":"refused";' "$second"
   expect "changed reason sent again" '"reason":"too_large";"reason":"refused";' "$third"
   expect "a failed send is not remembered" 0 "$failed_done"
   expect "sent pointer moved" 402 "$SKIPS_SENT") | head -1
}
check "scale walk skips are sent once and remembered, outcomes every time, a changed reason again" case_scale_send_skips_once

case_scale_progress() {
  (expect "running" "Sent 5 of 10 files   1.00 GB of 2.00 GB   about 2 min left" "$(progress_line 5 10 1073741824 2147483648 100)"
   expect "early" "Sent 0 of 10 files   0.0 MB of 2.00 GB" "$(progress_line 0 10 0 2147483648 1)") | head -1
}
check "scale the progress line shows files, data and time left" case_scale_progress

case_scale_save_root_keeps_settings() {
  local saved_config="$CONFIG"
  CONFIG="$TMP/config.json"
  APP_URL="https://example.invalid"; KEY="harness"
  EXCLUDE_FOLDERS_RAW="template, old"; PARALLEL_RAW=3; FREE_UP_SPACE_RAW=false
  save_root "/Users/dana/OneDrive/Applications"
  local got
  got="$(json_get excludeFolders)|$(json_get root)|$(grep -c '"parallel": 3' "$CONFIG")|$(grep -c '"freeUpSpace": false' "$CONFIG")"
  EXCLUDE_FOLDERS_RAW=""; PARALLEL_RAW=""; FREE_UP_SPACE_RAW=""
  CONFIG="$saved_config"
  expect "settings kept" "template, old|/Users/dana/OneDrive/Applications|1|1" "$got"
}
check "scale remembering a folder keeps the optional settings in the config" case_scale_save_root_keeps_settings

# --- AC5: the gate runs this file, and a failing case fails the gate ---------
case_gate_runs_harness() {
  local hits
  hits="$(grep -c 'run-tests\.sh' "$REPO/scripts/loop-verify.sh" | tr -d ' ')"
  expect "invocations in loop-verify.sh" 1 "$hits"
}
check "AC5 scripts/loop-verify.sh runs this harness exactly once" case_gate_runs_harness

case_failing_case_fails_the_gate() {
  if "$0" --inject-failure >/dev/null 2>&1; then
    echo "the --inject-failure run exited 0; a failing case would not stop the gate"
  fi
}
[ "$INJECT" -eq 1 ] || check "AC5 an injected failing case exits non-zero" case_failing_case_fails_the_gate

# --- shape of the shipped script --------------------------------------------
# bash 4 constructs work on the machine that wrote them and die on the client's
# stock macOS bash 3.2. The gate is the only place that can catch them.
case_bash32_only() {
  local hits
  hits="$(grep -n -E 'declare -A|local -A|mapfile|readarray|\$\{[A-Za-z_][A-Za-z0-9_]*(\^\^|,,)|&>>' "$UPLOADER" || true)"
  expect "bash 4 constructs" "" "$hits"
}
check "shape banhall-uploader.sh uses no bash 4 constructs" case_bash32_only

case_lib_guard() {
  local guard defs_after
  guard="$(grep -n '^if \[ "\${BANHALL_UPLOADER_LIB_ONLY' "$UPLOADER" | head -1 | cut -d: -f1)"
  if [ -z "$guard" ]; then echo "no BANHALL_UPLOADER_LIB_ONLY guard"; return 0; fi
  defs_after="$(sed -n "$((guard + 1)),\$p" "$UPLOADER" | grep -c -E '^[a-z_][a-z0-9_]*\(\) \{' | tr -d ' ')"
  (expect "functions defined below the guard" 0 "$defs_after"
   expect "shebang" "#!/bin/bash" "$(sed -n 1p "$UPLOADER")") | head -1
}
check "shape every function is defined above the lib-only guard" case_lib_guard

# The prefix is derived from the root in every mode: the one collect_candidates
# call site is fed root_prefix with no mode switch in the way, the old
# drop-only helper is gone, the no-anchor check runs per root inside the loop
# only for roots with no anchor, and the labels, WARN note and refusal sit
# between the found count and the upload question.
case_root_prefix_wiring() {
  local guard below calls found summary warn refuse ask check_line
  guard="$(grep -n '^if \[ "\${BANHALL_UPLOADER_LIB_ONLY' "$UPLOADER" | head -1 | cut -d: -f1)"
  below="$(sed -n "$((guard + 1)),\$p" "$UPLOADER")"
  calls="$(echo "$below" | grep -c 'collect_candidates ' | tr -d ' ')"
  found="$(grep -n 'echo "Found \$COUNT document' "$UPLOADER" | head -1 | cut -d: -f1)"
  summary="$(grep -n '^announce_labels < <(cut -f1 "\$FILELIST")' "$UPLOADER" | head -1 | cut -d: -f1)"
  warn="$(grep -n '^  warn_line ' "$UPLOADER" | head -1 | cut -d: -f1)"
  refuse="$(grep -n '^  refuse_upload "\$REFUSAL_REASONS" "\$REFUSAL_GUIDANCE"' "$UPLOADER" | head -1 | cut -d: -f1)"
  ask="$(grep -n 'Upload them to the Banhall review queue now?' "$UPLOADER" | head -1 | cut -d: -f1)"
  check_line="$(grep -n 'upload_refusal "\$r")"' "$UPLOADER" | head -1 | cut -d: -f1)"
  (expect "drop_prefix is gone" 0 "$(grep -c 'drop_prefix' "$UPLOADER" | tr -d ' ')"
   expect "DROPPED_MODE switch is gone" 0 "$(grep -c 'DROPPED_MODE' "$UPLOADER" | tr -d ' ')"
   expect "one collect_candidates call site" 1 "$calls"
   expect "call site is fed root_prefix on the loop variable" 'collect_candidates "$r" "$(root_prefix "$r")"' "$(echo "$below" | grep 'collect_candidates ' | sed 's/^ *//')"
   expect "per-root check is guarded by a missing anchor" 1 "$(sed -n "$((check_line - 1))p" "$UPLOADER" | grep -c 'root_anchor_index "$r")" -lt 0' | tr -d ' ')"
   expect "labels printed and logged after the found count, not from a pipeline subshell" "yes" "$([ -n "$summary" ] && [ "$found" -lt "$summary" ] && echo yes || echo no)"
   expect "no pipe into announce_labels anywhere" 0 "$(grep -c '| announce_labels' "$UPLOADER" | tr -d ' ')"
   expect "WARN note between the count and the question" "yes" "$([ -n "$warn" ] && [ "$found" -lt "$warn" ] && [ "$warn" -lt "$ask" ] && echo yes || echo no)"
   expect "refusal between the count and the question" "yes" "$([ -n "$refuse" ] && [ "$found" -lt "$refuse" ] && [ "$refuse" -lt "$ask" ] && echo yes || echo no)"
   expect "refusal guarded by the reasons list" 1 "$(sed -n "$((refuse - 1))p" "$UPLOADER" | grep -c 'if \[ -n "\$REFUSAL_REASONS" \]' | tr -d ' ')"
   expect "probe goes through guess_applications_root" 1 "$(echo "$below" | grep -c 'guess_applications_root "$od"' | tr -d ' ')") | head -1
}
check "root-prefix every root gets root_prefix, the no-anchor check, and labels/WARN/refusal print before the question" case_root_prefix_wiring

# ============================================================================
# Adversarial edge-case suite (import-scale test swarm)
# ============================================================================
# Everything below tests edge cases for banhall-uploader.sh under stock bash 3.2.
if [ "$INJECT" -ne 1 ]; then

# --- edge-names: special characters in file and folder names -----------------
case_edge_special_names() {
  local dir="$TMP/edge-names/Applications" sub="$TMP/edge-names/Applications/Halden Foods/2026 - Jul 31/Submitted"
  local subB="$TMP/edge-names/Applications/Client [2026]/2026 - Jul 31/Submitted"
  local subU="$TMP/edge-names/Applications/Société Éclair/2026 - Jul 31/Submitted"
  mkdir -p "$sub" "$subB" "$subU"
  printf 'a' > "$sub/PD final v2.pdf"
  printf 'b' > "$sub/PD \"final\".docx"
  printf 'c' > "$sub/O'Brien's notes.txt"
  printf 'd' > "$sub/R&D & Tax.pdf"
  printf 'e' > "$subB/PD [1].docx"
  printf 'f' > "$sub/100% claim %20.pdf"
  printf 'g' > "$subU/résumé naïve.docx"
  printf 'h' > "$sub/launch 🚀 notes.pdf"
  printf 'i' > "$sub/-summary.pdf"
  printf 'j' > "$sub/--draft.docx"

  : > "$FILELIST"; SKIPLIST="$TMP/edge-names-skips.tsv"; : > "$SKIPLIST"
  collect_candidates "$dir" ""
  local count donef keys enc_amp enc_pct enc_uni enc_emo
  count="$(wc -l < "$FILELIST" | tr -d ' ')"
  donef="$TMP/edge-names-done.txt"; : > "$donef"
  while IFS=$'\t' read -r rel _full; do
    resume_line "$rel" 1 1767225600000 added "https://halden.convex.site" >> "$donef"
  done < "$FILELIST"
  keys="$(resume_keys "$donef" "https://halden.convex.site" | wc -l | tr -d ' ')"
  enc_amp="$(urlencode "R&D & Tax.pdf")"
  enc_pct="$(urlencode "100% claim %20.pdf")"
  enc_uni="$(urlencode "café")"
  enc_emo="$(urlencode "🚀")"
  SKIPLIST=""
  (expect "walked all 10" 10 "$SCAN_WALKED"
   expect "all 10 candidates" 10 "$count"
   expect "all 10 resume keys round-trip" 10 "$keys"
   expect "urlencode ampersand" "R%26D%20%26%20Tax.pdf" "$enc_amp"
   expect "urlencode percent" "100%25%20claim%20%2520.pdf" "$enc_pct"
   expect "urlencode unicode" "caf%C3%A9" "$enc_uni"
   expect "urlencode emoji" "%F0%9F%9A%80" "$enc_emo") | head -1
}
check "edge-names: collect_candidates, urlencode and resume_line handle spaces, quotes, apostrophes, ampersands, brackets, percent, unicode, emoji and leading dashes" case_edge_special_names

# A tab or line break in a name cannot ride in the tab-separated lists, so the
# fix lists such a file as a skip with a plain detail instead of dropping it.
case_tab_in_filename_listed() {
  local dir="$TMP/edge-tab/Applications" sub="$TMP/edge-tab/Applications/Halden Foods/2026 - Jul 31/Submitted"
  local tab=$'\t' nl=$'\n'
  mkdir -p "$sub"
  printf 'tab bytes' > "$sub/report${tab}v1.pdf"
  printf 'nl bytes' > "$sub/memo${nl}v2.pdf"
  printf 'ok bytes' > "$sub/plain.pdf"
  : > "$FILELIST"; SKIPLIST="$TMP/edge-tab-skips.tsv"; : > "$SKIPLIST"
  collect_candidates "$dir" ""
  local skips
  skips="$(cat "$SKIPLIST")"; SKIPLIST=""
  (expect "only the plain file is a candidate" "Halden Foods/2026 - Jul 31/Submitted/plain.pdf" "$(cut -f1 "$FILELIST")"
   expect "walked all three" 3 "$SCAN_WALKED"
   expect "two skips, one line each" 2 "$(printf '%s\n' "$skips" | wc -l | tr -d ' ')"
   expect "tab name listed with a space" 1 "$(printf '%s\n' "$skips" | grep -c '^Halden Foods/2026 - Jul 31/Submitted/report v1\.pdf	-	unreadable	the name has a tab or a line break in it; rename it to send it$' | tr -d ' ')"
   expect "line-break name listed with a space" 1 "$(printf '%s\n' "$skips" | grep -c '^Halden Foods/2026 - Jul 31/Submitted/memo v2\.pdf	-	unreadable	' | tr -d ' ')") | head -1
}
check "edge-names: a file name with a tab or a line break is listed as an unreadable skip, never silently dropped" case_tab_in_filename_listed

case_bug_backslash_sha256() {
  local dir="$TMP/edge-bs" f h
  mkdir -p "$dir"
  f="$dir/a\\b.pdf"
  printf 'backslash bytes' > "$f"
  h="$(sha256_of "$f")"
  expect "64-hex sha256 for backslash filename" 64 "${#h}"
}
check "edge-names: sha256_of hashes a file whose name contains a backslash" case_bug_backslash_sha256

case_bug_leading_dash_helpers() {
  local dir="$TMP/edge-dash" h sz
  mkdir -p "$dir"
  printf 'dash bytes' > "$dir/-report.pdf"
  h="$(cd "$dir" && sha256_of "-report.pdf")"
  sz="$(cd "$dir" && file_size "-report.pdf" 2>/dev/null || true)"
  (expect "sha256_of relative leading-dash path" 64 "${#h}"
   expect "file_size relative leading-dash path" 10 "$sz") | head -1
}
check "edge-names: sha256_of and file_size handle relative paths starting with a leading dash" case_bug_leading_dash_helpers

case_bug_excluded_folder_glob() {
  local cwd="$TMP/edge-glob-cwd" hit
  mkdir -p "$cwd"
  : > "$cwd/archive"
  hit="$(cd "$cwd" && excluded_folder_match "[a]rchive/2026 - Jul 31/PD.pdf" "archive")"
  expect "bracketed folder not glob-expanded to archive" "" "$hit"
}
check "edge-names: find_excluded_folder does not glob-expand bracketed folder names against cwd" case_bug_excluded_folder_glob

# --- edge-longpath: paths over 260 characters --------------------------------
case_edge_long_path() {
  local base="$TMP/edge-long/Applications"
  local segA="Halden Foods Manufacturing International Group Corporation"
  local segB="2026 - Jul 31 Fiscal Year Submission Package"
  local segC="Submitted Technical Documentation And Supporting Workpapers"
  local segD="Project 01 Automated Fermentation Control Subsystem Revisions"
  local segE="Final Reviewed Deliverables Approved By Dana Whitlock"
  local rel="$segA/$segB/$segC/$segD/$segE/01 HaldenFoods 2026-07-31 T0.DW.SO FermentationControl.pdf"
  local full="$base/$rel"
  mkdir -p "$(dirname "$full")"
  printf 'long path bytes' > "$full"
  : > "$FILELIST"
  collect_candidates "$base" ""
  local got_rel pref donef keys
  got_rel="$(cut -f1 "$FILELIST")"
  pref="$(root_prefix "$(dirname "$full")")"
  donef="$TMP/edge-long-done.txt"
  resume_line "$rel" 15 1767225600000 added "https://halden.convex.site" > "$donef"
  keys="$(resume_keys "$donef" "https://halden.convex.site" | cut -f1)"
  (expect "rel length > 260" 1 "$([ "${#rel}" -gt 260 ] && echo 1 || echo 0)"
   expect "walked exact rel" "$rel" "$got_rel"
   expect "root_prefix exact" "$segA/$segB/$segC/$segD/$segE/" "$pref"
   expect "resume_keys exact" "$rel" "$keys") | head -1
}
check "edge-longpath: collect_candidates, root_prefix and resume_keys handle paths over 260 chars" case_edge_long_path

# --- edge-midrun: 0-byte files and files disappearing or changing size mid-run
case_edge_midrun_disappear_and_resize() {
  local dir="$TMP/edge-midrun" out1="$TMP/edge-midrun-1.out" out2="$TMP/edge-midrun-2.out"
  mkdir -p "$dir"
  local f2="$dir/grow.txt"
  printf 'short' > "$f2"
  # Grow file before upload_bytes reads it
  printf 'grown content after walk time' > "$f2"
  local expected_hash expected_size
  expected_hash="$(sha256_of "$f2")"
  expected_size="$(file_size "$f2")"

  # Custom stub curl returning a storageId
  local tbin="$TMP/edge-midrun-bin" clog="$TMP/edge-midrun-curl.log"
  mkdir -p "$tbin"; : > "$clog"
  cat > "$tbin/curl" <<'STUB'
#!/bin/bash
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf 'hit\n' >> "$EDGE_MIDRUN_CLOG"
[ -n "$out" ] && printf '{"storageId":"sid-mid-1"}' > "$out"
echo 200
STUB
  chmod +x "$tbin/curl"

  # Disappeared file -> unreadable, never calls curl
  EDGE_MIDRUN_CLOG="$clog" PATH="$tbin:$PATH" upload_bytes "$dir/missing.pdf" "https://example.invalid/u/1" "application/pdf" "$out1"
  local calls_missing
  calls_missing="$(wc -l < "$clog" | tr -d ' ')"
  # Resized file -> uploads and reports new size and matching hash
  EDGE_MIDRUN_CLOG="$clog" PATH="$tbin:$PATH" upload_bytes "$f2" "https://example.invalid/u/2" "text/plain" "$out2"
  local k1 k2 h2 s2 sid2
  IFS=$'\t' read -r k1 _ _ _ < "$out1"
  IFS=$'\t' read -r k2 h2 s2 sid2 < "$out2"
  (expect "missing is unreadable" "unreadable" "$k1"
   expect "missing never called curl" 0 "$calls_missing"
   expect "resized ok" "ok" "$k2"
   expect "resized hash matches new bytes" "$expected_hash" "$h2"
   expect "resized size matches new bytes" "$expected_size" "$s2"
   expect "storageId captured" "sid-mid-1" "$sid2") | head -1
}
check "edge-midrun: disappearing file reports unreadable without curl; resized file uploads new size and matching hash" case_edge_midrun_disappear_and_resize

case_bug_midrun_truncated_to_zero() {
  local dir="$TMP/edge-midzero" f="$TMP/edge-midzero/trunc.pdf" out="$TMP/edge-midzero/out.tsv"
  local tbin="$TMP/edge-midzero/bin" clog="$TMP/edge-midzero/curl.log"
  mkdir -p "$dir" "$tbin"; : > "$clog"
  : > "$f"
  cat > "$tbin/curl" <<'STUB'
#!/bin/bash
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf 'posted\n' >> "$EDGE_ZERO_CLOG"
[ -n "$out" ] && printf '{"storageId":"sid-empty"}' > "$out"
echo 200
STUB
  chmod +x "$tbin/curl"
  EDGE_ZERO_CLOG="$clog" PATH="$tbin:$PATH" upload_bytes "$f" "https://example.invalid/u/z" "application/pdf" "$out"
  local kind calls
  IFS=$'\t' read -r kind _ _ _ < "$out"
  calls="$(wc -l < "$clog" | tr -d ' ')"
  (expect "0-byte file never posted to curl" 0 "$calls"
   expect "kind is not ok" "empty" "$kind") | head -1
}
check "edge-midrun: upload_bytes skips a file truncated to 0 bytes mid-run instead of uploading 0 bytes" case_bug_midrun_truncated_to_zero

case_bug_midrun_grew_past_limit() {
  local dir="$TMP/edge-midbig" f="$TMP/edge-midbig/big.txt" out="$TMP/edge-midbig/out.tsv"
  local tbin="$TMP/edge-midbig/bin" clog="$TMP/edge-midbig/curl.log"
  mkdir -p "$dir" "$tbin"; : > "$clog"
  # Create a sparse file larger than 15 MB (16 MB) quickly with dd
  dd if=/dev/zero of="$f" bs=1048576 count=16 2>/dev/null
  cat > "$tbin/curl" <<'STUB'
#!/bin/bash
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf 'posted\n' >> "$EDGE_BIG_CLOG"
[ -n "$out" ] && printf '{"storageId":"sid-big"}' > "$out"
echo 200
STUB
  chmod +x "$tbin/curl"
  EDGE_BIG_CLOG="$clog" PATH="$tbin:$PATH" upload_bytes "$f" "https://example.invalid/u/b" "text/plain" "$out"
  local kind calls
  IFS=$'\t' read -r kind _ _ _ < "$out"
  calls="$(wc -l < "$clog" | tr -d ' ')"
  rm -f "$f"
  (expect "oversized file never posted to curl" 0 "$calls"
   expect "kind is too_large" "too_large" "$kind") | head -1
}
check "edge-midrun: upload_bytes skips a file that grew past the size cap mid-run instead of uploading it" case_bug_midrun_grew_past_limit

# --- edge-resume: corruption, different folder, CRLF, merged lines -----------
case_edge_resume_corrupted_and_different_folder() {
  local rf="$TMP/edge-res-done.txt" sf="$TMP/edge-res-skips.txt" srv="https://halden.convex.site"
  {
    resume_line "Halden Foods/2026/before.pdf" 10 100 added "$srv"
    echo ""
    echo "not json at all"
    printf '%s\n' '{"path":"Halden Foods/2026/half.pdf","size":10'
    printf '%s\n' '{"path":"Halden Foods/2026/badsize.pdf","size":"ten","mtime":100,"outcome":"added","server":"https://halden.convex.site"}'
    printf '%s\n' '{"path":"Halden Foods/2026/pending.pdf","size":10,"mtime":100,"outcome":"pending","server":"https://halden.convex.site"}'
    resume_line "Cedarline Systems/2025/other-folder.pdf" 55 550 here "$srv"
    printf '%s' '{"path":"Halden Foods/2026/torn-eof.pdf","size":9'
  } > "$rf"
  {
    printf '%s\n' '{"path":"Halden Foods/2026/a.png","reason":"file_type","server":"https://halden.convex.site"}'
    echo ""
    echo "corrupted line"
    printf '%s\n' '{"path":"Halden Foods/2026/half.png","reason":"fi'
    printf '%s\n' '{"path":"Cedarline Systems/2025/b.png","reason":"empty","server":"https://halden.convex.site"}'
  } > "$sf"
  local rkeys skeys
  rkeys="$(resume_keys "$rf" "$srv")"
  skeys="$(sent_skip_keys "$sf" "$srv")"
  (expect "2 valid resume keys" 2 "$(printf '%s\n' "$rkeys" | wc -l | tr -d ' ')"
   expect "before kept" 1 "$(printf '%s\n' "$rkeys" | grep -c '^Halden Foods/2026/before\.pdf	10	100$' | tr -d ' ')"
   expect "other folder kept" 1 "$(printf '%s\n' "$rkeys" | grep -c '^Cedarline Systems/2025/other-folder\.pdf	55	550$' | tr -d ' ')"
   expect "2 valid skip keys" 2 "$(printf '%s\n' "$skeys" | wc -l | tr -d ' ')"
   expect "skip a kept" 1 "$(printf '%s\n' "$skeys" | grep -c '^Halden Foods/2026/a\.png	file_type$' | tr -d ' ')"
   expect "skip b kept" 1 "$(printf '%s\n' "$skeys" | grep -c '^Cedarline Systems/2025/b\.png	empty$' | tr -d ' ')") | head -1
}
check "edge-resume: corrupted, truncated, empty and wrong-outcome lines in upload-done and skips-sent are ignored while keeping valid neighbors" case_edge_resume_corrupted_and_different_folder

case_edge_resume_different_folder_skips() {
  local work="$TMP/edge-diff-work" posts="$TMP/edge-diff-posts.log"
  mkdir -p "$work"; : > "$posts"
  WORK="$work"; APP_URL="https://halden.convex.site"; BATCH_KEY="uploader-diff"
  SKIPS_DONE="$work/skips-sent.txt"; : > "$SKIPS_DONE"
  # Banhall answers {"recorded":N}; only that answer marks skips as sent.
  api_post() { cat "$2" >> "$EDGE_DIFF_POSTS"; printf '{"recorded":1}' > "$3"; printf '200'; }
  # Folder A skip
  SKIPLIST="$work/skipsA.tsv"
  printf 'Halden Foods/2026/a.png\t-\tfile_type\textension\n' > "$SKIPLIST"
  SKIPS_SENT=0; EDGE_DIFF_POSTS="$posts" send_skips
  # Folder B skip using same SKIPS_DONE
  : > "$posts"
  SKIPLIST="$work/skipsB.tsv"
  printf 'Cedarline Systems/2025/b.png\t-\tfile_type\textension\n' > "$SKIPLIST"
  SKIPS_SENT=0; EDGE_DIFF_POSTS="$posts" send_skips
  local sentB
  sentB="$(grep -c 'Cedarline Systems/2025/b.png' "$posts" | tr -d ' ')"
  # Re-run Folder A: still remembered!
  : > "$posts"
  SKIPLIST="$work/skipsA.tsv"
  SKIPS_SENT=0; EDGE_DIFF_POSTS="$posts" send_skips
  local resentA
  resentA="$(wc -l < "$posts" | tr -d ' ')"
  SKIPLIST=""
  (expect "Folder B skip sent" 1 "$sentB"
   expect "Folder A skip still remembered (0 resent)" 0 "$resentA"
   expect "both folders preserved in skips-sent" 2 "$(wc -l < "$SKIPS_DONE" | tr -d ' ')") | head -1
}
check "edge-resume: skips-sent from Folder A does not skip Folder B and preserves Folder A entries" case_edge_resume_different_folder_skips

case_bug_resume_crlf() {
  local rf="$TMP/edge-crlf-done.txt" sf="$TMP/edge-crlf-skips.txt" srv="https://halden.convex.site"
  printf '{"path":"Halden Foods/2026/win.pdf","size":42,"mtime":1000,"outcome":"added","server":"%s"}\r\n' "$srv" > "$rf"
  printf '{"path":"Halden Foods/2026/win.png","reason":"file_type","server":"%s"}\r\n' "$srv" > "$sf"
  (expect "resume_keys reads CRLF" "Halden Foods/2026/win.pdf	42	1000" "$(resume_keys "$rf" "$srv")"
   expect "sent_skip_keys reads CRLF" "Halden Foods/2026/win.png	file_type" "$(sent_skip_keys "$sf" "$srv")") | head -1
}
check "edge-resume: resume_keys and sent_skip_keys read CRLF lines written on Windows in a shared kit" case_bug_resume_crlf

case_bug_resume_merged_line() {
  local rf="$TMP/edge-merged-done.txt" sf="$TMP/edge-merged-skips.txt" srv="https://halden.convex.site"
  printf '{"path":"Halden Foods/2026/unfinished.pdf","size":10,"mtime":20,"outcome":"added"{"path":"Halden Foods/2026/next.pdf","size":30,"mtime":40,"outcome":"added","server":"%s"}\n' "$srv" > "$rf"
  printf '{"path":"Halden Foods/2026/unfinished.png","reason":"file_type"{"path":"Halden Foods/2026/next.png","reason":"empty","server":"%s"}\n' "$srv" > "$sf"
  (expect "merged resume line rejected" "" "$(resume_keys "$rf" "$srv")"
   expect "merged skips-sent line rejected" "" "$(sent_skip_keys "$sf" "$srv")") | head -1
}
check "edge-resume: resume_keys and sent_skip_keys reject a corrupted merged line where a crash omitted the newline" case_bug_resume_merged_line

# --- edge-checkfirst: skipping files that are here without reading them ------
case_edge_checkfirst_no_read() {
  if [ "$(id -u)" = "0" ]; then
    return 0
  fi
  local dir="$TMP/edge-cf" kit="$TMP/edge-cf/kit" apps="$TMP/edge-cf/Applications"
  local sub="$TMP/edge-cf/Applications/Halden Foods/2026 - Jul 31/Submitted"
  local cbin="$TMP/edge-cf/bin" clog="$TMP/edge-cf/curl.log"
  mkdir -p "$kit" "$sub" "$cbin"; : > "$clog"
  printf 'here bytes' > "$sub/already.pdf"
  printf 'del bytes' > "$sub/deleted.pdf"
  printf 'new bytes' > "$sub/brandnew.pdf"
  chmod 000 "$sub/already.pdf" "$sub/deleted.pdf" "$sub/brandnew.pdf"
  if [ -r "$sub/already.pdf" ]; then
    chmod 644 "$sub/already.pdf" "$sub/deleted.pdf" "$sub/brandnew.pdf"
    return 0
  fi

  cp "$UPLOADER" "$kit/banhall-uploader.sh"
  printf '{\n  "url": "https://example.invalid",\n  "key": "%s",\n  "root": ""\n}\n' \
    "$(printf 'k%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40)" > "$kit/uploader-config.json"

  cat > "$cbin/curl" <<'STUB'
#!/bin/bash
out=""; url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
printf '%s\n' "$url" >> "$EDGE_CF_LOG"
case "$url" in
  */ingestion/check)
    printf '{"results":[{"path":"Halden Foods/2026 - Jul 31/Submitted/already.pdf","state":"here"},{"path":"Halden Foods/2026 - Jul 31/Submitted/deleted.pdf","state":"in_deleted"},{"path":"Halden Foods/2026 - Jul 31/Submitted/brandnew.pdf","state":"new"}]}' > "$out"
    echo 200 ;;
  */ingestion/upload-url)
    printf '{"urls":["https://example.invalid/upload/1"]}' > "$out"
    echo 200 ;;
  */ingestion/skips)
    printf '{"recorded":2}' > "$out"
    echo 200 ;;
  *)
    printf '{}' > "$out"
    echo 200 ;;
esac
STUB
  chmod +x "$cbin/curl"

  local run_out run_rc
  run_out="$(printf 'y\n\n' | EDGE_CF_LOG="$clog" RETRY_UNIT=0 PATH="$cbin:$PATH" /bin/bash "$kit/banhall-uploader.sh" "$apps" 2>&1)"
  run_rc=$?
  chmod 644 "$sub/already.pdf" "$sub/deleted.pdf" "$sub/brandnew.pdf"
  (expect "exit 0" 0 "$run_rc"
   expect "already there 1" 1 "$(printf '%s' "$run_out" | grep -c 'Already there: 1' | tr -d ' ')"
   expect "upload never called" 0 "$(grep -c '/upload/' "$clog" | tr -d ' ')"
   expect "brandnew logged unreadable" 1 "$(grep -c 'brandnew\.pdf	unreadable' "$kit/upload-log.txt" | tr -d ' ')"
   expect "already.pdf never logged unreadable" 0 "$(grep -c 'already\.pdf	unreadable' "$kit/upload-log.txt" | tr -d ' ')") | head -1
}
check "edge-checkfirst: chmod 000 files marked here or in_deleted are skipped without reading in full banhall-uploader.sh, while new reports unreadable" case_edge_checkfirst_no_read

# --- edge-refusals: all 11 server refusal codes ------------------------------
case_edge_all_11_refusals() {
  local r bad=""
  for r in type size junk empty path path_taken; do
    is_lasting_refusal "$r" || bad="$bad +$r"
  done
  for r in missing not_this_batch in_use bytes_missing hash "" unknown_code; do
    if is_lasting_refusal "$r"; then bad="$bad -$r"; fi
  done
  expect "all 11 codes classified" "" "$bad"
}
check "edge-refusals: all 6 lasting refusal codes pass is_lasting_refusal and all 5 transient codes plus unknown fail it" case_edge_all_11_refusals

# --- edge-http: 401, 413, 429, 500, 503, 524, timeouts, non-JSON, JSON escapes
case_edge_http_no_retry_codes() {
  local tbin="$TMP/edge-http-nr-bin" clog="$TMP/edge-http-nr.log" req="$TMP/edge-http-nr.req" resp="$TMP/edge-http-nr.resp"
  mkdir -p "$tbin"; printf '{}' > "$req"
  cat > "$tbin/curl" <<'STUB'
#!/bin/bash
printf 'try\n' >> "$EDGE_HTTP_LOG"
printf '%s' "$EDGE_HTTP_CODE"
STUB
  chmod +x "$tbin/curl"
  APP_URL="https://example.invalid"; KEY="harness"
  local code st tries bad=""
  for code in 401 403 413 503; do
    : > "$clog"
    st="$(EDGE_HTTP_LOG="$clog" EDGE_HTTP_CODE="$code" RETRY_UNIT=0 PATH="$tbin:$PATH" api_post /ingestion/check "$req" "$resp")"
    tries="$(wc -l < "$clog" | tr -d ' ')"
    [ "$st" = "$code" ] && [ "$tries" = "1" ] || bad="$bad $code($st/$tries)"
  done
  expect "no retries on 401/403/413/503" "" "$bad"
}
check "edge-http: api_post does not retry 401, 403, 413 or 503 (1 attempt each)" case_edge_http_no_retry_codes

case_edge_http_retry_and_recover() {
  local tbin="$TMP/edge-http-r-bin" clog="$TMP/edge-http-r.log" req="$TMP/edge-http-r.req" resp="$TMP/edge-http-r.resp"
  mkdir -p "$tbin"; printf '{}' > "$req"
  cat > "$tbin/curl" <<'STUB'
#!/bin/bash
printf 'try\n' >> "$EDGE_HTTP_LOG"
n="$(wc -l < "$EDGE_HTTP_LOG" | tr -d ' ')"
if [ "$EDGE_HTTP_RECOVER" = "1" ] && [ "$n" -ge 3 ]; then
  echo 200
else
  printf '%s' "$EDGE_HTTP_CODE"
fi
STUB
  chmod +x "$tbin/curl"
  APP_URL="https://example.invalid"; KEY="harness"
  local code st tries bad=""
  for code in 429 500 502 504 000; do
    : > "$clog"
    st="$(EDGE_HTTP_LOG="$clog" EDGE_HTTP_CODE="$code" EDGE_HTTP_RECOVER=1 RETRY_UNIT=0 PATH="$tbin:$PATH" api_post /ingestion/check "$req" "$resp")"
    tries="$(wc -l < "$clog" | tr -d ' ')"
    [ "$st" = "200" ] && [ "$tries" = "3" ] || bad="$bad rec:$code($st/$tries)"
    : > "$clog"
    st="$(EDGE_HTTP_LOG="$clog" EDGE_HTTP_CODE="$code" EDGE_HTTP_RECOVER=0 RETRY_UNIT=0 PATH="$tbin:$PATH" api_post /ingestion/check "$req" "$resp")"
    tries="$(wc -l < "$clog" | tr -d ' ')"
    [ "$st" = "$code" ] && [ "$tries" = "4" ] || bad="$bad perm:$code($st/$tries)"
  done
  expect "retry/recover on 429/500/502/504/000" "" "$bad"
}
check "edge-http: api_post retries 429, 500, 502, 504 and 000 (timeout) up to 4 attempts and recovers on attempt 3" case_edge_http_retry_and_recover

case_edge_abort_kind() {
  (expect "401" "key" "$(abort_kind 401)"
   expect "403" "key" "$(abort_kind 403)"
   expect "503" "unavailable" "$(abort_kind 503)"
   expect "000" "network" "$(abort_kind 000)"
   expect "413" "server" "$(abort_kind 413)"
   expect "500" "server" "$(abort_kind 500)") | head -1
}
check "edge-http: abort_kind maps 401/403 to key, 503 to unavailable, 000 to network, and 413/500 to server" case_edge_abort_kind

case_edge_non_json_replies() {
  local html="$TMP/edge-html.txt" trunc="$TMP/edge-trunc.json" f="$TMP/edge-nonjson.pdf" out="$TMP/edge-nonjson.out"
  local tbin="$TMP/edge-nonjson-bin"
  mkdir -p "$tbin"
  printf '<html><body>Sign in</body></html>' > "$html"
  printf '{"results":[{"path":"Halden/2026/a.pdf","state":"here' > "$trunc"
  printf 'bytes' > "$f"
  cat > "$tbin/curl" <<'STUB'
#!/bin/bash
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "$out" ] && printf '<html><body>Not JSON</body></html>' > "$out"
echo 200
STUB
  chmod +x "$tbin/curl"
  PATH="$tbin:$PATH" upload_bytes "$f" "https://example.invalid/upload/1" "application/pdf" "$out"
  local kind
  IFS=$'\t' read -r kind _ _ _ < "$out"
  (expect "json_results on HTML is empty" "" "$(json_results state "$html")"
   expect "json_urls on HTML is empty" "" "$(json_urls "$html")"
   expect "json_results on truncated JSON is empty" "" "$(json_results state "$trunc")"
   expect "upload_bytes on HTML 200 fails" "fail" "$kind") | head -1
}
check "edge-http: json_results, json_urls and upload_bytes handle non-JSON HTML 200 and truncated JSON safely" case_edge_non_json_replies

case_bug_api_post_52x_retry() {
  local tbin="$TMP/edge-52x-bin" clog="$TMP/edge-52x.log" req="$TMP/edge-52x.req" resp="$TMP/edge-52x.resp"
  mkdir -p "$tbin"; printf '{}' > "$req"
  cat > "$tbin/curl" <<'STUB'
#!/bin/bash
printf 'try\n' >> "$EDGE_52X_LOG"
echo 524
STUB
  chmod +x "$tbin/curl"
  APP_URL="https://example.invalid"; KEY="harness"
  : > "$clog"
  EDGE_52X_LOG="$clog" RETRY_UNIT=0 PATH="$tbin:$PATH" api_post /ingestion/check "$req" "$resp" >/dev/null
  expect "524 retried 4 times like other non-503 5xx" 4 "$(wc -l < "$clog" | tr -d ' ')"
}
check "edge-http: api_post retries other 5xx errors like 524 (matching its comment 'a server error other than 503')" case_bug_api_post_52x_retry

case_bug_curl_missing_timeout() {
  local tbin="$TMP/edge-to-bin" clog="$TMP/edge-to.log" req="$TMP/edge-to.req" resp="$TMP/edge-to.resp" f="$TMP/edge-to.pdf" out="$TMP/edge-to.out"
  mkdir -p "$tbin"; printf '{}' > "$req"; printf 'abc' > "$f"; : > "$clog"
  cat > "$tbin/curl" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >> "$EDGE_TO_LOG"
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "$out" ] && printf '{}' > "$out"
echo 200
STUB
  chmod +x "$tbin/curl"
  APP_URL="https://example.invalid"; KEY="harness"
  EDGE_TO_LOG="$clog" RETRY_UNIT=0 PATH="$tbin:$PATH" api_post /ingestion/check "$req" "$resp" >/dev/null
  EDGE_TO_LOG="$clog" PATH="$tbin:$PATH" upload_bytes "$f" "https://example.invalid/u/1" "application/pdf" "$out"
  local api_args up_args
  api_args="$(sed -n 1p "$clog")"
  up_args="$(sed -n 2p "$clog")"
  (expect "api_post passes --max-time or -m" 1 "$(printf '%s' "$api_args" | grep -c -E '(^| )(--max-time|-m|--connect-timeout)( |$)' | tr -d ' ')"
   expect "upload_bytes passes --max-time or -m" 1 "$(printf '%s' "$up_args" | grep -c -E '(^| )(--max-time|-m|--connect-timeout)( |$)' | tr -d ' ')") | head -1
}
check "edge-http: api_post and upload_bytes pass a curl timeout flag so a hung server cannot block forever" case_bug_curl_missing_timeout

case_bug_send_skips_html_200() {
  local work="$TMP/edge-skips-html"
  mkdir -p "$work"
  WORK="$work"; APP_URL="https://halden.convex.site"; BATCH_KEY="uploader-html"
  SKIPS_DONE="$work/skips-sent.txt"; rm -f "$SKIPS_DONE"
  SKIPLIST="$work/skips.tsv"
  printf 'Halden Foods/2026/scan.png\t-\tfile_type\textension\n' > "$SKIPLIST"
  api_post() { printf '<html><body>Captive portal login</body></html>' > "$3"; printf '200'; }
  SKIPS_SENT=0; send_skips
  local recorded=0
  [ ! -f "$SKIPS_DONE" ] || recorded="$(wc -l < "$SKIPS_DONE" | tr -d ' ')"
  SKIPLIST=""
  expect "HTML 200 must not mark skips as sent" 0 "$recorded"
}
check "edge-http: send_skips does not mark skips as sent when the server replies HTTP 200 with non-JSON HTML" case_bug_send_skips_html_200

case_bug_send_skips_trunc_json() {
  local work="$TMP/edge-skips-trunc" payload="$TMP/edge-skips-trunc/sent.json"
  mkdir -p "$work"; : > "$payload"
  WORK="$work"; APP_URL="https://halden.convex.site"; BATCH_KEY="uploader-trunc"
  SKIPS_DONE="$work/skips-sent.txt"; rm -f "$SKIPS_DONE"
  SKIPLIST="$work/skips.tsv"
  # 299 'a' chars followed by a quote: sed escapes '"' -> '\"' at bytes 300-301, substr(1,300) ends with '\'!
  local detail
  detail="$(awk 'BEGIN { for (i = 0; i < 299; i++) printf "a"; printf "\"tail" }')"
  printf 'Halden Foods/2026/a.pdf\t10\trefused\t%s\n' "$detail" > "$SKIPLIST"
  api_post() { cp "$2" "$EDGE_TRUNC_OUT"; printf '{"recorded":1}' > "$3"; printf '200'; }
  SKIPS_SENT=0; EDGE_TRUNC_OUT="$payload" send_skips
  SKIPLIST=""
  local valid=0
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json, sys; json.load(open(sys.argv[1]))' "$payload" 2>/dev/null && valid=1
  else
    # Check that detail does not end with an odd number of backslashes before "
    grep -q 'a\\"}' "$payload" || valid=1
  fi
  expect "send_skips emits valid JSON after 300-char detail truncation" 1 "$valid"
}
check "edge-http: send_skips produces valid JSON when a detail containing quotes is truncated at 300 chars" case_bug_send_skips_trunc_json

case_bug_json_unicode_escape() {
  local ujson="$TMP/edge-u-urls.json" rjson="$TMP/edge-u-res.json"
  printf '{"urls":["https://storage.example/upload?sig=1\\u0026exp=2"]}' > "$ujson"
  printf '{"results":[{"path":"Halden \\u0026 Co/2026/a.pdf","state":"here"}]}' > "$rjson"
  (expect "json_urls decodes \\u0026" "https://storage.example/upload?sig=1&exp=2" "$(json_urls "$ujson")"
   expect "json_results decodes \\u0026" "$(printf 'Halden & Co/2026/a.pdf\there')" "$(json_results state "$rjson")") | head -1
}
check "edge-http: json_urls and json_results decode standard JSON \\uXXXX escapes such as \\u0026" case_bug_json_unicode_escape

# --- edge-limits: batch/count caps and >10,000 list splitting ----------------
case_edge_split_a4_wiring() {
  local total with_a4
  total="$(grep -v '^[[:space:]]*#' "$UPLOADER" | grep -c -E '(^|[[:space:]])split[[:space:]]+-' | tr -d ' ')"
  with_a4="$(grep -v '^[[:space:]]*#' "$UPLOADER" | grep -c -E '(^|[[:space:]])split[[:space:]]+-a[[:space:]]+4[[:space:]]' | tr -d ' ')"
  (expect "at least 3 split calls" 1 "$([ "$total" -ge 3 ] && echo 1 || echo 0)"
   expect "every split call uses -a 4" "$total" "$with_a4") | head -1
}
check "edge-limits: every split call in banhall-uploader.sh uses -a 4 so suffixes never run out past 16,900 files" case_edge_split_a4_wiring

case_edge_split_20k_suffixes() {
  local dir="$TMP/edge-split20k" src="$TMP/edge-split20k/rows.tsv"
  mkdir -p "$dir"
  awk 'BEGIN { for (i = 1; i <= 20000; i++) printf "Company %d/2026/f%d.pdf\t/tmp/f%d.pdf\t10\t1000\n", i % 344, i, i }' > "$src"
  split -a 4 -l 25 "$src" "$dir/part."
  local parts lines
  parts="$(ls "$dir"/part.* | wc -l | tr -d ' ')"
  lines="$(cat "$dir"/part.* | wc -l | tr -d ' ')"
  rm -f "$dir"/part.*
  (expect "800 chunks of 25 (past 26*26=676)" 800 "$parts"
   expect "all 20000 lines preserved" 20000 "$lines") | head -1
}
check "edge-limits: split -a 4 -l 25 handles 20,000 lines (800 chunks, past 676) without exhausting suffixes" case_edge_split_20k_suffixes

case_edge_send_skips_10005() {
  local work="$TMP/edge-skips10k" counts="$TMP/edge-skips10k/counts.log"
  mkdir -p "$work"; : > "$counts"
  WORK="$work"; APP_URL="https://halden.convex.site"; BATCH_KEY="uploader-10k"
  SKIPS_DONE="$work/skips-sent.txt"; rm -f "$SKIPS_DONE"
  SKIPLIST="$work/skips.tsv"
  awk 'BEGIN { for (i = 1; i <= 10005; i++) printf "Company %d/2026/scan-%d.png\t-\tfile_type\textension\n", i % 200, i }' > "$SKIPLIST"
  api_post() {
    local c
    c="$(grep -o '"reason":' "$2" | wc -l | tr -d ' ')"
    printf '%s\n' "$c" >> "$EDGE_10K_COUNTS"
    printf '{"recorded":%s}' "$c" > "$3"
    printf '200'
  }
  SKIPS_SENT=0; EDGE_10K_COUNTS="$counts" send_skips
  local posts maxc totalc
  posts="$(wc -l < "$counts" | tr -d ' ')"
  maxc="$(sort -n "$counts" | tail -1)"
  totalc="$(awk '{ s += $1 } END { print s + 0 }' "$counts")"
  SKIPLIST=""
  (expect "51 batches (50x200 + 5)" 51 "$posts"
   expect "max batch <= 200" 200 "$maxc"
   expect "all 10005 sent" 10005 "$totalc"
   expect "all 10005 remembered" 10005 "$(wc -l < "$SKIPS_DONE" | tr -d ' ')") | head -1
}
check "edge-limits: send_skips splits 10,005 skips into 51 posts of at most 200 rows each" case_edge_send_skips_10005

# --- edge-twice: sequential idempotency --------------------------------------
case_edge_twice_sequential_skips() {
  local work="$TMP/edge-twice-seq" posts="$TMP/edge-twice-seq/posts.log"
  mkdir -p "$work"; : > "$posts"
  WORK="$work"; APP_URL="https://halden.convex.site"; BATCH_KEY="uploader-seq"
  SKIPS_DONE="$work/skips-sent.txt"; rm -f "$SKIPS_DONE"
  SKIPLIST="$work/skips.tsv"
  printf 'Halden Foods/2026/a.png\t-\tfile_type\textension\nHalden Foods/2026/b.pdf\t0\tempty\t\n' > "$SKIPLIST"
  api_post() { cat "$2" >> "$EDGE_TWICE_POSTS"; printf '{"recorded":2}' > "$3"; printf '200'; }
  SKIPS_SENT=0; EDGE_TWICE_POSTS="$posts" send_skips
  local p1
  p1="$(wc -l < "$posts" | tr -d ' ')"
  : > "$posts"
  SKIPS_SENT=0; EDGE_TWICE_POSTS="$posts" send_skips
  local p2
  p2="$(wc -l < "$posts" | tr -d ' ')"
  SKIPLIST=""
  (expect "first run posted once" 1 "$p1"
   expect "second run posted zero times" 0 "$p2") | head -1
}
check "edge-twice: running send_skips twice sends remembered walk skips only once" case_edge_twice_sequential_skips

# --- edge-scale20k: 20,000-row pipeline and per-file fork check --------------
case_edge_scale_20k_pipeline() {
  local dir="$TMP/edge-20k-pipe"
  mkdir -p "$dir"
  local t0=$SECONDS
  awk 'BEGIN { for (i = 0; i < 20000; i++) printf "Company %d/2026 - Jul 31/Submitted/doc-%d.pdf\t/tmp/f%d.pdf\t1024\t1767225600000\n", i % 344, i, i }' > "$dir/meta.tsv"
  local labels_n
  labels_n="$(cut -f1 "$dir/meta.tsv" | label_summary | wc -l | tr -d ' ')"
  awk -F'\t' '{ printf "{\"path\":\"%s\",\"size\":%s,\"mtime\":%s,\"outcome\":\"added\",\"server\":\"https://halden.convex.site\"}\n", $1, $3, $4 }' "$dir/meta.tsv" > "$dir/done.txt"
  local rkeys_n
  rkeys_n="$(resume_keys "$dir/done.txt" "https://halden.convex.site" | wc -l | tr -d ' ')"
  awk -F'\t' '{ printf "%s\there\n", $1 }' "$dir/meta.tsv" > "$dir/ans.tsv"
  local joined_n
  joined_n="$(join_answers "$dir/ans.tsv" "$dir/meta.tsv" | wc -l | tr -d ' ')"
  local elapsed=$((SECONDS - t0))
  (expect "labels capped at 6 lines" 6 "$labels_n"
   expect "20000 resume keys parsed" 20000 "$rkeys_n"
   expect "20000 answers joined" 20000 "$joined_n"
   expect "completed under 15s (got ${elapsed}s)" 1 "$([ "$elapsed" -lt 15 ] && echo 1 || echo 0)") | head -1
}
check "edge-scale20k: 20,000-row label_summary, resume_keys and join_answers finish quickly without quadratic blowup" case_edge_scale_20k_pipeline

case_bug_collect_candidates_forks_tr() {
  local dir="$TMP/edge-forks/Applications" sub="$TMP/edge-forks/Applications/Halden Foods/2026 - Jul 31/Submitted"
  local tbin="$TMP/edge-forks/bin" trlog="$TMP/edge-forks/tr.log" real_tr i
  mkdir -p "$sub" "$tbin"; : > "$trlog"
  real_tr="$(command -v tr)"
  i=1
  while [ "$i" -le 20 ]; do
    printf 'x' > "$sub/doc-$i.pdf"
    i=$((i + 1))
  done
  cat > "$tbin/tr" <<STUB
#!/bin/bash
printf 'tr\n' >> "$trlog"
exec "$real_tr" "\$@"
STUB
  chmod +x "$tbin/tr"
  : > "$FILELIST"
  PATH="$tbin:$PATH" collect_candidates "$dir" ""
  local tr_calls
  tr_calls="$(wc -l < "$trlog" | tr -d ' ')"
  # At most 1 tr call (for wc -l cleanup on line 410), never O(N) per-file forks!
  expect "tr forks not O(N) per file (got $tr_calls for 20 files)" 1 "$([ "$tr_calls" -le 2 ] && echo 1 || echo 0)"
}
check "edge-scale20k: collect_candidates avoids spawning external tr processes per file during a walk" case_bug_collect_candidates_forks_tr

# ============================================================================
# Fix round 2: folders the walk cannot open, reads that hang, the resume log
# and the one-run lock
# ============================================================================

# --- F4: a folder the walk cannot open is listed, never lost -----------------
case_walk_errors_listed() {
  local dir="$TMP/walk-err/Applications" year="$TMP/walk-err/Applications/Halden Foods/2026 - Jul 31"
  mkdir -p "$year/Locked"
  printf 'pd' > "$year/PD final.pdf"
  printf 'hidden' > "$year/Locked/hidden.pdf"
  chmod 000 "$year/Locked"
  if [ -r "$year/Locked" ]; then chmod 755 "$year/Locked"; return 0; fi
  : > "$FILELIST"; SKIPLIST="$TMP/walk-err-skips.tsv"; : > "$SKIPLIST"; WALK_ERRORS=0
  collect_candidates "$dir" ""
  chmod 755 "$year/Locked"
  local skips="$(cat "$SKIPLIST")"; SKIPLIST=""
  (expect "one access error" 1 "$SCAN_ERRORS"
   expect "counted for the run" 1 "$WALK_ERRORS"
   expect "the open file is a candidate" "Halden Foods/2026 - Jul 31/PD final.pdf" "$(cut -f1 "$FILELIST")"
   expect "the folder is a skip" "Halden Foods/2026 - Jul 31/Locked	-	unreadable	folder could not be opened (Permission denied)" "$skips") | head -1
}
check "walk-errors: a folder find cannot open is listed as an unreadable skip and counted" case_walk_errors_listed

case_walk_error_lines() {
  local got
  got="$(printf '%s\n' \
    "find: /Users/dana/Applications/Halden Foods/Locked: Permission denied" \
    "find: '/Users/dana/Applications/Cedarline Systems/Deep': File name too long" \
    "find: ‘/Users/dana/Applications/Northgate Labs/Old’: Permission denied" \
    "find: /Volumes/Other/thing: Input/output error" | walk_error_skips "/Users/dana/Applications/" "Pre/")"
  (expect "mac line" "Pre/Halden Foods/Locked	-	unreadable	folder could not be opened (Permission denied)" "$(printf '%s\n' "$got" | sed -n 1p)"
   expect "linux quotes" "Pre/Cedarline Systems/Deep	-	unreadable	folder could not be opened (File name too long)" "$(printf '%s\n' "$got" | sed -n 2p)"
   expect "linux curly quotes" "Pre/Northgate Labs/Old	-	unreadable	folder could not be opened (Permission denied)" "$(printf '%s\n' "$got" | sed -n 3p)"
   expect "outside the root keeps its path" "/Volumes/Other/thing	-	unreadable	folder could not be opened (Input/output error)" "$(printf '%s\n' "$got" | sed -n 4p)") | head -1
}
check "walk-errors: find's error lines (Mac and Linux shapes) become skip lines relative to the root" case_walk_error_lines

case_walk_errors_full_run() {
  [ "$(id -u)" != "0" ] || return 0
  local base="$TMP/walk-err-run" kit="$TMP/walk-err-run/kit" apps="$TMP/walk-err-run/Applications"
  local year="$TMP/walk-err-run/Applications/Halden Foods/2026 - Jul 31" cbin="$TMP/walk-err-run/bin"
  mkdir -p "$kit" "$year/Locked" "$cbin"
  printf 'pd bytes' > "$year/PD final.pdf"
  printf 'hidden' > "$year/Locked/hidden.pdf"
  chmod 000 "$year/Locked"
  if [ -r "$year/Locked" ]; then chmod 755 "$year/Locked"; return 0; fi
  cp "$UPLOADER" "$kit/banhall-uploader.sh"
  printf '{\n  "url": "https://example.invalid",\n  "key": "%s",\n  "root": ""\n}\n' \
    "$(printf 'k%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40)" > "$kit/uploader-config.json"
  cat > "$cbin/curl" <<'STUB'
#!/bin/bash
out=""; url=""; data=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --data-binary) data="$2"; shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
case "$url" in
  */ingestion/check) printf '{"results":[{"path":"Halden Foods/2026 - Jul 31/PD final.pdf","state":"new"}]}' > "$out" ;;
  */ingestion/upload-url) printf '{"urls":["https://example.invalid/upload/1"]}' > "$out" ;;
  */upload/*) printf '{"storageId":"sid-1"}' > "$out" ;;
  */ingestion/stage) printf '{"results":[{"path":"Halden Foods/2026 - Jul 31/PD final.pdf","outcome":"staged"}]}' > "$out" ;;
  */ingestion/skips) cat "${data#@}" >> "$WALK_RUN_SKIPS"; printf '{"recorded":1}' > "$out" ;;
  *) printf '{}' > "$out" ;;
esac
echo 200
STUB
  chmod +x "$cbin/curl"
  local out rc
  out="$(printf 'y\n\n' | WALK_RUN_SKIPS="$base/skips.json" RETRY_UNIT=0 PATH="$cbin:$PATH" /bin/bash "$kit/banhall-uploader.sh" "$apps" 2>&1)"
  rc=$?
  chmod 755 "$year/Locked"
  (expect "exit 0" 0 "$rc"
   expect "warned before the question" 1 "$(printf '%s' "$out" | grep -c '1 folder(s) or file(s) could not be opened' | tr -d ' ')"
   expect "count in the summary" 1 "$(printf '%s' "$out" | grep -c 'Folders or files that could not be opened: 1' | tr -d ' ')"
   expect "csv row" 1 "$(grep -c '^"Halden Foods/2026 - Jul 31/Locked",,"Could not be read on this computer",unreadable,' "$kit/skipped-files.csv" | tr -d ' ')"
   expect "sent to Banhall" 1 "$(grep -o '"path":"Halden Foods/2026 - Jul 31/Locked","reason":"unreadable"' "$base/skips.json" | wc -l | tr -d ' ')"
   expect "the open file was added" 1 "$(printf '%s' "$out" | grep -c 'Added: 1' | tr -d ' ')") | head -1
}
check "walk-errors full run: the locked folder is in skipped-files.csv and Banhall's skips, with a one-line count" case_walk_errors_full_run

# --- F11: a read that hangs is listed as read_failed and the run moves on ----
case_with_time_limit() {
  local t0=$SECONDS rc_slow rc_ok rc_false out
  with_time_limit 1 sleep 30; rc_slow=$?
  local slow_secs=$((SECONDS - t0))
  with_time_limit 5 true; rc_ok=$?
  with_time_limit 5 false; rc_false=$?
  out="$(with_time_limit 5 printf 'kept')"
  (expect "out of time is 124" 124 "$rc_slow"
   expect "stopped within 5 s (got ${slow_secs}s)" 1 "$([ "$slow_secs" -le 5 ] && echo 1 || echo 0)"
   expect "in time keeps 0" 0 "$rc_ok"
   expect "in time keeps 1" 1 "$rc_false"
   expect "output passes through" "kept" "$out") | head -1
}
check "read-limit: with_time_limit stops a command that runs too long and keeps the status of one that does not" case_with_time_limit

case_upload_bytes_read_limit() {
  local dir="$TMP/read-limit" f="$TMP/read-limit/stuck.pdf" out="$TMP/read-limit/out.tsv"
  local tbin="$TMP/read-limit/bin" clog="$TMP/read-limit/curl.log"
  mkdir -p "$dir" "$tbin"; : > "$clog"
  printf 'bytes' > "$f"
  printf '#!/bin/bash\nprintf "called\\n" >> "%s"\necho 200\n' "$clog" > "$tbin/curl"; chmod +x "$tbin/curl"
  # A hash that never finishes stands in for a OneDrive read that hangs.
  sha256_of() { sleep 30; }
  local t0=$SECONDS kind detail
  READ_LIMIT_SEC=1 PATH="$tbin:$PATH" upload_bytes "$f" "https://example.invalid/u/1" "application/pdf" "$out"
  local secs=$((SECONDS - t0))
  IFS=$'\t' read -r kind _ _ detail < "$out"
  (expect "kind" "read_failed" "$kind"
   expect "detail" "reading it took over 1 seconds (is OneDrive paused or offline?)" "$detail"
   expect "never uploaded" 0 "$(wc -l < "$clog" | tr -d ' ')"
   expect "moved on within 5 s (got ${secs}s)" 1 "$([ "$secs" -le 5 ] && echo 1 || echo 0)") | head -1
}
check "read-limit: upload_bytes lists a read that hangs as read_failed without uploading it" case_upload_bytes_read_limit

case_stall_wiring() {
  (expect "read_failed counts a stall" 1 "$(grep -c '\[ "\$kind" != "read_failed" \] || STALLS=\$((STALLS + 1))' "$UPLOADER" | tr -d ' ')"
   expect "a read resets it" 1 "$(grep -c '^            STALLS=0$' "$UPLOADER" | tr -d ' ')"
   expect "the run stops as stalled" 1 "$(grep -c 'abort_run stalled ' "$UPLOADER" | tr -d ' ')"
   expect "abort_run explains it" 1 "$(grep -c 'OneDrive stopped giving the files' "$UPLOADER" | tr -d ' ')") | head -1
}
check "read-limit: reads that keep running out of time stop the run as stalled" case_stall_wiring

# --- F6: the resume log skips a file only while its size and date match -----
case_drop_resumed() {
  local dir="$TMP/drop-resumed" srv="https://halden.convex.site"
  mkdir -p "$dir"
  {
    resume_line 'Northgate Labs/2026/PD "final".pdf' 100 5000 added "$srv"
    resume_line "Northgate Labs/2026/notes.txt" 20 6000 here "$srv"
    resume_line "Northgate Labs/2026/memo.docx" 30 7000 added "$srv"
  } > "$dir/done.txt"
  printf '%s\t%s\t%s\t%s\n' \
    'Northgate Labs/2026/PD "final".pdf' '/x/PD "final".pdf' 100 5000 \
    "Northgate Labs/2026/notes.txt" "/x/notes.txt" 20 6999 \
    "Northgate Labs/2026/memo.docx" "/x/memo.docx" 31 7000 \
    "Northgate Labs/2026/new.pdf" "/x/new.pdf" 5 1 > "$dir/meta.tsv"
  resume_keys "$dir/done.txt" "$srv" > "$dir/keys.tsv"
  local kept
  kept="$(drop_resumed "$dir/keys.tsv" "$dir/meta.tsv" "$dir/n.txt" | cut -f1 | tr '\n' '|')"
  (expect "same size and date skipped; a new date, a new size and a new file asked about" \
     "Northgate Labs/2026/notes.txt|Northgate Labs/2026/memo.docx|Northgate Labs/2026/new.pdf|" "$kept"
   expect "one dropped" 1 "$(cat "$dir/n.txt")") | head -1
}
check "resume: a logged file is skipped only while its size and date match; a changed one goes to the check again" case_drop_resumed

# --- G-D2: the one-run lock ----------------------------------------------------
case_run_lock() {
  local dir="$TMP/run-lock" lock="$TMP/run-lock/.uploader-running" fake pid r1 r2 r3 r4
  mkdir -p "$dir"; rm -rf "$lock"
  take_run_lock "$lock"; r1=$?
  local mine="$(cat "$lock/pid")"
  release_run_lock "$lock"
  # Another uploader is running: busy.
  fake="$dir/banhall-uploader-fake.sh"; printf 'sleep 30 & wait $!\n' > "$fake"
  # Output to /dev/null: a child left holding this check's output would make
  # the harness wait for it.
  /bin/bash "$fake" >/dev/null 2>&1 & pid=$!
  mkdir -p "$lock"; printf '%s\n' "$pid" > "$lock/pid"
  take_run_lock "$lock"; r2=$?
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  # Left behind by a run that was killed: taken over.
  take_run_lock "$lock"; r3=$?
  local after="$(cat "$lock/pid")"
  release_run_lock "$lock"
  # The id now belongs to a process that is not an uploader: taken over.
  sleep 30 >/dev/null 2>&1 & pid=$!
  mkdir -p "$lock"; printf '%s\n' "$pid" > "$lock/pid"
  take_run_lock "$lock"; r4=$?
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  release_run_lock "$lock"
  (expect "first run takes it" 0 "$r1"
   expect "with its own id" "$$" "$mine"
   expect "busy while another uploader runs" 1 "$r2"
   expect "a dead run's lock is taken over" 0 "$r3"
   expect "and rewritten" "$$" "$after"
   expect "a reused id is taken over" 0 "$r4"
   expect "released" 0 "$([ -d "$lock" ] && echo 1 || echo 0)") | head -1
}
check "run-lock: busy while another uploader runs, taken over from a dead or unrelated process, released at the end" case_run_lock

fi

echo ""
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ] || exit 1
