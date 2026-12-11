#!/bin/bash
# Banhall document uploader — macOS/Linux version (Path B — BNH-17).
#
# Same behavior as banhall-uploader.ps1: walks your OneDrive "Applications"
# folder READ-ONLY (nothing modified, moved, or deleted; symlinks never
# followed) and uploads copies of past PDs / transcripts to the Banhall app's
# review queue. Nothing enters the AI knowledge base until an admin approves
# each file inside the app.
#
# Folder arguments win: `bash banhall-uploader.sh <folder> [<folder>…]`
# scans exactly those folders (drag folders into the Terminal window to paste
# their paths). Without arguments it uses the remembered/auto-detected root.
# In every mode the uploaded paths are rebuilt relative to the "Applications"
# folder in the chosen folder's own location (full path if none), so
# Client/Fiscal year context — and dedupe against full-folder runs — is
# preserved no matter which folder under Applications is chosen or passed.
#
# Uses only tools that ship with macOS: bash 3.2, find, shasum, curl, stat,
# awk. Configuration comes from uploader-config.json next to this script.
# The files written are upload-log.txt, skipped-files.csv,
# upload-done-<server>.txt and skips-sent-<server>.txt next to this script
# (and the remembered root in uploader-config.json).
#
# A run asks Banhall first which files it already has (path, size and date
# only), so a file Banhall has is never read. See "Import at scale" below.
#
# Everything above the BANHALL_UPLOADER_LIB_ONLY guard is definitions only, so
# tests/run-tests.sh can source this file and call the functions directly.
# Keep it that way: nothing that reads the config or the network may move up.

set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CONFIG="$SCRIPT_DIR/uploader-config.json"
LOG="$SCRIPT_DIR/upload-log.txt"

ALLOWED_EXT=".docx .doc .pdf .txt .vtt .xlsx .xls .csv"
# How many "Labels:" rows the scan prints before collapsing the rest into one
# "(and N more)" line: enough to confirm a pick, short enough for one screen.
LABEL_ROW_CAP=5
MAX_BYTES=$((15 * 1024 * 1024))
TEST_CAP=100

APP_URL=""; KEY=""
STAGED=0; SKIPPED=0; TOO_LARGE=0; FAILED=0; EXCLUDED_COUNT=0; EXCLUDED_HIT=""
LOG_STARTED=0; LOG_WRITTEN=0
SCAN_WALKED=0; SCAN_LINK=0; SCAN_TEMP=0; SCAN_DOTFILE=0; SCAN_EXTENSION=0; SCAN_ERRORS=0
WALK_ERRORS=0; SKIP_REASON=""

# The ASCII control characters (1 to 31 and 127), for a bracket pattern
# ("*[\"$CNTRL_CHARS\"]*"): JSON may not carry them raw. Spelled out rather
# than [[:cntrl:]], which in a UTF-8 locale also matches some accented text.
CNTRL_CHARS="$(printf '\001\002\003\004\005\006\007\010\011\012\013\014\015\016\017\020\021\022\023\024\025\026\027\030\031\032\033\034\035\036\037\177')"
TAB_NAME_DETAIL="the name has a tab or a line break in it; rename it to send it"
BAD_NAME_DETAIL="the name has a character Banhall cannot read (a control character or broken text); rename it to send it"

# awk functions for names: utf8_ok(s) is 1 when s is valid UTF-8, and
# utf8_shown(s) is s with every byte that is not part of a valid character
# shown as "?". Byte-wise: run under LC_ALL=C.
UTF8_AWK='
  function utf8_strip(s) {
    gsub(/[\302-\337][\200-\277]|\340[\240-\277][\200-\277]|[\341-\354\356\357][\200-\277][\200-\277]|\355[\200-\237][\200-\277]|\360[\220-\277][\200-\277][\200-\277]|[\361-\363][\200-\277][\200-\277][\200-\277]|\364[\200-\217][\200-\277][\200-\277]/, "", s)
    return s
  }
  function utf8_ok(s) { return utf8_strip(s) !~ /[\200-\377]/ }
  function utf8_shown(s,   out, c) {
    out = ""
    while (s != "") {
      if (match(s, /^([\302-\337][\200-\277]|\340[\240-\277][\200-\277]|[\341-\354\356\357][\200-\277][\200-\277]|\355[\200-\237][\200-\277]|\360[\220-\277][\200-\277][\200-\277]|[\361-\363][\200-\277][\200-\277][\200-\277]|\364[\200-\217][\200-\277][\200-\277])/)) {
        out = out substr(s, 1, RLENGTH); s = substr(s, RLENGTH + 1); continue }
      c = substr(s, 1, 1); s = substr(s, 2)
      out = out ((c ~ /[\200-\377]/) ? "?" : c)
    }
    return out
  }'

pause_exit() { echo ""; read -r -p "Press Enter to close " _; exit "${1:-0}"; }

# Our own controlled config format — simple key extraction is fine here.
# Unescapes \" and \\ written by save_root so paths round-trip cleanly.
json_get() {
  sed -nE 's/.*"'"$1"'"[[:space:]]*:[[:space:]]*"(([^"\\]|\\.)*)".*/\1/p' "$CONFIG" |
    head -1 |
    sed 's/\\"/"/g; s/\\\\/\\/g'
}

# Remember the chosen folder for next time (config is our own format).
# Backslashes and quotes in the path are JSON-escaped so a re-read round-trips.
save_root() {
  local esc
  esc="$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  # The optional settings ride along, so remembering a folder never drops them
  # (freeUpSpace is a Windows setting; it is kept for a kit shared by both).
  {
    printf '{\n  "url": "%s",\n  "key": "%s",\n  "root": "%s"' "$APP_URL" "$KEY" "$esc"
    [ -z "${EXCLUDE_FOLDERS_RAW:-}" ] || printf ',\n  "excludeFolders": "%s"' "$(json_escape "$EXCLUDE_FOLDERS_RAW")"
    [ -z "${PARALLEL_RAW:-}" ] || printf ',\n  "parallel": %s' "$PARALLEL_RAW"
    [ -z "${FREE_UP_SPACE_RAW:-}" ] || printf ',\n  "freeUpSpace": %s' "$FREE_UP_SPACE_RAW"
    printf '\n}\n'
  } > "$CONFIG"
}

# Native macOS folder chooser; falls back to typing a path when no GUI.
pick_folder() {
  local start="$1" picked=""
  picked="$(osascript -e "POSIX path of (choose folder with prompt \"Choose the folder that holds your client documents\" default location POSIX file \"$start\")" 2>/dev/null || true)"
  if [ -n "$picked" ]; then
    echo "${picked%/}"
    return
  fi
  read -r -p "Type the full path of the folder to scan: " picked
  echo "${picked%/}"
}

# ok | is_file | missing. A path typed or remembered in the config can be any
# of the three, and "not a folder" is not the same problem as "not there".
root_state() {
  if [ -z "$1" ]; then echo "missing"; return; fi
  if [ -d "$1" ]; then echo "ok"; return; fi
  if [ -e "$1" ]; then echo "is_file"; return; fi
  echo "missing"
}

# Stop on anything that is not a folder to scan. A file path is a different
# mistake from a missing one and gets its own message.
require_folder() {
  case "$(root_state "$1")" in
    ok) return 0 ;;
    is_file)
      echo "That path is a file, not a folder: $1"
      echo "Choose the folder that holds your client documents instead."
      pause_exit 1
      ;;
    *)
      echo "That folder does not exist: $1"
      pause_exit 1
      ;;
  esac
}

# yes | no | unknown, from the OneDrive folders this machine actually has.
# The auto-detect probe only picks a folder to offer; it says nothing about the
# root that was finally chosen. "unknown" is a real answer: with no OneDrive
# folder present there is nothing to compare against.
under_onedrive() {
  local root="${1%/}" od found=0
  for od in "$HOME/Library/CloudStorage"/OneDrive* "$HOME"/OneDrive*; do
    [ -d "$od" ] || continue
    found=1
    od="${od%/}"
    [ "$root" = "$od" ] && { echo "yes"; return; }
    case "$root" in "$od"/*) echo "yes"; return ;; esac
  done
  if [ "$found" -eq 1 ]; then echo "no"; else echo "unknown"; fi
}

# Log incrementally: a crash, Ctrl-C, or closed window mid-run must not lose
# the record of what was already sent. The previous run's log is cleared by the
# first line this run writes, not up front, so a read-only kit folder still
# prints the zero-result diagnostics instead of dying on the truncation, and a
# run that logs nothing leaves the last real log alone. LOG_WRITTEN is what the
# closing lines are allowed to claim: pointing the client at a file that was
# never written recreates the unactionable report this diagnostics block exists
# to end.
log_line() {
  if [ "$LOG_STARTED" -eq 0 ]; then
    : 2>/dev/null > "$LOG" || return 0
    LOG_STARTED=1
  fi
  printf '%s\n' "$1" 2>/dev/null >> "$LOG" || return 0
  LOG_WRITTEN=1
}

# Path segments of an absolute path, one per line, separator-agnostic and
# without the empty segments a leading "/" produces. A drive letter ("C:") is
# dropped only when it is the FIRST segment: a folder literally named "X:"
# deeper in a Mac path is a folder. Windows shapes are accepted so the harness
# can prove the same fixtures the Windows lib is proved on.
root_segments() {
  local abs seg restore_glob="" i=0
  abs="$(printf '%s' "$1" | tr '\\' '/')"
  # The unquoted $abs below is split on IFS, and every piece is then
  # glob-expanded against the working directory: a segment "Client [2]" turns
  # into "Client 2" when such a file sits in cwd. Globbing off, restored after.
  case $- in *f*) ;; *) set -f; restore_glob=1 ;; esac
  local IFS='/'
  for seg in $abs; do
    [ -n "$seg" ] || continue
    if [ "$i" -eq 0 ]; then
      case "$seg" in [A-Za-z]:) i=1; continue ;; esac
    fi
    i=$((i + 1))
    printf '%s\n' "$seg"
  done
  [ -z "$restore_glob" ] || set +f
}

# Index of the anchor segment in root_segments, or -1 when the path has none.
# The anchor is the corpus root: any segment containing "applications"
# (case-insensitive - clients name it "Applications", "1. Applications",
# "Applications [2024]"). The LAST match wins, so an archive folder that
# happens to sit above the live corpus does not steal the anchor.
root_anchor_index() {
  local seg last=-1 i=0
  while IFS= read -r seg; do
    case "$(printf '%s' "$seg" | tr '[:upper:]' '[:lower:]')" in
      *applications*) last=$i ;;
    esac
    i=$((i + 1))
  done < <(root_segments "$1")
  printf '%s' "$last"
}

# The "Client/Fiscal year/…/" prefix every relative path under $1 must carry
# so the server reads the right first two segments, whatever folder the user
# chose. Rebuilt from the root's own absolute path: the segments after the
# anchor, joined with "/" and ending in "/". The Applications folder itself
# yields "" (rels and dedupe keys unchanged for existing corpus uploads). A
# path with no anchor also yields "": the root is treated as the corpus folder
# itself, which is what every run did before this helper existed, so a
# remembered corpus root not named Applications keeps its labels and dedupe
# keys. upload_refusal is what stops the run when that assumption is wrong.
root_prefix() {
  local seg out="" last i=0
  last="$(root_anchor_index "$1")"
  [ "$last" -ge 0 ] || { printf ''; return 0; }
  while IFS= read -r seg; do
    if [ "$i" -gt "$last" ]; then out="$out$seg/"; fi
    i=$((i + 1))
  done < <(root_segments "$1")
  printf '%s' "$out"
}

# Segments of a rel are counted the way the server's sanitizeRelPath counts
# them (convex/lib/ingestionClassify.ts): backslashes become slashes, each
# segment is trimmed, and empty, "." and ".." segments are dropped. This awk
# fragment leaves the kept segments in seg[1..n]; label_summary and
# upload_refusal both start from it.
REL_SEGMENTS_AWK='
  { line = $0; gsub(/\\/, "/", line); m = split(line, raw, "/"); n = 0
    for (i = 1; i <= m; i++) { p = raw[i]; gsub(/^[ \t]+|[ \t]+$/, "", p)
      if (p != "" && p != "." && p != "..") seg[++n] = p } }'

# What the server will label each file with: one "Client / Fiscal year (N
# files)" payload per distinct first-two-segment pair of the rels on stdin,
# biggest first, ties broken by label in byte order (LC_ALL=C: deterministic
# on every Mac; the Windows lib sorts culture-aware, so mixed-case ties may
# order differently there), the top LABEL_ROW_CAP then one "(and N more)"
# payload so the block stays one screenful. announce_labels puts "Labels: "
# in front on screen and "LABELS<tab>" in the log. A rel with fewer than
# three segments has no fiscal-year folder; it is counted under a fixed label
# so no document name is printed.
label_summary() {
  awk "$REL_SEGMENTS_AWK"'
    { if (n >= 3) label = seg[1] " / " seg[2]; else label = "(missing Client/Fiscal year folders)"
      count[label]++ }
    END { for (label in count) printf "%d\t%s\n", count[label], label }' |
    LC_ALL=C sort -t "$(printf '\t')" -k1,1nr -k2,2 |
    awk -F'\t' -v cap="$LABEL_ROW_CAP" '
      NR <= cap { printf "%s (%s %s)\n", $2, $1, ($1 == 1 ? "file" : "files") }
      END { if (NR > cap) printf "(and %d more)\n", NR - cap }'
}

# The pre-upload check for a root with no Applications folder above it. Such a
# root is assumed to be the corpus folder (empty prefix); this is where that
# assumption is tested against what the scan found. Reads that root's rels on
# stdin; prints nothing when they look right, otherwise one reason line for
# the log followed by the guidance lines to print. No document name, ever.
#   - A FOLDER segment of a rel that matches the anchor pattern (never the
#     last segment, which is the file) means the root sits above the
#     Applications folder - one level ("Production - Documents" whose child
#     is "1. Applications") or more. Every file would be labelled with the
#     folders in between. Guidance names each such Applications folder by
#     its full path, built with the root's own separator.
#   - A rel with fewer than three segments has no fiscal-year folder: the
#     server rejects a one-segment path outright; it accepts two but
#     classifies with no fiscal year (docKind "unknown", pair key
#     "Client::?"), which is a mislabelled row in the review queue.
upload_refusal() {
  # ENVIRON, not -v: awk expands backslash escapes in -v values, and a Windows
  # root ("D:\Scans\…") loses its separators.
  ROOT="$1" awk "$REL_SEGMENTS_AWK"'
    { total++
      if (n < 3) {
        fname = seg[n]
        if (fname !~ /^[0-9][0-9][A-Za-z]?[[:space:]]+.+[[:space:]-]+(19|20)[0-9][0-9]-[0-9][0-9]-[0-9][0-9][[:space:]-]+[WRTSwrts][0-9]+/) short++
      }
      for (i = 1; i < n; i++) if (tolower(seg[i]) ~ /applications/) {
        path = seg[1]; for (j = 2; j <= i; j++) path = path SUBSEP seg[j]
        if (!(path in seen)) { seen[path] = 1; order[++k] = path }
        if (client == "") client = seg[1]
        break } }
    END {
      root = ENVIRON["ROOT"]; sep = (index(root, "\\") > 0) ? "\\" : "/"
      base = root; sub(/[\/\\]+$/, "", base)
      if (k > 0) {
        printf "root sits above an Applications folder: %s (%d found)\n", root, k
        printf "The folder you chose sits above your Applications folder, so every file would be labelled with the client \"%s\".\n", client
        if (k == 1) { p = order[1]; gsub(SUBSEP, sep, p); printf "Choose this folder instead: %s%s%s\n", base, sep, p }
        else {
          printf "Choose one of these folders instead:\n"
          for (i = 1; i <= k; i++) { p = order[i]; gsub(SUBSEP, sep, p); printf "  %s%s%s\n", base, sep, p } }
      } else if (short > 0) {
        printf "%d of %d files under %s would be sent without Client and Fiscal-year folders\n", short, total, root
        printf "There is no \"Applications\" folder above the folder you chose, and %d of %d documents sit less than two folders below it, so they would arrive without a client or fiscal year.\n", short, total
        printf "Choose your Applications folder, or one client folder inside it, instead.\n"
      } }'
}

# The auto-detect probe: the folder to offer under a OneDrive root, or
# nothing. Walks up to three levels; a folder named exactly "Applications"
# wins, else the first folder whose name contains "applications" (so
# "1. Applications" is offered too), matching the anchor rule above.
guess_applications_root() {
  local hit
  [ -d "$1" ] || return 0
  hit="$(find "$1" -maxdepth 3 -type d -iname "Applications" 2>/dev/null | head -1)"
  [ -n "$hit" ] || hit="$(find "$1" -maxdepth 3 -type d -iname "*applications*" 2>/dev/null | head -1)"
  printf '%s' "$hit"
}

# Print "Labels: <payload>" for the rels on stdin and log each payload as a
# LABELS record (bare payload after the tab, like every other record). The loop
# reads a here-string, not a pipe: a pipeline stage is a subshell, and
# log_line's LOG_STARTED/LOG_WRITTEN would never reach this shell, so the next
# write would truncate the log and lose these very lines.
announce_labels() {
  local lines line
  lines="$(label_summary)"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    echo "  Labels: $line"
    log_line "LABELS	$line"
  done <<< "$lines"
}

# One yellow-style note on screen and a WARN record in the log.
warn_line() {
  echo "  ! $1"
  log_line "WARN	$1"
}

# Stop the run on refusals: $1 holds one reason line per refused root, $2 the
# guidance lines. Print the guidance, log each reason as REFUSED, exit without
# sending anything. Here-strings, not pipes, for the same reason as above.
refuse_upload() {
  local line
  echo ""
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    echo "  ! $line"
  done <<< "$2"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    log_line "REFUSED	$line"
  done <<< "$1"
  echo "Nothing was uploaded."
  pause_exit 1
}

# Lowercase extension including the dot, or "(none)". Matches .NET's
# GetExtension, which the Windows histogram uses: ".hidden" has no extension,
# ".hidden.docx" has ".docx".
ext_of() {
  local base="${1##*/}"
  case "$base" in
    ?*.*) printf '%s\n' ".${base##*.}" | tr '[:upper:]' '[:lower:]' ;;
    *) echo "(none)" ;;
  esac
}

is_allowed_ext() {
  case " $ALLOWED_EXT " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

# Empty when the file is a candidate, otherwise the reason it was skipped:
# link | temp | dotfile | extension. Checked in that order, so a symlink named
# "~$notes.docx" reports "link". $2 is 1 when the entry is a symlink.
skip_reason() {
  find_skip_reason "$1" "$2"
  [ -z "$SKIP_REASON" ] || echo "$SKIP_REASON"
}

# The same, leaving the answer in SKIP_REASON instead of printing it, so the
# walk can call it once per file without a subshell or a fork.
find_skip_reason() {
  local name="${1##*/}" ext restore_case=""
  SKIP_REASON=""
  [ "$2" = "1" ] && { SKIP_REASON="link"; return 0; }
  case "$name" in
    '~$'*) SKIP_REASON="temp"; return 0 ;;
    .*) SKIP_REASON="dotfile"; return 0 ;;
  esac
  case "$name" in ?*.*) ext=".${name##*.}" ;; *) ext="(none)" ;; esac
  shopt -q nocasematch || { shopt -s nocasematch; restore_case=1; }
  case " $ALLOWED_EXT " in *" $ext "*) ;; *) SKIP_REASON="extension" ;; esac
  [ -z "$restore_case" ] || shopt -u nocasematch
  return 0
}

# The folders the walk could not open, from find's error lines on stdin
# ("find: /path: Permission denied" on a Mac, "find: '/path': ..." on Linux),
# as skip-list lines: "prefix + folder<TAB>-<TAB>unreadable<TAB>detail". $1 is
# the root, $2 the prefix. A folder outside the root keeps its full path.
walk_error_skips() {
  ROOT="$1" PREFIX="$2" LC_ALL=C awk '
    { line = $0; sub(/\r$/, "", line)
      sub(/^[^:]*find: /, "", line)
      why = "could not be opened"
      if (match(line, /: [^:]+$/)) { why = substr(line, RSTART + 2); line = substr(line, 1, RSTART - 1) }
      if (line ~ /^[\047`].*[\047]$/) line = substr(line, 2, length(line) - 2)
      else if (substr(line, 1, 3) == "\342\200\230" && substr(line, length(line) - 2) == "\342\200\231") line = substr(line, 4, length(line) - 6)
      if (line == "") next
      root = ENVIRON["ROOT"]; sub(/\/+$/, "", root)
      rel = line
      if (index(line, root "/") == 1) rel = ENVIRON["PREFIX"] substr(line, length(root) + 2)
      else if (line == root) {
        # The chosen folder itself: its prefix, or its full path when it is
        # the Applications folder (an empty path is no path at all).
        rel = ENVIRON["PREFIX"]; sub(/\/+$/, "", rel)
        if (rel == "") rel = line }
      gsub(/[\001-\037\177]/, " ", rel); gsub(/[\001-\037\177]/, " ", why)
      printf "%s\t-\tunreadable\tfolder could not be opened (%s)\n", rel, why }'
}

# Walk one root: append "rel<TAB>fullpath" candidate lines to $FILELIST, one
# lowercase extension per walked entry to $EXTLIST, and leave the per-reason
# tally in the SCAN_* globals (reset here, so they describe this root alone).
# No fork per file: the walk of 20,000 files must take seconds, not minutes.
#
# find never follows symlinks, so the old `-type f` filter dropped them
# silently. Walking `-type f -o -type l` and classifying in the loop is what
# makes every skip countable instead of invisible. Names are read NUL
# separated, so a line break in a name cannot split it. A name with a tab or a
# line break cannot ride in the tab-separated lists, so it is listed as a
# skip instead (the path shows a space in its place). A folder find cannot
# open is listed too (reason unreadable), and counted in WALK_ERRORS.
collect_candidates() {
  local root="$1" prefix="$2" f rel_local name errfile is_link code ext bad
  SCAN_WALKED=0; SCAN_LINK=0; SCAN_TEMP=0; SCAN_DOTFILE=0; SCAN_EXTENSION=0; SCAN_ERRORS=0
  : > "$EXTLIST"
  errfile="$(mktemp)"
  while IFS= read -r -d '' f; do
    [ -n "$f" ] || continue
    SCAN_WALKED=$((SCAN_WALKED + 1))
    rel_local="${f#"$root"/}"
    name="${f##*/}"
    case "$name" in ?*.*) ext=".${name##*.}" ;; *) ext="(none)" ;; esac
    case "$ext" in *["$CNTRL_CHARS"]*) ext="(none)" ;; esac
    printf '%s\n' "$ext" >> "$EXTLIST"
    # A tab or line break anywhere in the full path splits the tab-separated
    # lists; any other control character in the path sent (a macOS "Icon\r")
    # is not allowed in JSON. Either way the file is listed, not sent.
    bad=""
    case "$f$prefix" in
      *$'\t'*|*$'\n'*) bad="$TAB_NAME_DETAIL" ;;
      *) case "$prefix$rel_local" in *["$CNTRL_CHARS"]*) bad="$BAD_NAME_DETAIL" ;; esac ;;
    esac
    if [ -n "$bad" ]; then
      if [ -n "${SKIPLIST:-}" ]; then
        rel_local="$prefix$rel_local"
        rel_local="${rel_local//["$CNTRL_CHARS"]/ }"
        printf '%s\t-\tunreadable\t%s\n' "$rel_local" "$bad" >> "$SKIPLIST"
      fi
      continue
    fi
    if [ -L "$f" ]; then is_link=1; else is_link=0; fi
    find_skip_reason "$name" "$is_link"
    if [ -z "$SKIP_REASON" ]; then
      case "/$rel_local" in */.*|*/__MACOSX/*) SKIP_REASON="dotfile" ;; esac
    fi
    case "$SKIP_REASON" in
      link) SCAN_LINK=$((SCAN_LINK + 1)) ;;
      temp) SCAN_TEMP=$((SCAN_TEMP + 1)) ;;
      dotfile) SCAN_DOTFILE=$((SCAN_DOTFILE + 1)) ;;
      extension) SCAN_EXTENSION=$((SCAN_EXTENSION + 1)) ;;
      *)
        # Folders left out by name (template, archive, ...): listed, not sent.
        EXCLUDED_HIT=""
        [ -z "$EXCLUDE_FOLDERS" ] || find_excluded_folder "$rel_local" "$EXCLUDE_FOLDERS" "$prefix"
        if [ -n "$EXCLUDED_HIT" ]; then
          EXCLUDED_COUNT=$((EXCLUDED_COUNT + 1))
          [ -z "${SKIPLIST:-}" ] || printf '%s\t-\texcluded_folder\tfolder: %s\n' "$prefix$rel_local" "$EXCLUDED_HIT" >> "$SKIPLIST"
        else
          printf '%s\t%s\n' "$prefix$rel_local" "$f" >> "$FILELIST"
        fi
        continue
        ;;
    esac
    # Every file left out is listed with its reason when a skip list is kept.
    if [ -n "${SKIPLIST:-}" ]; then
      code="junk"; [ "$SKIP_REASON" = "extension" ] && code="file_type"
      printf '%s\t-\t%s\t%s\n' "$prefix$rel_local" "$code" "$SKIP_REASON" >> "$SKIPLIST"
    fi
  done < <(find "$root" \( -type f -o -type l \) -print0 2>"$errfile")
  # One pass for the whole walk, not two forks per file.
  LC_ALL=C tr '[:upper:]' '[:lower:]' < "$EXTLIST" > "$EXTLIST.lower" && mv "$EXTLIST.lower" "$EXTLIST"
  # A name that is not valid UTF-8 (a file copied from an old disk or a
  # Windows share) cannot be sent as the JSON text Banhall reads: listed, not
  # sent, with each broken byte shown as "?".
  if [ -s "$FILELIST" ]; then
    LC_ALL=C awk -F'\t' -v skips="${SKIPLIST:-}" -v detail="$BAD_NAME_DETAIL" "$UTF8_AWK"'
      { if ($1 !~ /[\200-\377]/ || utf8_ok($1)) { print; next }
        if (skips != "") printf "%s\t-\tunreadable\t%s\n", utf8_shown($1), detail >> skips }' \
      "$FILELIST" > "$FILELIST.utf8" && mv "$FILELIST.utf8" "$FILELIST"
  fi
  SCAN_ERRORS="$(awk 'END { print NR }' "$errfile")"
  if [ "$SCAN_ERRORS" -gt 0 ]; then
    WALK_ERRORS=$((${WALK_ERRORS:-0} + SCAN_ERRORS))
    [ -z "${SKIPLIST:-}" ] || walk_error_skips "$root" "$prefix" < "$errfile" >> "$SKIPLIST"
  fi
  rm -f "$errfile"
}

# The block a client screenshots when the scan finds nothing. Counts and
# extensions only, never a file name, so the screenshot carries no document
# titles. $1 is an under_onedrive answer (yes | no | unknown).
format_scan_diagnostics() {
  local seen
  echo "Walked: $SCAN_WALKED files"
  echo "Skipped - link: $SCAN_LINK"
  echo "Skipped - temp: $SCAN_TEMP"
  echo "Skipped - dotfile: $SCAN_DOTFILE"
  echo "Skipped - extension: $SCAN_EXTENSION"
  echo "Access errors: $SCAN_ERRORS"
  # Top 8: enough to name what the folder actually holds, short enough that the
  # whole block fits in one screenshot. Ties break alphabetically so two runs
  # of the same folder print the same block.
  seen="$(sort "$EXTLIST" | uniq -c | sort -k1,1nr -k2,2 | head -8 |
    awk '{ printf "%s%s (%s)", (NR > 1 ? ", " : ""), $2, $1 } END { print "" }')"
  if [ -n "$seen" ]; then echo "Extensions seen: $seen"; else echo "Extensions seen: none"; fi
  echo "Under OneDrive sync root: $1"
}

# "--" before the name: a file named "-summary.pdf" is a file, not an option.
file_size() { stat -f%z -- "$1" 2>/dev/null || stat -c%s -- "$1"; }
file_mtime_ms() {
  local s
  s="$(stat -f%m -- "$1" 2>/dev/null || stat -c%Y -- "$1")"
  echo "$((s * 1000))"
}

# Empty output means the file could not be read — a locked, ACL-denied or
# failed-to-hydrate file. The caller turns that into READ_ERROR instead of
# sending a request with an empty hash in the URL. The bytes come in on
# stdin, so no file name reaches the tool: shasum puts a "\" in front of the
# hash of a name with a backslash, and a name starting with "-" would be read
# as an option.
sha256_of() {
  local out=""
  if command -v shasum >/dev/null 2>&1; then out="$(shasum -a 256 2>/dev/null < "$1" | cut -d' ' -f1)"
  elif command -v sha256sum >/dev/null 2>&1; then out="$(sha256sum 2>/dev/null < "$1" | cut -d' ' -f1)"
  elif command -v openssl >/dev/null 2>&1; then out="$(openssl dgst -sha256 2>/dev/null < "$1" | sed 's/.*= *//')"
  fi 2>/dev/null
  case "$out" in
    ""|*[!0-9a-fA-F]*) return 0 ;;
    *) printf '%s\n' "$out" ;;
  esac
}

# Send signal $1 to process $2 and everything it started.
kill_tree() {
  local child
  for child in $(pgrep -P "$2" 2>/dev/null); do kill_tree "$1" "$child"; done
  kill -"$1" "$2" 2>/dev/null
  return 0
}

# Run a command with a time limit of $1 seconds (READ_LIMIT_SEC style): its
# own exit status, or 124 when it ran out of time and was stopped. A file
# OneDrive cannot fetch (paused, offline) blocks the read for ever; this is
# what keeps one such file from stalling the whole run.
with_time_limit() {
  local secs="$1" pid watcher rc flag
  shift
  flag="$(mktemp)"; rm -f "$flag"
  "$@" &
  pid=$!
  (
    n=0
    while [ "$n" -lt "$secs" ]; do
      # "wait", not a plain sleep: a signal ends a wait at once, but only
      # after a foreground sleep, so stopping this watcher would cost up to
      # a second per file.
      sleep 1 & wait $!
      kill -0 "$pid" 2>/dev/null || exit 0
      n=$((n + 1))
    done
    : > "$flag"
    kill_tree TERM "$pid"
    sleep 2
    kill_tree KILL "$pid"
  ) >/dev/null 2>&1 &
  watcher=$!
  wait "$pid" 2>/dev/null; rc=$?
  kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null
  if [ -f "$flag" ]; then rm -f "$flag"; return 124; fi
  return "$rc"
}

# How long reading one file may take before it is listed as read_failed and
# the run moves on, in seconds (10 minutes: a 50 MB PDF OneDrive has to fetch
# over a slow line still fits).
READ_LIMIT_SEC="${READ_LIMIT_SEC:-600}"

urlencode() {
  # LC_ALL=C makes the loop byte-wise, so accented folder names (UTF-8
  # multibyte) percent-encode correctly instead of as bare codepoints.
  local LC_ALL=C s="$1" out="" c i
  for (( i=0; i<${#s}; i++ )); do
    c="${s:$i:1}"
    case "$c" in
      [a-zA-Z0-9.~_-]) out="$out$c" ;;
      # & 255 guards against printf sign-extending bytes >127 (UTF-8 tails).
      *) out="$out$(printf '%%%02X' "$(( $(printf '%d' "'$c") & 255 ))")" ;;
    esac
  done
  printf '%s\n' "$out"
}

upload_one() {
  local REL="$1" FILE="$2" SIZE HASH MTIME URI OK ATTEMPT BODY STATUS REASON KIND WHY
  SIZE="$(file_size "$FILE")"
  if [ "$SIZE" -eq 0 ]; then
    SKIPPED=$((SKIPPED + 1))
    echo "  - empty       $REL"
    log_line "SKIPPED	$REL	empty"
    return 0
  fi
  if [ "$SIZE" -gt "$MAX_BYTES" ]; then
    TOO_LARGE=$((TOO_LARGE + 1))
    echo "  - too large   $REL"
    log_line "TOO_LARGE	$REL"
    return 0
  fi
  HASH="$(with_time_limit "$READ_LIMIT_SEC" sha256_of "$FILE")" || HASH=""
  if [ -z "$HASH" ]; then
    FAILED=$((FAILED + 1))
    echo "  x unreadable  $REL"
    log_line "READ_ERROR	$REL"
    return 0
  fi
  MTIME="$(file_mtime_ms "$FILE")"
  URI="$APP_URL/ingestion/upload?path=$(urlencode "$REL")&hash=$HASH&mtime=$MTIME"

  OK=0
  for ATTEMPT in 0 1 2 3; do
    BODY="$(mktemp)"
    # No `|| echo` fallback: on connection failure curl's -w already emits
    # 000 AND exits non-zero, so appending another 000 would corrupt STATUS.
    STATUS="$(curl -sS --connect-timeout 30 --speed-limit 1024 --speed-time 120 --max-time 3600 \
      -o "$BODY" -w '%{http_code}' -X POST "$URI" \
      -H "Authorization: Bearer $KEY" \
      -H "Content-Type: application/octet-stream" \
      --data-binary @"$FILE" 2>/dev/null)" || STATUS="000"
    case "$STATUS" in *[!0-9]*|"") STATUS="000" ;; esac
    if [ "$STATUS" = "401" ] || [ "$STATUS" = "403" ]; then
      # Key revoked/wrong: every remaining file would fail identically —
      # stop now with a message a non-technical user can act on.
      echo ""
      echo "The access key in uploader-config.json is not valid (HTTP $STATUS)."
      echo "It may have been revoked. Contact the dev team for a new kit."
      log_line "ABORTED	access key rejected (HTTP $STATUS)"
      rm -f "$BODY"
      pause_exit 1
    fi
    if [ "$STATUS" = "503" ]; then
      echo ""
      echo "The server is not accepting uploads right now (HTTP 503)."
      echo "Contact the dev team, then run this again."
      log_line "ABORTED	server unavailable (HTTP 503)"
      rm -f "$BODY"
      pause_exit 1
    fi
    if [ "$STATUS" = "200" ]; then
      if grep -q '"skipped":true' "$BODY"; then
        REASON="$(sed -n 's/.*"reason":"\([^"]*\)".*/\1/p' "$BODY")"
        SKIPPED=$((SKIPPED + 1))
        echo "  - skipped     $REL (${REASON:-already there})"
        log_line "SKIPPED	$REL	$REASON"
      else
        KIND="$(sed -n 's/.*"docKind":"\([^"]*\)".*/\1/p' "$BODY")"
        STAGED=$((STAGED + 1))
        echo "  + uploaded    $REL [${KIND:-file}]"
        log_line "STAGED	$REL	$KIND"
      fi
      OK=1; rm -f "$BODY"; break
    elif [ "$STATUS" -ge 400 ] && [ "$STATUS" -lt 500 ] && [ "$STATUS" != "408" ] && [ "$STATUS" != "429" ]; then
      # Surface the server's explanation ("expected Client/Fiscal year/…",
      # "upload corrupted?", …) instead of a bare status number.
      WHY="$(sed -n 's/.*"error":"\([^"]*\)".*/\1/p' "$BODY")"
      FAILED=$((FAILED + 1))
      echo "  x rejected    $REL (HTTP $STATUS${WHY:+ — $WHY})"
      log_line "REJECTED	$REL	HTTP $STATUS	$WHY"
      OK=1; rm -f "$BODY"; break
    fi
    rm -f "$BODY"
    # Back off before the next try; no pointless sleep after the last one.
    [ "$ATTEMPT" -lt 3 ] && sleep $((2 ** ATTEMPT))
  done
  if [ "$OK" -eq 0 ]; then
    FAILED=$((FAILED + 1))
    echo "  x failed      $REL (network)"
    log_line "FAILED	$REL	network"
  fi
}

# --- Import at scale ----------------------------------------------------------
# The same protocol as the Windows uploader: ask Banhall which files it has
# (/ingestion/check, path + size + date, 500 at a time), send only new or
# changed files straight to storage through upload URLs (5 at a time), file
# them (/ingestion/stage, 25 at a time), list every file left out
# (/ingestion/skips and skipped-files.csv), and remember finished files in
# upload-done-<server>.txt so a stopped run carries on. A server without
# /ingestion/check gets the old one-file route (upload_one above).

# Through upload URLs, PDFs may be up to 50 MB, other types 15 MB (a big
# workbook is unzipped whole on the server, so spreadsheets stay at 15 MB);
# the old route is 15 MB for all and takes the first five types only.
# These match INGEST_EXTENSIONS, MAX_LARGE_FILE_BYTES and
# LARGE_FILE_EXTENSIONS in convex/lib/ingestionClassify.ts; the harness fails
# on drift.
OLD_ROUTE_EXT=".docx .doc .pdf .txt .vtt"
LARGE_EXT=".pdf"
LARGE_MAX_BYTES=$((50 * 1024 * 1024))
PARALLEL=5
# A folder whose name contains one of these (any case) is left out, unless
# "excludeFolders" in uploader-config.json says otherwise ("none" = none).
DEFAULT_EXCLUDE_FOLDERS="template, potential, archive"
EXCLUDE_FOLDERS="$DEFAULT_EXCLUDE_FOLDERS"
# Reasons found by the walk itself, before anything is sent: they come back
# on every run, so each one is sent to Banhall once and remembered in
# skips-sent-<server>.txt. It is sent again only when its reason changes.
# Outcomes of files sent this run are always sent.
REMEMBERED_SKIP_REASONS="file_type junk excluded_folder empty too_large"

# The skip list ($SKIPLIST) has one line per file left out:
# path<TAB>size<TAB>reason code<TAB>detail. The size is "-" when it is not
# known, never empty: IFS=$'\t' read treats a run of tabs as one, so an empty
# field would shift the reason into the size column. Lines are read back
# with tabs turned into \037 (not whitespace, so empty fields stay put).

# Size limit in bytes for an extension; $2 is 1 through upload URLs.
max_bytes_for() {
  if [ "${2:-1}" = "1" ]; then
    case " $LARGE_EXT " in *" $1 "*) echo "$LARGE_MAX_BYTES"; return ;; esac
  fi
  echo "$MAX_BYTES"
}

content_type_for() {
  case "$1" in
    .pdf) echo "application/pdf" ;;
    .docx) echo "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ;;
    .doc) echo "application/msword" ;;
    .txt) echo "text/plain" ;;
    .vtt) echo "text/vtt" ;;
    .xlsx) echo "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ;;
    .xls) echo "application/vnd.ms-excel" ;;
    .csv) echo "text/csv" ;;
    *) echo "application/octet-stream" ;;
  esac
}

# The company folder of $1 (a path relative to the chosen folder) when its
# name contains one of the comma-separated patterns in $2, any case; empty
# when not. Only the company folder counts, as on the Import page's company
# checklist: the folder directly under the Applications folder, so a
# company's own "Archive" folder of past PDs is sent. $3 is the chosen
# folder's prefix: when it is not empty, the chosen folder is a company (or a
# folder inside one), and nothing inside it is left out by name. A loose
# file has no company folder. Pure bash (no forks): it runs once per file.
excluded_folder_match() {
  find_excluded_folder "$1" "$2" "${3:-}"
  printf '%s' "$EXCLUDED_HIT"
}

# The same, leaving the answer in EXCLUDED_HIT instead of printing it, so the
# walk can call it once per file without a subshell.
find_excluded_folder() {
  local rel="$1" list="$2" seg pat hit="" restore_case="" restore_glob=""
  EXCLUDED_HIT=""
  [ -z "${3:-}" ] || return 0
  case "$rel" in */*) seg="${rel%%/*}" ;; *) return 0 ;; esac
  [ -n "$seg" ] || return 0
  shopt -q nocasematch || { shopt -s nocasematch; restore_case=1; }
  # The unquoted split below would glob-expand a pattern like "[a]rchive"
  # against the working directory: globbing off, restored after.
  case $- in *f*) ;; *) set -f; restore_glob=1 ;; esac
  local IFS=','
  for pat in $list; do
    pat="${pat#"${pat%%[![:space:]]*}"}"; pat="${pat%"${pat##*[![:space:]]}"}"
    [ -n "$pat" ] || continue
    [ "$pat" = "none" ] && continue
    if [[ "$seg" == *"$pat"* ]]; then hit="$seg"; break; fi
  done
  [ -z "$restore_case" ] || shopt -u nocasematch
  [ -z "$restore_glob" ] || set +f
  EXCLUDED_HIT="$hit"
}

# The plain words for a reason code, for skipped-files.csv.
skip_reason_text() {
  case "$1" in
    file_type) echo "This type of file is not taken in" ;;
    too_large) echo "Too large (over 15 MB, or 50 MB for PDFs)" ;;
    empty) echo "The file is empty" ;;
    junk) echo "A system, temporary or link file" ;;
    excluded_folder) echo "In a folder that is left out" ;;
    unreadable) echo "Could not be read on this computer" ;;
    read_failed) echo "Could not be read" ;;
    upload_failed) echo "Could not be sent after 4 tries" ;;
    refused) echo "Banhall refused it" ;;
    in_deleted) echo "Deleted or rejected earlier in Banhall (it can be put back from Deleted)" ;;
    *) echo "Not taken in" ;;
  esac
}

# A JSON string body: backslashes and quotes escaped, tabs as \t.
json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/	/\\t/g'
}

# The JSON in file $1 as one token per line: "S<tab>string" (unescaped),
# "P<tab>punctuation" for {}[]:, and "V<tab>value" for numbers, true, false
# and null. Byte-wise (LC_ALL=C) so accented names pass through untouched.
json_tokens() {
  LC_ALL=C awk '
    function hexval(h,   k, v, x) {
      if (length(h) != 4) return -1
      v = 0; h = tolower(h)
      for (k = 1; k <= 4; k++) { x = index("0123456789abcdef", substr(h, k, 1)); if (x == 0) return -1; v = v * 16 + x - 1 }
      return v
    }
    function utf8(cp) {
      if (cp < 128) return sprintf("%c", cp)
      if (cp < 2048) return sprintf("%c%c", 192 + int(cp / 64), 128 + cp % 64)
      if (cp < 65536) return sprintf("%c%c%c", 224 + int(cp / 4096), 128 + int(cp / 64) % 64, 128 + cp % 64)
      return sprintf("%c%c%c%c", 240 + int(cp / 262144), 128 + int(cp / 4096) % 64, 128 + int(cp / 64) % 64, 128 + cp % 64)
    }
    { buf = buf $0 "\n" }
    END {
      n = length(buf); i = 1
      while (i <= n) {
        c = substr(buf, i, 1)
        if (c == "\"") {
          s = ""; i++
          while (i <= n) {
            c = substr(buf, i, 1)
            if (c == "\\") {
              d = substr(buf, i + 1, 1)
              if (d == "n" || d == "t" || d == "r") s = s " "
              else if (d == "u") {
                # \uXXXX (and a \uD8xx\uDCxx pair) as UTF-8 bytes; a signed
                # upload link can carry & for "&".
                cp = hexval(substr(buf, i + 2, 4)); i += 6
                if (cp >= 55296 && cp < 56320 && substr(buf, i, 2) == "\\u") {
                  lo = hexval(substr(buf, i + 2, 4))
                  if (lo >= 56320 && lo < 57344) { cp = 65536 + (cp - 55296) * 1024 + (lo - 56320); i += 6 }
                }
                if (cp < 0) s = s "?"
                else if (cp < 32) s = s " "
                else s = s utf8(cp)
                continue
              }
              else if (d != "b" && d != "f") s = s d
              i += 2; continue
            }
            if (c == "\"") break
            s = s c; i++
          }
          i++
          gsub(/[\t\n\r]/, " ", s)
          print "S\t" s
          continue
        }
        if (index("{}[]:,", c) > 0) { print "P\t" c; i++; continue }
        if (c == " " || c == "\t" || c == "\r" || c == "\n") { i++; continue }
        v = ""
        while (i <= n) { c = substr(buf, i, 1); if (index(",}] \t\r\n", c) > 0) break; v = v c; i++ }
        print "V\t" v
      }
    }' "$1"
}

# "path<tab>value" for every object in the JSON file $2 that has a "path",
# where value is that object's field $1 (empty when absent).
json_results() {
  json_tokens "$2" | LC_ALL=C awk -F'\t' -v want="$1" '
    $1 == "P" && $2 == "{" { p = ""; v = ""; hp = 0; key = ""; ex = 0; next }
    $1 == "P" && $2 == "}" { if (hp) print p "\t" v; hp = 0; next }
    $1 == "P" && $2 == ":" { ex = 1; next }
    $1 == "P" { ex = 0; next }
    { val = substr($0, 3)
      if (ex) { if (key == "path") { p = val; hp = 1 } else if (key == want) v = val; ex = 0; key = "" }
      else key = val }'
}

# The strings of the "urls" array in the JSON file $1, one per line.
json_urls() {
  json_tokens "$1" | LC_ALL=C awk -F'\t' '
    $1 == "S" && !inarr && substr($0, 3) == "urls" { seen = 1; next }
    seen && $1 == "P" && $2 == "[" { inarr = 1; seen = 0; next }
    inarr && $1 == "P" && $2 == "]" { inarr = 0; next }
    inarr && $1 == "S" { print substr($0, 3) }'
}

# The answers in $1 ("path<tab>value" lines) lined up with the sent lines in
# $2 (path in the first column): each sent line gets a tab and its value,
# matched by path, or by position when a path did not come back exactly as
# sent and the counts agree.
join_answers() {
  LC_ALL=C awk -F'\t' '
    FILENAME == ARGV[1] { rc++; r[rc] = $2; if (!($1 in m)) m[$1] = $2; next }
    { sc++; line[sc] = $0; k[sc] = $1 }
    END { for (i = 1; i <= sc; i++) { v = ""; if (k[i] in m) v = m[k[i]]; else if (rc == sc) v = r[i]; print line[i] "\t" v } }' "$1" "$2"
}

# The resume log for one server: one file per server URL, the same name the
# Windows uploader uses.
resume_log_name() {
  printf 'upload-done-%s.txt' "$(server_tag "$1")"
}

# The skips already sent to one server, next to the resume log (the same
# name the Windows uploader uses).
skips_sent_name() {
  printf 'skips-sent-%s.txt' "$(server_tag "$1")"
}

# 10 hex characters that name one server URL in file names.
server_tag() {
  local lower hex
  lower="$(printf '%s' "${1%/}" | tr '[:upper:]' '[:lower:]')"
  hex="$(printf '%s' "$lower" | shasum -a 256 2>/dev/null | cut -c1-10)"
  [ -n "$hex" ] || hex="$(printf '%s' "$lower" | sha256sum | cut -c1-10)"
  printf '%s' "$hex"
}

# One resume-log line: path, size, date, outcome, server (JSON, like Windows).
resume_line() {
  printf '{"path":"%s","size":%s,"mtime":%s,"outcome":"%s","server":"%s"}\n' \
    "$(json_escape "$1")" "$2" "$3" "$4" "$(json_escape "$5")"
}

# "path<tab>size<tab>mtime" (path JSON-escaped, as written) for every
# finished file in the resume log $1 for server $2. A torn last line is
# ignored, and so is a line a crash ran into the next one: the server field
# must follow the outcome directly. A Windows line end (the same kit run on
# both) is fine, and so is the byte-order mark Windows PowerShell 5.1 puts at
# the start of a file it makes. Finished: added, here, in_deleted, refused
# (written only for a lasting reason, see is_lasting_refusal).
# With $3 = "recheck", only the files whose outcomes so far are all "added"
# or "here": filed in an earlier run, or already in Banhall, but Banhall may
# still fail to read them ("here" also means still waiting to be read), so the
# run asks about them again (see "Asked again" below). Only "in_deleted" and a
# lasting "refused" are final without asking.
resume_keys() {
  [ -f "$1" ] || return 0
  local want
  want="\"server\":\"$(json_escape "$2")\"}"
  LC_ALL=C awk -v want="$want" -v only="${3:-}" '
    NR == 1 { sub(/^\357\273\277/, "") }
    { sub(/\r$/, "") }
    index($0, "{\"path\":\"") == 1 && substr($0, length($0) - length(want) + 1) == want {
      rest = substr($0, 10)
      j = 1; p = ""
      while (j <= length(rest)) { c = substr(rest, j, 1); if (c == "\\") { p = p c substr(rest, j + 1, 1); j += 2; continue } if (c == "\"") break; p = p c; j++ }
      tail = substr(rest, j)
      if (match(tail, /^","size":[0-9]+,"mtime":-?[0-9]+,"outcome":"(added|here|in_deleted|refused)",/) && substr(tail, RLENGTH + 1) == want) {
        split(substr(tail, 1, RLENGTH - 1), parts, /[:,]/)
        k = p "\t" parts[3] "\t" parts[5]
        if (only != "recheck") { print k; next }
        if (parts[7] != "\"added\"" && parts[7] != "\"here\"") { final[k] = 1; next }
        if (!(k in seen)) { seen[k] = 1; order[++n] = k }
      }
    }
    END { for (i = 1; i <= n; i++) if (!(order[i] in final)) print order[i] }' "$1"
}

# A refusal from /ingestion/stage that sending again would not change: the
# type, the size, a junk name, an empty file, a bad path, a path another
# file holds. Only these count as finished in the resume log; every other
# reason (missing, not_this_batch, in_use, bytes_missing, hash, or one this
# kit does not know) can pass, so the next run tries the file again.
is_lasting_refusal() {
  case "$1" in type|size|junk|empty|path|path_taken) return 0 ;; esac
  return 1
}

# "path<tab>reason" (path JSON-escaped, as written) for every skip in the
# remembered-skips file $1 for server $2. Torn, run-together and Windows
# line ends, and a byte-order mark, are read as in resume_keys.
sent_skip_keys() {
  [ -f "$1" ] || return 0
  local want
  want="\"server\":\"$(json_escape "$2")\"}"
  LC_ALL=C awk -v want="$want" '
    NR == 1 { sub(/^\357\273\277/, "") }
    { sub(/\r$/, "") }
    index($0, "{\"path\":\"") == 1 && substr($0, length($0) - length(want) + 1) == want {
      rest = substr($0, 10)
      j = 1; p = ""
      while (j <= length(rest)) { c = substr(rest, j, 1); if (c == "\\") { p = p c substr(rest, j + 1, 1); j += 2; continue } if (c == "\"") break; p = p c; j++ }
      tail = substr(rest, j)
      if (match(tail, /^","reason":"[a-z_]+",/) && substr(tail, RLENGTH + 1) == want) printf "%s\t%s\n", p, substr(tail, 13, RLENGTH - 14)
    }' "$1"
}

# The skip-list lines on stdin less those already sent with the same reason;
# $1 is a file of sent_skip_keys lines.
unsent_skips() {
  local in="$1.in"
  cat > "$in"
  cut -f1 "$in" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | paste - "$in" |
    LC_ALL=C awk -F'\t' 'FILENAME == ARGV[1] { sent[$1 "\t" $2] = 1; next }
      !(($1 "\t" $4) in sent) { print $2 "\t" $3 "\t" $4 "\t" $5 }' "$1" -
  rm -f "$in"
}

# POST the JSON file $2 to route $1 with the bearer key; the answer goes to
# file $3. Prints the HTTP status (000 for no answer). Tries 4 times when
# there is no answer, a timeout, too many requests or a server error other
# than 503.
api_post() {
  local route="$1" req="$2" resp="$3" status attempt
  for attempt in 0 1 2 3; do
    # An answer from an earlier call must never pass for this one's.
    rm -f "$resp"
    # Time limits: a connection that hangs must not stop the run for ever.
    status="$(curl -sS --connect-timeout 30 --max-time 300 -o "$resp" -w '%{http_code}' -X POST "$APP_URL$route" \
      -H "Authorization: Bearer $KEY" \
      -H "Content-Type: application/json; charset=utf-8" \
      --data-binary @"$req" 2>/dev/null)" || status="000"
    case "$status" in *[!0-9]*|"") status="000" ;; esac
    case "$status" in
      503) break ;;
      000|408|429|5??) [ "$attempt" -lt 3 ] && sleep "${RETRY_UNIT:-1}" ;;
      *) break ;;
    esac
  done
  printf '%s' "$status"
}

# Read file $1 for its hash, then post it to upload URL $2. One line to $4:
# "ok<tab>hash<tab>size<tab>storageId", "unreadable<tab>-<tab>0<tab>-",
# "empty<tab>-<tab>0<tab>-" or "too_large<tab>-<tab>size<tab>-" (the file
# changed since the walk), "read_failed<tab>-<tab>0<tab>detail" (reading took
# longer than READ_LIMIT_SEC), or "fail<tab>hash<tab>size<tab>HTTP nnn". No
# field is empty: a run of tabs is one separator to `IFS=$'\t' read`.
upload_bytes() {
  local file="$1" url="$2" ctype="$3" out="$4" hash size body status sid rc
  # The size again, now: a file emptied or grown past its limit since the
  # walk is listed, not sent.
  size="$(file_size "$file" 2>/dev/null)"
  case "$size" in ""|*[!0-9]*) printf 'unreadable\t-\t0\t-\n' > "$out"; return 0 ;; esac
  if [ "$size" -eq 0 ]; then printf 'empty\t-\t0\t-\n' > "$out"; return 0; fi
  if [ "$size" -gt "$(max_bytes_for "$(ext_of "$file")")" ]; then printf 'too_large\t-\t%s\t-\n' "$size" > "$out"; return 0; fi
  hash="$(with_time_limit "$READ_LIMIT_SEC" sha256_of "$file")"; rc=$?
  if [ "$rc" -eq 124 ]; then
    printf 'read_failed\t-\t0\treading it took over %s seconds (is OneDrive paused or offline?)\n' "$READ_LIMIT_SEC" > "$out"
    return 0
  fi
  if [ -z "$hash" ]; then printf 'unreadable\t-\t0\t-\n' > "$out"; return 0; fi
  body="$out.body"
  # A slow line may take a while for a 50 MB file; a stalled one gives up
  # after two minutes with nothing moving.
  status="$(curl -sS --connect-timeout 30 --speed-limit 1024 --speed-time 120 --max-time 3600 \
    -o "$body" -w '%{http_code}' -X POST "$url" \
    -H "Content-Type: $ctype" --data-binary @"$file" 2>/dev/null)" || status="000"
  case "$status" in *[!0-9]*|"") status="000" ;; esac
  sid=""
  [ "$status" = "200" ] && sid="$(sed -n 's/.*"storageId"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$body" | head -1)"
  rm -f "$body"
  if [ -n "$sid" ]; then printf 'ok\t%s\t%s\t%s\n' "$hash" "$size" "$sid" > "$out"
  else printf 'fail\t%s\t%s\tHTTP %s\n' "$hash" "$size" "$status" > "$out"; fi
}

# "12.3 MB" or "4.56 GB" for a byte count.
format_mb() {
  awk -v b="$1" 'BEGIN { if (b >= 1073741824) printf "%.2f GB", b / 1073741824; else printf "%.1f MB", b / 1048576 }'
}

# The progress line: files done of total, data sent of total, time left at
# the rate so far (after 5 seconds and 1 MB).
progress_line() {
  awk -v df="$1" -v tf="$2" -v db="$3" -v tb="$4" -v el="$5" '
    function mb(b) { if (b >= 1073741824) return sprintf("%.2f GB", b / 1073741824); return sprintf("%.1f MB", b / 1048576) }
    BEGIN {
      line = sprintf("Sent %d of %d files   %s of %s", df, tf, mb(db), mb(tb))
      if (el >= 5 && db >= 1048576 && tb > db) {
        s = (tb - db) / (db / el)
        if (s < 60) left = sprintf("%d s", s + 0.999)
        else { m = int(s / 60 + 0.999); if (m < 60) left = m " min"; else left = sprintf("%d h %02d min", int(m / 60), m % 60) }
        line = line "   about " left " left"
      }
      print line
    }'
}

# One CSV field, quoted. A value that starts with = + - @, a tab or a
# carriage return gets a ' in front, as the Import page's list does (csvCell
# in src/lib/components/import/importSkips.ts): Excel would otherwise run it
# as a formula when the admin opens skipped-files.csv.
csv_field() {
  local v="$1"
  case "$v" in [-=+@]*|$'\t'*|$'\r'*) v="'$v" ;; esac
  printf '"%s"' "$(printf '%s' "$v" | sed 's/"/""/g')"
}

# skipped-files.csv next to this script, rewritten each run.
write_skip_list() {
  local csv="$SCRIPT_DIR/skipped-files.csv" rel size code detail
  if [ ! -s "$SKIPLIST" ]; then rm -f "$csv" 2>/dev/null; return 1; fi
  {
    echo "Path,Size (bytes),Why it was not taken in,Reason code,Detail"
    tr '\t' '\037' < "$SKIPLIST" | while IFS=$'\037' read -r rel size code detail; do
      [ "$size" != "-" ] || size=""
      printf '%s,%s,%s,%s,%s\n' "$(csv_field "$rel")" "$size" "$(csv_field "$(skip_reason_text "$code")")" "$code" "$(csv_field "$detail")"
    done
  } > "$csv" 2>/dev/null || return 1
  return 0
}

# Send the skip-list lines not sent yet to Banhall, 200 at a time, less
# those an earlier run already sent with the same reason. Best effort:
# skipped-files.csv lists them either way. The ones Banhall recorded are
# remembered in $SKIPS_DONE. The HTTP status of the first group Banhall did
# not accept is left in SKIPS_FAILED (empty when every group went), for
# send_skips_before_exit.
send_skips() {
  local total part req pending status
  SKIPS_FAILED=""
  total="$(wc -l < "$SKIPLIST" | tr -d ' ')"
  [ "$SKIPS_SENT" -lt "$total" ] || return 0
  sent_skip_keys "$SKIPS_DONE" "$APP_URL" > "$WORK/sent-keys.tsv"
  tail -n "+$((SKIPS_SENT + 1))" "$SKIPLIST" | head -n "$((total - SKIPS_SENT))" |
    unsent_skips "$WORK/sent-keys.tsv" > "$WORK/skips-new.tsv"
  SKIPS_SENT="$total"
  rm -f "$WORK"/skp.*
  [ -s "$WORK/skips-new.tsv" ] || return 0
  # A run that ends with nothing to send has no run id yet.
  [ -n "${BATCH_KEY:-}" ] || start_batch
  split -a 4 -l 200 "$WORK/skips-new.tsv" "$WORK/skp."
  for part in "$WORK"/skp.*; do
    [ -f "$part" ] || continue
    req="$WORK/skips.json"; pending="$WORK/skips-sent.pending"
    # The detail is cut to 300 bytes BEFORE it is escaped (cutting after could
    # split a \" in two and break the JSON), less a broken last character.
    LC_ALL=C awk -F'\t' 'BEGIN { OFS = "\t" }
      { if (length($4) > 300) {
          $4 = substr($4, 1, 300)
          if ($4 ~ /[\300-\377]$/) $4 = substr($4, 1, 299)
          else if ($4 ~ /[\340-\377][\200-\277]$/) $4 = substr($4, 1, 298)
          else if ($4 ~ /[\360-\377][\200-\277][\200-\277]$/) $4 = substr($4, 1, 297) }
        print }' "$part" |
      sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' |
      SERVER_JSON="$(json_escape "$APP_URL")" LC_ALL=C awk -F'\t' -v bk="$BATCH_KEY" \
        -v remember=" $REMEMBERED_SKIP_REASONS " -v pend="$pending" '
        BEGIN { printf "{\"batchKey\":\"%s\",\"skips\":[", bk; printf "" > pend }
        { printf "%s{\"path\":\"%s\",\"reason\":\"%s\"", (NR > 1 ? "," : ""), $1, $3
          if ($2 != "" && $2 != "-") printf ",\"size\":%s", $2
          if ($4 != "") printf ",\"detail\":\"%s\"", $4
          printf "}"
          if (index(remember, " " $3 " ") > 0)
            printf "{\"path\":\"%s\",\"reason\":\"%s\",\"server\":\"%s\"}\n", $1, $3, ENVIRON["SERVER_JSON"] > pend }
        END { print "]}" }' > "$req"
    # Remembered only when Banhall says how many it recorded: a 200 from a
    # proxy or a Wi-Fi sign-in page is not Banhall.
    status="$(api_post /ingestion/skips "$req" "$WORK/skips-resp.json")"
    case "$status" in
      2??)
        if grep -q '"recorded"[[:space:]]*:' "$WORK/skips-resp.json" 2>/dev/null; then
          [ ! -s "$pending" ] || cat "$pending" >> "$SKIPS_DONE" 2>/dev/null
        else
          [ -n "$SKIPS_FAILED" ] || SKIPS_FAILED="$status"
        fi ;;
      *) [ -n "$SKIPS_FAILED" ] || SKIPS_FAILED="$status" ;;
    esac
    rm -f "$part" "$pending"
  done
}

# One run id for the whole run, so Banhall lists it as one batch.
start_batch() {
  BATCH_KEY="uploader-$(date -u +%Y%m%d-%H%M%S)-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
  log_line "RUN	$BATCH_KEY"
}

# A run that ends with nothing to send still tells Banhall about the files it
# left out, so History lists them (a remembered one only once, as in a normal
# run). When Banhall cannot be reached, the run stops the way a normal run
# does. An older server without the route (HTTP 404) is passed quietly.
send_skips_before_exit() {
  SKIPS_SENT=0
  send_skips
  case "$SKIPS_FAILED" in
    "") return 0 ;;
    404) log_line "SKIPS	not sent: older server"; return 0 ;;
  esac
  abort_run "$(abort_kind "$SKIPS_FAILED")" "skips: HTTP $SKIPS_FAILED"
}

# Stop a run the server or the network cut short. Finished files are in the
# resume log already, so the next run carries on from there.
abort_run() {
  echo ""
  case "$1" in
    key)
      echo "The access key in uploader-config.json is not valid."
      echo "It may have been revoked. Contact the dev team for a new kit."
      log_line "ABORTED	access key rejected	$2" ;;
    unavailable)
      echo "The server is not accepting uploads right now (HTTP 503)."
      echo "Contact the dev team, then run this again."
      log_line "ABORTED	server unavailable (HTTP 503)" ;;
    stalled)
      echo "OneDrive stopped giving the files: $2."
      echo "Check that OneDrive is running, signed in and not paused, then run this again. Files already sent are skipped."
      log_line "ABORTED	files could not be read	$2" ;;
    network)
      echo "Lost the connection to Banhall."
      echo "Check the internet connection and run this again. Files already sent are skipped."
      log_line "ABORTED	no connection	$2" ;;
    *)
      echo "Banhall answered with an error: $2"
      echo "Run this again later. Files already sent are skipped. If it keeps happening, contact the dev team."
      log_line "ABORTED	server error	$2" ;;
  esac
  write_skip_list && echo "Files not taken in so far are listed in $SCRIPT_DIR/skipped-files.csv"
  pause_exit 1
}

abort_kind() {
  case "$1" in
    401|403) echo key ;;
    503) echo unavailable ;;
    000) echo network ;;
    *) echo server ;;
  esac
}

# One run at a time per kit folder: a second copy started while one runs
# would send every file again in a batch of its own. The lock is a folder
# next to the script ($1) holding the running copy's process id. One left
# behind by a copy that was killed (no such uploader process any more) is
# taken over. 0 when this run holds the lock (or the kit folder is read-only,
# where no lock can be kept), 1 when another copy is running.
take_run_lock() {
  local dir="$1" pid cmd
  RUN_LOCK_HELD=0
  if mkdir "$dir" 2>/dev/null; then
    printf '%s\n' "$$" > "$dir/pid" 2>/dev/null; RUN_LOCK_HELD=1; return 0
  fi
  [ -d "$dir" ] || return 0
  pid="$(cat "$dir/pid" 2>/dev/null)"
  # A copy that made the folder a moment ago may not have written its id yet.
  if [ -z "$pid" ]; then sleep 1; pid="$(cat "$dir/pid" 2>/dev/null)"; fi
  case "$pid" in *[!0-9]*) pid="" ;; esac
  # 0 is no process ("kill -0 0" asks this shell's own group, which always
  # answers), and this shell's own id means the lock is this run's already.
  # Too many digits is no process either (it would overflow the test).
  [ "${#pid}" -le 9 ] || pid=""
  if [ -n "$pid" ] && { [ "$pid" -eq 0 ] || [ "$pid" -eq "$$" ]; }; then pid=""; fi
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    cmd="$(ps -p "$pid" -o command= 2>/dev/null)"
    case "$cmd" in ""|*banhall-uploader*) return 1 ;; esac
  fi
  rm -rf "$dir" 2>/dev/null
  mkdir "$dir" 2>/dev/null || return 1
  printf '%s\n' "$$" > "$dir/pid" 2>/dev/null; RUN_LOCK_HELD=1
  return 0
}

release_run_lock() {
  [ "${RUN_LOCK_HELD:-0}" = "1" ] || return 0
  rm -rf "$1" 2>/dev/null
  RUN_LOCK_HELD=0
}

# META lines (rel<TAB>full<TAB>size<TAB>mtime in ms) from the stat lines in
# $1 (size<TAB>seconds<TAB>full path) for the FILELIST lines in $2. A file
# with no stat line (gone, or unreadable, since the walk) goes to $SKIPLIST
# as unreadable. The date is printed with %.0f: an awk that turns a large
# number into text with CONVFMT ("%.6g") would print 1.797e+12, and two dates
# minutes apart would look the same.
meta_rows() {
  LC_ALL=C awk -F'\t' -v skips="$SKIPLIST" 'FILENAME == ARGV[1] { sz[$3] = $1; mt[$3] = $2; next }
    ($2 in sz) { printf "%s\t%s\t%s\t%.0f\n", $1, $2, sz[$2], mt[$2] * 1000; next }
    { printf "%s\t-\tunreadable\tits size and date could not be read\n", $1 >> skips }' "$1" "$2"
}

# The keep/skip split for the resume log: lines of $2 (META:
# rel<TAB>full<TAB>size<TAB>mtime) whose path, size AND date match a finished
# file in the resume_keys lines of $1 are dropped; the rest go to stdout. A
# file whose size or date changed since it was logged is asked about again.
# The count dropped goes to file $3.
drop_resumed() {
  sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' < <(cut -f1 "$2") | paste - "$2" |
    LC_ALL=C awk -F'\t' -v out="$3" '
      FILENAME == ARGV[1] { done[$1 "\t" $2 "\t" $3] = 1; next }
      (($1 "\t" $4 "\t" $5) in done) { n++; next }
      { print $2 "\t" $3 "\t" $4 "\t" $5 }
      END { print n + 0 > out }' "$1" -
}

# The opposite of drop_resumed: the lines of $2 (META) whose path, size and
# date match a resume_keys line of $1, as META lines.
resumed_rows() {
  sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' < <(cut -f1 "$2") | paste - "$2" |
    LC_ALL=C awk -F'\t' '
      FILENAME == ARGV[1] { want[$1 "\t" $2 "\t" $3] = 1; next }
      (($1 "\t" $4 "\t" $5) in want) { print $2 "\t" $3 "\t" $4 "\t" $5 }' "$1" -
}

# Asked again: a file the resume log has only as "added" or "here" was filed
# in an earlier run or was already in Banhall, but Banhall may have failed to
# read it since ("here" also means still waiting to be read, staged from the
# Import page or another kit). $1 holds those files as META lines; Banhall is
# asked about them by path, size and date (500 at a time, no bytes read). The
# ones it answers "changed" or "new" are printed, to be sent again;
# "in_deleted" is written to the resume log. "here" is not written again, so
# the file is asked about again on every run (one call per 500 files). When
# Banhall cannot be
# asked (no connection, or an older server without /ingestion/check), the
# rest stay skipped as before: nothing printed, nothing lost.
recheck_added() {
  local part status
  [ -s "$1" ] || return 0
  rm -f "$WORK"/rck.*
  split -a 4 -l 500 "$1" "$WORK/rck."
  for part in "$WORK"/rck.*; do
    [ -f "$part" ] || continue
    cut -f1,3,4 "$part" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' |
      LC_ALL=C awk -F'\t' 'BEGIN { printf "{\"files\":[" }
        { printf "%s{\"path\":\"%s\",\"size\":%s,\"mtime\":%s}", (NR > 1 ? "," : ""), $1, $2, $3 }
        END { print "]}" }' > "$WORK/recheck.json"
    status="$(api_post /ingestion/check "$WORK/recheck.json" "$WORK/recheck-resp.json")"
    if [ "$status" != "200" ]; then
      log_line "RECHECK	not asked: HTTP $status"
      break
    fi
    json_results state "$WORK/recheck-resp.json" > "$WORK/recheck-answers.tsv"
    join_answers "$WORK/recheck-answers.tsv" "$part" > "$WORK/recheck-states.tsv"
    while IFS=$'\t' read -r REL FILE SIZE MTIME STATE; do
      case "$STATE" in
        in_deleted) resume_line "$REL" "$SIZE" "$MTIME" "$STATE" "$APP_URL" >> "$RESUME" 2>/dev/null ;;
        changed|new) printf '%s\t%s\t%s\t%s\n' "$REL" "$FILE" "$SIZE" "$MTIME" ;;
      esac
    done < "$WORK/recheck-states.tsv"
  done
  rm -f "$WORK"/rck.*
}

# tests/run-tests.sh sources this file to call the functions above. Everything
# below runs the actual upload.
if [ "${BANHALL_UPLOADER_LIB_ONLY:-0}" = "1" ]; then
  return 0
fi

if [ ! -f "$CONFIG" ]; then
  echo "Missing uploader-config.json next to this script."
  pause_exit 1
fi
APP_URL="$(json_get url)"; APP_URL="${APP_URL%/}"
KEY="$(json_get key)"
ROOT="$(json_get root)"
# Optional settings: "excludeFolders" (a comma list, "none" for none) and
# "parallel" (files sent at once, 1 to 6, default 5).
EXCLUDE_FOLDERS_RAW="$(json_get excludeFolders)"
if grep -q '"excludeFolders"' "$CONFIG"; then EXCLUDE_FOLDERS="$EXCLUDE_FOLDERS_RAW"; fi
case "$(printf '%s' "$EXCLUDE_FOLDERS" | tr '[:upper:]' '[:lower:]' | tr -d ' ')" in none) EXCLUDE_FOLDERS="" ;; esac
FREE_UP_SPACE_RAW="$(sed -nE 's/.*"freeUpSpace"[[:space:]]*:[[:space:]]*(true|false).*/\1/p' "$CONFIG" | head -1)"
PARALLEL_RAW="$(sed -nE 's/.*"parallel"[[:space:]]*:[[:space:]]*"?([0-9]+)"?.*/\1/p' "$CONFIG" | head -1)"
if [ -n "$PARALLEL_RAW" ]; then
  PARALLEL="$PARALLEL_RAW"
  [ "$PARALLEL" -ge 1 ] || PARALLEL=1
  [ "$PARALLEL" -le 6 ] || PARALLEL=6
fi

case "$APP_URL" in
  https://*) : ;;
  *) echo "Config error: url must start with https://"; pause_exit 1 ;;
esac
if [ "${#KEY}" -lt 32 ]; then
  echo "Config error: key looks wrong (too short)."
  pause_exit 1
fi

# One run at a time from this kit folder (see take_run_lock).
RUN_LOCK="$SCRIPT_DIR/.uploader-running"
if ! take_run_lock "$RUN_LOCK"; then
  echo "The uploader is already running from this folder."
  echo "Let that run finish (or close its window), then run this again."
  pause_exit 1
fi
trap 'release_run_lock "$RUN_LOCK"' EXIT

# Folders to scan.
#
# Arguments win (not persisted — an argument-less run later still uses the
# remembered root). Otherwise: config "root" wins; otherwise auto-detect the
# synced OneDrive folder (locations differ per machine: ~/OneDrive,
# "OneDrive - Org", ~/Library/CloudStorage/OneDrive-…), look for an
# "Applications" folder up to 3 levels deep, confirm the guess with the user,
# and let them pick the real folder if the guess is wrong — we can't assume
# every machine's layout.
ROOTS=()
FILE_ARG=""
if [ "$#" -gt 0 ]; then
  for p in "$@"; do
    case "$(root_state "$p")" in
      ok) ROOTS+=("$(cd "$p" && pwd)") ;;
      is_file)
        # One stray file alongside real folders must not kill the run; only a
        # run left with no folder at all reports it as the root mistake.
        [ -n "$FILE_ARG" ] || FILE_ARG="$p"
        echo "  ! skipped (pass folders, not single files): $p"
        ;;
      *) echo "  ! skipped (not found): $p" ;;
    esac
  done
  if [ "${#ROOTS[@]}" -eq 0 ]; then
    [ -n "$FILE_ARG" ] && require_folder "$FILE_ARG"
    echo "None of the given paths were folders."
    pause_exit 1
  fi
else
  FOUND_ONEDRIVE=""
  # A remembered folder is a default, not a lock-in: confirm it each run and
  # offer the chooser again (client feedback Aug 18).
  case "$(root_state "$ROOT")" in
    ok)
      echo "Last time you scanned:"
      echo "  $ROOT"
      read -r -p "Scan this folder again? (y = yes / c = choose a different folder) " AGAIN || AGAIN=""
      case "$AGAIN" in
        y|Y|yes|YES) : ;;
        *) ROOT="$(pick_folder "$ROOT")" ;;
      esac
      ;;
    is_file)
      # A remembered path that now names a file is a broken config, not a
      # folder to guess past: stop the same way a typed one does.
      require_folder "$ROOT"
      ;;
    *)
      if [ -n "$ROOT" ]; then
        echo "The remembered folder no longer exists: $ROOT"
        ROOT=""
      fi
      ;;
  esac
  if [ -z "$ROOT" ]; then
    GUESS=""
    for od in "$HOME/Library/CloudStorage"/OneDrive* "$HOME"/OneDrive*; do
      [ -d "$od" ] || continue
      FOUND_ONEDRIVE="$od"
      hit="$(guess_applications_root "$od")"
      if [ -n "$hit" ]; then GUESS="$hit"; break; fi
    done

    if [ -n "$GUESS" ]; then
      echo "Found a likely documents folder:"
      echo "  $GUESS"
      read -r -p "Scan this folder? (y = yes / c = choose a different folder) " PICK
      case "$PICK" in
        y|Y|yes|YES) ROOT="$GUESS" ;;
        *) ROOT="$(pick_folder "$GUESS")" ;;
      esac
    elif [ -n "$FOUND_ONEDRIVE" ]; then
      echo "Found your OneDrive at: $FOUND_ONEDRIVE"
      echo "Now choose the folder inside it that holds your client documents."
      ROOT="$(pick_folder "$FOUND_ONEDRIVE")"
    else
      echo "Could not find a OneDrive folder on this computer."
      echo "Choose the folder that holds your client documents."
      ROOT="$(pick_folder "$HOME")"
    fi
  fi
  require_folder "$ROOT"
  ROOT="$(cd "$ROOT" && pwd)"
  # Persist so the next run scans the same folder without asking again.
  save_root "$ROOT"
  ROOTS=("$ROOT")
fi

echo ""
echo "Banhall document uploader"
for r in "${ROOTS[@]}"; do
  echo "  Scanning (read-only): $r"
done
echo "  Sending to:           $APP_URL"
echo ""

FILELIST="$(mktemp)"
EXTLIST="$(mktemp)"
SCANLOG="$(mktemp)"
SORTED="$(mktemp)"
SKIPLIST="$(mktemp)"
WORK="$(mktemp -d)"
trap 'rm -f "$FILELIST" "$EXTLIST" "$SCANLOG" "$SORTED" "$SKIPLIST"; rm -rf "$WORK"; release_run_lock "$RUN_LOCK"' EXIT
# The resume log and the skips Banhall already has, one of each per server.
RESUME="$SCRIPT_DIR/$(resume_log_name "$APP_URL")"
SKIPS_DONE="$SCRIPT_DIR/$(skips_sent_name "$APP_URL")"
BATCH_KEY=""
# The server reads clientName from the first path segment and fiscalYear from
# the second (`Client/Fiscal year/…`): it rejects a one-segment path; it
# accepts two but classifies the directory part alone, so the fiscal year is
# undefined and the item lands as docKind "unknown" (pair key "Client::?");
# three segments are what classification needs. A rel relative to the chosen
# folder alone is therefore only right when that folder IS the Applications
# folder. root_prefix rebuilds the
# ancestry from the root's own absolute path in every mode (remembered,
# chosen, argument): a folder below the client level still sends
# `Client/Fiscal year/…`, and the Applications folder itself yields an empty
# prefix, so existing uploads keep their dedupe keys. A root with no
# Applications folder above it also gets an empty prefix (it is taken to be
# the corpus folder, as every run did before), and upload_refusal checks that
# assumption against this root's own rels before anything is sent.
REFUSAL_REASONS=""
REFUSAL_GUIDANCE=""
UNANCHORED=()
for r in "${ROOTS[@]}"; do
  before="$(wc -l < "$FILELIST" | tr -d ' ')"
  collect_candidates "$r" "$(root_prefix "$r")"
  if [ "$(root_anchor_index "$r")" -lt 0 ]; then
    refusal="$(tail -n "+$((before + 1))" "$FILELIST" | cut -f1 | upload_refusal "$r")"
    if [ -n "$refusal" ]; then
      REFUSAL_REASONS="$REFUSAL_REASONS$(printf '%s\n' "$refusal" | sed -n 1p)
"
      REFUSAL_GUIDANCE="$REFUSAL_GUIDANCE$(printf '%s\n' "$refusal" | sed -n '2,$p')
"
    else
      UNANCHORED+=("$r")
    fi
  fi
  # The SCAN_* globals describe one root, so the block is rendered now, while
  # they still hold this root's numbers.
  if [ "${#ROOTS[@]}" -gt 1 ]; then echo "Root: $r" >> "$SCANLOG"; fi
  format_scan_diagnostics "$(under_onedrive "$r")" >> "$SCANLOG"
done
# sort -u drops duplicate rels from nested/overlapping argument folders.
sort -u -t "$(printf '\t')" -k1,1 "$FILELIST" > "$SORTED"
mv "$SORTED" "$FILELIST"
COUNT="$(wc -l < "$FILELIST" | tr -d ' ')"

echo "Found $COUNT document(s) (.docx/.doc/.pdf/.txt/.vtt/.xlsx/.xls/.csv)."

# Show what the server will label the files with before asking for a y: the
# client and fiscal-year folders with a count, never a document name. The same
# lines go to the log so a mislabelled batch can be traced to the run.
# Process substitution, not a pipe: a pipeline stage is a subshell, and
# log_line's flags would not come back, so the next write would truncate the
# log and lose the LABELS lines.
announce_labels < <(cut -f1 "$FILELIST")
for r in ${UNANCHORED[@]+"${UNANCHORED[@]}"}; do
  warn_line "No \"Applications\" folder above $r - treating it as the corpus folder (client folders directly inside it)."
done
if [ "$WALK_ERRORS" -gt 0 ]; then
  warn_line "$WALK_ERRORS folder(s) or file(s) could not be opened and are left out. They are listed in skipped-files.csv with the reason \"unreadable\"."
fi
if [ "$EXCLUDED_COUNT" -gt 0 ]; then
  echo "  Left out: $EXCLUDED_COUNT file(s) in company folders whose name contains $EXCLUDE_FOLDERS. To send them, change \"excludeFolders\" in uploader-config.json."
  log_line "EXCLUDED	$EXCLUDED_COUNT file(s) in company folders named like: $EXCLUDE_FOLDERS"
fi

# A root with no Applications folder above it whose files would arrive
# without Client and Fiscal-year folders, or that sits above an Applications
# folder, is a wrong pick, not a batch to send: say which folder to choose and
# stop before the question. Reasons and guidance carry folder names only.
if [ -n "$REFUSAL_REASONS" ]; then
  refuse_upload "$REFUSAL_REASONS" "$REFUSAL_GUIDANCE"
fi

# Zero found is the report that used to arrive with nothing to act on. Print
# and log the breakdown: counts and extensions only, never a document name.
if [ "$COUNT" -eq 0 ]; then
  while IFS= read -r line; do
    echo "  $line"
    log_line "SCAN	$line"
  done < "$SCANLOG"
  if [ "$LOG_WRITTEN" -eq 1 ]; then
    echo "The same breakdown was saved to upload-log.txt - send that file to the dev team."
  else
    echo "Could not write upload-log.txt next to the script - send a screenshot of this window instead."
  fi
  # The files left out are listed even when none is left to send: the
  # warning above already points at skipped-files.csv for unreadable folders.
  if write_skip_list && [ "$WALK_ERRORS" -eq 0 ]; then
    echo "Files not taken in are listed in $SCRIPT_DIR/skipped-files.csv"
  fi
  # Banhall hears about them too, but only from folders under an
  # Applications folder: a folder with no documents and no Applications
  # folder above it is most likely the wrong pick, and the names of the files
  # in it are not Banhall's to keep.
  [ "${#UNANCHORED[@]}" -gt 0 ] || send_skips_before_exit
  echo "Nothing to upload."
  pause_exit 0
fi

# Size and date of every file in one pass (names, sizes and dates only:
# nothing is opened). META: rel<TAB>full<TAB>size<TAB>mtime in ms.
META="$WORK/meta.tsv"
if stat -f '%z' / >/dev/null 2>&1; then STAT_FMT=(-f '%z	%m	%N' --); else STAT_FMT=(-c '%s	%Y	%n' --); fi
cut -f2 "$FILELIST" | tr '\n' '\0' | xargs -0 stat "${STAT_FMT[@]}" 2>/dev/null > "$WORK/stat.tsv" || true
# A file gone (or unreadable) between the walk and now is listed, not lost.
meta_rows "$WORK/stat.tsv" "$FILELIST" > "$META"

# Files finished in an earlier run (same path, size and date) are not even
# asked about again.
resume_keys "$RESUME" "$APP_URL" > "$WORK/done.tsv"
drop_resumed "$WORK/done.tsv" "$META" "$WORK/resumed.txt" > "$WORK/meta2.tsv"
RESUMED="$(cat "$WORK/resumed.txt")"
# Files logged only as "added" or "here" are asked about again
# (recheck_added): one Banhall failed to read goes back into the files to send.
if [ "$RESUMED" -gt 0 ]; then
  resume_keys "$RESUME" "$APP_URL" recheck > "$WORK/recheck-keys.tsv"
  if [ -s "$WORK/recheck-keys.tsv" ]; then
    resumed_rows "$WORK/recheck-keys.tsv" "$META" > "$WORK/recheck.tsv"
    recheck_added "$WORK/recheck.tsv" > "$WORK/back.tsv"
    BACK="$(wc -l < "$WORK/back.tsv" | tr -d ' ')"
    if [ "$BACK" -gt 0 ]; then
      cat "$WORK/back.tsv" >> "$WORK/meta2.tsv"
      sort -t "$(printf '\t')" -k1,1 "$WORK/meta2.tsv" > "$WORK/meta3.tsv"
      mv "$WORK/meta3.tsv" "$WORK/meta2.tsv"
      RESUMED=$((RESUMED - BACK))
      echo "Banhall could not use $BACK file(s) sent in an earlier run, so they are sent again."
      log_line "RESEND	$BACK file(s) sent in an earlier run are sent again"
    fi
  fi
fi
mv "$WORK/meta2.tsv" "$META"
[ "$RESUMED" -eq 0 ] || echo "$RESUMED file(s) were finished in an earlier run and are skipped."

# Empty and too-large files are listed, not sent.
LC_ALL=C awk -F'\t' -v large="$LARGE_EXT" -v big="$LARGE_MAX_BYTES" -v small="$MAX_BYTES" -v skips="$SKIPLIST" '
  { name = $1; sub(/.*\//, "", name); ext = ""; if (match(name, /\.[^.]*$/)) ext = tolower(substr(name, RSTART))
    lim = small; if (index(" " large " ", " " ext " ") > 0) lim = big
    if ($3 == 0) { printf "%s\t%s\tempty\t\n", $1, $3 >> skips; next }
    if ($3 > lim) { printf "%s\t%s\ttoo_large\t\n", $1, $3 >> skips; next }
    print }' "$META" > "$WORK/meta2.tsv"
mv "$WORK/meta2.tsv" "$META"
COUNT="$(wc -l < "$META" | tr -d ' ')"

if [ "$COUNT" -eq 0 ]; then
  echo "Nothing new to send."
  write_skip_list && echo "Files not taken in are listed in $SCRIPT_DIR/skipped-files.csv"
  send_skips_before_exit
  pause_exit 0
fi

# Big first runs: offer a small test batch so the review queue can be checked
# before committing to a full historical ingestion. Re-running later sends
# the rest; files already sent are skipped.
TEST_BATCH=0
if [ "$COUNT" -gt "$TEST_CAP" ]; then
  read -r -p "Upload ALL $COUNT, or just the first $TEST_CAP as a TEST batch? (a = all / t = test $TEST_CAP / n = cancel) " MODE || MODE=""
  # Only an explicit answer proceeds: Enter, typos, and closed stdin all
  # cancel. The dangerous option (everything) must never be the default.
  case "$MODE" in
    a|A|all|ALL) : ;;
    t|T|test|TEST)
      head -n "$TEST_CAP" "$META" > "$WORK/meta2.tsv"
      mv "$WORK/meta2.tsv" "$META"
      TEST_BATCH=1
      echo "Test mode: uploading the first $TEST_CAP documents. Run again later and choose 'a' for the rest."
      ;;
    *) echo "Cancelled. Nothing was uploaded."; pause_exit 0 ;;
  esac
else
  read -r -p "Upload them to the Banhall review queue now? (y/n) " ANSWER
  case "$ANSWER" in
    y|Y|yes|YES) : ;;
    *) echo "Cancelled. Nothing was uploaded."; pause_exit 0 ;;
  esac
fi

start_batch
ADDED=0; HERE=0
# A test batch tells Banhall only about the files it sends: the files the
# walk left out across the tree wait for a full run.
SKIPS_SENT=0
[ "$TEST_BATCH" -eq 0 ] || SKIPS_SENT="$(wc -l < "$SKIPLIST" | tr -d ' ')"

# Ask first: which of these does Banhall already have? 500 at a time, by
# path, size and date. STATES: rel<TAB>full<TAB>size<TAB>mtime<TAB>state.
echo "Asking Banhall which of these it already has..."
OLD_ROUTE=0
STATES="$WORK/states.tsv"; : > "$STATES"
split -a 4 -l 500 "$META" "$WORK/chunk."
CHECKED=0
for chunk in "$WORK"/chunk.*; do
  cut -f1,3,4 "$chunk" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' |
    LC_ALL=C awk -F'\t' 'BEGIN { printf "{\"files\":[" }
      { printf "%s{\"path\":\"%s\",\"size\":%s,\"mtime\":%s}", (NR > 1 ? "," : ""), $1, $2, $3 }
      END { print "]}" }' > "$WORK/check.json"
  status="$(api_post /ingestion/check "$WORK/check.json" "$WORK/check-resp.json")"
  if [ "$status" = "404" ] && [ "$CHECKED" -eq 0 ]; then OLD_ROUTE=1; break; fi
  [ "$status" = "200" ] || abort_run "$(abort_kind "$status")" "check: HTTP $status"
  json_results state "$WORK/check-resp.json" > "$WORK/answers.tsv"
  join_answers "$WORK/answers.tsv" "$chunk" >> "$STATES"
  CHECKED=$((CHECKED + $(wc -l < "$chunk" | tr -d ' ')))
  printf '\r  Checked %s of %s' "$CHECKED" "$COUNT"
done
rm -f "$WORK"/chunk.*
echo ""

if [ "$OLD_ROUTE" -eq 1 ]; then
  # An older Banhall without the new routes: one file at a time through
  # /ingestion/upload, which takes the first five types only, up to 15 MB.
  echo "This Banhall server uses the older upload route: files go one at a time."
  log_line "MODE	old upload route"
  while IFS=$'\t' read -r REL FILE _size _mtime; do
    case " $OLD_ROUTE_EXT " in
      *" $(ext_of "$REL") "*) upload_one "$REL" "$FILE" </dev/null ;;
      *) printf '%s\t%s\tfile_type\tthis Banhall server does not take this type yet\n' "$REL" "$_size" >> "$SKIPLIST" ;;
    esac
  done < "$META"
  echo ""
  echo "Done. Uploaded: $STAGED   Skipped: $SKIPPED   Too large: $TOO_LARGE   Failed: $FAILED"
  write_skip_list && echo "Files not taken in are listed in $SCRIPT_DIR/skipped-files.csv"
else
  SEND="$WORK/to-send.tsv"; : > "$SEND"
  IN_DELETED=0
  while IFS=$'\t' read -r REL FILE SIZE MTIME STATE; do
    case "$STATE" in
      here)
        HERE=$((HERE + 1))
        resume_line "$REL" "$SIZE" "$MTIME" here "$APP_URL" >> "$RESUME" 2>/dev/null ;;
      in_deleted)
        IN_DELETED=$((IN_DELETED + 1))
        printf '%s\t%s\tin_deleted\t\n' "$REL" "$SIZE" >> "$SKIPLIST"
        resume_line "$REL" "$SIZE" "$MTIME" in_deleted "$APP_URL" >> "$RESUME" 2>/dev/null ;;
      *) printf '%s\t%s\t%s\t%s\n' "$REL" "$FILE" "$SIZE" "$MTIME" >> "$SEND" ;;
    esac
  done < "$STATES"
  TOTAL_FILES="$(wc -l < "$SEND" | tr -d ' ')"
  TOTAL_BYTES="$(awk -F'\t' '{ s += $3 } END { printf "%.0f", s + 0 }' "$SEND")"
  echo "Already in Banhall: $HERE   In Deleted in Banhall: $IN_DELETED   To send: $TOTAL_FILES ($(format_mb "$TOTAL_BYTES"))"
  log_line "CHECKED	here $HERE	in_deleted $IN_DELETED	to_send $TOTAL_FILES"
  send_skips

  DONE_FILES=0; DONE_BYTES=0; STARTED=$SECONDS
  # Reads in a row that ran out of time with no file read in between: as
  # many as are sent at once (at least 3) means OneDrive is not giving files.
  STALLS=0; STALL_LIMIT="$PARALLEL"; [ "$STALL_LIMIT" -ge 3 ] || STALL_LIMIT=3
  if [ "$TOTAL_FILES" -gt 0 ]; then
    echo "Sending $PARALLEL at a time. You can stop with Ctrl+C and run this again later to carry on."
  fi
  # Own prefix: a glob that also matched the to-send list would send twice.
  split -a 4 -l 25 "$SEND" "$WORK/part."
  for chunk in "$WORK"/part.*; do
    [ -f "$chunk" ] || continue
    # The chunk's lines as an array, read line by line for bash 3.2.
    ROWS=(); while IFS= read -r line; do ROWS[${#ROWS[@]}]="$line"; done < "$chunk"
    PENDING=""; i=0; while [ "$i" -lt "${#ROWS[@]}" ]; do PENDING="$PENDING $i"; i=$((i + 1)); done
    : > "$WORK/ok.tsv"
    for round in 0 1 2 3; do
      set -- $PENDING
      [ "$#" -gt 0 ] || break
      [ "$round" -eq 0 ] || sleep $(( ${RETRY_UNIT:-1} * (1 << (round - 1)) ))
      printf '{"count":%s}' "$#" > "$WORK/url.json"
      status="$(api_post /ingestion/upload-url "$WORK/url.json" "$WORK/url-resp.json")"
      [ "$status" = "200" ] || abort_run "$(abort_kind "$status")" "upload-url: HTTP $status"
      URLS=(); while IFS= read -r line; do URLS[${#URLS[@]}]="$line"; done < <(json_urls "$WORK/url-resp.json")
      [ "${#URLS[@]}" -ge "$#" ] || abort_run server "upload-url: too few links"
      # Read and send up to PARALLEL files at once (one wave), each to its
      # own link, and read the wave's results before the next wave starts:
      # a stall stops the run after one wave, not after the whole chunk.
      PENDING=""; j=0
      while [ "$#" -gt 0 ] && [ "$STALLS" -lt "$STALL_LIMIT" ]; do
        WAVE=""; n=0
        while [ "$#" -gt 0 ] && [ "$n" -lt "$PARALLEL" ]; do
          k="$1"; shift
          IFS=$'\t' read -r REL FILE SIZE MTIME <<< "${ROWS[$k]}"
          upload_bytes "$FILE" "${URLS[$j]}" "$(content_type_for "$(ext_of "$REL")")" "$WORK/res.$k" </dev/null &
          j=$((j + 1)); n=$((n + 1)); WAVE="$WAVE $k"
        done
        wait
        for k in $WAVE; do
          IFS=$'\t' read -r REL FILE SIZE MTIME <<< "${ROWS[$k]}"
          IFS=$'\t' read -r kind hash rsize sid < "$WORK/res.$k"
          case "$kind" in
            ok)
              STALLS=0
              printf '%s\t%s\t%s\t%s\t%s\n' "$REL" "$rsize" "$MTIME" "$hash" "$sid" >> "$WORK/ok.tsv" ;;
            unreadable|empty|too_large|read_failed)
              # Not read, or changed since the walk: listed, not sent. Only a
              # read that ran out of time carries a detail.
              [ "$sid" != "-" ] || sid=""
              [ "$kind" != "too_large" ] || SIZE="$rsize"
              [ "$kind" != "read_failed" ] || STALLS=$((STALLS + 1))
              printf '%s\t%s\t%s\t%s\n' "$REL" "$SIZE" "$kind" "$sid" >> "$SKIPLIST"
              log_line "NOT_TAKEN	$REL	$kind"
              DONE_FILES=$((DONE_FILES + 1)); DONE_BYTES=$((DONE_BYTES + SIZE)) ;;
            *)
              if [ "$round" -lt 3 ]; then PENDING="$PENDING $k"
              else
                printf '%s\t%s\tupload_failed\t%s\n' "$REL" "$SIZE" "$sid" >> "$SKIPLIST"
                log_line "NOT_TAKEN	$REL	upload_failed	$sid"
                DONE_FILES=$((DONE_FILES + 1)); DONE_BYTES=$((DONE_BYTES + SIZE))
              fi ;;
          esac
          rm -f "$WORK/res.$k"
        done
      done
      # Stalled: what was uploaded is still filed below, then the run stops.
      [ "$STALLS" -lt "$STALL_LIMIT" ] || break
    done

    # File what was sent, in one call.
    if [ -s "$WORK/ok.tsv" ]; then
      sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' "$WORK/ok.tsv" |
        LC_ALL=C awk -F'\t' -v bk="$BATCH_KEY" 'BEGIN { printf "{\"batchKey\":\"%s\",\"files\":[", bk }
          { printf "%s{\"path\":\"%s\",\"size\":%s,\"mtime\":%s,\"hash\":\"%s\",\"storageId\":\"%s\"}", (NR > 1 ? "," : ""), $1, $2, $3, $4, $5 }
          END { print "]}" }' > "$WORK/stage.json"
      status="$(api_post /ingestion/stage "$WORK/stage.json" "$WORK/stage-resp.json")"
      case "$status" in 401|403|503) abort_run "$(abort_kind "$status")" "stage: HTTP $status" ;; esac
      if [ "$status" = "200" ]; then
        json_results outcome "$WORK/stage-resp.json" > "$WORK/outcomes.tsv"
        json_results reason "$WORK/stage-resp.json" > "$WORK/reasons.tsv"
        join_answers "$WORK/outcomes.tsv" "$WORK/ok.tsv" > "$WORK/staged1.tsv"
        join_answers "$WORK/reasons.tsv" "$WORK/ok.tsv" | cut -f6 > "$WORK/staged2.tsv"
        paste "$WORK/staged1.tsv" "$WORK/staged2.tsv" > "$WORK/staged.tsv"
      else
        awk -F'\t' -v s="$status" '{ print $0 "\t\tcould not be filed: HTTP " s }' "$WORK/ok.tsv" > "$WORK/staged.tsv"
      fi
      # \037, not a tab: an empty outcome must not pull the reason into its place.
      tr '\t' '\037' < "$WORK/staged.tsv" > "$WORK/staged.usv"
      while IFS=$'\037' read -r REL SIZE MTIME _hash _sid OUTCOME REASON; do
        case "$OUTCOME" in
          staged)
            ADDED=$((ADDED + 1)); log_line "STAGED	$REL"
            resume_line "$REL" "$SIZE" "$MTIME" added "$APP_URL" >> "$RESUME" 2>/dev/null ;;
          unchanged)
            HERE=$((HERE + 1)); log_line "HERE	$REL"
            resume_line "$REL" "$SIZE" "$MTIME" here "$APP_URL" >> "$RESUME" 2>/dev/null ;;
          in_deleted|refused)
            printf '%s\t%s\t%s\t%s\n' "$REL" "$SIZE" "$OUTCOME" "$REASON" >> "$SKIPLIST"
            log_line "NOT_TAKEN	$REL	$OUTCOME	$REASON"
            # A refusal for a passing reason is tried again next run.
            if [ "$OUTCOME" = "in_deleted" ] || is_lasting_refusal "$REASON"; then
              resume_line "$REL" "$SIZE" "$MTIME" "$OUTCOME" "$APP_URL" >> "$RESUME" 2>/dev/null
            fi ;;
          *)
            printf '%s\t%s\tupload_failed\t%s\n' "$REL" "$SIZE" "${REASON:-no answer for this file}" >> "$SKIPLIST"
            log_line "NOT_TAKEN	$REL	upload_failed	$REASON" ;;
        esac
        DONE_FILES=$((DONE_FILES + 1)); DONE_BYTES=$((DONE_BYTES + SIZE))
      done < "$WORK/staged.usv"
    fi
    printf '\r%-79s' "$(progress_line "$DONE_FILES" "$TOTAL_FILES" "$DONE_BYTES" "$TOTAL_BYTES" "$((SECONDS - STARTED))")"
    rm -f "$chunk"
    if [ "$STALLS" -ge "$STALL_LIMIT" ]; then
      send_skips
      abort_run stalled "$STALLS files in a row could not be read within $READ_LIMIT_SEC seconds"
    fi
  done
  [ "$TOTAL_FILES" -eq 0 ] || echo ""
  send_skips

  NOT_TAKEN="$(wc -l < "$SKIPLIST" | tr -d ' ')"
  echo ""
  if write_skip_list; then
    echo "Done. Added: $ADDED   Already there: $HERE   Not taken in: $NOT_TAKEN (listed in $SCRIPT_DIR/skipped-files.csv)"
  else
    echo "Done. Added: $ADDED   Already there: $HERE   Not taken in: $NOT_TAKEN"
  fi
  if [ "$NOT_TAKEN" -gt 0 ]; then
    cut -f3 "$SKIPLIST" | sort | uniq -c | sort -k1,1nr | while read -r n code; do
      echo "  $(skip_reason_text "$code"): $n"
    done
  fi
fi
if [ "$WALK_ERRORS" -gt 0 ]; then
  echo "  Folders or files that could not be opened: $WALK_ERRORS (listed in skipped-files.csv as unreadable)"
fi
if [ "$LOG_WRITTEN" -eq 1 ]; then
  echo "A log was saved to upload-log.txt next to this script."
else
  echo "Could not write upload-log.txt next to this script - send a screenshot of this window instead."
fi
echo "Files now wait in the Banhall review queue - nothing is in the AI until approved."
pause_exit 0
