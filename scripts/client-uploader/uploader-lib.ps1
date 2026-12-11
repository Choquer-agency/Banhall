# File-selection helpers and the upload engine for banhall-uploader.ps1.
#
# Dot-sourced by the uploader and by tests/run-tests.ps1. Functions only:
# no top-level side effects, no config or log access, Windows PowerShell 5.1
# compatible: no ternary, no null-coalescing, no -Parallel (parallel uploads
# use a runspace pool, which both 5.1 and 7 have).

# A real link is a symlink or a junction: a second name for content that lives
# elsewhere. A OneDrive Files On-Demand placeholder also carries the
# ReparsePoint *attribute*, but its LinkType is empty — it is the file itself,
# not a link to one, and hydrates on read. Attributes therefore cannot decide
# this; LinkType can. Never read LinkTarget (absent on 5.1 for some providers).
function Test-RealLink($file) {
    if ($null -eq $file) { return $false }
    $prop = $file.PSObject.Properties['LinkType']
    if (-not $prop) { return $false }
    $linkType = "$($prop.Value)"
    return ($linkType -eq "SymbolicLink" -or $linkType -eq "Junction")
}

# $null when the file is a candidate, otherwise the reason it was skipped:
# link | temp | dotfile | extension. Checked in that order, so a symlink named
# "~$notes.docx" reports "link".
function Get-UploadSkipReason($file, [string[]]$allowedExt) {
    if (Test-RealLink $file) { return "link" }
    $name = "$($file.Name)"
    if ($name.StartsWith('~$')) { return "temp" }
    if ($name.StartsWith(".")) { return "dotfile" }
    if ($allowedExt -notcontains "$($file.Extension)".ToLower()) { return "extension" }
    return $null
}

# A OneDrive Files On-Demand file whose bytes are not on disk yet: reading it
# blocks while OneDrive downloads it. Offline is the classic bit;
# RecallOnDataAccess (0x400000) is the Files On-Demand one and has no named
# member on .NET Framework 4.8, so the bit is matched directly.
function Test-CloudOnly($file) {
    if ($null -eq $file) { return $false }
    $prop = $file.PSObject.Properties['Attributes']
    if (-not $prop -or $null -eq $prop.Value) { return $false }
    $bits = 0
    try { $bits = [int]$prop.Value } catch { return $false }
    if ($bits -lt 0) { return $false }
    $cloudBits = ([int][IO.FileAttributes]::Offline) -bor 0x400000
    return (($bits -band $cloudBits) -ne 0)
}

# ok | is_file | missing. A path typed or remembered in the config can be any
# of the three, and "not a folder" is not the same problem as "not there".
function Test-RootUsable([string]$path) {
    if (-not $path) { return "missing" }
    if (Test-Path -LiteralPath $path -PathType Container) { return "ok" }
    if (Test-Path -LiteralPath $path) { return "is_file" }
    return "missing"
}

# yes | no | unknown, from the same three env vars the uploader's auto-detect
# probe reads. The probe only picks a folder to offer; it says nothing about
# the root actually chosen. "unknown" is a real answer: with no OneDrive
# variable set there is nothing to compare against.
function Test-UnderOneDrive([string]$root) {
    $syncRoots = @(@($env:OneDriveCommercial, $env:OneDrive, $env:OneDriveConsumer) | Where-Object { $_ })
    if ($syncRoots.Count -eq 0) { return "unknown" }
    $normalized = ("$root" -replace "\\", "/").TrimEnd("/")
    foreach ($syncRoot in $syncRoots) {
        $prefix = ("$syncRoot" -replace "\\", "/").TrimEnd("/")
        if (-not $prefix) { continue }
        if ($normalized -ieq $prefix) { return "yes" }
        if ($normalized.StartsWith($prefix + "/", [StringComparison]::OrdinalIgnoreCase)) { return "yes" }
    }
    return "no"
}

# Path segments of an absolute path, separator-agnostic, without the empty
# segments a leading "\\" or "/" produces. A drive letter ("C:") is dropped
# only when it is the FIRST segment: a folder literally named "X:" deeper in
# a Mac path is a folder.
function Get-RootSegments([string]$abs) {
    $segs = @(("$abs" -replace "\\", "/") -split "/" | Where-Object { $_ })
    if ($segs.Count -gt 0 -and $segs[0] -match "^[A-Za-z]:$") {
        if ($segs.Count -eq 1) { return @() }
        $segs = @($segs[1..($segs.Count - 1)])
    }
    return $segs
}

# Index of the anchor segment in Get-RootSegments, or -1 when the path has
# none. The anchor is the corpus root: any segment containing "applications"
# (case-insensitive - clients name it "Applications", "1. Applications",
# "Applications [2024]"). The LAST match wins, so an archive folder that
# happens to sit above the live corpus does not steal the anchor.
function Get-RootAnchorIndex([string]$abs) {
    # @(): a one-segment path comes off the pipeline as a string, and indexing
    # a string walks its characters.
    $segs = @(Get-RootSegments $abs)
    $last = -1
    for ($i = 0; $i -lt $segs.Count; $i++) {
        if ($segs[$i] -like "*applications*") { $last = $i }
    }
    return $last
}

# The "Client/Fiscal year/…/" prefix every relative path under $abs must carry
# so the server reads the right first two segments, whatever folder the user
# chose. Rebuilt from the root's own absolute path: the segments after the
# anchor, joined with "/" and ending in "/". The Applications folder itself
# yields "" (rels and dedupe keys unchanged for existing corpus uploads). A
# path with no anchor also yields "": the root is treated as the corpus folder
# itself, which is what every run did before this helper existed, so a
# remembered corpus root not named Applications keeps its labels and dedupe
# keys. Get-UploadRefusal is what stops the run when that assumption is wrong.
function Get-RootPrefix([string]$abs) {
    $segs = @(Get-RootSegments $abs)
    $last = Get-RootAnchorIndex $abs
    $tail = @()
    if ($last -ge 0 -and $last -lt ($segs.Count - 1)) {
        $tail = @($segs[($last + 1)..($segs.Count - 1)])
    }
    if ($tail.Count -eq 0) { return "" }
    return (($tail -join "/") + "/")
}

# Segments of a relative path counted the way the server's sanitizeRelPath
# counts them (convex/lib/ingestionClassify.ts): backslashes become slashes,
# each segment is trimmed, and empty, "." and ".." segments are dropped.
function Get-RelSegments([string]$rel) {
    return @(("$rel" -replace "\\", "/") -split "/" | ForEach-Object { "$_".Trim() } |
        Where-Object { $_ -and $_ -ne "." -and $_ -ne ".." })
}

# The separator a path was written with, so guidance built from it keeps the
# shape the user typed or pasted. Not Join-Path: that validates the drive, and
# the harness host has no "C:".
function Get-PathSeparator([string]$path) {
    if ("$path".Contains("\")) { return "\" }
    return "/"
}

# How many "Labels:" rows the scan prints before collapsing the rest into one
# "(and N more)" line: enough to confirm a pick, short enough for one screen.
function Get-LabelRowCap { return 5 }

# What the server will label each file with, tallied as {Label, Count} rows
# over the first two rel segments ("Client / Fiscal year"), biggest first, ties
# broken by label (Sort-Object: culture-aware, case-insensitive). $top caps the
# rows; 0 or less keeps all of them. A rel with fewer than three segments has
# no fiscal-year folder; it is counted under a fixed label so no document name
# is ever printed.
function Get-LabelSummary($rels, [int]$top = (Get-LabelRowCap)) {
    $tally = @{}
    foreach ($rel in @($rels)) {
        if ($null -eq $rel) { continue }
        $segs = @(Get-RelSegments $rel)
        $label = "(missing Client/Fiscal year folders)"
        if ($segs.Count -ge 3) { $label = "$($segs[0]) / $($segs[1])" }
        if ($tally.ContainsKey($label)) { $tally[$label] = $tally[$label] + 1 } else { $tally[$label] = 1 }
    }
    $ranked = @($tally.GetEnumerator() |
        Sort-Object @{ Expression = { $_.Value }; Descending = $true }, @{ Expression = { $_.Key }; Descending = $false })

    $rows = New-Object System.Collections.Generic.List[object]
    foreach ($bucket in $ranked) {
        if ($top -gt 0 -and $rows.Count -ge $top) { break }
        $rows.Add([pscustomobject]@{ Label = $bucket.Key; Count = $bucket.Value })
    }
    return $rows.ToArray()
}

# The label payloads printed under the found count and logged as LABELS
# records: "Client / Fiscal year (N files)" for the top Get-LabelRowCap rows,
# then "(and N more)" when there were more.
function Get-LabelLines($rels) {
    $cap = Get-LabelRowCap
    $lines = New-Object System.Collections.Generic.List[string]
    $rows = @(Get-LabelSummary $rels 0)
    foreach ($row in $rows) {
        if ($lines.Count -ge $cap) { break }
        $noun = "files"
        if ($row.Count -eq 1) { $noun = "file" }
        $lines.Add("$($row.Label) ($($row.Count) $noun)")
    }
    if ($rows.Count -gt $cap) { $lines.Add("(and $($rows.Count - $cap) more)") }
    return $lines.ToArray()
}

# The same payloads as screen lines: "Labels: " in front of each.
function Format-LabelSummary($rels) {
    return @(@(Get-LabelLines $rels) | ForEach-Object { "Labels: $_" })
}

# The pre-upload check for a root with no Applications folder above it. Such a
# root is assumed to be the corpus folder (empty prefix); this is where that
# assumption is tested against what the scan actually found. $null when the
# rels look right; otherwise {Reason, Guidance}: Reason is one line for the
# log, Guidance the lines to print, and neither ever holds a document name.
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
function Get-UploadRefusal($rels, [string]$root) {
    $short = 0
    $total = 0
    $sep = Get-PathSeparator $root
    $base = "$root".TrimEnd("\", "/")
    $children = New-Object System.Collections.Generic.List[string]
    $firstClient = ""
    foreach ($rel in @($rels)) {
        if ($null -eq $rel) { continue }
        $total++
        $segs = @(Get-RelSegments $rel)
        if ($segs.Count -lt 3) {
            $fname = ""
            if ($segs.Count -gt 0) { $fname = $segs[$segs.Count - 1] }
            if ($fname -notmatch '^\d{2}[A-Za-z]?\s+.+[\s-]+(?:19|20)\d{2}-\d{2}-\d{2}[\s-]+[WRTSwrts]\d+') { $short++ }
        }
        # Folder segments only: the last segment is the file name.
        for ($i = 0; $i -lt ($segs.Count - 1); $i++) {
            if ($segs[$i] -like "*applications*") {
                $child = $base + $sep + (@($segs[0..$i]) -join $sep)
                if (-not $children.Contains($child)) { $children.Add($child) }
                if (-not $firstClient) { $firstClient = $segs[0] }
                break
            }
        }
    }
    if ($children.Count -gt 0) {
        $guidance = New-Object System.Collections.Generic.List[string]
        $guidance.Add("The folder you chose sits above your Applications folder, so every file would be labelled with the client ""$firstClient"".")
        if ($children.Count -eq 1) {
            $guidance.Add("Choose this folder instead: $($children[0])")
        } else {
            $guidance.Add("Choose one of these folders instead:")
            foreach ($child in $children) { $guidance.Add("  $child") }
        }
        return [pscustomobject]@{
            Reason   = "root sits above an Applications folder: $root ($($children.Count) found)"
            Guidance = $guidance.ToArray()
        }
    }
    if ($short -gt 0) {
        return [pscustomobject]@{
            Reason   = "$short of $total files under $root would be sent without Client and Fiscal-year folders"
            Guidance = @(
                "There is no ""Applications"" folder above the folder you chose, and $short of $total documents sit less than two folders below it, so they would arrive without a client or fiscal year.",
                "Choose your Applications folder, or one client folder inside it, instead."
            )
        }
    }
    return $null
}

# The auto-detect probe: the folder to offer under a OneDrive root, or "".
# Walks up to three levels; a folder named exactly "Applications" wins, else
# the first folder whose name contains "applications" (so "1. Applications"
# is offered too), matching the anchor rule in Get-RootAnchorIndex.
function Get-ApplicationsGuess([string]$oneDriveRoot) {
    if (-not $oneDriveRoot -or -not (Test-Path -LiteralPath $oneDriveRoot -PathType Container)) { return "" }
    $dirs = @(Get-ChildItem -LiteralPath $oneDriveRoot -Directory -Recurse -Depth 2 -ErrorAction SilentlyContinue)
    $exact = @($dirs | Where-Object { $_.Name -ieq "Applications" } | Select-Object -First 1)
    if ($exact.Count -gt 0) { return $exact[0].FullName }
    $loose = @($dirs | Where-Object { $_.Name -like "*applications*" } | Select-Object -First 1)
    if ($loose.Count -gt 0) { return $loose[0].FullName }
    return ""
}

# The $top most frequent extensions as {Extension, Count}, biggest first, ties
# broken alphabetically so two runs of the same folder print the same block.
# $top of 0 or less keeps all of them.
function Get-ExtensionHistogram($files, [int]$top) {
    $tally = @{}
    foreach ($file in @($files)) {
        if ($null -eq $file) { continue }
        $ext = "$($file.Extension)".ToLower()
        if (-not $ext) { $ext = "(none)" }
        if ($tally.ContainsKey($ext)) { $tally[$ext] = $tally[$ext] + 1 } else { $tally[$ext] = 1 }
    }
    $ranked = @($tally.GetEnumerator() |
        Sort-Object @{ Expression = { $_.Value }; Descending = $true }, @{ Expression = { $_.Key }; Descending = $false })

    $histogram = New-Object System.Collections.Generic.List[object]
    foreach ($bucket in $ranked) {
        if ($top -gt 0 -and $histogram.Count -ge $top) { break }
        $histogram.Add([pscustomobject]@{ Extension = $bucket.Key; Count = $bucket.Value })
    }
    return $histogram.ToArray()
}

# The block a client screenshots when the scan finds nothing. Pure: counts and
# extensions only, never a file name, so the screenshot carries no document
# titles. $underOneDrive is a Test-UnderOneDrive answer (yes | no | unknown).
function Format-ScanDiagnostics($scan, [string]$underOneDrive) {
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("Walked: $($scan.Walked) files")
    foreach ($reason in @("link", "temp", "dotfile", "extension")) {
        $count = 0
        if ($scan.Skipped -and $null -ne $scan.Skipped[$reason]) { $count = $scan.Skipped[$reason] }
        $lines.Add("Skipped - ${reason}: $count")
    }
    $lines.Add("Access errors: $(@($scan.Errors).Count)")

    $seen = @(@($scan.Extensions) | Where-Object { $_ } | ForEach-Object { "$($_.Extension) ($($_.Count))" })
    if ($seen.Count -eq 0) { $lines.Add("Extensions seen: none") }
    else { $lines.Add("Extensions seen: " + ($seen -join ", ")) }

    $lines.Add("Under OneDrive sync root: $underOneDrive")
    return $lines.ToArray()
}

# Walk one root and split it into candidates, a per-reason skip tally and the
# extension histogram of everything walked. Format-ScanDiagnostics turns the
# whole result into the block printed when the candidate count is zero.
function Get-UploadCandidates([string]$root, [string[]]$allowedExt) {
    $walkErrors = @()
    # -LiteralPath: a client folder named "Applications [2024]" is a literal
    # path, not a wildcard. An unreadable subtree lands in $walkErrors and the
    # walk continues.
    $files = @(Get-ChildItem -LiteralPath $root -Recurse -File -ErrorAction SilentlyContinue -ErrorVariable walkErrors)

    $candidates = New-Object System.Collections.Generic.List[object]
    # Every file left out, with its reason, so it can be listed for the admin
    # (skipped-files.csv and the server's "not taken in" list).
    $skips = New-Object System.Collections.Generic.List[object]
    $skipped = [ordered]@{ link = 0; temp = 0; dotfile = 0; extension = 0 }
    $rootNorm = "$root".TrimEnd("\", "/")
    foreach ($file in $files) {
        $reason = Get-UploadSkipReason $file $allowedExt
        if (-not $reason -and $file.FullName.Length -gt $rootNorm.Length) {
            $relLocal = ($file.FullName.Substring($rootNorm.Length).TrimStart("\", "/") -replace "\\", "/")
            if (("/" + $relLocal) -match '/(?:\.|__MACOSX/)' ) { $reason = "dotfile" }
        }
        if ($reason) {
            $skipped[$reason] = $skipped[$reason] + 1
            $skips.Add([pscustomobject]@{ File = $file; Reason = $reason })
        }
        else { $candidates.Add($file) }
    }

    return [pscustomobject]@{
        # .ToArray(), not @(): wrapping this List in @() throws "Argument types
        # do not match" on pwsh 7.6.5 (the harness host).
        Candidates = $candidates.ToArray()
        Skips      = $skips.ToArray()
        Skipped    = $skipped
        Errors     = @($walkErrors)
        Walked     = $files.Count
        # Top 8: enough to name what the folder actually holds, short enough
        # that the whole zero-result block fits in one screenshot.
        Extensions = Get-ExtensionHistogram $files 8
    }
}

# The folders (and files) the walk could not open, as skip records {Path;
# Size; Reason; Detail} with reason "unreadable", so none of them vanishes
# from the run: a folder the account may not read, one OneDrive could not
# list, or a path over 260 characters on Windows PowerShell 5.1. $errors are
# Get-UploadCandidates' Errors; the path is made relative to $root and
# prefixed like every other rel, or kept whole when it is not under $root.
function Get-WalkErrorSkips($errors, [string]$root, [string]$prefix) {
    $out = New-Object System.Collections.Generic.List[object]
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $rootNorm = ("$root" -replace "\\", "/").TrimEnd("/")
    foreach ($err in @($errors)) {
        if ($null -eq $err) { continue }
        $target = $null
        try { $target = $err.TargetObject } catch { }
        $path = ""
        if ($target -is [IO.FileSystemInfo]) { $path = $target.FullName }
        elseif ($target) { $path = "$target" }
        $ex = $null
        try { $ex = $err.Exception } catch { }
        $msg = ""
        if ($ex) { $msg = "$($ex.Message)" } else { $msg = "$err" }
        if (-not $path -and $msg -match "'([^']+)'") { $path = $Matches[1] }
        $why = "could not be opened"
        if ($ex -is [IO.PathTooLongException] -or $msg -match '(?i)too long') {
            $why = "the path is over 260 characters; shorten the folder names to send it"
        } elseif ($ex -is [UnauthorizedAccessException] -or $msg -match '(?i)denied') {
            $why = "access denied"
        } elseif ($msg) {
            $why = $msg
        }
        $rel = ($path -replace "\\", "/")
        if ($rel -and $rel.StartsWith($rootNorm + "/", [StringComparison]::OrdinalIgnoreCase)) {
            $rel = $prefix + $rel.Substring($rootNorm.Length + 1)
        } elseif (-not $rel) {
            $rel = $prefix + "(a folder under $root)"
        }
        if (-not $seen.Add($rel)) { continue }
        $out.Add([pscustomobject]@{ Path = $rel; Size = $null; Reason = "unreadable"; Detail = "folder or file could not be opened: $why" })
    }
    return ,$out
}

# --- Import at scale: file rules ---------------------------------------------
# One list for the whole kit. The server's list is INGEST_EXTENSIONS in
# convex/lib/ingestionClassify.ts; the harness fails when the two drift.
function Get-AllowedExtensions { return @(".docx", ".doc", ".pdf", ".txt", ".vtt", ".xlsx", ".xls", ".csv") }

# The old one-request route (/ingestion/upload) takes only these, at 15 MB.
# Used when the server has no /ingestion/check yet (an older deployment).
function Get-OldRouteExtensions { return @(".docx", ".doc", ".pdf", ".txt", ".vtt") }

# Size limit for one file. Through upload URLs, PDFs may be up to 50 MB and
# every other type 15 MB (a big workbook is unzipped whole on the server, so
# spreadsheets stay at 15 MB); the old route is 15 MB for all.
function Get-MaxUploadBytes([string]$extension, [bool]$viaUploadUrl) {
    if ($viaUploadUrl -and ((Get-LargeUploadExtensions) -contains "$extension".ToLower())) { return 50MB }
    return 15MB
}

# The types allowed 50 MB through upload URLs: LARGE_FILE_EXTENSIONS on the
# server.
function Get-LargeUploadExtensions { return @(".pdf") }

# --- Import at scale: folders left out ---------------------------------------
# Folder names that are left out unless the admin changes the list: a folder
# whose name CONTAINS one of these (case-insensitive) is not sent.
# "potential" covers the "Potential client engagement" folder without also
# catching a company's own "Engagement letters" folder.
function Get-DefaultExcludeFolders { return @("template", "potential", "archive") }

# A folder list typed at the prompt or kept in uploader-config.json: a comma
# string ("template, archive") or a JSON array. "none" means leave nothing
# out. Blank entries and repeats are dropped.
function ConvertTo-FolderList($value) {
    if ($null -eq $value) { return @() }
    $items = @()
    if ($value -is [string]) { $items = @("$value" -split ",") } else { $items = @($value | ForEach-Object { "$_" }) }
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($item in $items) {
        $t = "$item".Trim()
        if (-not $t) { continue }
        if ($t -ieq "none") { return @() }
        $dupe = $false
        foreach ($have in $out) { if ($have -ieq $t) { $dupe = $true } }
        if (-not $dupe) { $out.Add($t) }
    }
    return $out.ToArray()
}

# The company folder of $relLocal (a path below the chosen folder) when its
# name contains one of $patterns, case-insensitive, or $null. Only the
# company folder counts, as on the Import page's company checklist: the
# folder directly under the Applications folder, so a company's own "Archive"
# folder of past PDs is sent. $prefix is the chosen folder's Get-RootPrefix:
# when it is not empty, the chosen folder is a company (or a folder inside
# one) and nothing inside it is left out by name. The chosen folder and the
# folders above it never count, so choosing an "Archive" folder on purpose
# still sends what is inside it. A loose file has no company folder.
function Get-ExcludedFolderMatch([string]$relLocal, $patterns, [string]$prefix = "") {
    if ($prefix) { return $null }
    $segs = @(Get-RelSegments $relLocal)
    if ($segs.Count -lt 2) { return $null }
    foreach ($p in @($patterns)) {
        $needle = "$p".Trim()
        if (-not $needle) { continue }
        if ($segs[0].IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $segs[0] }
    }
    return $null
}

# --- Import at scale: picking companies --------------------------------------
# The company a rel belongs to: its first segment, when a folder sits above
# the file. "" for a loose file. Rels already carry the Client/... prefix, so
# this holds from any starting level.
function Get-CompanyOf([string]$rel) {
    $segs = @(Get-RelSegments $rel)
    if ($segs.Count -lt 2) { return "" }
    return $segs[0]
}

# Company folders in a run as {Name, Count}, sorted by name.
function Get-CompanyFolders($rels) {
    $tally = @{}
    foreach ($rel in @($rels)) {
        if ($null -eq $rel) { continue }
        $name = Get-CompanyOf $rel
        if (-not $name) { continue }
        if ($tally.ContainsKey($name)) { $tally[$name] = $tally[$name] + 1 } else { $tally[$name] = 1 }
    }
    $rows = New-Object System.Collections.Generic.List[object]
    foreach ($bucket in @($tally.GetEnumerator() | Sort-Object Key)) {
        $rows.Add([pscustomobject]@{ Name = $bucket.Key; Count = $bucket.Value })
    }
    return $rows.ToArray()
}

# What the admin typed at the company question, read against the numbered
# list: blank, "a" or "all" keeps every company; otherwise a comma list of
# numbers (from 1), ranges ("3-7") or names (case-insensitive). Returns
# {All; Names; Unknown}: Names in list order without repeats, Unknown the
# pieces that matched nothing.
function Resolve-CompanyPick([string]$answer, $companies) {
    $list = @($companies)
    $text = "$answer".Trim()
    if (-not $text -or $text -ieq "a" -or $text -ieq "all") {
        return [pscustomobject]@{ All = $true; Names = $list; Unknown = @() }
    }
    $picked = New-Object 'System.Collections.Generic.HashSet[int]'
    $unknown = New-Object System.Collections.Generic.List[string]
    foreach ($piece in ($text -split ",")) {
        $t = "$piece".Trim()
        if (-not $t) { continue }
        if ($t -match '^(\d+)\s*-\s*(\d+)$') {
            $lo = [int]$Matches[1]; $hi = [int]$Matches[2]
            if ($lo -lt 1 -or $hi -gt $list.Count -or $lo -gt $hi) { $unknown.Add($t); continue }
            for ($n = $lo; $n -le $hi; $n++) { [void]$picked.Add($n - 1) }
        } elseif ($t -match '^\d+$') {
            $n = [int]$t
            if ($n -lt 1 -or $n -gt $list.Count) { $unknown.Add($t); continue }
            [void]$picked.Add($n - 1)
        } else {
            $hit = -1
            for ($i = 0; $i -lt $list.Count; $i++) { if ("$($list[$i])" -ieq $t) { $hit = $i; break } }
            if ($hit -lt 0) { $unknown.Add($t) } else { [void]$picked.Add($hit) }
        }
    }
    $names = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt $list.Count; $i++) { if ($picked.Contains($i)) { $names.Add("$($list[$i])") } }
    return [pscustomobject]@{ All = $false; Names = $names.ToArray(); Unknown = $unknown.ToArray() }
}

# --- Import at scale: files not taken in -------------------------------------
# A scan skip (Get-UploadSkipReason) as the server's reason code: links, Word
# temp files and dotfiles are junk; anything else the scan drops is a type the
# app does not take in.
function Get-ScanSkipCode([string]$scanReason) {
    if ($scanReason -eq "extension") { return "file_type" }
    return "junk"
}

# The plain words for a reason code, for skipped-files.csv.
function Get-SkipReasonText([string]$code) {
    switch ($code) {
        "file_type" { return "This type of file is not taken in" }
        "too_large" { return "Too large (over 15 MB, or 50 MB for PDFs)" }
        "empty" { return "The file is empty" }
        "junk" { return "A system, temporary or link file" }
        "excluded_folder" { return "In a folder that is left out" }
        "unreadable" { return "Could not be read on this computer" }
        "read_failed" { return "Could not be read" }
        "upload_failed" { return "Could not be sent after 4 tries" }
        "refused" { return "Banhall refused it" }
        "in_deleted" { return "Deleted or rejected earlier in Banhall (it can be put back from Deleted)" }
    }
    return "Not taken in"
}

# One quoted CSV field. A value that starts with = + - @, a tab or a carriage
# return gets a ' in front, as the Import page's list does (csvCell in
# src/lib/components/import/importSkips.ts): Excel would otherwise run it as a
# formula when the admin opens skipped-files.csv.
function ConvertTo-CsvField([string]$value) {
    $v = "$value"
    if ($v -match '^[=+\-@\t\r]') { $v = "'" + $v }
    return '"' + ($v -replace '"', '""') + '"'
}

function Get-SkipCsvHeader { return "Path,Size (bytes),Why it was not taken in,Reason code,Detail" }

# One CSV row for a skip record {Path; Size; Reason; Detail}.
function Format-SkipCsvLine($skip) {
    $size = ""
    if ($null -ne $skip.Size) { $size = "$($skip.Size)" }
    return (@(
        (ConvertTo-CsvField $skip.Path), $size, (ConvertTo-CsvField (Get-SkipReasonText $skip.Reason)),
        $skip.Reason, (ConvertTo-CsvField $skip.Detail)
    ) -join ",")
}

# --- Import at scale: the resume log -----------------------------------------
# A JSON string literal: quotes, backslashes and control characters escaped,
# everything else (accented folder names) left as it is. Hand-built so the
# resume log reads back the same on Windows PowerShell 5.1 and PowerShell 7.
function ConvertTo-JsonString([string]$s) {
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    foreach ($ch in "$s".ToCharArray()) {
        $code = [int]$ch
        if ($ch -eq '"') { [void]$sb.Append('\"') }
        elseif ($ch -eq '\') { [void]$sb.Append('\\') }
        elseif ($code -lt 0x20) { [void]$sb.Append(('\u{0:x4}' -f $code)) }
        else { [void]$sb.Append($ch) }
    }
    [void]$sb.Append('"')
    return $sb.ToString()
}

# Outcomes that mean a file is finished: a re-run skips it before asking the
# server. A file that failed or could not be read is not finished and is
# tried again. "refused" is written only for a lasting reason (see
# Test-LastingRefusal).
function Get-FinishedOutcomes { return @("added", "here", "in_deleted", "refused") }

# Reasons /ingestion/stage refuses a file for that sending it again would not
# change: the type, the size, a junk name, an empty file, a bad path, a path
# another file holds. Every other reason (missing, not_this_batch, in_use,
# bytes_missing, hash, or one this kit does not know) can pass, so the file
# is not finished and the next run tries it again.
function Get-LastingRefusalReasons { return @("type", "size", "junk", "empty", "path", "path_taken") }
function Test-LastingRefusal([string]$reason) { return ((Get-LastingRefusalReasons) -ccontains "$reason") }

# One resume-log line per finished file.
function Format-ResumeLine([string]$path, [long]$size, [long]$mtime, [string]$outcome, [string]$server) {
    return '{"path":' + (ConvertTo-JsonString $path) + ',"size":' + $size + ',"mtime":' + $mtime +
        ',"outcome":' + (ConvertTo-JsonString $outcome) + ',"server":' + (ConvertTo-JsonString $server) + '}'
}

# The key a file is remembered under: path, size and last-changed time. A file
# changed since it was sent has a new key and is checked again.
function Get-ResumeKey([string]$path, [long]$size, [long]$mtime) {
    return (ConvertTo-JsonString $path) + "|" + $size + "|" + $mtime
}

# The keys of every finished file in the resume log lines, for this server
# only. A torn last line (the run was stopped mid-write) is ignored. With
# $toRecheck, only the files whose outcomes so far are all "added" or "here":
# filed in an earlier run, or already in Banhall, but Banhall may still fail
# to read them ("here" also means still waiting to be read), so the run asks
# about them again (Split-ResumedEntries). Only "in_deleted" and a lasting
# "refused" are final without asking.
function Read-ResumeKeys($lines, [string]$server, [switch]$toRecheck) {
    $keys = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $final = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $wantServer = ConvertTo-JsonString $server
    $finished = Get-FinishedOutcomes
    $pattern = '^\{"path":("(?:[^"\\]|\\.)*"),"size":(\d+),"mtime":(-?\d+),"outcome":"([a-z_]+)","server":("(?:[^"\\]|\\.)*")\}\s*$'
    foreach ($line in @($lines)) {
        if ($null -eq $line) { continue }
        if ("$line" -notmatch $pattern) { continue }
        if ($Matches[5] -ne $wantServer) { continue }
        if ($finished -notcontains $Matches[4]) { continue }
        $k = $Matches[1] + "|" + $Matches[2] + "|" + $Matches[3]
        if ($toRecheck -and $Matches[4] -ne "added" -and $Matches[4] -ne "here") { [void]$final.Add($k); continue }
        [void]$keys.Add($k)
    }
    if ($toRecheck) { $keys.ExceptWith($final) }
    return ,$keys
}

# The run's files ($entries, {Rel; Size; MtimeMs}) split by the resume log,
# each file's key worked out once (a run can hold 20,000 files): Keep, the
# files still to ask about or send; Resumed, how many finished in an earlier
# run; Recheck, those of them the log has only as "added" or "here"
# ($recheckKeys, from Read-ResumeKeys -toRecheck), to ask Banhall about again.
function Split-ResumedEntries($entries, $doneKeys, $recheckKeys) {
    $keep = New-Object System.Collections.Generic.List[object]
    $recheck = New-Object System.Collections.Generic.List[object]
    $resumed = 0
    foreach ($e in @($entries)) {
        if ($null -eq $e) { continue }
        $k = Get-ResumeKey $e.Rel $e.Size $e.MtimeMs
        if ($null -eq $doneKeys -or -not $doneKeys.Contains($k)) { $keep.Add($e); continue }
        $resumed++
        if ($null -ne $recheckKeys -and $recheckKeys.Contains($k)) { $recheck.Add($e) }
    }
    return [pscustomobject]@{ Keep = $keep.ToArray(); Resumed = $resumed; Recheck = $recheck.ToArray() }
}

# Last-changed time in milliseconds since 1970, as the server stores it.
function Get-FileMtimeMs($file) {
    return [DateTimeOffset]::new($file.LastWriteTimeUtc, [TimeSpan]::Zero).ToUnixTimeMilliseconds()
}

# --- Import at scale: files not taken in that Banhall already has -----------
# Reasons found by the walk itself, before anything is sent: they come back
# on every run, so each one is sent to Banhall once and remembered in
# skips-sent-<server>.txt next to the script. It is sent again only when its
# reason changes. Outcomes of files sent this run are always sent.
function Get-RememberedSkipReasons { return @("file_type", "junk", "excluded_folder", "empty", "too_large") }

# One remembered-skip line, JSON like the resume log.
function Format-SentSkipLine([string]$path, [string]$reason, [string]$server) {
    return '{"path":' + (ConvertTo-JsonString $path) + ',"reason":' + (ConvertTo-JsonString $reason) +
        ',"server":' + (ConvertTo-JsonString $server) + '}'
}

function Get-SentSkipKey([string]$path, [string]$reason) {
    return (ConvertTo-JsonString $path) + "|" + $reason
}

# The keys of every remembered skip in $lines for this server only. A torn
# last line is ignored.
function Read-SentSkipKeys($lines, [string]$server) {
    $keys = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $wantServer = ConvertTo-JsonString $server
    $pattern = '^\{"path":("(?:[^"\\]|\\.)*"),"reason":"([a-z_]+)","server":("(?:[^"\\]|\\.)*")\}\s*$'
    foreach ($line in @($lines)) {
        if ($null -eq $line) { continue }
        if ("$line" -notmatch $pattern) { continue }
        if ($Matches[3] -ne $wantServer) { continue }
        [void]$keys.Add($Matches[1] + "|" + $Matches[2])
    }
    return ,$keys
}

# The skips in $skips that still need sending: every one whose reason is not
# remembered, and remembered ones Banhall has not had with that reason yet.
function Select-SkipsToSend($skips, $sentKeys) {
    $remembered = Get-RememberedSkipReasons
    $out = New-Object System.Collections.Generic.List[object]
    foreach ($s in $skips) {
        if ($remembered -ccontains "$($s.Reason)" -and $null -ne $sentKeys -and
            $sentKeys.Contains((Get-SentSkipKey "$($s.Path)" "$($s.Reason)"))) { continue }
        $out.Add($s)
    }
    return ,$out
}

# The remembered-skip lines for the skips in $skips that Banhall recorded.
function Get-SentSkipLines($skips, [string]$server) {
    $remembered = Get-RememberedSkipReasons
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($s in $skips) {
        if ($remembered -ccontains "$($s.Reason)") { $out.Add((Format-SentSkipLine "$($s.Path)" "$($s.Reason)" $server)) }
    }
    return ,$out
}

# The skips that belong to the company folders in $keep (a set of names):
# when the admin picks some companies, the files left out elsewhere in the
# tree are not part of this run.
function Select-SkipsForCompanies($skips, $keep) {
    $out = New-Object System.Collections.Generic.List[object]
    foreach ($s in $skips) { if ($keep.Contains((Get-CompanyOf "$($s.Path)"))) { $out.Add($s) } }
    return ,$out
}

# Where the run lock for a kit folder lives: the user's temp folder, named by
# the kit folder, so OneDrive never holds it open (a kit on a synced Desktop)
# and two kit folders never share one. The kit folder itself when there is no
# temp folder.
function Get-RunLockPath([string]$kitDir) {
    $temp = ""
    try { $temp = [IO.Path]::GetTempPath() } catch { }
    if ([string]::IsNullOrEmpty($temp) -or -not (Test-Path -LiteralPath $temp)) { return (Join-Path $kitDir ".uploader-running") }
    $full = "$kitDir"
    try { $full = [IO.Path]::GetFullPath($kitDir) } catch { }
    return (Join-Path $temp ("banhall-uploader-" + (Get-ServerTag $full.TrimEnd("\", "/")) + ".lock"))
}

# The one-run-at-a-time lock: $path opened for this process alone and kept
# open. {Stream; Busy}: Busy when another copy holds it. The system lets the
# lock go when the process ends, however it ends, so there is never a stale
# one. A kit folder this account cannot write to gets no lock (Stream $null,
# Busy $false) rather than no run. Keep the returned Stream referenced for
# the whole run: a collected stream would let the lock go.
function Open-RunLock([string]$path) {
    try {
        $stream = [IO.File]::Open($path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        try {
            $stream.SetLength(0)
            $bytes = [Text.Encoding]::ASCII.GetBytes("$PID")
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush()
        } catch { }
        return [pscustomobject]@{ Stream = $stream; Busy = $false }
    } catch {
        $base = $_.Exception
        if ($base) { $base = $base.GetBaseException() }
        $busy = ($base -is [IO.IOException]) -and -not ($base -is [IO.FileNotFoundException]) -and -not ($base -is [IO.DirectoryNotFoundException])
        return [pscustomobject]@{ Stream = $null; Busy = $busy }
    }
}

# One run id for every call of this run, so the server lists the run as one
# batch and its files not taken in under it.
function New-BatchKey {
    return "uploader-" + (Get-Date).ToUniversalTime().ToString("yyyyMMdd-HHmmss") + "-" + [Guid]::NewGuid().ToString("N").Substring(0, 8)
}

# --- Import at scale: OneDrive space -----------------------------------------
# After an online-only file was read and sent, give OneDrive its disk space
# back: "attrib +U -P" marks it online-only again and OneDrive drops the local
# copy. Only for a file that was online-only BEFORE it was read (its
# attributes from the walk), never for one kept on this computer, and never a
# change to the file's contents. $runner makes the call so the harness can
# stand in for attrib.exe. $true when it ran.
function Invoke-FreeSpace($file, [scriptblock]$runner) {
    if (-not (Test-CloudOnly $file)) { return $false }
    try { & $runner "$($file.FullName)" } catch { }
    return $true
}

# The closing line: how many were added, already there and not taken in, and
# where the list of files not taken in is.
function Format-RunSummary([int]$added, [int]$here, [int]$notTaken, [string]$listPath) {
    $line = "Done. Added: {0}   Already there: {1}   Not taken in: {2}" -f $added, $here, $notTaken
    if ($notTaken -gt 0 -and $listPath) { $line += " (listed in $listPath)" }
    return $line
}

# --- Import at scale: progress -----------------------------------------------
# "1 h 05 min", "12 min", "40 s": short enough for one console line.
function Format-Duration([double]$seconds) {
    if ($seconds -lt 0 -or [double]::IsNaN($seconds) -or [double]::IsInfinity($seconds)) { return "" }
    $s = [long][Math]::Ceiling($seconds)
    if ($s -lt 60) { return "$s s" }
    $m = [long][Math]::Ceiling($s / 60.0)
    if ($m -lt 60) { return "$m min" }
    $h = [long][Math]::Floor($m / 60)
    return ("{0} h {1:00} min" -f $h, ($m - $h * 60))
}

# "12.3 MB" or "4.56 GB".
function Format-Megabytes([double]$bytes) {
    if ($bytes -ge 1GB) { return ("{0:0.00} GB" -f ($bytes / 1GB)) }
    return ("{0:0.0} MB" -f ($bytes / 1MB))
}

# The one progress line: files done of total, data sent of total and the time
# left at the rate so far. No time is guessed before 5 seconds or 1 MB.
function Format-ProgressLine([int]$doneFiles, [int]$totalFiles, [double]$doneBytes, [double]$totalBytes, [double]$elapsedSeconds) {
    $line = "Sent {0} of {1} files   {2} of {3}" -f $doneFiles, $totalFiles, (Format-Megabytes $doneBytes), (Format-Megabytes $totalBytes)
    if ($elapsedSeconds -ge 5 -and $doneBytes -ge 1MB -and $totalBytes -gt $doneBytes) {
        $left = Format-Duration (($totalBytes - $doneBytes) / ($doneBytes / $elapsedSeconds))
        if ($left) { $line += "   about $left left" }
    }
    return $line
}

# --- Import at scale: talking to Banhall -------------------------------------
# The body of a web response as UTF-8 text. Windows PowerShell 5.1 decodes a
# JSON body with no charset as Latin-1, which would garble accented folder
# names in the answers, so the raw bytes are decoded here instead.
function Read-ResponseText($resp) {
    if ($null -eq $resp) { return "" }
    $raw = $resp.PSObject.Properties['RawContentStream']
    if ($raw -and $null -ne $raw.Value) {
        try { return [Text.Encoding]::UTF8.GetString($raw.Value.ToArray()) } catch { }
    }
    return "$($resp.Content)"
}

# The HTTP status and a short reason from a failed web call, on 5.1 and 7.
function Get-WebFailure($err) {
    $status = 0
    try { if ($err.Exception.Response) { $status = [int]$err.Exception.Response.StatusCode } } catch { }
    $why = ""
    try {
        $body = "$($err.ErrorDetails.Message)"
        if ($body -match '"error"\s*:\s*"([^"]*)"') { $why = $Matches[1] }
        elseif ($body) { $why = $body }
    } catch { }
    if (-not $why) { $why = "$($err.Exception.Message)" }
    if ($why.Length -gt 300) { $why = $why.Substring(0, 300) }
    return [pscustomobject]@{ Status = $status; Reason = $why }
}

# One JSON call to the uploader routes with the bearer key. Never throws for
# an HTTP or network failure: {Status; Data; Error}, Status 0 for no answer.
# The body is sent as UTF-8 bytes (5.1 would otherwise send Latin-1).
function Invoke-BanhallApi([string]$base, [string]$key, [string]$route, $body, [int]$timeoutSec = 120) {
    $ProgressPreference = "SilentlyContinue"
    $json = ConvertTo-Json -InputObject $body -Depth 8 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($base + $route) `
            -Headers @{ Authorization = "Bearer $key" } `
            -ContentType "application/json; charset=utf-8" -Body $bytes -TimeoutSec $timeoutSec
        $text = Read-ResponseText $resp
        $data = $null
        if ($text) { $data = ConvertFrom-Json -InputObject $text }
        return [pscustomobject]@{ Status = [int]$resp.StatusCode; Data = $data; Error = "" }
    } catch {
        $failure = Get-WebFailure $_
        return [pscustomobject]@{ Status = $failure.Status; Data = $null; Error = $failure.Reason }
    }
}

# The same call, tried up to 4 times when there was no answer, a timeout,
# too many requests or a server error. 401, 403, 404 and 503 come back at
# once: the caller stops or falls back on those.
function Invoke-BanhallApiRetry([string]$base, [string]$key, [string]$route, $body, [int]$tries = 4) {
    $res = $null
    for ($attempt = 0; $attempt -lt $tries; $attempt++) {
        $res = Invoke-BanhallApi $base $key $route $body
        if ($res.Status -ge 200 -and $res.Status -lt 300) { return $res }
        if (-not (Test-RetryableStatus $res.Status)) { return $res }
        if ($attempt -lt ($tries - 1)) { Start-Sleep -Milliseconds (Get-RetryDelayMs $attempt) }
    }
    return $res
}

function Test-RetryableStatus([int]$status) {
    if ($status -eq 0 -or $status -eq 408 -or $status -eq 429) { return $true }
    if ($status -ge 500 -and $status -ne 503) { return $true }
    return $false
}

# 1 s, 2 s, 4 s, then 8 s. The harness shortens it through this variable.
function Get-RetryDelayMs([int]$attempt) {
    $unit = 1000
    if ($null -ne $script:BanhallRetryUnitMs) { $unit = [int]$script:BanhallRetryUnitMs }
    return [int]([Math]::Pow(2, [Math]::Min($attempt, 3)) * $unit)
}

# Why a run stops: the key, the server being shut, or no connection. "" when
# the status is not one of those.
function Get-AbortKind([int]$status) {
    if ($status -eq 401 -or $status -eq 403) { return "key" }
    if ($status -eq 503) { return "unavailable" }
    return ""
}

# --- Import at scale: asking first -------------------------------------------
# Ask Banhall which files it already has, 500 at a time, by path, size and
# last-changed time. Nothing is read from disk here, so OneDrive downloads
# nothing for a file that is already in. $items: {Rel; Size; MtimeMs}.
# Returns {Mode; States; Aborted; Detail}:
#   Mode "new" with States[rel] = here | changed | new | in_deleted, or
#   Mode "old" when the server has no /ingestion/check (an older deployment:
#   the caller falls back to /ingestion/upload), or
#   Mode "" with Aborted = key | unavailable | network | server.
function Invoke-CheckFiles([string]$base, [string]$key, $items, [scriptblock]$onProgress) {
    $states = @{}
    $list = @($items)
    for ($start = 0; $start -lt $list.Count; $start += 500) {
        $end = [Math]::Min($start + 500, $list.Count) - 1
        $chunk = @($list[$start..$end])
        $files = New-Object System.Collections.Generic.List[object]
        foreach ($it in $chunk) {
            $files.Add([ordered]@{ path = $it.Rel; size = [long]$it.Size; mtime = [long]$it.MtimeMs })
        }
        $res = Invoke-BanhallApiRetry $base $key "/ingestion/check" ([ordered]@{ files = $files.ToArray() })
        if ($res.Status -eq 404 -and $start -eq 0) {
            return [pscustomobject]@{ Mode = "old"; States = $states; Aborted = ""; Detail = "" }
        }
        if ($res.Status -lt 200 -or $res.Status -ge 300) {
            $kind = Get-AbortKind $res.Status
            if (-not $kind) { if ($res.Status -eq 0) { $kind = "network" } else { $kind = "server" } }
            return [pscustomobject]@{ Mode = ""; States = $states; Aborted = $kind; Detail = "HTTP $($res.Status) $($res.Error)" }
        }
        $answers = @(Get-ResultsByPath @($res.Data.results) $chunk)
        for ($i = 0; $i -lt $chunk.Count; $i++) {
            $state = "new"
            if ($null -ne $answers[$i] -and "$($answers[$i].state)") { $state = "$($answers[$i].state)" }
            $states[$chunk[$i].Rel] = $state
        }
        if ($onProgress) { & $onProgress ($end + 1) $list.Count }
    }
    return [pscustomobject]@{ Mode = "new"; States = $states; Aborted = ""; Detail = "" }
}

# The server's answers lined up with the files sent: matched by path, and by
# position when a path does not come back exactly as it was sent.
function Get-ResultsByPath($results, $sent) {
    $byPath = @{}
    foreach ($r in @($results)) {
        if ($null -eq $r) { continue }
        $p = "$($r.path)"
        if (-not $byPath.ContainsKey($p)) { $byPath[$p] = $r }
    }
    $sameCount = (@($results).Count -eq @($sent).Count)
    $out = New-Object System.Collections.Generic.List[object]
    $i = 0
    foreach ($s in @($sent)) {
        $hit = $null
        if ($byPath.ContainsKey("$($s.Rel)")) { $hit = $byPath["$($s.Rel)"] }
        elseif ($sameCount) { $hit = @($results)[$i] }
        $out.Add($hit)
        $i++
    }
    return $out.ToArray()
}

# --- Import at scale: sending bytes ------------------------------------------
function Get-UploadContentType([string]$extension) {
    switch ("$extension".ToLower()) {
        ".pdf" { return "application/pdf" }
        ".docx" { return "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }
        ".doc" { return "application/msword" }
        ".txt" { return "text/plain" }
        ".vtt" { return "text/vtt" }
        ".xlsx" { return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }
        ".xls" { return "application/vnd.ms-excel" }
        ".csv" { return "text/csv" }
    }
    return "application/octet-stream"
}

function Get-Sha256Hex([byte[]]$bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
    return (($digest | ForEach-Object { $_.ToString("x2") }) -join "")
}

# Read one file ONCE, hash those bytes and post the same bytes to an upload
# URL. Hashing and sending one copy means a OneDrive file is downloaded once
# and the bytes sent always match the hash. Runs inside a runspace, so it
# uses nothing but its arguments. {Ok; Code; Detail; Hash; Size; StorageId}:
# Code is "" on success, else unreadable | empty | too_large | upload_failed.
# $mark, when given (a synchronized hashtable), gets ReadDone once the bytes
# are in, so the queue can tell a read that hangs from a slow upload.
function Send-UploadBytes([string]$fullName, [string]$url, [string]$contentType, [long]$maxBytes, $mark) {
    # A worker runspace starts with progress bars on; on 5.1 they slow every
    # upload about tenfold.
    $ProgressPreference = "SilentlyContinue"
    $result = [pscustomobject]@{ Ok = $false; Code = ""; Detail = ""; Hash = ""; Size = [long]0; StorageId = "" }
    $bytes = $null
    try { $bytes = [IO.File]::ReadAllBytes($fullName) } catch {
        $result.Code = "unreadable"; $result.Detail = "$($_.Exception.Message)"; return $result
    }
    if ($null -ne $mark) { $mark["ReadDone"] = [DateTime]::UtcNow }
    $result.Size = [long]$bytes.Length
    if ($bytes.Length -eq 0) { $result.Code = "empty"; return $result }
    if ($bytes.Length -gt $maxBytes) { $result.Code = "too_large"; return $result }
    $result.Hash = Get-Sha256Hex $bytes
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Method Post -Uri $url -ContentType $contentType -Body $bytes -TimeoutSec 900
        $text = Read-ResponseText $resp
        $sid = ""
        if ($text -match '"storageId"\s*:\s*"([^"]+)"') { $sid = $Matches[1] }
        if (-not $sid) { $result.Code = "upload_failed"; $result.Detail = "no storage id in the answer"; return $result }
        $result.StorageId = $sid
        $result.Ok = $true
    } catch {
        $failure = Get-WebFailure $_
        $result.Code = "upload_failed"
        $result.Detail = ("HTTP {0} {1}" -f $failure.Status, $failure.Reason).Trim()
    }
    return $result
}

# The functions a worker runspace needs, by name.
function Get-WorkerFunctionNames { return @("Send-UploadBytes", "Get-Sha256Hex", "Read-ResponseText", "Get-WebFailure") }

# A pool of $workers runspaces that already know the worker functions.
function New-UploadPool([int]$workers) {
    $iss = [Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
    foreach ($name in (Get-WorkerFunctionNames)) {
        $def = (Get-Command $name -CommandType Function).Definition
        $iss.Commands.Add((New-Object Management.Automation.Runspaces.SessionStateFunctionEntry -ArgumentList $name, $def))
    }
    $pool = [RunspaceFactory]::CreateRunspacePool(1, [Math]::Max(1, $workers), $iss, $Host)
    $pool.Open()
    return $pool
}

# How long reading one file may take before it is listed as read_failed and
# the run moves on (10 minutes: a 50 MB PDF OneDrive has to fetch over a slow
# line still fits), and how long its upload may take once read (the web call
# has its own 15 minute limit; this is the backstop). The harness shortens
# them through these variables.
function Get-ReadLimitSec {
    if ($null -ne $script:BanhallReadLimitSec) { return [double]$script:BanhallReadLimitSec }
    return 600
}
function Get-UploadLimitSec {
    if ($null -ne $script:BanhallUploadLimitSec) { return [double]$script:BanhallUploadLimitSec }
    return 1200
}

# The worker that ran out of time, if any: "read" when the file was not read
# within the read limit, "upload" when its upload outlived the upload limit,
# "" otherwise. $job: {Started; Mark}.
function Get-WorkerTimeout($job, [DateTime]$now) {
    $readDone = $null
    if ($null -ne $job.Mark -and $job.Mark.ContainsKey("ReadDone")) { $readDone = $job.Mark["ReadDone"] }
    if ($null -eq $readDone) {
        if (($now - $job.Started).TotalSeconds -ge (Get-ReadLimitSec)) { return "read" }
        return ""
    }
    if (($now - $readDone).TotalSeconds -ge (Get-UploadLimitSec)) { return "upload" }
    return ""
}

# Workers asked for in uploader-config.json ("parallel"), kept to 1..6.
function Get-WorkerCount($value) {
    $n = 5
    if ($null -ne $value -and "$value" -match '^\s*\d+\s*$') { $n = [int]"$value" }
    if ($n -lt 1) { $n = 1 }
    if ($n -gt 6) { $n = 6 }
    return $n
}

# A setting that is on unless the config says false, no, off or 0.
function Test-SettingOn($value) {
    if ($null -eq $value) { return $true }
    if ($value -is [bool]) { return $value }
    return ("$value".Trim() -notmatch '^(?i:false|no|off|0)$')
}

# Abandoned workers a run allows in all before it stops as stalled: each one
# holds a thread until OneDrive answers.
function Get-AbandonLimit([int]$workers) {
    if ($null -ne $script:BanhallAbandonLimit) { return [int]$script:BanhallAbandonLimit }
    return [Math]::Max(12, 4 * $workers)
}

# Send the files that are new or changed. $items: {Rel; FullName; Size;
# MtimeMs; Ext; File}. Up to $workers files are read and sent at once
# through upload URLs (fetched 25 at a time, just before use); finished
# uploads are staged 25 at a time, or sooner when nothing else is pending
# or the oldest waited 15 seconds. A failed upload is tried 4 times in all,
# each with a fresh URL. $onDone runs on this thread for every file once it
# is finished: & $onDone $item $outcome $code $detail $bytesRead, where
# outcome is added | here | in_deleted | refused | skipped, and code is the
# skip reason for skipped (and the server's reason for refused). $onTick runs
# after every pass so the caller can redraw the progress line.
# A file whose read takes longer than Get-ReadLimitSec (OneDrive paused or
# offline) is listed as read_failed and the run moves on: its worker is
# abandoned and the pool grows by one so the others keep going. When as many
# reads in a row as there are workers (at least 3) run out of time with no
# file read in between, OneDrive is not giving files at all and the run stops
# as "stalled". An upload that outlives Get-UploadLimitSec is tried again like
# any failed upload. Each abandoned worker keeps its thread until OneDrive lets
# it go, so a run that abandons Get-AbandonLimit workers in all (even with
# files read in between) also stops as "stalled" rather than keep adding
# threads; a re-run carries on.
# Returns {Aborted; Detail}: Aborted is "" or key | unavailable | network |
# server | stalled; files not finished when it stops are simply not
# finished, and a re-run picks them up.
function Invoke-UploadQueue([string]$base, [string]$key, [string]$batchKey, $items, [int]$workers,
    [scriptblock]$onDone, [scriptblock]$onTick) {
    $queue = New-Object System.Collections.Generic.Queue[object]
    foreach ($it in @($items)) { $queue.Enqueue([pscustomobject]@{ Item = $it; Attempt = 0; NotBefore = [DateTime]::MinValue }) }
    $retry = New-Object System.Collections.Generic.List[object]
    $urls = New-Object System.Collections.Generic.Queue[string]
    $running = New-Object System.Collections.Generic.List[object]
    $buffer = New-Object System.Collections.Generic.List[object]
    $bufferSince = [DateTime]::MaxValue
    $aborted = ""
    $detail = ""
    $abandoned = 0
    $stalls = 0
    $stallLimit = [Math]::Max(3, $workers)
    $abandonLimit = Get-AbandonLimit $workers
    $pool = New-UploadPool $workers
    try {
        while ($true) {
            $progressed = $false
            # 1. Start work while a worker is free.
            while (-not $aborted -and $running.Count -lt $workers) {
                $job = $null
                $now = [DateTime]::UtcNow
                for ($i = 0; $i -lt $retry.Count; $i++) {
                    if ($retry[$i].NotBefore -le $now) { $job = $retry[$i]; $retry.RemoveAt($i); break }
                }
                if ($null -eq $job -and $queue.Count -gt 0) { $job = $queue.Dequeue() }
                if ($null -eq $job) { break }
                if ($urls.Count -eq 0) {
                    $want = [Math]::Min(25, [Math]::Max(1, $queue.Count + $retry.Count + 1))
                    $res = Invoke-BanhallApiRetry $base $key "/ingestion/upload-url" ([ordered]@{ count = $want })
                    if ($res.Status -lt 200 -or $res.Status -ge 300) {
                        $aborted = Get-AbortKind $res.Status
                        if (-not $aborted) { if ($res.Status -eq 0) { $aborted = "network" } else { $aborted = "server" } }
                        $detail = "upload-url: HTTP $($res.Status) $($res.Error)"
                        $queue.Enqueue($job)
                        break
                    }
                    foreach ($u in @($res.Data.urls)) { if ("$u") { $urls.Enqueue("$u") } }
                    if ($urls.Count -eq 0) { $aborted = "server"; $detail = "upload-url: no URLs"; break }
                }
                $it = $job.Item
                $mark = [hashtable]::Synchronized(@{})
                $ps = [PowerShell]::Create()
                $ps.RunspacePool = $pool
                [void]$ps.AddCommand("Send-UploadBytes").AddArgument("$($it.FullName)").AddArgument($urls.Dequeue()).
                    AddArgument((Get-UploadContentType $it.Ext)).AddArgument([long](Get-MaxUploadBytes $it.Ext $true)).AddArgument($mark)
                $running.Add([pscustomobject]@{ Job = $job; PS = $ps; Handle = $ps.BeginInvoke(); Started = [DateTime]::UtcNow; Mark = $mark })
                $progressed = $true
            }
            # 2. Collect finished workers.
            for ($i = $running.Count - 1; $i -ge 0; $i--) {
                $r = $running[$i]
                if (-not $r.Handle.IsCompleted) {
                    $late = Get-WorkerTimeout $r ([DateTime]::UtcNow)
                    if (-not $late) { continue }
                    # Out of time. A read stuck inside OneDrive cannot be
                    # cancelled: ask it to stop without waiting, leave its
                    # runspace behind and give the pool a fresh one.
                    $running.RemoveAt($i)
                    $progressed = $true
                    try { [void]$r.PS.BeginStop($null, $null) } catch { }
                    $abandoned++
                    try { $pool.SetMaxRunspaces($pool.GetMaxRunspaces() + 1) | Out-Null } catch { }
                    if ($abandoned -ge $abandonLimit -and -not $aborted) {
                        $aborted = "stalled"
                        $detail = "$abandoned files could not be read or sent in time this run"
                    }
                    if ($late -eq "read") {
                        $stalls++
                        $mins = [Math]::Round((Get-ReadLimitSec) / 60, 1)
                        & $onDone $r.Job.Item "skipped" "read_failed" "reading it took over $mins minutes (is OneDrive paused or offline?)" ([long]0)
                        if ($stalls -ge $stallLimit -and -not $aborted) {
                            $aborted = "stalled"
                            $detail = "$stalls files in a row could not be read within $mins minutes"
                        }
                    } elseif ($r.Job.Attempt -lt 3) {
                        $r.Job.Attempt++
                        $r.Job.NotBefore = [DateTime]::UtcNow.AddMilliseconds((Get-RetryDelayMs ($r.Job.Attempt - 1)))
                        $retry.Add($r.Job)
                    } else {
                        # The read finished before the upload ran out of
                        # time, so OneDrive downloaded the file: report its
                        # size, so an online-only file gets its space back.
                        & $onDone $r.Job.Item "skipped" "upload_failed" "the upload took too long" ([long]$r.Job.Item.Size)
                    }
                    continue
                }
                $running.RemoveAt($i)
                $progressed = $true
                $out = $null
                try { $out = @($r.PS.EndInvoke($r.Handle)) | Select-Object -Last 1 } catch {
                    $out = [pscustomobject]@{ Ok = $false; Code = "upload_failed"; Detail = "$($_.Exception.Message)"; Hash = ""; Size = [long]0; StorageId = "" }
                }
                $r.PS.Dispose()
                if ($null -eq $out) { $out = [pscustomobject]@{ Ok = $false; Code = "upload_failed"; Detail = "no result"; Hash = ""; Size = [long]0; StorageId = "" } }
                # A file that was read means OneDrive is giving files.
                if ($out.Ok -or $out.Size -gt 0) { $stalls = 0 }
                if ($out.Ok) {
                    if ($buffer.Count -eq 0) { $bufferSince = [DateTime]::UtcNow }
                    $buffer.Add([pscustomobject]@{ Item = $r.Job.Item; Upload = $out })
                } elseif ($out.Code -eq "upload_failed" -and $r.Job.Attempt -lt 3) {
                    $r.Job.Attempt++
                    $r.Job.NotBefore = [DateTime]::UtcNow.AddMilliseconds((Get-RetryDelayMs ($r.Job.Attempt - 1)))
                    $retry.Add($r.Job)
                } else {
                    & $onDone $r.Job.Item "skipped" $out.Code $out.Detail ([long]$out.Size)
                }
            }
            # 3. Stage what has been uploaded.
            $idle = ($running.Count -eq 0 -and (($queue.Count -eq 0 -and $retry.Count -eq 0) -or $aborted))
            $stale = ($buffer.Count -gt 0 -and ([DateTime]::UtcNow - $bufferSince).TotalSeconds -ge 15)
            if ($buffer.Count -ge 25 -or ($buffer.Count -gt 0 -and ($idle -or $stale))) {
                $stageAbort = Invoke-StageBuffer $base $key $batchKey $buffer $onDone
                $buffer.Clear()
                $bufferSince = [DateTime]::MaxValue
                $progressed = $true
                if ($stageAbort.Aborted -and -not $aborted) { $aborted = $stageAbort.Aborted; $detail = $stageAbort.Detail }
            }
            if ($onTick) { & $onTick }
            if ($running.Count -eq 0 -and $buffer.Count -eq 0 -and ($aborted -or ($queue.Count -eq 0 -and $retry.Count -eq 0))) { break }
            if (-not $progressed) { Start-Sleep -Milliseconds 100 }
        }
    } finally {
        # BeginStop, not Stop: a worker stuck in a read would block Stop for
        # ever, and so would closing a pool that holds one.
        foreach ($r in $running) { try { [void]$r.PS.BeginStop($null, $null) } catch { } }
        if ($abandoned -gt 0 -or $running.Count -gt 0) {
            try { [void]$pool.BeginClose($null, $null) } catch { }
        } else {
            try { $pool.Close(); $pool.Dispose() } catch { }
        }
    }
    return [pscustomobject]@{ Aborted = $aborted; Detail = $detail }
}

# Stage one buffer of uploaded files (at most 50) and report each outcome.
# A stage call that gets no answer after 4 tries marks those files
# upload_failed (not finished, so a re-run tries them again).
function Invoke-StageBuffer([string]$base, [string]$key, [string]$batchKey, $buffer, [scriptblock]$onDone) {
    # .ToArray(), not @(): wrapping a List in @() throws on pwsh 7.6.5.
    $entries = $buffer.ToArray()
    $files = New-Object System.Collections.Generic.List[object]
    foreach ($b in $entries) {
        $files.Add([ordered]@{
            path = $b.Item.Rel; size = [long]$b.Upload.Size; mtime = [long]$b.Item.MtimeMs
            hash = $b.Upload.Hash; storageId = $b.Upload.StorageId
        })
    }
    $body = [ordered]@{ files = $files.ToArray() }
    if ($batchKey) { $body = [ordered]@{ batchKey = $batchKey; files = $files.ToArray() } }
    $res = Invoke-BanhallApiRetry $base $key "/ingestion/stage" $body
    if ($res.Status -lt 200 -or $res.Status -ge 300) {
        $kind = Get-AbortKind $res.Status
        foreach ($b in $entries) {
            & $onDone $b.Item "skipped" "upload_failed" ("could not be filed: HTTP {0} {1}" -f $res.Status, $res.Error).Trim() ([long]$b.Upload.Size)
        }
        return [pscustomobject]@{ Aborted = $kind; Detail = "stage: HTTP $($res.Status) $($res.Error)" }
    }
    $sent = @($entries | ForEach-Object { $_.Item })
    $answers = @(Get-ResultsByPath @($res.Data.results) $sent)
    for ($i = 0; $i -lt $entries.Count; $i++) {
        $b = $entries[$i]
        $a = $answers[$i]
        $size = [long]$b.Upload.Size
        if ($null -eq $a) { & $onDone $b.Item "skipped" "upload_failed" "no answer for this file" $size; continue }
        switch ("$($a.outcome)") {
            "staged" { & $onDone $b.Item "added" "" "" $size }
            "unchanged" { & $onDone $b.Item "here" "" "" $size }
            "in_deleted" { & $onDone $b.Item "in_deleted" "in_deleted" "" $size }
            "refused" { & $onDone $b.Item "refused" "refused" "$($a.reason)" $size }
            default { & $onDone $b.Item "skipped" "upload_failed" "unknown answer '$($a.outcome)'" $size }
        }
    }
    return [pscustomobject]@{ Aborted = ""; Detail = "" }
}

# Send the files not taken in to Banhall's "not taken in" list, 200 at a
# time. Best effort: returns how many the server recorded; a failure here
# never stops the run (skipped-files.csv still lists them). $onSent, when
# given, runs with the skips of each group the server accepted. Accepted
# means Banhall said how many it recorded: a 200 from a proxy or a Wi-Fi
# sign-in page, with no "recorded" in it, is not Banhall. $onFailed, when
# given, runs with the HTTP status (0 for no answer) and the reason of each
# group that was not accepted.
function Send-ImportSkips([string]$base, [string]$key, [string]$batchKey, $skips, [scriptblock]$onSent, [scriptblock]$onFailed) {
    $list = @($skips)
    $recorded = 0
    for ($start = 0; $start -lt $list.Count; $start += 200) {
        $end = [Math]::Min($start + 200, $list.Count) - 1
        $rows = New-Object System.Collections.Generic.List[object]
        foreach ($s in @($list[$start..$end])) {
            $row = [ordered]@{ path = "$($s.Path)"; reason = "$($s.Reason)" }
            if ($null -ne $s.Size) { $row.size = [long]$s.Size }
            if ($s.Detail) {
                $d = "$($s.Detail)"
                if ($d.Length -gt 300) { $d = $d.Substring(0, 300) }
                $row.detail = $d
            }
            $rows.Add($row)
        }
        $body = [ordered]@{ skips = $rows.ToArray() }
        if ($batchKey) { $body = [ordered]@{ batchKey = $batchKey; skips = $rows.ToArray() } }
        $res = Invoke-BanhallApiRetry $base $key "/ingestion/skips" $body
        if ($res.Status -ge 200 -and $res.Status -lt 300 -and $null -ne $res.Data -and
            $res.Data.PSObject.Properties['recorded'] -and "$($res.Data.recorded)" -match '^\d+$') {
            $recorded += [int]"$($res.Data.recorded)"
            if ($onSent) { & $onSent @($list[$start..$end]) }
        } elseif ($onFailed) {
            $why = "$($res.Error)"
            if ($res.Status -ge 200 -and $res.Status -lt 300) { $why = "the answer did not come from Banhall" }
            & $onFailed ([int]$res.Status) $why
        }
    }
    return $recorded
}

# The resume log for one server, next to the script: one file per server URL
# so a test deployment's log never skips files on the live one.
function Get-ResumeLogName([string]$server) {
    return "upload-done-" + (Get-ServerTag $server) + ".txt"
}

# The skips already sent to one server, next to the resume log.
function Get-SentSkipsLogName([string]$server) {
    return "skips-sent-" + (Get-ServerTag $server) + ".txt"
}

# 10 hex characters that name one server URL in file names.
function Get-ServerTag([string]$server) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes("$server".TrimEnd("/").ToLower())) } finally { $sha.Dispose() }
    $hex = (($digest | ForEach-Object { $_.ToString("x2") }) -join "")
    return $hex.Substring(0, 10)
}
