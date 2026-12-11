# Banhall document uploader (Path B, BNH-17; import at scale).
#
# Walks your OneDrive "Applications" folder (READ-ONLY: nothing is modified,
# moved, or deleted) and sends past PDs, transcripts and supporting files to
# the Banhall app, where they wait in a review queue. Nothing enters the AI
# knowledge base until an admin reviews and approves each file inside the app.
#
# Two ways to run it:
#   - Double-click Run-Uploader.bat: auto-detects or asks for the folder.
#   - DRAG one or more folders onto Run-Uploader.bat: scans exactly those
#     folders (e.g. drag a client's "PDs", "Drafts", and "Supporting
#     Documents" folders together).
#
# In every mode the uploaded paths are rebuilt relative to the "Applications"
# folder in the chosen folder's own location (full path if none), so
# Client/Fiscal year context, and dedupe against full-folder runs, is
# preserved no matter which folder under Applications is chosen or dragged.
#
# How a run goes (a whole Applications folder is 10,000+ files):
#   1. Walk the folders and list the files (names, sizes, dates only).
#   2. Ask Banhall which of them it already has (/ingestion/check, 500 at a
#      time). A file it has is never opened, so OneDrive never downloads it.
#   3. Read and send the rest, several at once, straight to storage through
#      upload URLs, then file them in the review queue (/ingestion/stage).
#   4. List every file left out, with the reason, in skipped-files.csv and
#      in Banhall (/ingestion/skips).
# Finished files are remembered in upload-done-<server>.txt next to this
# script, so a run that was stopped picks up where it left off, and files
# left out that Banhall already heard about in skips-sent-<server>.txt, so
# they are not sent again. A server
# that has no /ingestion/check yet gets the old one-file-at-a-time route
# (/ingestion/upload).
#
# Runs on the PowerShell built into Windows (5.1+). No installs needed.
# Configuration comes from uploader-config.json next to this script.
#
# Security posture:
#   - Read-only on your files. The files written are upload-log.txt,
#     skipped-files.csv, upload-done-<server>.txt and skips-sent-<server>.txt
#     next to this script.
#     With "freeUpSpace" on (the default), a file that was online-only
#     before the run is marked online-only again after it is sent, so
#     OneDrive drops the local copy it downloaded; its contents never change.
#   - Talks to exactly ONE https endpoint (printed before anything is sent),
#     plus the one-time upload links that endpoint hands out.
#   - The access key in uploader-config.json only allows adding files to the
#     review queue. It cannot read, change, or delete anything, and can be
#     revoked server-side at any time.
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Paths)

$ErrorActionPreference = "Stop"
# PS 5.1 renders a progress bar per Invoke-RestMethod -InFile call — a
# well-known ~10x throughput killer across thousands of uploads.
$ProgressPreference = "SilentlyContinue"
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
# Windows PowerShell 5.1 allows 2 connections per server by default, which
# would cap the parallel uploads at 2.
try {
    [Net.ServicePointManager]::DefaultConnectionLimit = 32
    [Net.ServicePointManager]::Expect100Continue = $false
} catch {}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

# File selection lives in uploader-lib.ps1 so a test harness can prove it.
# -LiteralPath everywhere for the kit's own files: a kit unzipped into
# "Banhall Kit [2026]" is a folder name, not a wildcard. The lib is loaded
# from its text for the same reason (Windows PowerShell 5.1 can read a
# bracketed script path as a pattern).
$libPath = Join-Path $scriptDir "uploader-lib.ps1"
if (-not (Test-Path -LiteralPath $libPath)) {
    Write-Host "Missing uploader-lib.ps1 - it must sit next to this script." -ForegroundColor Red
    Write-Host "Unzip the whole kit into one folder and run it from there."
    Read-Host "Press Enter to close"
    exit 1
}
. ([scriptblock]::Create([IO.File]::ReadAllText($libPath, [Text.Encoding]::UTF8)))

$configPath = Join-Path $scriptDir "uploader-config.json"
$logPath = Join-Path $scriptDir "upload-log.txt"

if (-not (Test-Path -LiteralPath $configPath)) {
    Write-Host "Missing uploader-config.json next to this script." -ForegroundColor Red
    Read-Host "Press Enter to close"
    exit 1
}
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json

$appUrl = "$($config.url)".TrimEnd("/")
$key = "$($config.key)"
if (-not $appUrl.StartsWith("https://")) {
    Write-Host "Config error: url must start with https://" -ForegroundColor Red
    Read-Host "Press Enter to close"
    exit 1
}
if ($key.Length -lt 32) {
    Write-Host "Config error: key looks wrong (too short)." -ForegroundColor Red
    Read-Host "Press Enter to close"
    exit 1
}

# One run at a time from this kit folder: a second copy started while one
# runs would send every file again in a batch of its own. The lock is held
# open for the whole run and Windows lets it go when this window closes, so
# a run that was killed never leaves a stale lock behind. It lives in the temp
# folder, where OneDrive cannot hold it (Get-RunLockPath).
$script:runLock = Open-RunLock (Get-RunLockPath $scriptDir)
if ($script:runLock.Busy) {
    Write-Host "The uploader is already running from this folder." -ForegroundColor Red
    Write-Host "Let that run finish (or close its window), then run this again."
    Read-Host "Press Enter to close"
    exit 1
}

# Remember the chosen folder for next time.
function Save-Root([string]$chosen) {
    $config.root = $chosen
    $config | ConvertTo-Json | Set-Content -LiteralPath $configPath
}

# Native Windows folder chooser; falls back to typing a path.
function Pick-Folder([string]$start) {
    try {
        Add-Type -AssemblyName System.Windows.Forms
        $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
        $dlg.Description = "Choose the folder that holds your client documents"
        if ((Test-RootUsable $start) -eq "ok") { $dlg.SelectedPath = $start }
        if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
            return $dlg.SelectedPath
        }
        return ""
    } catch {
        return Read-Host "Type the full path of the folder to scan"
    }
}

# Folders to scan.
#
# Drag-and-drop wins: folders dropped onto Run-Uploader.bat arrive here as
# $Paths and are scanned as-is (the choice is not persisted — a plain
# double-click later still uses the remembered root).
#
# Otherwise: config "root" wins. Otherwise auto-detect the synced OneDrive
# folder, look for an "Applications" folder up to 2 levels deep, confirm the
# guess with the user, and let them pick the real folder if the guess is
# wrong — we can't assume every machine's layout.
$roots = @()
if ($Paths -and $Paths.Count -gt 0) {
    foreach ($p in $Paths) {
        $dropState = Test-RootUsable $p
        if ($dropState -eq "ok") {
            $roots += (Get-Item -LiteralPath $p).FullName
        } elseif ($dropState -eq "is_file") {
            Write-Host "  ! skipped (drop folders, not single files): $p" -ForegroundColor Yellow
        } else {
            Write-Host "  ! skipped (not found): $p" -ForegroundColor Yellow
        }
    }
    if ($roots.Count -eq 0) {
        Write-Host "None of the dropped items were folders." -ForegroundColor Red
        Read-Host "Press Enter to close"
        exit 1
    }
} else {
    $root = "$($config.root)"
    $foundOneDrive = $null
    # A remembered folder is a default, not a lock-in: confirm it each run and
    # offer the chooser again (client feedback Aug 18).
    $rememberedState = Test-RootUsable $root
    if ($rememberedState -eq "ok") {
        Write-Host "Last time you scanned:"
        Write-Host "  $root"
        $again = Read-Host "Scan this folder again? (y = yes / c = choose a different folder)"
        if ("$again" -notmatch "^[Yy]") { $root = Pick-Folder $root }
    } elseif ($rememberedState -eq "is_file") {
        # A remembered path that now names a file is a broken config, not a
        # folder to guess past: stop the same way a typed one does.
        Write-Host "That path is a file, not a folder: $root" -ForegroundColor Red
        Write-Host "Choose the folder that holds your client documents instead."
        Read-Host "Press Enter to close"
        exit 1
    } elseif ($root) {
        Write-Host "The remembered folder no longer exists: $root"
        $root = ""
    }
    if (-not $root) {
        $guess = ""
        $oneDriveRoots = @()
        foreach ($envRoot in @($env:OneDriveCommercial, $env:OneDrive, $env:OneDriveConsumer)) {
            if ($envRoot -and (Test-Path -LiteralPath $envRoot)) { $oneDriveRoots += $envRoot }
        }
        $oneDriveRoots += Get-ChildItem -Path $HOME -Directory -Filter "OneDrive*" -ErrorAction SilentlyContinue |
            ForEach-Object { $_.FullName }
        foreach ($od in ($oneDriveRoots | Select-Object -Unique)) {
            $foundOneDrive = $od
            $guess = Get-ApplicationsGuess $od
            if ($guess) { break }
        }

        if ($guess) {
            Write-Host "Found a likely documents folder:"
            Write-Host "  $guess"
            $pick = Read-Host "Scan this folder? (y = yes / c = choose a different folder)"
            if ("$pick" -match "^[Yy]") { $root = $guess }
            else { $root = Pick-Folder $guess }
        } elseif ($foundOneDrive) {
            Write-Host "Found your OneDrive at: $foundOneDrive"
            Write-Host "Now choose the folder inside it that holds your client documents."
            $root = Pick-Folder $foundOneDrive
        } else {
            Write-Host "Could not find a OneDrive folder on this computer."
            Write-Host "Choose the folder that holds your client documents."
            $root = Pick-Folder $HOME
        }
    }
    $rootState = Test-RootUsable $root
    if ($rootState -ne "ok") {
        if ($rootState -eq "is_file") {
            Write-Host "That path is a file, not a folder: $root" -ForegroundColor Red
            Write-Host "Choose the folder that holds your client documents instead."
        } else {
            Write-Host "That folder does not exist: $root" -ForegroundColor Red
        }
        Read-Host "Press Enter to close"
        exit 1
    }
    $root = (Get-Item -LiteralPath $root).FullName
    # Persist so the next run scans the same folder without asking again.
    Save-Root $root
    $roots = @($root)
}

$allowedExt = Get-AllowedExtensions
$testCap = 100
# Settings, all optional in uploader-config.json:
#   "parallel": files sent at once (1 to 6, default 5)
#   "freeUpSpace": false keeps OneDrive copies on this computer after sending
#   "excludeFolders": folder names to leave out, e.g. "template, archive"
#     ("none" sends every folder)
$workers = Get-WorkerCount $config.parallel
$freeUpSpace = Test-SettingOn $config.freeUpSpace
$excludeFolders = Get-DefaultExcludeFolders
if ($config.PSObject.Properties['excludeFolders']) { $excludeFolders = @(ConvertTo-FolderList $config.excludeFolders) }
$onWindows = ($env:OS -eq "Windows_NT")
$skipListPath = Join-Path $scriptDir "skipped-files.csv"
$resumePath = Join-Path $scriptDir (Get-ResumeLogName $appUrl)
$sentSkipsPath = Join-Path $scriptDir (Get-SentSkipsLogName $appUrl)

Write-Host ""
Write-Host "Banhall document uploader" -ForegroundColor Cyan
foreach ($r in $roots) {
    Write-Host "  Scanning (read-only): $r"
}
Write-Host "  Sending to:           $appUrl"
Write-Host ""

# Log incrementally (UTF-8): a crash, Ctrl-C, or closed window mid-run must
# not lose the record of what was already sent. The previous run's log is
# cleared by the first line this run writes, inside the same try as the write:
# a read-only kit folder must not kill the run before it prints the very
# diagnostics the client is being asked for, and a run that uploads nothing
# leaves the last real log alone.
# $logWritten is what the closing lines are allowed to claim: a read-only kit
# folder swallows every write, and telling the client to send a file that was
# never written recreates the unactionable report this run exists to end.
$script:logStarted = $false
$script:logWritten = $false
function Write-Log([string]$line) {
    try {
        if (-not $script:logStarted) {
            Set-Content -LiteralPath $logPath -Value @() -Encoding UTF8
            $script:logStarted = $true
        }
        Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
        $script:logWritten = $true
    } catch {}
}

# Every file left out this run, {Path; Size; Reason; Detail}, for
# skipped-files.csv and Banhall's "not taken in" list.
$script:skips = New-Object System.Collections.Generic.List[object]
$script:skipsSent = 0
function Add-Skip([string]$path, $size, [string]$reason, [string]$detail) {
    $script:skips.Add([pscustomobject]@{ Path = $path; Size = $size; Reason = $reason; Detail = $detail })
}

# skipped-files.csv next to this script, rewritten each run. $true when it
# was written.
function Write-SkipList {
    try {
        if ($script:skips.Count -eq 0) {
            if (Test-Path -LiteralPath $skipListPath) { Remove-Item -LiteralPath $skipListPath }
            return $false
        }
        $lines = New-Object System.Collections.Generic.List[string]
        $lines.Add((Get-SkipCsvHeader))
        foreach ($s in $script:skips) { $lines.Add((Format-SkipCsvLine $s)) }
        Set-Content -LiteralPath $skipListPath -Value $lines.ToArray() -Encoding UTF8
        return $true
    } catch { return $false }
}

# Send the skips not sent yet to Banhall, less those an earlier run already
# sent with the same reason. Only for a server with the new routes; best
# effort. The ones Banhall recorded are remembered in skips-sent-<server>.txt.
# The first group Banhall did not accept is kept in $script:skipsFailure
# ({Status; Reason}) for Send-SkipsBeforeExit.
$script:sentSkipKeys = $null
$script:batchKey = ""
$script:skipsFailure = $null
function Send-NewSkips {
    if ($script:skipsSent -ge $script:skips.Count) { return }
    if ($null -eq $script:sentSkipKeys) {
        $sentText = @()
        try { if (Test-Path -LiteralPath $sentSkipsPath) { $sentText = @(Get-Content -LiteralPath $sentSkipsPath -Encoding UTF8) } } catch {}
        $script:sentSkipKeys = Read-SentSkipKeys $sentText $appUrl
    }
    $fresh = $script:skips.GetRange($script:skipsSent, $script:skips.Count - $script:skipsSent).ToArray()
    $script:skipsSent = $script:skips.Count
    $toSend = (Select-SkipsToSend $fresh $script:sentSkipKeys).ToArray()
    if ($toSend.Count -eq 0) { return }
    # A run that ends with nothing to send has no run id yet.
    if (-not $script:batchKey) {
        $script:batchKey = New-BatchKey
        Write-Log ("RUN`t" + $script:batchKey)
    }
    [void](Send-ImportSkips $appUrl $key $script:batchKey $toSend {
        param($sent)
        $lines = (Get-SentSkipLines $sent $appUrl).ToArray()
        if ($lines.Count -eq 0) { return }
        try { Add-Content -LiteralPath $sentSkipsPath -Value $lines -Encoding UTF8 } catch {}
        foreach ($s in $sent) { [void]$script:sentSkipKeys.Add((Get-SentSkipKey "$($s.Path)" "$($s.Reason)")) }
    } {
        param($status, $why)
        if ($null -eq $script:skipsFailure) { $script:skipsFailure = [pscustomobject]@{ Status = $status; Reason = $why } }
    })
}

# A run that ends with nothing to send still tells Banhall about the files it
# left out, so History lists them (a remembered one only once, as in a normal
# run). When Banhall cannot be reached, the run stops the way a normal run
# does. An older server without the route (HTTP 404) is passed quietly.
function Send-SkipsBeforeExit {
    $script:skipsFailure = $null
    Send-NewSkips
    $failure = $script:skipsFailure
    if ($null -eq $failure) { return }
    if ($failure.Status -eq 404) {
        Write-Log "SKIPS`tnot sent: older server"
        return
    }
    $kind = Get-AbortKind $failure.Status
    if (-not $kind) { if ($failure.Status -eq 0) { $kind = "network" } else { $kind = "server" } }
    Stop-Run $kind ("skips: HTTP {0} {1}" -f $failure.Status, $failure.Reason).Trim()
}

# Finished files for the resume log, written in small groups.
$script:resumeLines = New-Object System.Collections.Generic.List[string]
function Add-Resume($entry, [string]$outcome) {
    $script:resumeLines.Add((Format-ResumeLine $entry.Rel $entry.Size $entry.MtimeMs $outcome $appUrl))
}
function Save-Resume {
    if ($script:resumeLines.Count -eq 0) { return }
    try { Add-Content -LiteralPath $resumePath -Value $script:resumeLines.ToArray() -Encoding UTF8 } catch {}
    $script:resumeLines.Clear()
}

# Stop a run the server or the network cut short. Files already finished
# stay in the resume log, so the next run carries on from there.
function Stop-Run([string]$kind, [string]$detail) {
    Write-Host ""
    Save-Resume
    if ($kind -eq "key") {
        Write-Host "The access key in uploader-config.json is not valid." -ForegroundColor Red
        Write-Host "It may have been revoked. Contact the dev team for a new kit."
        Write-Log ("ABORTED`taccess key rejected`t$detail")
    } elseif ($kind -eq "unavailable") {
        Write-Host "The server is not accepting uploads right now (HTTP 503)." -ForegroundColor Red
        Write-Host "Contact the dev team, then run this again."
        Write-Log ("ABORTED`tserver unavailable (HTTP 503)")
    } elseif ($kind -eq "stalled") {
        Write-Host "OneDrive stopped giving the files: $detail." -ForegroundColor Red
        Write-Host "Check that OneDrive is running, signed in and not paused, then run this again. Files already sent are skipped."
        Write-Log ("ABORTED`tfiles could not be read`t$detail")
    } elseif ($kind -eq "network") {
        Write-Host "Lost the connection to Banhall." -ForegroundColor Red
        Write-Host "Check the internet connection and run this again. Files already sent are skipped."
        Write-Log ("ABORTED`tno connection`t$detail")
    } else {
        Write-Host "Banhall answered with an error: $detail" -ForegroundColor Red
        Write-Host "Run this again later. Files already sent are skipped. If it keeps happening, contact the dev team."
        Write-Log ("ABORTED`tserver error`t$detail")
    }
    if (Write-SkipList) { Write-Host "Files not taken in so far are listed in $skipListPath" }
    Read-Host "Press Enter to close"
    exit 1
}

# Collect candidate files across every root. Get-UploadCandidates decides what
# counts as a document: real links (symlinks, junctions) are skipped, OneDrive
# cloud placeholders are kept (note: PS 5.1's -Recurse can still traverse
# directory junctions - keep the corpus free of junction loops). Duplicate rels
# (nested/overlapping drops) are uploaded once.
#
# The server reads clientName from the first path segment and fiscalYear from
# the second (`Client/Fiscal year/...`): it rejects a one-segment path; it
# accepts two but classifies the directory part alone, so the fiscal year is
# undefined and the item lands as docKind "unknown" (pair key "Client::?");
# three segments are what classification needs. A rel relative to the chosen
# folder alone is therefore only right when that folder IS the Applications
# folder. Get-RootPrefix rebuilds the
# ancestry from the root's own absolute path in every mode (remembered,
# chosen, dropped): a folder below the client level still sends
# `Client/Fiscal year/...`, and the Applications folder itself yields an empty
# prefix, so existing uploads keep their dedupe keys. A root with no
# Applications folder above it also gets an empty prefix (it is taken to be
# the corpus folder, as every run did before), and Get-UploadRefusal checks
# that assumption against what the scan found before anything is sent.
# Nothing here opens a file: names, sizes and dates only.
$entries = New-Object System.Collections.Generic.List[object]
$seenRel = New-Object 'System.Collections.Generic.HashSet[string]'
$scans = New-Object System.Collections.Generic.List[object]
$refusals = New-Object System.Collections.Generic.List[object]
$unanchored = New-Object System.Collections.Generic.List[string]
$excludedCount = 0
$walkErrorCount = 0
foreach ($r in $roots) {
    $prefix = Get-RootPrefix $r
    $scan = Get-UploadCandidates $r $allowedExt
    $scans.Add([pscustomobject]@{ Root = $r; Scan = $scan })
    # Folders the walk could not open are listed, never silently lost.
    foreach ($s in (Get-WalkErrorSkips $scan.Errors $r $prefix)) {
        if ($seenRel.Add($s.Path)) { $walkErrorCount++; $script:skips.Add($s) }
    }
    foreach ($s in $scan.Skips) {
        $skipRel = $prefix + ($s.File.FullName.Substring($r.Length).TrimStart("\", "/") -replace "\\", "/")
        if ($seenRel.Add($skipRel)) { Add-Skip $skipRel $s.File.Length (Get-ScanSkipCode $s.Reason) $s.Reason }
    }
    $rootRels = New-Object System.Collections.Generic.List[string]
    foreach ($f in $scan.Candidates) {
        $relLocal = ($f.FullName.Substring($r.Length).TrimStart("\", "/") -replace "\\", "/")
        $rel = $prefix + $relLocal
        $leftOut = Get-ExcludedFolderMatch $relLocal $excludeFolders $prefix
        if ($leftOut) {
            if ($seenRel.Add($rel)) { $excludedCount++; Add-Skip $rel $f.Length "excluded_folder" "folder: $leftOut" }
            continue
        }
        $rootRels.Add($rel)
        if ($seenRel.Add($rel)) {
            $entries.Add([pscustomobject]@{
                File = $f; Rel = $rel; FullName = $f.FullName; Size = [long]$f.Length
                MtimeMs = (Get-FileMtimeMs $f); Ext = "$($f.Extension)".ToLower()
            })
        }
    }
    if ((Get-RootAnchorIndex $r) -lt 0) {
        $refusal = Get-UploadRefusal $rootRels.ToArray() $r
        if ($refusal) { $refusals.Add($refusal) } else { $unanchored.Add($r) }
    }
}
$entries = @($entries | Sort-Object Rel)

Write-Host ("Found {0} document(s) (.docx/.doc/.pdf/.txt/.vtt/.xlsx/.xls/.csv)." -f @($entries).Count)

# Show what the server will label the files with before asking for a y: the
# client and fiscal-year folders with a count, never a document name. The same
# lines go to the log so a mislabelled batch can be traced to the run.
foreach ($line in @(Get-LabelLines @(@($entries) | ForEach-Object { $_.Rel }))) {
    Write-Host ("  Labels: " + $line)
    Write-Log ("LABELS`t" + $line)
}
foreach ($r in $unanchored) {
    $note = "No ""Applications"" folder above $r - treating it as the corpus folder (client folders directly inside it)."
    Write-Host ("  ! " + $note) -ForegroundColor Yellow
    Write-Log ("WARN`t" + $note)
}
if ($walkErrorCount -gt 0) {
    $note = "$walkErrorCount folder(s) or file(s) could not be opened and are left out. They are listed in skipped-files.csv with the reason ""unreadable""."
    Write-Host ("  ! " + $note) -ForegroundColor Yellow
    Write-Log ("WARN`t" + $note)
}
if ($excludedCount -gt 0) {
    $note = "Left out: $excludedCount file(s) in company folders whose name contains $($excludeFolders -join ', '). To send them, change ""excludeFolders"" in uploader-config.json."
    Write-Host ("  " + $note)
    Write-Log ("EXCLUDED`t" + $note)
}

# A root with no Applications folder above it whose files would arrive
# without Client and Fiscal-year folders, or that sits above an Applications
# folder, is a wrong pick, not a batch to send: say which folder to choose and
# stop before the question. Reasons and guidance carry folder names only.
if ($refusals.Count -gt 0) {
    Write-Host ""
    foreach ($refusal in $refusals) {
        foreach ($line in $refusal.Guidance) { Write-Host ("  ! " + $line) -ForegroundColor Yellow }
        Write-Log ("REFUSED`t" + $refusal.Reason)
    }
    Write-Host "Nothing was uploaded."
    Read-Host "Press Enter to close"
    exit 1
}

# Online-only Files On-Demand documents upload fine, but each one waits while
# OneDrive fetches it. Say so before the run instead of leaving the client
# watching a stalled progress line. Files Banhall already has are never
# opened, so they are never downloaded.
$cloudOnly = @($entries | Where-Object { Test-CloudOnly $_.File }).Count
if ($cloudOnly -gt 0) {
    Write-Host ("{0} files are cloud-only and will be downloaded by OneDrive while uploading" -f $cloudOnly)
    if ($freeUpSpace -and $onWindows) {
        Write-Host "  (only the ones Banhall does not have yet; each is made online-only again once it is sent)"
    }
}

# Zero found is the report that used to arrive with nothing to act on. Print
# and log the breakdown: counts and extensions only, never a document name.
if (@($entries).Count -eq 0) {
    foreach ($s in $scans) {
        if ($scans.Count -gt 1) {
            Write-Host ("  Root: {0}" -f $s.Root)
            Write-Log ("SCAN`tRoot: {0}" -f $s.Root)
        }
        foreach ($line in (Format-ScanDiagnostics $s.Scan (Test-UnderOneDrive $s.Root))) {
            Write-Host ("  " + $line)
            Write-Log ("SCAN`t" + $line)
        }
    }
    if ($script:logWritten) {
        Write-Host "The same breakdown was saved to upload-log.txt - send that file to the dev team."
    } else {
        Write-Host "Could not write upload-log.txt next to the script - send a screenshot of this window instead." -ForegroundColor Yellow
    }
    # The files left out are listed even when none is left to send: the
    # warning above already points at skipped-files.csv for unreadable folders.
    if ((Write-SkipList) -and $walkErrorCount -eq 0) { Write-Host "Files not taken in are listed in $skipListPath" }
    # Banhall hears about them too, but only from folders under an
    # Applications folder: a folder with no documents and no Applications
    # folder above it is most likely the wrong pick, and the names of the
    # files in it are not Banhall's to keep.
    if ($unanchored.Count -eq 0) { Send-SkipsBeforeExit }
    Read-Host "Nothing to upload. Press Enter to close"
    exit 0
}

# The whole Applications folder holds hundreds of company folders: let the
# admin send only some of them.
$companies = @(Get-CompanyFolders @(@($entries) | ForEach-Object { $_.Rel }))
if ($companies.Count -gt 1) {
    $pickMode = Read-Host ("Send all {0} company folders, or pick some? (a = all / p = pick)" -f $companies.Count)
    if ("$pickMode" -match "^[Pp]") {
        for ($i = 0; $i -lt $companies.Count; $i++) {
            Write-Host ("  {0,4}. {1} ({2} files)" -f ($i + 1), $companies[$i].Name, $companies[$i].Count)
        }
        $pickAnswer = Read-Host "Type the numbers or names to send, separated by commas (for example 1, 4, 7-9)"
        $pick = Resolve-CompanyPick "$pickAnswer" @($companies | ForEach-Object { $_.Name })
        if (@($pick.Unknown).Count -gt 0) {
            Write-Host ("  ! Not in the list, left out: " + (@($pick.Unknown) -join ", ")) -ForegroundColor Yellow
        }
        if (-not $pick.All) {
            if (@($pick.Names).Count -eq 0) {
                Write-Host "No company folder was picked. Nothing was uploaded."
                Read-Host "Press Enter to close"
                exit 0
            }
            $keep = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
            foreach ($n in @($pick.Names)) { [void]$keep.Add($n) }
            $entries = @($entries | Where-Object { $keep.Contains((Get-CompanyOf $_.Rel)) })
            # Files left out in company folders that were not picked are not
            # part of this run: not listed, not sent to Banhall.
            $script:skips = Select-SkipsForCompanies $script:skips $keep
            # The closing count of folders that could not be opened follows
            # the pick too: only walk errors carry "unreadable" this early.
            $walkErrorCount = @($script:skips | Where-Object { $_.Reason -eq "unreadable" }).Count
            Write-Host ("Sending {0} file(s) from {1} company folder(s)." -f @($entries).Count, $keep.Count)
        }
    }
}

# Files finished in an earlier run (same path, size and date) are not even
# asked about again.
$resumeText = @()
try { if (Test-Path -LiteralPath $resumePath) { $resumeText = @(Get-Content -LiteralPath $resumePath -Encoding UTF8) } } catch {}
$doneKeys = Read-ResumeKeys $resumeText $appUrl
$recheckKeys = $null
if ($doneKeys.Count -gt 0) { $recheckKeys = Read-ResumeKeys $resumeText $appUrl -toRecheck }
$split = Split-ResumedEntries $entries $doneKeys $recheckKeys
$entries = $split.Keep
$resumed = $split.Resumed
# Asked again: a file the resume log has only as "added" or "here" was filed
# in an earlier run or was already in Banhall, but Banhall may have failed to
# read it since ("here" also means still waiting to be read, staged from the
# Import page or another kit). Banhall is asked about those by path, size and
# date (no bytes read): "changed" or "new" go back into the files to send, and
# "in_deleted" is written to the resume log. "here" is not written again, so
# the file is asked about again on every run (one call per 500 files). Only
# "in_deleted" and a lasting "refused" are final without asking. When Banhall
# cannot be asked (no connection, or an older server), they stay skipped as
# before.
if ($resumed -gt 0) {
    $recheck = $split.Recheck
    if ($recheck.Count -gt 0) {
        $asked = Invoke-CheckFiles $appUrl $key $recheck $null
        if ($asked.Mode -eq "new") {
            $back = New-Object System.Collections.Generic.List[object]
            foreach ($e in $recheck) {
                $state = "$($asked.States[$e.Rel])"
                if ($state -eq "changed" -or $state -eq "new") { $back.Add($e) }
                elseif ($state -eq "in_deleted") { Add-Resume $e $state }
            }
            Save-Resume
            if ($back.Count -gt 0) {
                $entries = @(@($entries) + $back.ToArray() | Sort-Object Rel)
                $resumed -= $back.Count
                Write-Host ("Banhall could not use {0} file(s) sent in an earlier run, so they are sent again." -f $back.Count)
                Write-Log ("RESEND`t{0} file(s) sent in an earlier run are sent again" -f $back.Count)
            }
        } else {
            $why = "$($asked.Detail)"
            if ($asked.Mode -eq "old") { $why = "older server" }
            Write-Log ("RECHECK`tnot asked: " + $why)
        }
    }
}
if ($resumed -gt 0) { Write-Host ("{0} file(s) were finished in an earlier run and are skipped." -f $resumed) }

# Empty and too-large files are listed, not sent.
$sendable = New-Object System.Collections.Generic.List[object]
foreach ($e in $entries) {
    if ($e.Size -eq 0) { Add-Skip $e.Rel $e.Size "empty" ""; continue }
    if ($e.Size -gt (Get-MaxUploadBytes $e.Ext $true)) { Add-Skip $e.Rel $e.Size "too_large" ""; continue }
    $sendable.Add($e)
}
$entries = $sendable.ToArray()
if (@($entries).Count -eq 0) {
    Write-Host "Nothing new to send."
    if (Write-SkipList) { Write-Host "Files not taken in are listed in $skipListPath" }
    Send-SkipsBeforeExit
    Read-Host "Press Enter to close"
    exit 0
}

# Big first runs: offer a small test batch so the review queue can be checked
# before committing to a full historical ingestion. Re-running later sends
# the rest; files already sent are skipped.
if (@($entries).Count -gt $testCap) {
    $mode = Read-Host ("Upload ALL {0}, or just the first {1} as a TEST batch? (a = all / t = test {1} / n = cancel)" -f @($entries).Count, $testCap)
    # Only an explicit answer proceeds: Enter, typos, and closed stdin all
    # cancel. The dangerous option (everything) must never be the default.
    # "$mode", not $mode: Read-Host returns $null on closed stdin, and
    # `$null -notmatch` is an empty array (falsy), which would fall through to
    # uploading everything.
    if ("$mode" -match "^[Tt]") {
        $entries = @($entries | Select-Object -First $testCap)
        # A test batch tells Banhall only about the files it sends: the files
        # the walk left out across the tree wait for a full run.
        $script:skipsSent = $script:skips.Count
        Write-Host ("Test mode: uploading the first {0} documents. Run again later and choose 'a' for the rest." -f $testCap)
    } elseif ("$mode" -notmatch "^[Aa]") {
        Write-Host "Cancelled. Nothing was uploaded."
        Read-Host "Press Enter to close"
        exit 0
    }
} else {
    $answer = Read-Host "Upload them to the Banhall review queue now? (y/n)"
    if ("$answer" -notmatch "^[Yy]") {
        Write-Host "Cancelled. Nothing was uploaded."
        Read-Host "Press Enter to close"
        exit 0
    }
}

# One run id for the whole run, so Banhall lists it as one batch.
$script:batchKey = New-BatchKey
Write-Log ("RUN`t" + $script:batchKey)

# Ask first: which of these does Banhall already have?
Write-Host "Asking Banhall which of these it already has..."
$check = Invoke-CheckFiles $appUrl $key $entries {
    param($done, $total)
    Write-Host -NoNewline ("`r  Checked {0} of {1}" -f $done, $total)
}
Write-Host ""
if ($check.Aborted) { Stop-Run $check.Aborted $check.Detail }

$script:added = 0
$script:here = 0

if ($check.Mode -eq "old") {
    # An older Banhall without the new routes: one file at a time through
    # /ingestion/upload, which takes the first five types only, up to 15 MB.
    Write-Host "This Banhall server uses the older upload route: files go one at a time." -ForegroundColor Yellow
    Write-Log "MODE`told upload route"
    $oldExt = Get-OldRouteExtensions
    $maxBytes = Get-MaxUploadBytes ".pdf" $false
    foreach ($e in $entries) {
        $f = $e.File
        $rel = $e.Rel
        if ($oldExt -notcontains $e.Ext) {
            Add-Skip $rel $e.Size "file_type" "this Banhall server does not take this type yet"
            continue
        }
        if ($f.Length -gt $maxBytes) {
            Add-Skip $rel $e.Size "too_large" ""
            Write-Host ("  - too large   {0}" -f $rel) -ForegroundColor DarkGray
            Write-Log "TOO_LARGE`t$rel"
            continue
        }
        # A single locked/ACL-denied/cloud-dehydration-failed file must not kill
        # the whole run under $ErrorActionPreference = "Stop".
        try {
            $hash = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLower()
        } catch {
            Add-Skip $rel $e.Size "unreadable" "$($_.Exception.Message)"
            Write-Host ("  x unreadable  {0}" -f $rel) -ForegroundColor Yellow
            Write-Log "READ_ERROR`t$rel"
            continue
        }
        # -InFile has no -LiteralPath twin: it resolves wildcards, so a client
        # folder named "Applications [2024]" would fail to open. Escape it.
        $inFile = [Management.Automation.WildcardPattern]::Escape($f.FullName)
        $uri = "$appUrl/ingestion/upload?path=$([uri]::EscapeDataString($rel))&hash=$hash&mtime=$($e.MtimeMs)"

        $ok = $false
        for ($attempt = 0; $attempt -lt 4; $attempt++) {
            try {
                $resp = Invoke-RestMethod -Method Post -Uri $uri `
                    -Headers @{ Authorization = "Bearer $key" } `
                    -ContentType "application/octet-stream" `
                    -InFile $inFile
                if ($resp.skipped) {
                    $script:here++
                    Add-Resume $e "here"
                    Write-Host ("  - skipped     {0} ({1})" -f $rel, $resp.reason) -ForegroundColor DarkGray
                    Write-Log ("SKIPPED`t$rel`t$($resp.reason)")
                } else {
                    $script:added++
                    Add-Resume $e "added"
                    Write-Host ("  + uploaded    {0} [{1}]" -f $rel, $resp.docKind) -ForegroundColor Green
                    Write-Log ("STAGED`t$rel`t$($resp.docKind)")
                }
                Save-Resume
                $ok = $true
                break
            } catch {
                # Surface the server's explanation ("expected Client/Fiscal
                # year/...", "upload corrupted?", ...) instead of a bare status.
                $failure = Get-WebFailure $_
                $status = $failure.Status
                $abort = Get-AbortKind $status
                if ($abort) { Stop-Run $abort "HTTP $status" }
                if ($status -ge 400 -and $status -lt 500 -and $status -ne 408 -and $status -ne 429) {
                    Add-Skip $rel $e.Size "refused" $failure.Reason
                    Add-Resume $e "refused"
                    Save-Resume
                    Write-Host ("  x rejected    {0} (HTTP {1} - {2})" -f $rel, $status, $failure.Reason) -ForegroundColor Yellow
                    Write-Log ("REJECTED`t$rel`tHTTP $status`t$($failure.Reason)")
                    $ok = $true
                    break
                }
                # Back off before the next try; no pointless sleep after the last.
                if ($attempt -lt 3) { Start-Sleep -Seconds ([Math]::Pow(2, $attempt)) }
            }
        }
        if (-not $ok) {
            Add-Skip $rel $e.Size "upload_failed" "no answer after 4 tries"
            Write-Host ("  x failed      {0} (network)" -f $rel) -ForegroundColor Yellow
            Write-Log ("FAILED`t$rel`tnetwork")
        }
    }
} else {
    $toSend = New-Object System.Collections.Generic.List[object]
    $inDeleted = 0
    foreach ($e in $entries) {
        $state = "$($check.States[$e.Rel])"
        if ($state -eq "here") {
            $script:here++
            Add-Resume $e "here"
        } elseif ($state -eq "in_deleted") {
            $inDeleted++
            Add-Skip $e.Rel $e.Size "in_deleted" ""
            Add-Resume $e "in_deleted"
        } else {
            $toSend.Add($e)
        }
    }
    Save-Resume
    $totalBytes = [double]0
    foreach ($e in $toSend) { $totalBytes += $e.Size }
    Write-Host ("Already in Banhall: {0}   In Deleted in Banhall: {1}   To send: {2} ({3})" -f $script:here, $inDeleted, $toSend.Count, (Format-Megabytes $totalBytes))
    Write-Log ("CHECKED`there {0}`tin_deleted {1}`tto_send {2}" -f $script:here, $inDeleted, $toSend.Count)
    Send-NewSkips

    $script:doneFiles = 0
    $script:doneBytes = [double]0
    $script:lastDraw = [DateTime]::MinValue
    $started = Get-Date
    $onDone = {
        param($item, $outcome, $code, $detail, $bytesRead)
        $script:doneFiles++
        $script:doneBytes += $item.Size
        if ($outcome -eq "added") {
            $script:added++
            Add-Resume $item "added"
            Write-Log ("STAGED`t" + $item.Rel)
        } elseif ($outcome -eq "here") {
            $script:here++
            Add-Resume $item "here"
            Write-Log ("HERE`t" + $item.Rel)
        } else {
            # A refusal for a passing reason (the upload went missing, the
            # bytes were not there yet, ...) is tried again next run.
            if ($outcome -eq "in_deleted" -or ($outcome -eq "refused" -and (Test-LastingRefusal $detail))) { Add-Resume $item $outcome }
            Add-Skip $item.Rel $item.Size $code $detail
            Write-Log ("NOT_TAKEN`t{0}`t{1}`t{2}" -f $item.Rel, $code, $detail)
        }
        # The bytes were read, so OneDrive downloaded an online-only file:
        # hand its space back. Never for a file kept on this computer.
        if ($freeUpSpace -and $onWindows -and $bytesRead -gt 0) {
            [void](Invoke-FreeSpace $item.File { param($p) & attrib.exe +U -P $p 2>$null | Out-Null })
        }
    }
    $onTick = {
        Save-Resume
        $now = Get-Date
        if (($now - $script:lastDraw).TotalMilliseconds -lt 500) { return }
        $script:lastDraw = $now
        $line = Format-ProgressLine $script:doneFiles $toSend.Count $script:doneBytes $totalBytes ($now - $started).TotalSeconds
        Write-Host -NoNewline ("`r" + $line.PadRight(79))
    }
    if ($toSend.Count -gt 0) {
        Write-Host ("Sending {0} at a time. You can stop with Ctrl+C and run this again later to carry on." -f $workers)
        $run = Invoke-UploadQueue $appUrl $key $script:batchKey $toSend.ToArray() $workers $onDone $onTick
        $script:lastDraw = [DateTime]::MinValue
        & $onTick
        Write-Host ""
        Send-NewSkips
        if ($run.Aborted) { Stop-Run $run.Aborted $run.Detail }
    }
    Send-NewSkips
}

Save-Resume
$listed = Write-SkipList
$listPath = ""
if ($listed) { $listPath = $skipListPath }
Write-Host ""
Write-Host (Format-RunSummary $script:added $script:here $script:skips.Count $listPath) -ForegroundColor Cyan
if ($script:skips.Count -gt 0) {
    $byReason = @($script:skips | Group-Object Reason | Sort-Object Count -Descending)
    foreach ($g in $byReason) { Write-Host ("  {0}: {1}" -f (Get-SkipReasonText $g.Name), $g.Count) }
}
if ($walkErrorCount -gt 0) {
    Write-Host ("  Folders or files that could not be opened: {0} (listed in skipped-files.csv as unreadable)" -f $walkErrorCount)
}
if ($script:logWritten) {
    Write-Host "A log was saved to upload-log.txt next to this script."
} else {
    Write-Host "Could not write upload-log.txt next to this script - send a screenshot of this window instead." -ForegroundColor Yellow
}
Write-Host "Files now wait in the Banhall review queue - nothing is in the AI until approved."
Read-Host "Press Enter to close"
