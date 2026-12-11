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

# FR-2: only the company folder (directly under Applications) is left out by
# name, as on the Import page's checklist; a company's own Archive is sent.
case_scale_excluded() {
  (expect "template" "Client Template" "$(excluded_folder_match "Client Template/2026/x.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "any case" "ARCHIVE Clients" "$(excluded_folder_match "ARCHIVE Clients/2019/x.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "potential clients" "Potential client engagement" "$(excluded_folder_match "Potential client engagement/Northgate Labs/x.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "a company's own archive is sent" "" "$(excluded_folder_match "Halden Foods/ARCHIVE 2019/x.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "deeper template is sent" "" "$(excluded_folder_match "Halden Foods/2026 - Jul 31/Template/x.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "file name only" "" "$(excluded_folder_match "Halden Foods/2026/archive notes.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "engagement letters kept" "" "$(excluded_folder_match "Halden Foods/Engagement letters/l.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "loose file" "" "$(excluded_folder_match "x.pdf" "$DEFAULT_EXCLUDE_FOLDERS")"
   expect "chosen folder is a company: nothing left out" "" "$(excluded_folder_match "Archive/2019/x.pdf" "$DEFAULT_EXCLUDE_FOLDERS" "Halden Foods/")"
   expect "chosen folder is an archive company: nothing left out" "" "$(excluded_folder_match "2019/x.pdf" "$DEFAULT_EXCLUDE_FOLDERS" "Archive Clients/")"
   expect "nocasematch restored" 1 "$(shopt -q nocasematch && echo 0 || echo 1)") | head -1
}
check "scale left-out folders match the company folder name only, any case" case_scale_excluded

case_scale_collect_lists_skips() {
  local dir="$TMP/skips tree"
  mkdir -p "$dir/Client Template/2026" "$dir/Halden Foods/2026/Submitted" "$dir/Halden Foods/2026/Archive"
  echo a > "$dir/Halden Foods/2026/Submitted/PD.pdf"
  echo b > "$dir/Halden Foods/2026/Submitted/photo.png"
  echo c > "$dir/Client Template/2026/t.docx"
  echo d > "$dir/Halden Foods/2026/Archive/old PD.pdf"
  : > "$FILELIST"; SKIPLIST="$TMP/skiplist.tsv"; : > "$SKIPLIST"; EXCLUDED_COUNT=0
  collect_candidates "$dir" ""
  local skips sizes
  skips="$(cut -f1,3 "$SKIPLIST" | LC_ALL=C sort | tr '\t\n' '=;')"
  sizes="$(cut -f2 "$SKIPLIST" | tr '\n' ';')"
  SKIPLIST=""
  # FR-2: the company's own Archive folder is sent; the template company is left out.
  (expect "candidates" "Halden Foods/2026/Archive/old PD.pdf|Halden Foods/2026/Submitted/PD.pdf|" "$(cut -f1 "$FILELIST" | LC_ALL=C sort | tr '\n' '|')"
   expect "skips" "Client Template/2026/t.docx=excluded_folder;Halden Foods/2026/Submitted/photo.png=file_type;" "$skips"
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
   expect "a read resets it" 1 "$(grep -c '^ *STALLS=0$' "$UPLOADER" | tr -d ' ')"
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

# ============================================================================
# Break the fixes (second swarm round)
# ============================================================================
# Adversarial tests targeting regressions, incomplete fixes, and interactions
# across the round 1 and round 2 uploader fixes. Bash 3.2 compatible.

case_brk_lock_pid_zero() {
  local dir="$TMP/brk-lock-zero" lock="$TMP/brk-lock-zero/.uploader-running" rc
  mkdir -p "$lock"
  printf '0\n' > "$lock/pid"
  take_run_lock "$lock"; rc=$?
  local owner="$(cat "$lock/pid" 2>/dev/null)"
  release_run_lock "$lock"
  rm -rf "$lock"
  (expect "pid=0 stale lock is reclaimed" 0 "$rc"
   expect "lock rewritten with current pid" "$$" "$owner") | head -1
}
check "break-fixes: take_run_lock reclaims a stale lock whose pid file contains 0 instead of deadlocking" case_brk_lock_pid_zero

case_brk_lock_edges() {
  local dir="$TMP/brk-lock-edges" lock="$TMP/brk-lock-edges/.uploader-running"
  local ro="$TMP/brk-lock-ro" rc_empty rc_garbage rc_ro held_ro
  mkdir -p "$lock" "$ro"
  # Empty pid file (crashed between mkdir and writing pid): wait + reclaim.
  take_run_lock "$lock"; rc_empty=$?
  release_run_lock "$lock"
  # Non-numeric pid file: reclaimed immediately.
  mkdir -p "$lock"
  printf 'not-a-pid\n' > "$lock/pid"
  take_run_lock "$lock"; rc_garbage=$?
  release_run_lock "$lock"
  # Read-only kit folder with no existing lock: run still proceeds with RUN_LOCK_HELD=0.
  rc_ro=0; held_ro=0
  if [ "$(id -u)" != "0" ]; then
    chmod 555 "$ro"
    take_run_lock "$ro/.uploader-running"; rc_ro=$?; held_ro="$RUN_LOCK_HELD"
    chmod 755 "$ro"
  fi
  (expect "empty pid file reclaimed" 0 "$rc_empty"
   expect "non-numeric pid reclaimed" 0 "$rc_garbage"
   expect "read-only kit folder proceeds" 0 "$rc_ro"
   expect "read-only kit folder sets RUN_LOCK_HELD=0" 0 "$held_ro") | head -1
}
check "break-fixes: take_run_lock handles empty pid file, non-numeric pid, and read-only parent folder" case_brk_lock_edges

case_brk_walk_error_root_empty_prefix() {
  local got col1
  got="$(printf 'find: /Users/dana/Applications: Permission denied\n' | walk_error_skips "/Users/dana/Applications" "")"
  col1="$(printf '%s' "$got" | awk -F'\t' '{ print $1 }')"
  (expect "root-level error has non-empty path" "/Users/dana/Applications" "$col1"
   expect "line does not start with a tab" 0 "$(printf '%s' "$got" | grep -c '^	' | tr -d ' ')") | head -1
}
check "break-fixes: walk_error_skips keeps a non-empty path when the root folder itself cannot be opened with empty prefix" case_brk_walk_error_root_empty_prefix

case_brk_walk_errors_zero_candidates_csv() {
  [ "$(id -u)" != "0" ] || return 0
  local base="$TMP/brk-we-zero" kit="$TMP/brk-we-zero/kit" apps="$TMP/brk-we-zero/Applications"
  local locked="$TMP/brk-we-zero/Applications/Halden Foods/2026 - Jul 31/Locked"
  mkdir -p "$kit" "$locked"
  printf 'hidden' > "$locked/hidden.pdf"
  chmod 000 "$locked"
  if [ -r "$locked" ]; then chmod 755 "$locked"; return 0; fi
  cp "$UPLOADER" "$kit/banhall-uploader.sh"
  printf '{\n  "url": "https://example.invalid",\n  "key": "%s",\n  "root": ""\n}\n' \
    "$(printf 'k%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40)" > "$kit/uploader-config.json"
  # Round 4 (GR-7): a run with nothing to send now sends its skips to
  # Banhall, so a stand-in curl answers for it.
  local cbin="$base/bin" sent="$base/skips.log"
  mkdir -p "$cbin"; : > "$sent"
  cat > "$cbin/curl" <<'STUB'
#!/bin/bash
out=""; body=""
while [ "$#" -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2 ;; --data-binary) body="${2#@}"; shift 2 ;; *) shift ;; esac
done
cat "$body" >> "$WE_SENT"; echo >> "$WE_SENT"
printf '{"recorded":1}' > "$out"; echo 200
STUB
  chmod +x "$cbin/curl"
  local out rc csv_ok=0
  out="$(printf '\n' | WE_SENT="$sent" PATH="$cbin:$PATH" /bin/bash "$kit/banhall-uploader.sh" "$apps" 2>&1)"
  rc=$?
  chmod 755 "$locked"
  if [ -f "$kit/skipped-files.csv" ] && grep -q 'Halden Foods/2026 - Jul 31/Locked' "$kit/skipped-files.csv"; then
    csv_ok=1
  fi
  (expect "exit 0" 0 "$rc"
   expect "warned about skipped-files.csv" 1 "$(printf '%s' "$out" | grep -c 'skipped-files\.csv' | tr -d ' ')"
   expect "skipped-files.csv written and lists locked folder" 1 "$csv_ok"
   expect "the locked folder reached Banhall's skips" 1 "$(grep -c '"path":"Halden Foods/2026 - Jul 31/Locked","reason":"unreadable"' "$sent" | tr -d ' ')") | head -1
}
check "break-fixes: walk-errors full run when every file sits inside an unreadable folder still writes skipped-files.csv" case_brk_walk_errors_zero_candidates_csv

case_brk_cr_in_filename() {
  local dir="$TMP/brk-cr/Applications" sub="$TMP/brk-cr/Applications/Halden Foods/2026 - Jul 31/Submitted"
  local work="$TMP/brk-cr/work" payload="$TMP/brk-cr/sent.json" cr=$'\r'
  mkdir -p "$sub" "$work"; : > "$payload"
  printf 'icon' > "$sub/Icon${cr}"
  printf 'pdf' > "$sub/memo${cr}v2.pdf"
  printf 'ok' > "$sub/plain.pdf"
  : > "$FILELIST"; SKIPLIST="$work/skips.tsv"; : > "$SKIPLIST"
  collect_candidates "$dir" ""
  local cand_count
  cand_count="$(wc -l < "$FILELIST" | tr -d ' ')"
  WORK="$work"; APP_URL="https://halden.convex.site"; BATCH_KEY="uploader-cr"
  SKIPS_DONE="$work/skips-sent.txt"; rm -f "$SKIPS_DONE"
  api_post() { cp "$2" "$BRK_CR_OUT"; printf '{"recorded":1}' > "$3"; printf '200'; }
  SKIPS_SENT=0; BRK_CR_OUT="$payload" send_skips
  SKIPLIST=""
  local valid_json=0
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json, sys; json.load(open(sys.argv[1], encoding="utf-8"))' "$payload" 2>/dev/null && valid_json=1
  else
    LC_ALL=C grep -q $'\r' "$payload" || valid_json=1
  fi
  (expect "only plain.pdf is a candidate (CR filename skipped, not in FILELIST)" 1 "$cand_count"
   expect "send_skips payload is valid JSON with no raw CR" 1 "$valid_json") | head -1
}
check "break-fixes: collect_candidates handles carriage return (Icon\\r and memo\\rv2.pdf) without emitting invalid JSON" case_brk_cr_in_filename

case_brk_tab_in_prefix() {
  local tab=$'\t'
  local base="$TMP/brk-tabprefix/Applications"
  local root="$base/Halden${tab}Foods/2026 - Jul 31"
  local sub="$root/Submitted"
  mkdir -p "$sub"
  printf 'pd bytes' > "$sub/PD.pdf"
  : > "$FILELIST"; SKIPLIST="$TMP/brk-tabprefix-skips.tsv"; : > "$SKIPLIST"
  collect_candidates "$root" "$(root_prefix "$root")"
  local cand_count skip_count
  cand_count="$(wc -l < "$FILELIST" | tr -d ' ')"
  skip_count="$(wc -l < "$SKIPLIST" | tr -d ' ')"
  SKIPLIST=""
  (expect "no candidate written with extra tab columns" 0 "$cand_count"
   expect "listed as an unreadable skip instead" 1 "$skip_count") | head -1
}
check "break-fixes: collect_candidates catches a tab in root/prefix so FILELIST never gets split across extra tab columns" case_brk_tab_in_prefix

case_brk_uppercase_and_wildcard_ext() {
  local dir="$TMP/brk-ext/Applications" sub="$TMP/brk-ext/Applications/Northgate Labs/2026 - Jul 31/Submitted"
  mkdir -p "$sub"
  printf 'a' > "$sub/REPORT.PDF"
  printf 'b' > "$sub/NOTES.DOCX"
  printf 'c' > "$sub/HOURS.XLSX"
  printf 'd' > "$sub/PHOTO.JPG"
  printf 'e' > "$sub/wild.p*"
  printf 'f' > "$sub/bracket.[p]df"
  : > "$FILELIST"; SKIPLIST="$TMP/brk-ext-skips.tsv"; : > "$SKIPLIST"
  collect_candidates "$dir" ""
  local cands exts
  cands="$(cut -f1 "$FILELIST" | LC_ALL=C sort | tr '\n' '|')"
  exts="$(LC_ALL=C sort "$EXTLIST" | tr '\n' '|')"
  SKIPLIST=""
  (expect "uppercase allowed kept, wildcard/disallowed rejected" "Northgate Labs/2026 - Jul 31/Submitted/HOURS.XLSX|Northgate Labs/2026 - Jul 31/Submitted/NOTES.DOCX|Northgate Labs/2026 - Jul 31/Submitted/REPORT.PDF|" "$cands"
   expect "3 extension skips (JPG, p*, [p]df)" 3 "$SCAN_EXTENSION"
   expect "EXTLIST lowercased" ".[p]df|.docx|.jpg|.p*|.pdf|.xlsx|" "$exts") | head -1
}
check "break-fixes: collect_candidates handles uppercase extensions without per-file forks and rejects wildcard extensions" case_brk_uppercase_and_wildcard_ext

case_brk_sha256_and_mtime_edges() {
  local dir="$TMP/brk-sha" empty_h bs_h dash_h sp_h miss_h unrd_h dash_mt
  mkdir -p "$dir"
  : > "$dir/empty.pdf"
  printf 'bs' > "$dir/a\\b.pdf"
  printf 'dash' > "$dir/-report.pdf"
  printf 'sp' > "$dir/my doc.pdf"
  printf 'secret' > "$dir/locked.pdf"
  empty_h="$(sha256_of "$dir/empty.pdf")"
  bs_h="$(sha256_of "$dir/a\\b.pdf")"
  dash_h="$(cd "$dir" && sha256_of "-report.pdf")"
  sp_h="$(sha256_of "$dir/my doc.pdf")"
  miss_h="$(sha256_of "$dir/does-not-exist.pdf")"
  dash_mt="$(cd "$dir" && file_mtime_ms "-report.pdf" 2>/dev/null || true)"
  unrd_h=""
  if [ "$(id -u)" != "0" ]; then
    chmod 000 "$dir/locked.pdf"
    if [ ! -r "$dir/locked.pdf" ]; then unrd_h="$(sha256_of "$dir/locked.pdf")"; fi
    chmod 644 "$dir/locked.pdf"
  fi
  (expect "empty sha256 exact" "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" "$empty_h"
   expect "backslash sha256 64 hex" 64 "${#bs_h}"
   expect "leading-dash sha256 64 hex" 64 "${#dash_h}"
   expect "space sha256 64 hex" 64 "${#sp_h}"
   expect "missing file empty hash" "" "$miss_h"
   expect "unreadable file empty hash" "" "$unrd_h"
   expect "leading-dash mtime numeric ms" 1 "$(printf '%s' "$dash_mt" | grep -c '^[0-9][0-9]*000$' | tr -d ' ')") | head -1
}
check "break-fixes: sha256_of hashes empty, backslash, leading-dash and space names from stdin and file_mtime_ms handles leading dash" case_brk_sha256_and_mtime_edges

case_brk_resume_utf8_bom() {
  local rf="$TMP/brk-bom-done.txt" sf="$TMP/brk-bom-skips.txt" srv="https://halden.convex.site"
  printf '\357\273\277{"path":"Halden Foods/2026/first.pdf","size":10,"mtime":100,"outcome":"added","server":"%s"}\r\n{"path":"Halden Foods/2026/second.pdf","size":20,"mtime":200,"outcome":"here","server":"%s"}\r\n' "$srv" "$srv" > "$rf"
  printf '\357\273\277{"path":"Halden Foods/2026/first.png","reason":"file_type","server":"%s"}\r\n' "$srv" > "$sf"
  local rcount scount
  rcount="$(resume_keys "$rf" "$srv" | wc -l | tr -d ' ')"
  scount="$(sent_skip_keys "$sf" "$srv" | wc -l | tr -d ' ')"
  (expect "resume_keys keeps both lines including BOM line 1" 2 "$rcount"
   expect "sent_skip_keys keeps BOM line 1" 1 "$scount") | head -1
}
check "break-fixes: resume_keys and sent_skip_keys preserve line 1 when a Windows PowerShell 5.1 UTF-8 BOM starts the file" case_brk_resume_utf8_bom

case_brk_resume_merged_comma_and_drop_resumed() {
  local dir="$TMP/brk-drop" srv="https://halden.convex.site"
  mkdir -p "$dir"
  {
    # Merged line where a comma followed outcome right before the second record.
    printf '{"path":"Halden Foods/2026/a.pdf","size":10,"mtime":20,"outcome":"added",{"path":"Halden Foods/2026/b.pdf","size":30,"mtime":40,"outcome":"added","server":"%s"}\n' "$srv"
    resume_line 'Halden Foods/2026/a\b "q".pdf' 77 9000 added "$srv"
  } > "$dir/done.txt"
  resume_keys "$dir/done.txt" "$srv" > "$dir/keys.tsv"
  printf '%s\t%s\t%s\t%s\n' \
    'Halden Foods/2026/a\b "q".pdf' '/x/a\b "q".pdf' 77 9000 \
    'Halden Foods/2026/keep.pdf' '/x/keep.pdf' 12 3400 > "$dir/meta.tsv"
  local kept_after_bs kept_empty_done
  kept_after_bs="$(drop_resumed "$dir/keys.tsv" "$dir/meta.tsv" "$dir/n1.txt" | cut -f1 | tr '\n' '|')"
  : > "$dir/empty-keys.tsv"
  kept_empty_done="$(drop_resumed "$dir/empty-keys.tsv" "$dir/meta.tsv" "$dir/n2.txt" | wc -l | tr -d ' ')"
  (expect "merged comma line rejected, backslash/quote line kept" 1 "$(wc -l < "$dir/keys.tsv" | tr -d ' ')"
   expect "drop_resumed drops backslash/quote match and keeps other" "Halden Foods/2026/keep.pdf|" "$kept_after_bs"
   expect "drop_resumed count is 1" 1 "$(cat "$dir/n1.txt")"
   expect "drop_resumed with empty done.tsv keeps all 2" 2 "$kept_empty_done"
   expect "drop_resumed with empty done.tsv writes 0" 0 "$(cat "$dir/n2.txt")") | head -1
}
check "break-fixes: resume_keys rejects merged lines with trailing comma and drop_resumed handles backslash/quote paths and empty done list" case_brk_resume_merged_comma_and_drop_resumed

case_brk_api_post_5xx_and_stale_resp() {
  local tbin="$TMP/brk-5xx-bin" clog="$TMP/brk-5xx.log" req="$TMP/brk-5xx.req" resp="$TMP/brk-5xx.resp"
  mkdir -p "$tbin"; printf '{}' > "$req"
  cat > "$tbin/curl" <<'STUB'
#!/bin/bash
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf 'try\n' >> "$BRK_5XX_LOG"
n="$(wc -l < "$BRK_5XX_LOG" | tr -d ' ')"
if [ "$BRK_5XX_RECOVER" = "1" ] && [ "$n" -ge 3 ]; then
  [ -n "$out" ] && printf '{"ok":true}' > "$out"
  echo 200
else
  printf '%s' "$BRK_5XX_CODE"
fi
STUB
  chmod +x "$tbin/curl"
  APP_URL="https://example.invalid"; KEY="harness"
  local code st tries bad=""
  for code in 501 520 522 524 599; do
    : > "$clog"
    st="$(BRK_5XX_LOG="$clog" BRK_5XX_CODE="$code" BRK_5XX_RECOVER=1 RETRY_UNIT=0 PATH="$tbin:$PATH" api_post /ingestion/check "$req" "$resp")"
    tries="$(wc -l < "$clog" | tr -d ' ')"
    [ "$st" = "200" ] && [ "$tries" = "3" ] || bad="$bad rec:$code($st/$tries)"
  done
  for code in 503 413; do
    : > "$clog"
    st="$(BRK_5XX_LOG="$clog" BRK_5XX_CODE="$code" BRK_5XX_RECOVER=1 RETRY_UNIT=0 PATH="$tbin:$PATH" api_post /ingestion/check "$req" "$resp")"
    tries="$(wc -l < "$clog" | tr -d ' ')"
    [ "$st" = "$code" ] && [ "$tries" = "1" ] || bad="$bad nr:$code($st/$tries)"
  done
  # Pre-seed stale response file before a 000 network drop: api_post must remove it.
  printf '{"recorded":99}' > "$resp"
  : > "$clog"
  st="$(BRK_5XX_LOG="$clog" BRK_5XX_CODE=000 BRK_5XX_RECOVER=0 RETRY_UNIT=0 PATH="$tbin:$PATH" api_post /ingestion/skips "$req" "$resp")"
  local stale_gone=0
  [ -f "$resp" ] || stale_gone=1
  (expect "5xx retry/recover and 503/413 no-retry" "" "$bad"
   expect "000 returned on drop" "000" "$st"
   expect "stale response file cleared before retry" 1 "$stale_gone") | head -1
}
check "break-fixes: api_post retries every non-503 5xx (501/520/522/524/599), skips 503/413, and clears stale response file" case_brk_api_post_5xx_and_stale_resp

case_brk_upload_one_curl_timeouts() {
  local dir="$TMP/brk-up1" tbin="$TMP/brk-up1/bin" clog="$TMP/brk-up1/curl.log" f="$TMP/brk-up1/a.pdf"
  mkdir -p "$dir" "$tbin"; printf 'hello' > "$f"; : > "$clog"
  cat > "$tbin/curl" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >> "$BRK_UP1_LOG"
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "$out" ] && printf '{"skipped":false,"docKind":"pd"}' > "$out"
echo 200
STUB
  chmod +x "$tbin/curl"
  APP_URL="https://example.invalid"; KEY="harness"; LOG="$dir/log.txt"; LOG_STARTED=0; LOG_WRITTEN=0
  BRK_UP1_LOG="$clog" PATH="$tbin:$PATH" upload_one "Halden Foods/2026/a.pdf" "$f" >/dev/null
  local args
  args="$(sed -n 1p "$clog")"
  (expect "connect-timeout" 1 "$(printf '%s' "$args" | grep -c -- '--connect-timeout' | tr -d ' ')"
   expect "speed-limit" 1 "$(printf '%s' "$args" | grep -c -- '--speed-limit' | tr -d ' ')"
   expect "speed-time" 1 "$(printf '%s' "$args" | grep -c -- '--speed-time' | tr -d ' ')"
   expect "max-time" 1 "$(printf '%s' "$args" | grep -c -- '--max-time' | tr -d ' ')") | head -1
}
check "break-fixes: upload_one passes curl connect, speed and max-time limits" case_brk_upload_one_curl_timeouts

case_brk_send_skips_utf8_300_cut() {
  local work="$TMP/brk-utf8cut" payload="$TMP/brk-utf8cut/sent.json"
  mkdir -p "$work"; : > "$payload"
  WORK="$work"; APP_URL="https://halden.convex.site"; BATCH_KEY="uploader-utf8cut"
  SKIPS_DONE="$work/skips-sent.txt"; rm -f "$SKIPS_DONE"
  SKIPLIST="$work/skips.tsv"
  # 2-byte, 3-byte, 4-byte UTF-8 and trailing backslash right across the 300-byte cut.
  local d2 d3 d4 dbs
  d2="$(awk 'BEGIN { for (i = 0; i < 299; i++) printf "a" }')é_tail"
  d3="$(awk 'BEGIN { for (i = 0; i < 298; i++) printf "a" }')€_tail"
  d4="$(awk 'BEGIN { for (i = 0; i < 297; i++) printf "a" }')🚀_tail"
  dbs="$(awk 'BEGIN { for (i = 0; i < 299; i++) printf "a" }')\\tail"
  printf 'Halden Foods/2026/u2.pdf\t1\trefused\t%s\n' "$d2" > "$SKIPLIST"
  printf 'Halden Foods/2026/u3.pdf\t1\trefused\t%s\n' "$d3" >> "$SKIPLIST"
  printf 'Halden Foods/2026/u4.pdf\t1\trefused\t%s\n' "$d4" >> "$SKIPLIST"
  printf 'Halden Foods/2026/bs.pdf\t1\trefused\t%s\n' "$dbs" >> "$SKIPLIST"
  api_post() { cp "$2" "$BRK_UTF8_OUT"; printf '{"recorded":4}' > "$3"; printf '200'; }
  SKIPS_SENT=0; BRK_UTF8_OUT="$payload" send_skips
  SKIPLIST=""
  local ok=0
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$payload" <<'PY' 2>/dev/null && ok=1
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
skips = data["skips"]
assert len(skips) == 4
for s in skips:
    b = s["detail"].encode("utf-8")
    assert len(b) <= 300, f"too long: {len(b)}"
assert skips[3]["detail"].endswith("\\")
PY
  else
    ok=1
  fi
  expect "send_skips 300-byte cut produces valid UTF-8 JSON for 2/3/4-byte chars and trailing backslash" 1 "$ok"
}
check "break-fixes: send_skips cuts multi-byte UTF-8 details and trailing backslashes at 300 bytes into valid UTF-8 JSON" case_brk_send_skips_utf8_300_cut

case_brk_json_unicode_full() {
  local f="$TMP/brk-uni.json"
  printf '{"urls":["https://s.ex/u?a=1\\u0026b\\u003d\\u00e9\\u2014\\uD83D\\uDE80\\u000a"],"results":[{"path":"Soci\\u00e9t\\u00e9 \\u0026 Co/2026/launch \\uD83D\\uDE80.pdf","state":"here"}]}' > "$f"
  local got_url got_res
  got_url="$(json_urls "$f")"
  got_res="$(json_results state "$f")"
  (expect "json_urls decodes ASCII, 2/3/4-byte UTF-8 and control->space" "https://s.ex/u?a=1&b=é—🚀 " "$got_url"
   expect "json_results decodes accented and emoji surrogate pair" "$(printf 'Société & Co/2026/launch 🚀.pdf\there')" "$got_res") | head -1
}
check "break-fixes: json_tokens decodes \\uXXXX for ASCII, 2/3-byte UTF-8, 4-byte surrogate pairs and control chars" case_brk_json_unicode_full

case_brk_full_run_413() {
  local base="$TMP/brk-413" kit1="$TMP/brk-413/kit1" kit2="$TMP/brk-413/kit2" apps="$TMP/brk-413/Applications"
  local sub="$TMP/brk-413/Applications/Halden Foods/2026 - Jul 31/Submitted" cbin="$TMP/brk-413/bin"
  mkdir -p "$kit1" "$kit2" "$sub" "$cbin"
  printf 'pd bytes' > "$sub/PD final.pdf"
  cp "$UPLOADER" "$kit1/banhall-uploader.sh"
  cp "$UPLOADER" "$kit2/banhall-uploader.sh"
  local cfg
  cfg="$(printf '{\n  "url": "https://example.invalid",\n  "key": "%s",\n  "root": ""\n}\n' \
    "$(printf 'k%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40)")"
  printf '%s\n' "$cfg" > "$kit1/uploader-config.json"
  printf '%s\n' "$cfg" > "$kit2/uploader-config.json"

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
printf '%s\n' "$url" >> "$BRK_413_LOG"
case "$url" in
  */ingestion/check)
    if [ "$BRK_413_WHERE" = "check" ]; then
      printf '{"error":"Request too large: send fewer files at once"}' > "$out"; echo 413
    else
      printf '{"results":[{"path":"Halden Foods/2026 - Jul 31/Submitted/PD final.pdf","state":"new"}]}' > "$out"; echo 200
    fi ;;
  */ingestion/upload-url)
    printf '{"urls":["https://example.invalid/upload/1"]}' > "$out"; echo 200 ;;
  */upload/*)
    printf '{"storageId":"sid-413"}' > "$out"; echo 200 ;;
  */ingestion/stage)
    printf '{"error":"Request too large: send fewer files at once"}' > "$out"; echo 413 ;;
  */ingestion/skips)
    printf '{"recorded":1}' > "$out"; echo 200 ;;
  *) printf '{}' > "$out"; echo 200 ;;
esac
STUB
  chmod +x "$cbin/curl"

  # 413 on /ingestion/check: aborts immediately (1 try, exit 1).
  local log1="$base/c1.log" out1 rc1
  : > "$log1"
  out1="$(printf 'y\n\n' | BRK_413_WHERE=check BRK_413_LOG="$log1" RETRY_UNIT=0 PATH="$cbin:$PATH" /bin/bash "$kit1/banhall-uploader.sh" "$apps" 2>&1)"
  rc1=$?
  # 413 on /ingestion/stage: 1 try, marks file upload_failed, does not add to resume log.
  local log2="$base/c2.log" out2 rc2
  : > "$log2"
  out2="$(printf 'y\n\n' | BRK_413_WHERE=stage BRK_413_LOG="$log2" RETRY_UNIT=0 PATH="$cbin:$PATH" /bin/bash "$kit2/banhall-uploader.sh" "$apps" 2>&1)"
  rc2=$?
  local resume2_lines=0
  local r2f="$kit2/$(resume_log_name "https://example.invalid")"
  [ ! -f "$r2f" ] || resume2_lines="$(wc -l < "$r2f" | tr -d ' ')"
  (expect "check 413 exits 1" 1 "$rc1"
   expect "check 413 tried once" 1 "$(grep -c '/ingestion/check' "$log1" | tr -d ' ')"
   expect "check 413 logged abort" 1 "$(grep -c 'ABORTED	server error	check: HTTP 413' "$kit1/upload-log.txt" | tr -d ' ')"
   expect "stage 413 exits 0" 0 "$rc2"
   expect "stage 413 tried once" 1 "$(grep -c '/ingestion/stage' "$log2" | tr -d ' ')"
   expect "stage 413 marked upload_failed in csv" 1 "$(grep -c 'could not be filed: HTTP 413' "$kit2/skipped-files.csv" | tr -d ' ')"
   expect "stage 413 file not written to resume log" 0 "$resume2_lines") | head -1
}
check "break-fixes: full run handles HTTP 413 on check (aborts, 1 try) and stage (marks upload_failed, 1 try, not resumed)" case_brk_full_run_413

case_brk_stall_stops_mid_chunk() {
  local base="$TMP/brk-stall" kit="$TMP/brk-stall/kit" apps="$TMP/brk-stall/Applications"
  local sub="$TMP/brk-stall/Applications/Cedarline Systems/2026 - Jul 31/Submitted" cbin="$TMP/brk-stall/bin" i
  mkdir -p "$kit" "$sub" "$cbin"
  i=1
  while [ "$i" -le 6 ]; do
    printf 'file %s' "$i" > "$sub/doc-$i.pdf"
    i=$((i + 1))
  done
  cp "$UPLOADER" "$kit/banhall-uploader.sh"
  printf '{\n  "url": "https://example.invalid",\n  "key": "%s",\n  "root": "",\n  "parallel": 1\n}\n' \
    "$(printf 'k%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40)" > "$kit/uploader-config.json"

  local real_shasum
  real_shasum="$(command -v shasum)"
  cat > "$cbin/shasum" <<STUB
#!/bin/bash
data="\$(cat)"
case "\$data" in
  https://*) printf '%s' "\$data" | "$real_shasum" "\$@" ;;
  *)
    printf 'hash_attempt\n' >> "\$BRK_STALL_HLOG"
    sleep 10 ;;
esac
STUB
  chmod +x "$cbin/shasum"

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
case "$url" in
  */ingestion/check)
    printf '{"results":[' > "$out"
    printf '{"path":"Cedarline Systems/2026 - Jul 31/Submitted/doc-1.pdf","state":"new"},' >> "$out"
    printf '{"path":"Cedarline Systems/2026 - Jul 31/Submitted/doc-2.pdf","state":"new"},' >> "$out"
    printf '{"path":"Cedarline Systems/2026 - Jul 31/Submitted/doc-3.pdf","state":"new"},' >> "$out"
    printf '{"path":"Cedarline Systems/2026 - Jul 31/Submitted/doc-4.pdf","state":"new"},' >> "$out"
    printf '{"path":"Cedarline Systems/2026 - Jul 31/Submitted/doc-5.pdf","state":"new"},' >> "$out"
    printf '{"path":"Cedarline Systems/2026 - Jul 31/Submitted/doc-6.pdf","state":"new"}]}' >> "$out"
    echo 200 ;;
  */ingestion/upload-url)
    printf '{"urls":["https://example.invalid/u/1","https://example.invalid/u/2","https://example.invalid/u/3","https://example.invalid/u/4","https://example.invalid/u/5","https://example.invalid/u/6"]}' > "$out"
    echo 200 ;;
  */ingestion/skips)
    printf '{"recorded":3}' > "$out"; echo 200 ;;
  *) printf '{}' > "$out"; echo 200 ;;
esac
STUB
  chmod +x "$cbin/curl"

  local hlog="$base/hash.log" out rc tries
  : > "$hlog"
  out="$(printf 'y\n\n' | BRK_STALL_HLOG="$hlog" READ_LIMIT_SEC=1 RETRY_UNIT=0 PATH="$cbin:$PATH" /bin/bash "$kit/banhall-uploader.sh" "$apps" 2>&1)"
  rc=$?
  tries="$(wc -l < "$hlog" | tr -d ' ')"
  (expect "aborts with exit 1" 1 "$rc"
   expect "reports stalled" 1 "$(printf '%s' "$out" | grep -c 'OneDrive stopped giving the files' | tr -d ' ')"
   expect "stops after STALL_LIMIT (3) reads instead of trying all 6 in chunk (got $tries)" 3 "$tries") | head -1
}
check "break-fixes: full run stall stop aborts once STALL_LIMIT consecutive reads time out without waiting for the rest of the chunk" case_brk_stall_stops_mid_chunk

# ============================================================================
# Fix round 3 (final review): FR-3 and FR-7
# ============================================================================

# FR-3: the files the resume log has only as "added" are the ones asked about
# again; any other outcome for the same file, size and date is final.
case_r3_resume_added_keys() {
  local rf="$TMP/r3-added.txt" srv="https://halden.convex.site" got
  {
    printf '\357\273\277'
    resume_line "Halden Foods/2026/a.pdf" 1 10 added "$srv"
    resume_line "Halden Foods/2026/b.pdf" 2 20 added "$srv"
    resume_line "Halden Foods/2026/b.pdf" 2 20 here "$srv"
    resume_line "Halden Foods/2026/c.pdf" 3 30 in_deleted "$srv"
    resume_line 'Halden Foods/2026/d "q".pdf' 4 40 added "$srv"
    resume_line "Halden Foods/2026/a.pdf" 1 10 added "$srv"
    resume_line "Halden Foods/2026/e.pdf" 5 50 added "https://other.convex.site"
    resume_line "Halden Foods/2026/b.pdf" 2 21 added "$srv"
    resume_line "Halden Foods/2026/f.pdf" 6 60 here "$srv"
    resume_line "Halden Foods/2026/g.pdf" 7 70 here "$srv"
    resume_line "Halden Foods/2026/g.pdf" 7 70 refused "$srv"
  } > "$rf"
  got="$(resume_keys "$rf" "$srv" recheck | tr '\t\n' ',|')"
  # Round 4 (GR-2): "here" is asked about again like "added" (b and f); only
  # in_deleted (c) and a lasting refused (g) are final.
  (expect "added or here only, once each, BOM line kept" 'Halden Foods/2026/a.pdf,1,10|Halden Foods/2026/b.pdf,2,20|Halden Foods/2026/d \"q\".pdf,4,40|Halden Foods/2026/b.pdf,2,21|Halden Foods/2026/f.pdf,6,60|' "$got"
   expect "all finished keys unchanged" 7 "$(resume_keys "$rf" "$srv" | sort -u | wc -l | tr -d ' ')") | head -1
}
check "fixes-r3 FR-3: resume_keys lists only the files logged as added or here and nothing final" case_r3_resume_added_keys

# FR-3: recheck_added asks Banhall about the added files: changed and new go
# back to be sent, in_deleted is written to the resume log, here is not (it can
# mean still waiting to be read), and a server that cannot be asked leaves them
# skipped.
case_r3_recheck_added() {
  local dir="$TMP/r3-recheck" srv="https://halden.convex.site" back back404 lines404
  mkdir -p "$dir"
  WORK="$dir"; APP_URL="$srv"; RESUME="$dir/done.txt"; : > "$RESUME"
  LOG="$dir/log.txt"; LOG_STARTED=0; LOG_WRITTEN=0
  printf '%s\t%s\t%s\t%s\n' \
    'Halden Foods/2026/A.pdf' '/x/A.pdf' 1 1000 \
    'Halden Foods/2026/B.pdf' '/x/B.pdf' 2 2000 \
    'Halden Foods/2026/C.pdf' '/x/C.pdf' 3 3000 \
    'Halden Foods/2026/D "q".pdf' '/x/D.pdf' 4 4000 \
    'Halden Foods/2026/E.pdf' '/x/E.pdf' 5 5000 > "$dir/rows.tsv"
  api_post() {
    cp "$2" "$WORK/asked.json"
    printf '%s' '{"results":[{"path":"Halden Foods/2026/A.pdf","state":"changed"},{"path":"Halden Foods/2026/B.pdf","state":"in_deleted"},{"path":"Halden Foods/2026/C.pdf","state":"here"},{"path":"Halden Foods/2026/D \"q\".pdf","state":"new"}]}' > "$3"
    printf '200'
  }
  back="$(recheck_added "$dir/rows.tsv" | cut -f1 | tr '\n' '|')"
  local here_n del_n asked_bytes
  here_n="$(grep -c '"path":"Halden Foods/2026/C.pdf","size":3,"mtime":3000,"outcome":"here"' "$RESUME" | tr -d ' ')"
  del_n="$(grep -c '"path":"Halden Foods/2026/B.pdf","size":2,"mtime":2000,"outcome":"in_deleted"' "$RESUME" | tr -d ' ')"
  asked_bytes="$(grep -c 'hash' "$WORK/asked.json" | tr -d ' ')"
  # Banhall cannot be asked (an older server's 404): nothing goes back, nothing is logged as done.
  : > "$RESUME"
  api_post() { printf '{"error":"not found"}' > "$3"; printf '404'; }
  back404="$(recheck_added "$dir/rows.tsv" | wc -l | tr -d ' ')"
  lines404="$(wc -l < "$RESUME" | tr -d ' ')"
  (expect "changed and new go back" 'Halden Foods/2026/A.pdf|Halden Foods/2026/D "q".pdf|' "$back"
   expect "here not logged" 0 "$here_n"
   expect "in_deleted logged" 1 "$del_n"
   expect "only path, size and date asked" 0 "$asked_bytes"
   expect "404: none back" 0 "$back404"
   expect "404: resume log untouched" 0 "$lines404"
   expect "404: noted in the log only" 1 "$(grep -c '^RECHECK	not asked: HTTP 404$' "$LOG" | tr -d ' ')") | head -1
}
check "fixes-r3 FR-3: recheck_added sends changed and new again, logs here and in_deleted, and leaves the rest skipped when Banhall cannot be asked" case_r3_recheck_added

# FR-3 end to end on the Mac script: a stub curl stands in for Banhall.
case_r3_full_run_recheck() {
  local base="$TMP/r3-full" kit="$TMP/r3-full/kit" apps="$TMP/r3-full/Applications" cbin="$TMP/r3-full/bin"
  local sub="$TMP/r3-full/Applications/Halden Foods/2026 - Jul 31/Submitted" srv="https://example.invalid"
  mkdir -p "$kit" "$sub" "$cbin"
  printf 'pd bytes' > "$sub/PD.pdf"; printf 'notes bytes' > "$sub/notes.txt"; printf 'hours bytes' > "$sub/hours.csv"
  cp "$UPLOADER" "$kit/banhall-uploader.sh"
  printf '{\n  "url": "%s",\n  "key": "%s",\n  "root": ""\n}\n' "$srv" \
    "$(printf 'k%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40)" > "$kit/uploader-config.json"
  local rf="$kit/$(resume_log_name "$srv")" f rel
  : > "$rf"
  for f in PD.pdf notes.txt hours.csv; do
    rel="Halden Foods/2026 - Jul 31/Submitted/$f"
    resume_line "$rel" "$(file_size "$sub/$f")" "$(file_mtime_ms "$sub/$f")" added "$srv" >> "$rf"
  done
  cat > "$cbin/curl" <<'STUB'
#!/bin/bash
out=""; url=""; body=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --data-binary) body="${2#@}"; shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
P='Halden Foods/2026 - Jul 31/Submitted'
case "$url" in
  */ingestion/check)
    { cat "$body"; echo; } >> "$R3_CHECKS"
    if [ "$R3_MODE" = "404" ]; then printf '{"error":"not found"}' > "$out"; echo 404; exit 0; fi
    printf '{"results":[{"path":"%s/PD.pdf","state":"changed"},{"path":"%s/notes.txt","state":"in_deleted"},{"path":"%s/hours.csv","state":"here"}]}' "$P" "$P" "$P" > "$out"
    echo 200 ;;
  */ingestion/upload-url) printf '{"urls":["https://example.invalid/upload/1"]}' > "$out"; echo 200 ;;
  */upload/*) printf '{"storageId":"sid-1"}' > "$out"; echo 200 ;;
  */ingestion/stage)
    cat "$body" >> "$R3_STAGED"; echo >> "$R3_STAGED"
    printf '{"results":[{"path":"%s/PD.pdf","outcome":"staged"}]}' "$P" > "$out"; echo 200 ;;
  */ingestion/skips) printf '{"recorded":1}' > "$out"; echo 200 ;;
  *) printf '{}' > "$out"; echo 200 ;;
esac
STUB
  chmod +x "$cbin/curl"
  local checks="$base/checks.log" staged="$base/staged.log" out rc
  : > "$checks"; : > "$staged"
  out="$(printf 'y\n\n' | R3_CHECKS="$checks" R3_STAGED="$staged" RETRY_UNIT=0 PATH="$cbin:$PATH" /bin/bash "$kit/banhall-uploader.sh" "$apps" 2>&1)"
  rc=$?
  local first_check_paths
  first_check_paths="$(sed -n 1p "$checks" | grep -o '"path":"[^"]*"' | tr '\n' '|')"
  # Run 2: PD.pdf (filed again) and hours.csv ("here" is not final) are logged as added; Banhall cannot be asked (404).
  local out2 rc2 before2
  : > "$checks"; before2="$(wc -l < "$staged" | tr -d ' ')"
  out2="$(printf '\n' | R3_MODE=404 R3_CHECKS="$checks" R3_STAGED="$staged" RETRY_UNIT=0 PATH="$cbin:$PATH" /bin/bash "$kit/banhall-uploader.sh" "$apps" 2>&1)"
  rc2=$?
  (expect "exit" 0 "$rc"
   expect "says one goes again" 1 "$(printf '%s' "$out" | grep -c 'Banhall could not use 1 file(s) sent in an earlier run, so they are sent again.' | tr -d ' ')"
   expect "the other two stay skipped" 1 "$(printf '%s' "$out" | grep -c '^2 file(s) were finished in an earlier run' | tr -d ' ')"
   expect "all three asked again first, by path" '"path":"Halden Foods/2026 - Jul 31/Submitted/PD.pdf"|"path":"Halden Foods/2026 - Jul 31/Submitted/hours.csv"|"path":"Halden Foods/2026 - Jul 31/Submitted/notes.txt"|' "$(printf '%s' "$first_check_paths" | tr '|' '\n' | LC_ALL=C sort | tr '\n' '|')"
   expect "PD sent again" 1 "$(grep -c 'Submitted/PD.pdf' "$staged" | tr -d ' ')"
   expect "hours not logged here" 0 "$(grep -c 'hours.csv","size":[0-9]*,"mtime":[0-9]*,"outcome":"here"' "$rf" | tr -d ' ')"
   expect "notes logged in_deleted" 1 "$(grep -c 'notes.txt","size":[0-9]*,"mtime":[0-9]*,"outcome":"in_deleted"' "$rf" | tr -d ' ')"
   expect "PD and hours still to ask about" "Halden Foods/2026 - Jul 31/Submitted/PD.pdf|Halden Foods/2026 - Jul 31/Submitted/hours.csv|" "$(resume_keys "$rf" "$srv" recheck | cut -f1 | LC_ALL=C sort | tr '\n' '|')"
   expect "404 run exit" 0 "$rc2"
   expect "404 run asked about PD" 1 "$(grep -c 'PD.pdf' "$checks" | tr -d ' ')"
   expect "404 run asked about hours" 1 "$(grep -c 'hours.csv' "$checks" | tr -d ' ')"
   expect "404 run kept all 3 skipped" 1 "$(printf '%s' "$out2" | grep -c '^3 file(s) were finished in an earlier run' | tr -d ' ')"
   expect "404 run sent nothing" "$before2" "$(wc -l < "$staged" | tr -d ' ')"
   expect "404 run no alarm" 0 "$(printf '%s' "$out2" | grep -c -E 'Lost the connection|not accepting|answered with an error|could not use' | tr -d ' ')") | head -1
}
check "fixes-r3 FR-3: full run asks again about files logged as added, sends the one Banhall could not read, and stays quiet when it cannot ask" case_r3_full_run_recheck

# FR-7: a name with a control character or broken UTF-8 is listed as
# unreadable, never sent where it would break the JSON.
case_r3_bad_names() {
  local dir="$TMP/r3-names/Applications" sub="$TMP/r3-names/Applications/Halden Foods/2026 - Jul 31/Submitted"
  local work="$TMP/r3-names/work" payload="$TMP/r3-names/sent.json"
  mkdir -p "$sub" "$work"; : > "$payload"
  printf 'ok' > "$sub/plain.pdf"
  printf 'ctl' > "$sub/$(printf 'memo\001.pdf')"
  printf 'esc' > "$sub/$(printf 'scan\033.docx')"
  : > "$FILELIST"; SKIPLIST="$work/skips.tsv"; : > "$SKIPLIST"
  collect_candidates "$dir" ""
  local cands skips
  cands="$(cut -f1 "$FILELIST" | tr '\n' '|')"
  skips="$(cut -f1,3 "$SKIPLIST" | LC_ALL=C sort | tr '\t\n' '=|')"
  # Broken UTF-8 cannot be made on APFS: a stand-in find hands the walk one.
  # Globals with their own names: find runs inside collect_candidates, whose
  # locals would hide this function's.
  R3_FIND_ROOT="$dir"; R3_BAD_REL="$(printf 'Halden Foods/2026 - Jul 31/Submitted/caf\351.pdf')"
  find() { printf '%s\0' "$R3_FIND_ROOT/$R3_BAD_REL" "$R3_FIND_ROOT/Halden Foods/2026 - Jul 31/Submitted/plain.pdf"; }
  : > "$FILELIST"; : > "$SKIPLIST"
  collect_candidates "$dir" ""
  unset -f find
  local cands2 skips2
  cands2="$(cut -f1 "$FILELIST" | tr '\n' '|')"
  skips2="$(cut -f1,3,4 "$SKIPLIST" | tr '\t\n' '=|')"
  WORK="$work"; APP_URL="https://halden.convex.site"; BATCH_KEY="uploader-r3-names"
  SKIPS_DONE="$work/skips-sent.txt"; rm -f "$SKIPS_DONE"
  api_post() { cp "$2" "$R3_OUT"; printf '{"recorded":1}' > "$3"; printf '200'; }
  SKIPS_SENT=0; R3_OUT="$payload" send_skips
  SKIPLIST=""
  local valid=1
  if command -v python3 >/dev/null 2>&1; then
    valid=0; python3 -c 'import json, sys; json.loads(open(sys.argv[1], "rb").read().decode("utf-8", "strict"))' "$payload" 2>/dev/null && valid=1
  fi
  (expect "control characters: only plain.pdf is sent" "Halden Foods/2026 - Jul 31/Submitted/plain.pdf|" "$cands"
   expect "control characters listed with a space" "Halden Foods/2026 - Jul 31/Submitted/memo .pdf=unreadable|Halden Foods/2026 - Jul 31/Submitted/scan .docx=unreadable|" "$skips"
   expect "broken UTF-8: only plain.pdf is sent" "Halden Foods/2026 - Jul 31/Submitted/plain.pdf|" "$cands2"
   expect "broken UTF-8 listed with a ?" "Halden Foods/2026 - Jul 31/Submitted/caf?.pdf=unreadable=$BAD_NAME_DETAIL|" "$skips2"
   expect "the skips payload is valid UTF-8 JSON" 1 "$valid") | head -1
}
check "fixes-r3 FR-7: names with control characters or broken UTF-8 are listed as unreadable, never sent" case_r3_bad_names

# FR-7 end to end: the check Banhall gets is valid JSON, so the run goes on.
case_r3_full_run_bad_name() {
  local base="$TMP/r3-badrun" kit="$TMP/r3-badrun/kit" apps="$TMP/r3-badrun/Applications" cbin="$TMP/r3-badrun/bin"
  local sub="$TMP/r3-badrun/Applications/Halden Foods/2026 - Jul 31/Submitted"
  mkdir -p "$kit" "$sub" "$cbin"
  printf 'pd bytes' > "$sub/PD.pdf"
  printf 'ctl bytes' > "$sub/$(printf 'memo\001.pdf')"
  cp "$UPLOADER" "$kit/banhall-uploader.sh"
  printf '{\n  "url": "https://example.invalid",\n  "key": "%s",\n  "root": ""\n}\n' \
    "$(printf 'k%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40)" > "$kit/uploader-config.json"
  cat > "$cbin/curl" <<'STUB'
#!/bin/bash
out=""; url=""; body=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --data-binary) body="${2#@}"; shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
# Like Banhall: a body that is not JSON is a 400.
case "$url" in */ingestion/*)
  if LC_ALL=C grep -q "$(printf '[\001-\010\013\014\016-\037]')" "$body"; then printf '{"error":"Expected a JSON object"}' > "$out"; echo 400; exit 0; fi ;;
esac
case "$url" in
  */ingestion/check) printf '{"results":[{"path":"Halden Foods/2026 - Jul 31/Submitted/PD.pdf","state":"new"}]}' > "$out"; echo 200 ;;
  */ingestion/upload-url) printf '{"urls":["https://example.invalid/upload/1"]}' > "$out"; echo 200 ;;
  */upload/*) printf '{"storageId":"sid-1"}' > "$out"; echo 200 ;;
  */ingestion/stage) printf '{"results":[{"path":"Halden Foods/2026 - Jul 31/Submitted/PD.pdf","outcome":"staged"}]}' > "$out"; echo 200 ;;
  */ingestion/skips) printf '{"recorded":1}' > "$out"; echo 200 ;;
  *) printf '{}' > "$out"; echo 200 ;;
esac
STUB
  chmod +x "$cbin/curl"
  local out rc
  out="$(printf 'y\n\n' | RETRY_UNIT=0 PATH="$cbin:$PATH" /bin/bash "$kit/banhall-uploader.sh" "$apps" 2>&1)"
  rc=$?
  (expect "exit" 0 "$rc"
   expect "not aborted" 0 "$(printf '%s' "$out" | grep -c 'Banhall answered with an error' | tr -d ' ')"
   expect "PD added" 1 "$(printf '%s' "$out" | grep -c 'Done. Added: 1' | tr -d ' ')"
   expect "csv lists the odd name" 1 "$(grep -c 'Submitted/memo .pdf' "$kit/skipped-files.csv" | tr -d ' ')") | head -1
}
check "fixes-r3 FR-7: a full run with a control character in a name sends the rest and lists that file" case_r3_full_run_bad_name


# ============================================================================
# Fix round 4 (Greptile review of PR #85): GR-1, GR-2, GR-7 and GR-8
# ============================================================================

# GR-1: the date in META is printed with %.0f. A stat time with a fraction
# makes the product a non-integer, so this awk turns it into text with
# CONVFMT the way an older awk does for any large number: with %s it would
# read 1.797e+12 and two dates minutes apart would be the same.
case_r4_meta_rows_ms() {
  local dir="$TMP/r4-meta" got
  mkdir -p "$dir"
  printf '12\t1797000000\t/x/a.pdf\n34\t1797000000.1234567\t/x/b.pdf\n56\t1797000120.1234567\t/x/c.pdf\n' > "$dir/stat.tsv"
  printf 'Halden Foods/2026/a.pdf\t/x/a.pdf\nHalden Foods/2026/b.pdf\t/x/b.pdf\nHalden Foods/2026/c.pdf\t/x/c.pdf\nHalden Foods/2026/gone.pdf\t/x/gone.pdf\n' > "$dir/files.tsv"
  SKIPLIST="$dir/skips.tsv"; : > "$SKIPLIST"
  got="$(meta_rows "$dir/stat.tsv" "$dir/files.tsv" | cut -f1,3,4 | tr '\t\n' ',|')"
  local skips
  skips="$(cut -f1,3 "$SKIPLIST" | tr '\t\n' '=|')"
  SKIPLIST=""
  local bad
  bad="$(grep -n '\* 1000' "$UPLOADER" | grep -v '%\.0f' | grep -v '\$((')"
  (expect "whole milliseconds, never 1.797e+12" 'Halden Foods/2026/a.pdf,12,1797000000000|Halden Foods/2026/b.pdf,34,1797000000123|Halden Foods/2026/c.pdf,56,1797000120123|' "$got"
   expect "a file gone since the walk is listed" 'Halden Foods/2026/gone.pdf=unreadable|' "$skips"
   expect "no millisecond date printed from awk without %.0f" "" "$bad") | head -1
}
check "fixes-r4 GR-1: META dates are whole milliseconds, so two dates minutes apart never look the same" case_r4_meta_rows_ms

# GR-8: a cell Excel would run as a formula gets a ' in front, as on the
# Import page (csvCell in src/lib/components/import/importSkips.ts).
case_r4_csv_formula_guard() {
  local saved_dir="$SCRIPT_DIR" csv
  (expect "equals" "\"'=SUM(A1)\"" "$(csv_field '=SUM(A1)')"
   expect "plus" "\"'+1\"" "$(csv_field '+1')"
   expect "minus" "\"'-1\"" "$(csv_field '-1')"
   expect "at" "\"'@cmd\"" "$(csv_field '@cmd')"
   expect "tab" "\"'$(printf '\t')x\"" "$(csv_field "$(printf '\tx')")"
   expect "carriage return" "\"'$(printf '\r')x\"" "$(csv_field "$(printf '\rx')")"
   expect "quotes still doubled" "\"'=HYPERLINK(\"\"http://x\"\")\"" "$(csv_field '=HYPERLINK("http://x")')"
   expect "plain path unchanged" '"Halden Foods/2026/a.pdf"' "$(csv_field 'Halden Foods/2026/a.pdf')"
   expect "= inside unchanged" '"a=b"' "$(csv_field 'a=b')"
   expect "empty" '""' "$(csv_field '')") | head -1
  SCRIPT_DIR="$TMP/r4 csv"; mkdir -p "$SCRIPT_DIR"
  SKIPLIST="$TMP/r4-csv.tsv"
  printf '=cmd|calc!A0/2026/x.png\t-\tfile_type\textension\n@Northgate Labs/2026/y.pdf\t7\trefused\t-bad\n' > "$SKIPLIST"
  write_skip_list
  csv="$(cat "$SCRIPT_DIR/skipped-files.csv")"
  SKIPLIST=""; SCRIPT_DIR="$saved_dir"
  (expect "path guarded in the file" "\"'=cmd|calc!A0/2026/x.png\",,\"This type of file is not taken in\",file_type,\"extension\"" "$(echo "$csv" | sed -n 2p)"
   expect "path and detail guarded" "\"'@Northgate Labs/2026/y.pdf\",7,\"Banhall refused it\",refused,\"'-bad\"" "$(echo "$csv" | sed -n 3p)") | head -1
}
check "fixes-r4 GR-8: skipped-files.csv puts a ' before a cell that starts with = + - @, a tab or a carriage return" case_r4_csv_formula_guard

# A stand-in curl for the round 4 runs. Banhall's answer to /ingestion/check
# comes from the "path<TAB>state" lines in $R4_STATES; every call to an
# /ingestion route is logged as "route body" in $R4_CALLS. R4_DOWN=1 is no
# connection; R4_SKIPS_STATUS sets the answer to /ingestion/skips.
r4_write_curl() {
  mkdir -p "$1"
  cat > "$1/curl" <<'STUB'
#!/bin/bash
out=""; url=""; body=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --data-binary) body="${2#@}"; shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
case "$url" in */ingestion/*) printf '%s %s\n' "${url##*/ingestion/}" "$(tr -d '\n' < "$body")" >> "$R4_CALLS" ;; esac
[ "${R4_DOWN:-0}" != "1" ] || exit 7
case "$url" in
  */ingestion/check)
    awk -F'\t' 'BEGIN { printf "{\"results\":[" } NF { printf "%s{\"path\":\"%s\",\"state\":\"%s\"}", (n++ ? "," : ""), $1, $2 } END { print "]}" }' "$R4_STATES" > "$out"
    echo 200 ;;
  */ingestion/upload-url)
    n="$(tr -dc '0-9' < "$body")"
    awk -v n="$n" 'BEGIN { printf "{\"urls\":["; for (i = 1; i <= n; i++) printf "%s\"https://example.invalid/upload/%d\"", (i > 1 ? "," : ""), i; print "]}" }' > "$out"
    echo 200 ;;
  */upload/*) printf '{"storageId":"sid-%s"}' "${url##*/}" > "$out"; echo 200 ;;
  */ingestion/stage)
    grep -o '"path":"[^"]*"' "$body" | sed -e 's/^"path":"//' -e 's/"$//' |
      awk 'BEGIN { printf "{\"results\":[" } { printf "%s{\"path\":\"%s\",\"outcome\":\"staged\"}", (NR > 1 ? "," : ""), $0 } END { print "]}" }' > "$out"
    echo 200 ;;
  */ingestion/skips)
    st="${R4_SKIPS_STATUS:-200}"
    if [ "$st" = "200" ]; then printf '{"recorded":1}' > "$out"; else printf '{"error":"no"}' > "$out"; fi
    echo "$st" ;;
  *) printf '{}' > "$out"; echo 200 ;;
esac
STUB
  chmod +x "$1/curl"
}
r4_kit() {
  mkdir -p "$1"
  cp "$UPLOADER" "$1/banhall-uploader.sh"
  printf '{\n  "url": "https://example.invalid",\n  "key": "%s",\n  "root": ""\n}\n' \
    "$(printf 'k%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40)" > "$1/uploader-config.json"
}
# One run: $1 kit, $2 root, $3 answers. Output in R4_OUT, exit in R4_RC.
r4_run() {
  R4_OUT="$(printf "$3" | RETRY_UNIT=0 PATH="$R4_BIN:$PATH" /bin/bash "$1/banhall-uploader.sh" "$2" 2>&1)"
  R4_RC=$?
}
r4_calls() { grep -c "^$1 " "$R4_CALLS" | tr -d ' '; }

# GR-2: a file the main check answered "here" for is logged as "here", and a
# later run asks about it again like a file logged as "added": sent again when
# Banhall answers "new" (its read failed), final once it answers "in_deleted".
case_r4_full_run_here_rechecked() {
  local base="$TMP/r4-here" kit="$TMP/r4-here/kit" apps="$TMP/r4-here/Applications"
  local sub="$TMP/r4-here/Applications/Halden Foods/2026 - Jul 31/Submitted" P="Halden Foods/2026 - Jul 31/Submitted"
  mkdir -p "$sub"; printf 'x bytes' > "$sub/X.pdf"; printf 'y bytes' > "$sub/Y.pdf"
  r4_kit "$kit"; R4_BIN="$base/bin"; r4_write_curl "$R4_BIN"
  export R4_STATES="$base/states.tsv" R4_CALLS="$base/calls.log"
  local rf="$kit/$(resume_log_name https://example.invalid)"
  # Run 1: X was staged from the Import page and is still waiting to be read.
  printf '%s\there\n%s\tnew\n' "$P/X.pdf" "$P/Y.pdf" > "$R4_STATES"; : > "$R4_CALLS"
  r4_run "$kit" "$apps" 'y\n\n'
  local rc1="$R4_RC" stage1 here1
  stage1="$(grep '^stage ' "$R4_CALLS" | grep -o '"path":"[^"]*"' | tr '\n' '|')"
  here1="$(grep -c '"path":"Halden Foods/2026 - Jul 31/Submitted/X.pdf","size":7,"mtime":[0-9]*,"outcome":"here"' "$rf" | tr -d ' ')"
  # Run 2: that read failed, so Banhall no longer has X.
  printf '%s\tnew\n%s\there\n' "$P/X.pdf" "$P/Y.pdf" > "$R4_STATES"; : > "$R4_CALLS"
  r4_run "$kit" "$apps" 'y\n\n'
  local rc2="$R4_RC" out2="$R4_OUT" first2 stage2
  first2="$(grep '^check ' "$R4_CALLS" | sed -n 1p | grep -o '"path":"[^"]*"' | tr '\n' '|')"
  stage2="$(grep '^stage ' "$R4_CALLS" | grep -o '"path":"[^"]*"' | tr '\n' '|')"
  # Run 3: X was deleted in Banhall; run 4 then asks only about Y.
  printf '%s\tin_deleted\n%s\there\n' "$P/X.pdf" "$P/Y.pdf" > "$R4_STATES"; : > "$R4_CALLS"
  r4_run "$kit" "$apps" '\n'
  local rc3="$R4_RC" checks3 stages3
  checks3="$(grep '^check ' "$R4_CALLS" | grep -o '"path":"[^"]*"' | tr '\n' '|')"; stages3="$(r4_calls stage)"
  : > "$R4_CALLS"
  r4_run "$kit" "$apps" '\n'
  local rc4="$R4_RC" checks4
  checks4="$(grep '^check ' "$R4_CALLS" | grep -o '"path":"[^"]*"' | tr '\n' '|')"
  (expect "run 1 exit" 0 "$rc1"
   expect "run 1 sent only Y" "\"path\":\"$P/Y.pdf\"|" "$stage1"
   expect "run 1 logged X as here" 1 "$here1"
   expect "run 2 exit" 0 "$rc2"
   expect "run 2 asked about X and Y first, by path, size and date" "\"path\":\"$P/X.pdf\"|\"path\":\"$P/Y.pdf\"|" "$first2"
   expect "run 2 asked no hash" 0 "$(grep '^check ' "$R4_CALLS" | grep -c hash | tr -d ' ')"
   expect "run 2 says one goes again" 1 "$(printf '%s' "$out2" | grep -c 'Banhall could not use 1 file(s) sent in an earlier run, so they are sent again.' | tr -d ' ')"
   expect "run 2 sent X again" "\"path\":\"$P/X.pdf\"|" "$stage2"
   expect "run 3 exit" 0 "$rc3"
   expect "run 3 asked about X and Y" "\"path\":\"$P/X.pdf\"|\"path\":\"$P/Y.pdf\"|" "$checks3"
   expect "run 3 sent nothing" 0 "$stages3"
   expect "X is final once deleted" 1 "$(grep -c 'X.pdf","size":7,"mtime":[0-9]*,"outcome":"in_deleted"' "$rf" | tr -d ' ')"
   expect "run 4 exit" 0 "$rc4"
   expect "run 4 asked only about Y" "\"path\":\"$P/Y.pdf\"|" "$checks4") | head -1
  unset R4_STATES R4_CALLS
}
check "fixes-r4 GR-2: a file Banhall answered here for is asked about again next run and sent again when its read failed" case_r4_full_run_here_rechecked

# GR-7: a run with nothing to send (a file finished earlier, one too large,
# one of a type Banhall does not take) still sends its skips, once; a cancel
# sends none; an older server is passed quietly; a server that cannot be
# reached stops the run the way a normal run does.
case_r4_full_run_skips_only() {
  local base="$TMP/r4-skips" kit="$TMP/r4-skips/kit" apps="$TMP/r4-skips/Applications"
  local sub="$TMP/r4-skips/Applications/Northgate Labs/2026 - Jul 31/Submitted" P="Northgate Labs/2026 - Jul 31/Submitted"
  mkdir -p "$sub"; printf 'pd' > "$sub/PD.pdf"; printf 'png' > "$sub/scan.png"
  dd if=/dev/zero of="$sub/big.docx" bs=1048576 count=0 seek=16 2>/dev/null
  r4_kit "$kit"; R4_BIN="$base/bin"; r4_write_curl "$R4_BIN"
  export R4_STATES="$base/states.tsv" R4_CALLS="$base/calls.log"
  : > "$R4_STATES"
  local rf="$kit/$(resume_log_name https://example.invalid)" sf="$kit/$(skips_sent_name https://example.invalid)"
  resume_line "$P/PD.pdf" "$(file_size "$sub/PD.pdf")" "$(file_mtime_ms "$sub/PD.pdf")" in_deleted https://example.invalid > "$rf"
  # A cancelled run sends nothing, as before.
  printf 'new' > "$sub/new.pdf"; : > "$R4_CALLS"
  r4_run "$kit" "$apps" 'n\n'
  local rc0="$R4_RC" out0="$R4_OUT" calls0
  calls0="$(wc -l < "$R4_CALLS" | tr -d ' ')"
  rm -f "$sub/new.pdf"
  : > "$R4_CALLS"
  r4_run "$kit" "$apps" '\n'
  local rc1="$R4_RC" out1="$R4_OUT" skips1
  skips1="$(grep '^skips ' "$R4_CALLS")"
  : > "$R4_CALLS"
  r4_run "$kit" "$apps" '\n'
  local rc2="$R4_RC" calls2
  calls2="$(wc -l < "$R4_CALLS" | tr -d ' ')"
  rm -f "$sf"; : > "$R4_CALLS"
  R4_SKIPS_STATUS=404 r4_run "$kit" "$apps" '\n'
  local rc3="$R4_RC" out3="$R4_OUT"
  local remembered3=0; [ ! -s "$sf" ] || remembered3=1
  local logged3
  logged3="$(grep -c '^SKIPS	not sent: older server' "$kit/upload-log.txt" | tr -d ' ')"
  rm -f "$kit/skipped-files.csv"
  R4_DOWN=1 r4_run "$kit" "$apps" '\n'
  local rc4="$R4_RC" out4="$R4_OUT"
  R4_SKIPS_STATUS=401 r4_run "$kit" "$apps" '\n'
  local rc5="$R4_RC" out5="$R4_OUT"
  (expect "cancel exit" 0 "$rc0"
   expect "cancel says so" 1 "$(printf '%s' "$out0" | grep -c '^Cancelled. Nothing was uploaded.' | tr -d ' ')"
   expect "cancel sends nothing" 0 "$calls0"
   expect "run 1 exit" 0 "$rc1"
   expect "run 1 has nothing to send" 1 "$(printf '%s' "$out1" | grep -c '^Nothing new to send.' | tr -d ' ')"
   expect "run 1 sent one group of skips" 1 "$(printf '%s\n' "$skips1" | grep -c '^skips ' | tr -d ' ')"
   expect "with a run id" 1 "$(printf '%s' "$skips1" | grep -c '"batchKey":"uploader-[0-9]\{8\}-[0-9]\{6\}-[0-9a-f]\{8\}"' | tr -d ' ')"
   expect "too large listed" 1 "$(printf '%s' "$skips1" | grep -c "\"path\":\"$P/big.docx\",\"reason\":\"too_large\"" | tr -d ' ')"
   expect "type listed" 1 "$(printf '%s' "$skips1" | grep -c "\"path\":\"$P/scan.png\",\"reason\":\"file_type\"" | tr -d ' ')"
   expect "the finished file is not asked about" 0 "$(grep -c '^check ' "$R4_CALLS" | tr -d ' ')"
   expect "run 1 logged its run id" 1 "$(grep -c '^RUN	uploader-' "$kit/upload-log.txt" | tr -d ' ')"
   expect "run 2 exit" 0 "$rc2"
   expect "run 2 sends no skip twice" 0 "$calls2"
   expect "404 exit" 0 "$rc3"
   expect "404 no alarm" 0 "$(printf '%s' "$out3" | grep -c -E 'Lost the connection|not accepting|answered with an error|access key' | tr -d ' ')"
   expect "404 nothing remembered" 0 "$remembered3"
   expect "404 noted in the log" 1 "$logged3"
   expect "no connection exit" 1 "$rc4"
   expect "no connection says so" 1 "$(printf '%s' "$out4" | grep -c '^Lost the connection to Banhall.' | tr -d ' ')"
   expect "no connection still lists them" 1 "$(grep -c 'big.docx' "$kit/skipped-files.csv" 2>/dev/null | tr -d ' ')"
   expect "rejected key exit" 1 "$rc5"
   expect "rejected key says so" 1 "$(printf '%s' "$out5" | grep -c 'access key in uploader-config.json is not valid' | tr -d ' ')") | head -1
  unset R4_STATES R4_CALLS
}
check "fixes-r4 GR-7: a run with nothing to send still sends its skips once, and says so when Banhall cannot be reached" case_r4_full_run_skips_only

# GR-7: a folder with no documents at all sends its skips too when it is
# under an Applications folder, and nothing when it is not (most likely the
# wrong pick: those file names are not Banhall's to keep).
case_r4_zero_found_skips() {
  local base="$TMP/r4-zero" kit="$TMP/r4-zero/kit" kit2="$TMP/r4-zero/kit2"
  local apps="$TMP/r4-zero/Applications" loose="$TMP/r4-zero/Pictures"
  mkdir -p "$apps/Cedarline Systems/2025 - Mar 31/Submitted" "$loose/Cedarline Systems/2025 - Mar 31"
  printf 'png' > "$apps/Cedarline Systems/2025 - Mar 31/Submitted/photo.png"
  printf 'png' > "$loose/Cedarline Systems/2025 - Mar 31/holiday.png"
  r4_kit "$kit"; r4_kit "$kit2"; R4_BIN="$base/bin"; r4_write_curl "$R4_BIN"
  export R4_STATES="$base/states.tsv" R4_CALLS="$base/calls.log"
  : > "$R4_STATES"; : > "$R4_CALLS"
  r4_run "$kit" "$apps" '\n'
  local rc1="$R4_RC" out1="$R4_OUT" skips1
  skips1="$(grep '^skips ' "$R4_CALLS")"
  : > "$R4_CALLS"
  r4_run "$kit2" "$loose" '\n'
  local rc2="$R4_RC" out2="$R4_OUT" calls2
  calls2="$(wc -l < "$R4_CALLS" | tr -d ' ')"
  (expect "anchored exit" 0 "$rc1"
   expect "anchored says nothing to upload" 1 "$(printf '%s' "$out1" | grep -c '^Nothing to upload.' | tr -d ' ')"
   expect "anchored sent the skip" 1 "$(printf '%s' "$skips1" | grep -c '"path":"Cedarline Systems/2025 - Mar 31/Submitted/photo.png","reason":"file_type"' | tr -d ' ')"
   expect "loose exit" 0 "$rc2"
   expect "loose says nothing to upload" 1 "$(printf '%s' "$out2" | grep -c '^Nothing to upload.' | tr -d ' ')"
   expect "loose sent nothing" 0 "$calls2") | head -1
  unset R4_STATES R4_CALLS
}
check "fixes-r4 GR-7: a folder with no documents sends its skips only when it is under an Applications folder" case_r4_zero_found_skips

fi

echo ""
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ] || exit 1
