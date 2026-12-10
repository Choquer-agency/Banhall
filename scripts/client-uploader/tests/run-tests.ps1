# Test harness for uploader-lib.ps1 and for the shape of the shipped .ps1
# files. Plain pwsh, no Pester.
#
#   pwsh -NoProfile -File scripts/client-uploader/tests/run-tests.ps1
#
# Exits 1 if any case fails. Dot-sources only the lib — never the uploader,
# uploader-config.json (holds a live key) or upload-log.txt. The AC6 cases read
# the uploader as text and AST; they never execute it.
#
# -InjectFailure adds one always-failing case. The AC5 fail-path case re-runs
# this file with that switch to prove a failing case really fails the gate.

param([switch]$InjectFailure)

$ErrorActionPreference = "Stop"
. (Join-Path (Split-Path -Parent $PSScriptRoot) "uploader-lib.ps1")

$script:pass = 0
$script:fail = 0

function Check([string]$name, [scriptblock]$body) {
    try {
        $problem = & $body
        if ($problem) {
            $script:fail++
            Write-Host ("FAIL  {0} - {1}" -f $name, $problem)
        } else {
            $script:pass++
            Write-Host ("ok    {0}" -f $name)
        }
    } catch {
        $script:fail++
        Write-Host ("FAIL  {0} - threw: {1}" -f $name, $_.Exception.Message)
    }
}

function Expect([string]$label, $expected, $actual) {
    if ($expected -ne $actual) { return "$label expected '$expected', got '$actual'" }
    return $null
}

# The only difference between a -InjectFailure run and a normal one. The AC5
# fail-path case below spawns that run and asserts the gate stops on it.
if ($InjectFailure) {
    Check "AC5 injected failing case (self-test only)" { return "injected on purpose" }
}

# A FileInfo stand-in. Omit a property by passing $null for LinkType and
# reading nothing else — the lib must not depend on Attributes at all.
function New-FakeFile([string]$name, [string]$linkType, [string]$attributes) {
    $file = [pscustomobject]@{
        Name      = $name
        Extension = [IO.Path]::GetExtension($name)
        LinkType  = $linkType
    }
    if ($attributes) {
        $file | Add-Member -NotePropertyName Attributes -NotePropertyValue ([IO.FileAttributes]$attributes)
    }
    return $file
}

$allowed = @(".docx", ".doc", ".pdf", ".txt", ".vtt")

# --- AC1: OneDrive cloud placeholder is a candidate -------------------------
Check "AC1 cloud placeholder (ReparsePoint attribute, empty LinkType) is a candidate" {
    $file = New-FakeFile "cloud.docx" $null "Archive, ReparsePoint"
    Expect "reason" $null (Get-UploadSkipReason $file $allowed)
}

# --- AC2: real links are skipped -------------------------------------------
Check "AC2 symlink is skipped as link" {
    $file = New-FakeFile "link.docx" "SymbolicLink" "Archive, ReparsePoint"
    Expect "reason" "link" (Get-UploadSkipReason $file $allowed)
}
Check "AC2 junction is skipped as link" {
    $file = New-FakeFile "junction.docx" "Junction" "Directory, ReparsePoint"
    Expect "reason" "link" (Get-UploadSkipReason $file $allowed)
}
Check "AC2 Test-RealLink is false for a placeholder and true for a symlink" {
    (Expect "placeholder" $false (Test-RealLink (New-FakeFile "cloud.docx" $null "Archive, ReparsePoint"))),
    (Expect "symlink" $true (Test-RealLink (New-FakeFile "link.docx" "SymbolicLink" $null))) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- AC3: temp, dotfile, extension, plain ----------------------------------
Check "AC3 Word temp file is skipped as temp" {
    Expect "reason" "temp" (Get-UploadSkipReason (New-FakeFile '~$notes.docx' $null $null) $allowed)
}
Check "AC3 dotfile is skipped as dotfile" {
    Expect "reason" "dotfile" (Get-UploadSkipReason (New-FakeFile ".hidden.docx" $null $null) $allowed)
}
Check "AC3 disallowed extension is skipped as extension" {
    Expect "reason" "extension" (Get-UploadSkipReason (New-FakeFile "notes.md" $null $null) $allowed)
}
Check "AC3 allowed plain file is a candidate" {
    Expect "reason" $null (Get-UploadSkipReason (New-FakeFile "report.docx" $null "Archive") $allowed)
}
Check "AC3 extension match is case-insensitive" {
    Expect "reason" $null (Get-UploadSkipReason (New-FakeFile "REPORT.DOCX" $null $null) $allowed)
}

# --- Edge cases -------------------------------------------------------------
Check "edge link is checked before temp" {
    Expect "reason" "link" (Get-UploadSkipReason (New-FakeFile '~$notes.docx' "SymbolicLink" $null) $allowed)
}
Check "edge object without a LinkType property is not a link" {
    $file = [pscustomobject]@{ Name = "report.docx"; Extension = ".docx" }
    (Expect "Test-RealLink" $false (Test-RealLink $file)),
    (Expect "reason" $null (Get-UploadSkipReason $file $allowed)) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "edge empty allowed list skips everything as extension" {
    Expect "reason" "extension" (Get-UploadSkipReason (New-FakeFile "report.docx" $null $null) @())
}
Check "edge missing or unset Attributes does not throw" {
    $noAttr = [pscustomobject]@{ Name = "report.docx"; Extension = ".docx"; LinkType = $null }
    $unsetAttr = [pscustomobject]@{ Name = "report.docx"; Extension = ".docx"; LinkType = $null; Attributes = $null }
    $minusOne = [pscustomobject]@{ Name = "report.docx"; Extension = ".docx"; LinkType = $null; Attributes = -1 }
    (Expect "no Attributes property" $null (Get-UploadSkipReason $noAttr $allowed)),
    (Expect "Attributes null" $null (Get-UploadSkipReason $unsetAttr $allowed)),
    (Expect "Attributes -1" $null (Get-UploadSkipReason $minusOne $allowed)) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- zero-found diagnostics: Test-CloudOnly ---------------------------------
# 0x400000 is FileAttributes.RecallOnDataAccess. It has no name on .NET
# Framework 4.8 (Windows PowerShell 5.1), so the lib matches the bit.
$recallOnDataAccess = 0x400000
Check "zero-diag AC3 Offline attribute is cloud-only" {
    Expect "cloud-only" $true (Test-CloudOnly (New-FakeFile "cloud.docx" $null "Archive, Offline"))
}
Check "zero-diag AC3 RecallOnDataAccess bit is cloud-only" {
    # Raw bits, not [IO.FileAttributes]: the enum on this host (.NET on macOS)
    # has no RecallOnDataAccess member and rejects the cast. Windows hands the
    # lib the same bit pattern inside a real FileInfo.
    $file = [pscustomobject]@{
        Name = "cloud.docx"; Extension = ".docx"; LinkType = $null
        Attributes = ($recallOnDataAccess -bor [int][IO.FileAttributes]::Archive)
    }
    Expect "cloud-only" $true (Test-CloudOnly $file)
}
Check "zero-diag AC3 a hydrated local file is not cloud-only" {
    (Expect "archive" $false (Test-CloudOnly (New-FakeFile "local.docx" $null "Archive"))),
    (Expect "reparse point alone" $false (Test-CloudOnly (New-FakeFile "ph.docx" $null "Archive, ReparsePoint"))) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "zero-diag edge Test-CloudOnly tolerates a missing or unset Attributes" {
    $noAttr = [pscustomobject]@{ Name = "a.docx"; Extension = ".docx" }
    $unset = [pscustomobject]@{ Name = "a.docx"; Extension = ".docx"; Attributes = $null }
    (Expect "null file" $false (Test-CloudOnly $null)),
    (Expect "no Attributes property" $false (Test-CloudOnly $noAttr)),
    (Expect "Attributes null" $false (Test-CloudOnly $unset)) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- zero-found diagnostics: Get-ExtensionHistogram -------------------------
Check "zero-diag AC1 histogram counts by extension, most frequent first" {
    $files = @(
        (New-FakeFile "a.xlsx" $null $null), (New-FakeFile "b.xlsx" $null $null),
        (New-FakeFile "c.XLSX" $null $null), (New-FakeFile "d.msg" $null $null),
        (New-FakeFile "e.png" $null $null), (New-FakeFile "f.png" $null $null)
    )
    $hist = @(Get-ExtensionHistogram $files 8)
    (Expect "buckets" 3 $hist.Count),
    (Expect "first" ".xlsx (3)" ("{0} ({1})" -f $hist[0].Extension, $hist[0].Count)),
    (Expect "second" ".png (2)" ("{0} ({1})" -f $hist[1].Extension, $hist[1].Count)),
    (Expect "third" ".msg (1)" ("{0} ({1})" -f $hist[2].Extension, $hist[2].Count)) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "zero-diag edge histogram caps at top N and labels extensionless files" {
    $many = @(0..99 | ForEach-Object { New-FakeFile ("f{0}.e{0}" -f $_) $null $null })
    $many += (New-FakeFile "README" $null $null)
    $hist = @(Get-ExtensionHistogram $many 8)
    (Expect "cap" 8 $hist.Count),
    (Expect "extensionless bucket" 1 @(Get-ExtensionHistogram @((New-FakeFile "README" $null $null)) 8 |
        Where-Object { $_.Extension -eq "(none)" }).Count) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "zero-diag edge histogram of nothing is empty" {
    Expect "buckets" 0 @(Get-ExtensionHistogram @() 8).Count
}

# --- zero-found diagnostics: Format-ScanDiagnostics -------------------------
# The block the client screenshots. Counts and extensions only - never a file
# name (architecture invariant 8).
Check "zero-diag AC1/AC5 formatter renders every required line for a zero-candidate scan" {
    $fabricated = [pscustomobject]@{
        Candidates = @()
        Skipped    = [ordered]@{ link = 0; temp = 3; dotfile = 1; extension = 414 }
        Errors     = @("Access to the path is denied.")
        Walked     = 418
        Extensions = @(
            [pscustomobject]@{ Extension = ".xlsx"; Count = 301 },
            [pscustomobject]@{ Extension = ".msg"; Count = 60 },
            [pscustomobject]@{ Extension = ".png"; Count = 41 }
        )
    }
    $expected = @(
        "Walked: 418 files",
        "Skipped - link: 0",
        "Skipped - temp: 3",
        "Skipped - dotfile: 1",
        "Skipped - extension: 414",
        "Access errors: 1",
        "Extensions seen: .xlsx (301), .msg (60), .png (41)",
        "Under OneDrive sync root: yes"
    )
    $actual = @(Format-ScanDiagnostics $fabricated "yes")
    if ($actual.Count -ne $expected.Count) {
        return "expected $($expected.Count) lines, got $($actual.Count): $($actual -join ' | ')"
    }
    for ($i = 0; $i -lt $expected.Count; $i++) {
        $problem = Expect "line $i" $expected[$i] $actual[$i]
        if ($problem) { return $problem }
    }
    return $null
}
Check "zero-diag edge formatter prints an all-zero block for an empty folder" {
    $empty = [pscustomobject]@{
        Candidates = @(); Skipped = [ordered]@{ link = 0; temp = 0; dotfile = 0; extension = 0 }
        Errors = @(); Walked = 0; Extensions = @()
    }
    $lines = @(Format-ScanDiagnostics $empty "unknown")
    (Expect "walked" "Walked: 0 files" $lines[0]),
    (Expect "errors" "Access errors: 0" $lines[5]),
    (Expect "extensions" "Extensions seen: none" $lines[6]),
    (Expect "onedrive" "Under OneDrive sync root: unknown" $lines[7]) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "zero-diag AC1 formatter never prints a file name" {
    $scan = [pscustomobject]@{
        Candidates = @(); Skipped = [ordered]@{ link = 0; temp = 0; dotfile = 0; extension = 1 }
        Errors = @(); Walked = 1
        Extensions = @([pscustomobject]@{ Extension = ".xlsx"; Count = 1 })
    }
    $joined = (@(Format-ScanDiagnostics $scan "no") -join " ")
    if ($joined -match "secret-client") { return "leaked a file name: $joined" }
    return $null
}

# --- zero-found diagnostics: Test-UnderOneDrive -----------------------------
# Reads the same three env vars the auto-detect probe reads; the probe itself
# only picks a folder to offer, so its result says nothing about this root.
function Invoke-WithOneDriveEnv([string]$commercial, [string]$consumer, [string]$plain, [scriptblock]$body) {
    $saved = @($env:OneDriveCommercial, $env:OneDrive, $env:OneDriveConsumer)
    try {
        $env:OneDriveCommercial = $commercial
        $env:OneDrive = $plain
        $env:OneDriveConsumer = $consumer
        return & $body
    } finally {
        $env:OneDriveCommercial = $saved[0]
        $env:OneDrive = $saved[1]
        $env:OneDriveConsumer = $saved[2]
    }
}
Check "zero-diag AC1 root under a sync root reports yes, case- and separator-insensitively" {
    Invoke-WithOneDriveEnv "C:\Users\m\OneDrive - Banhall" "" "" {
        (Expect "child" "yes" (Test-UnderOneDrive "c:\users\m\onedrive - banhall\Applications\Acme")),
        (Expect "the sync root itself" "yes" (Test-UnderOneDrive "C:\Users\m\OneDrive - Banhall")),
        (Expect "forward slashes" "yes" (Test-UnderOneDrive "C:/Users/m/OneDrive - Banhall/Applications")) |
            Where-Object { $_ } | Select-Object -First 1
    }
}
Check "zero-diag AC1 root outside every sync root reports no" {
    Invoke-WithOneDriveEnv "" "C:\Users\m\OneDrive" "" {
        (Expect "elsewhere" "no" (Test-UnderOneDrive "D:\Archive\Applications")),
        (Expect "sibling with a shared prefix" "no" (Test-UnderOneDrive "C:\Users\m\OneDrive-Backup")) |
            Where-Object { $_ } | Select-Object -First 1
    }
}
Check "zero-diag AC1 no OneDrive env var at all reports unknown" {
    Invoke-WithOneDriveEnv "" "" "" {
        Expect "unknown" "unknown" (Test-UnderOneDrive "C:\Users\m\Documents")
    }
}

# --- root prefix: the Client/Fiscal year ancestry of any chosen folder -------
# The Sept 9 bug: a folder chosen below the client level sent bare file names
# and the server rejected all of them. The prefix now comes from the root's
# own absolute path in every mode. Each row is one line of the spec's I/O
# matrix; the second has the exact shape of the root in the screenshot, with
# placeholder names (no real person or client name is committed here).
$screenshotRoot = "C:\Users\writer\Firm Ltd\Production - Documents\1. Applications\Client Co\2025-03-31\Submitted"
$prefixMatrix = @(
    @{ Name = "the Applications folder itself";               Path = "C:\Users\writer\Firm Ltd\Production - Documents\1. Applications"; Prefix = "" },
    @{ Name = "screenshot-shaped root below the client level"; Path = $screenshotRoot;                                                 Prefix = "Client Co/2025-03-31/Submitted/" },
    @{ Name = "loose anchor '1. Applications'";               Path = "C:\Users\writer\Production - Documents\1. Applications\Client Co\2025-03-31"; Prefix = "Client Co/2025-03-31/" },
    @{ Name = "bracketed anchor";                             Path = "C:\Users\writer\OneDrive - Firm\Applications [2024]\Client\FY2024"; Prefix = "Client/FY2024/" },
    @{ Name = "two anchors, last wins";                       Path = "C:\Users\writer\Applications\Archive\1. Applications\Client\FY2023"; Prefix = "Client/FY2023/" },
    @{ Name = "one-segment root";                             Path = "D:\Applications";                                                Prefix = "" },
    @{ Name = "no anchor, root is a corpus folder";           Path = "D:\SRED Files";                                                  Prefix = "" },
    @{ Name = "no anchor, root below the client level";       Path = "D:\Scans\Client\FY2025";                                         Prefix = "" },
    @{ Name = "no anchor, root one level above Applications"; Path = "C:\Users\writer\Firm Ltd\Production - Documents";                Prefix = "" },
    @{ Name = "dragged client folder";                        Path = "C:\Users\writer\Production - Documents\1. Applications\Client Co"; Prefix = "Client Co/" },
    @{ Name = "bracketed folder with wildcard characters";    Path = "/x/Applications [2024]/Client [2]/FY2024";                       Prefix = "Client [2]/FY2024/" }
)
foreach ($row in $prefixMatrix) {
    Check ("root-prefix I/O matrix: {0}" -f $row.Name) {
        Expect "prefix" $row.Prefix (Get-RootPrefix $row.Path)
    }
}
Check "root-prefix the anchor is case-insensitive and separator-agnostic" {
    (Expect "upper-case, forward slashes" "Client/FY2024/" (Get-RootPrefix "C:/Users/writer/APPLICATIONS/Client/FY2024")),
    (Expect "UNC path" "Client/FY2024/" (Get-RootPrefix "\\server\share\Applications\Client\FY2024")),
    (Expect "trailing separator" "Client/" (Get-RootPrefix "C:\Applications\Client\")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix Get-RootAnchorIndex is -1 only when no segment contains 'applications'" {
    (Expect "screenshot-shaped root" 4 (Get-RootAnchorIndex $screenshotRoot)),
    (Expect "one-segment root" 0 (Get-RootAnchorIndex "D:\Applications")),
    (Expect "no anchor" -1 (Get-RootAnchorIndex "D:\Scans\Client\FY2025")),
    (Expect "empty path" -1 (Get-RootAnchorIndex "")),
    (Expect "last of two" 4 (Get-RootAnchorIndex "C:\Users\writer\Applications\Archive\1. Applications\Client\FY2023")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix Get-RootSegments of a one-segment path is one segment, not its characters" {
    $segs = @(Get-RootSegments "D:\Applications")
    (Expect "count" 1 $segs.Count),
    (Expect "segment" "Applications" $segs[0]) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix a drive letter is dropped only as the first segment" {
    (Expect "first segment dropped" "Applications|Client" ((Get-RootSegments "C:\Applications\Client") -join "|")),
    (Expect "a folder named X: deeper in a Mac path is kept" "Volumes|X:|Applications|Client" ((Get-RootSegments "/Volumes/X:/Applications/Client") -join "|")),
    (Expect "prefix through it" "Client/" (Get-RootPrefix "/Volumes/X:/Applications/Client")),
    (Expect "a bare drive is no segment" 0 @(Get-RootSegments "C:").Count) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix Get-RelSegments counts like the server's sanitizeRelPath" {
    (Expect "trimmed, dot dropped" "Client|FY2025|x.docx" ((Get-RelSegments " Client / FY2025 /./x.docx") -join "|")),
    (Expect "dot-dot dropped" 3 @(Get-RelSegments "Client/../FY/x.docx").Count),
    (Expect "backslashes" 3 @(Get-RelSegments "Client\FY\x.docx").Count),
    (Expect "empty" 0 @(Get-RelSegments "").Count) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix an empty path yields an empty prefix rather than throwing" {
    Expect "prefix" "" (Get-RootPrefix "")
}

# --- root prefix: the label summary printed before the y ---------------------
Check "root-prefix Get-LabelSummary tallies Client / Fiscal year, biggest first, ties by label" {
    $rels = @(
        "Beta Ltd/FY2023/PDs/a.docx",
        "Client Co/2025-03-31/Submitted/x.docx",
        "Client Co/2025-03-31/Submitted/y.docx",
        "Client Co/2024-03-31/z.pdf",
        "Beta Ltd/FY2023/b.docx",
        "Client Co/2025-03-31/w.txt"
    )
    $rows = @(Get-LabelSummary $rels)
    (Expect "rows" 3 $rows.Count),
    (Expect "first" "Client Co / 2025-03-31 (3)" ("{0} ({1})" -f $rows[0].Label, $rows[0].Count)),
    (Expect "second" "Beta Ltd / FY2023 (2)" ("{0} ({1})" -f $rows[1].Label, $rows[1].Count)),
    (Expect "third" "Client Co / 2024-03-31 (1)" ("{0} ({1})" -f $rows[2].Label, $rows[2].Count)) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix Get-LabelSummary caps at 5 rows by default and keeps all with top 0" {
    $rels = @(0..7 | ForEach-Object { "Client {0}/FY/file.docx" -f $_ })
    $rels += "Client 3/FY/second.docx"
    $rows = @(Get-LabelSummary $rels)
    (Expect "cap" 5 $rows.Count),
    (Expect "biggest first" "Client 3 / FY" $rows[0].Label),
    (Expect "then alphabetical" "Client 0 / FY" $rows[1].Label),
    (Expect "top 0 keeps all" 8 @(Get-LabelSummary $rels 0).Count) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix a rel with a file name where a folder belongs never prints the file name" {
    $rows = @(Get-LabelSummary @("secret-client-memo.docx", "Client/secret-client-memo.docx", "Client/FY2024/ok.docx"))
    $joined = (@($rows | ForEach-Object { $_.Label }) -join " ")
    if ($joined -match "secret-client") { return "leaked a file name: $joined" }
    (Expect "rows" 2 $rows.Count),
    (Expect "short rels bucket" "(missing Client/Fiscal year folders)" $rows[0].Label),
    (Expect "short rels count" 2 $rows[0].Count) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix Format-LabelSummary renders the line the client confirms against" {
    $rels = @(1..12 | ForEach-Object { "Client Co/2025-03-31/Submitted/doc{0}.docx" -f $_ })
    $rels += "Beta Ltd/FY2023/one.pdf"
    $lines = @(Format-LabelSummary $rels)
    (Expect "lines" 2 $lines.Count),
    (Expect "plural" "Labels: Client Co / 2025-03-31 (12 files)" $lines[0]),
    (Expect "singular" "Labels: Beta Ltd / FY2023 (1 file)" $lines[1]),
    (Expect "nothing found prints nothing" 0 @(Format-LabelSummary @()).Count) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix Format-LabelSummary prints Get-LabelRowCap rows then one 'and N more' line" {
    $cap = Get-LabelRowCap
    $rels = @(0..($cap + 2) | ForEach-Object { "Client {0}/FY/file.docx" -f $_ })
    $lines = @(Format-LabelSummary $rels)
    (Expect "cap is five" 5 $cap),
    (Expect "lines" ($cap + 1) $lines.Count),
    (Expect "last row" ("Labels: Client {0} / FY (1 file)" -f ($cap - 1)) $lines[$cap - 1]),
    (Expect "tail" "Labels: (and 3 more)" $lines[$cap]),
    (Expect "exactly cap has no tail" $cap @(Format-LabelSummary @(0..($cap - 1) | ForEach-Object { "Client {0}/FY/f.docx" -f $_ })).Count) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix Get-LabelLines is the bare payload the log records carry" {
    $lines = @(Get-LabelLines @("Client Co/2025-03-31/x.docx", "Client Co/2025-03-31/y.docx"))
    (Expect "payload" "Client Co / 2025-03-31 (2 files)" $lines[0]),
    (Expect "screen line" "Labels: Client Co / 2025-03-31 (2 files)" @(Format-LabelSummary @("Client Co/2025-03-31/x.docx", "Client Co/2025-03-31/y.docx"))[0]) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- root prefix: the pre-upload check for a root with no anchor -------------
# Such a root is taken to be the corpus folder (empty prefix). The check is
# what stops the run when the scan shows that assumption was wrong.
Check "root-prefix Get-UploadRefusal accepts a no-anchor corpus folder whose files have Client and Fiscal-year folders" {
    (Expect "corpus folder" $null (Get-UploadRefusal @("Client/FY2025/x.docx", "Client/FY2025/PDs/y.pdf") "D:\SRED Files")),
    (Expect "1-segment flat folder space-separated PD" $null (Get-UploadRefusal @("01 3GAMarine 2025-12-31 T0.LR.ES.IM FerryRetrofit.docx") "D:\Sample PDs")),
    (Expect "1-segment flat folder dash-separated PD" $null (Get-UploadRefusal @("01 NorthwindCorp - 2025-08-31 - R0. DW. ProtoplastRegeneration.docx") "D:\Sample PDs")),
    (Expect "2-segment flat folder space-separated PD" $null (Get-UploadRefusal @("Sample PDs/01 3GAMarine 2025-12-31 T0.LR.ES.IM FerryRetrofit.docx") "D:\Sample PDs")),
    (Expect "2-segment flat folder dash-separated PD" $null (Get-UploadRefusal @("Sample PDs/01 NorthwindCorp - 2025-08-31 - R0. DW. ProtoplastRegeneration.docx") "D:\Sample PDs")),
    (Expect "no rels" $null (Get-UploadRefusal @() "D:\SRED Files")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix Get-UploadRefusal refuses short rels with guidance naming the Applications folder and no document name" {
    $ref = Get-UploadRefusal @("secret-memo.docx", "Client/secret-memo.docx", "Client/FY2025/ok.docx") "D:\Scans\Client\FY2025"
    if (-not $ref) { return "no refusal" }
    $text = $ref.Reason + " " + ($ref.Guidance -join " ")
    if ($text -match "secret-memo") { return "leaked a file name: $text" }
    (Expect "reason" "2 of 3 files under D:\Scans\Client\FY2025 would be sent without Client and Fiscal-year folders" $ref.Reason),
    (Expect "guidance lines" 2 @($ref.Guidance).Count),
    (Expect "names the Applications folder" $true (($ref.Guidance -join " ").Contains("Choose your Applications folder"))) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix Get-UploadRefusal refuses a root one level above Applications and names the child folder" {
    $root = "C:\Users\writer\Firm Ltd\Production - Documents"
    $ref = Get-UploadRefusal @("1. Applications/Client Co/2025-03-31/x.docx", "1. Applications/Other/FY/y.docx") $root
    if (-not $ref) { return "no refusal" }
    (Expect "reason" "root sits above an Applications folder: $root (1 found)" $ref.Reason),
    (Expect "names the child" "Choose this folder instead: $root\1. Applications" $ref.Guidance[1]),
    (Expect "child wins over short rels" $true ("$((Get-UploadRefusal @('1. Applications/x.docx') $root).Reason)".StartsWith("root sits above"))) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "root-prefix Get-UploadRefusal builds the child path with the root's own separator" {
    $ref = Get-UploadRefusal @("Applications/Client/FY/x.docx") "/Users/writer/Documents/"
    Expect "posix child, trailing slash absorbed" "Choose this folder instead: /Users/writer/Documents/Applications" $ref.Guidance[1]
}
# A one-segment rel whose FILE NAME contains "applications" is a short rel,
# not a child Applications folder: the last segment is never a folder.
Check "root-prefix a file name containing 'applications' never becomes a child folder in the guidance" {
    $ref = Get-UploadRefusal @("SRED applications summary.docx", "Client/FY2025/ok.docx") "/Volumes/Scans"
    if (-not $ref) { return "no refusal" }
    $text = $ref.Reason + " " + ($ref.Guidance -join " ")
    if ($text -match "summary\.docx") { return "leaked a file name: $text" }
    (Expect "short-rel refusal" "1 of 2 files under /Volumes/Scans would be sent without Client and Fiscal-year folders" $ref.Reason),
    (Expect "two-segment file name is not a child either" $true ("$((Get-UploadRefusal @('Client/applications notes.docx') '/x').Reason)".StartsWith("1 of 1 files"))) |
        Where-Object { $_ } | Select-Object -First 1
}
# The check looks at every folder segment, not just the first: a root two
# levels above Applications is a wrong pick too, and every matching folder
# is listed.
Check "root-prefix a root two levels above Applications is refused and every matching folder is listed" {
    $root = "C:\Users\writer"
    $ref = Get-UploadRefusal @(
        "Firm Ltd/Production - Documents/1. Applications/Client Co/2025-03-31/x.docx",
        "Firm Ltd/Archive/Applications [2023]/Old/FY/y.docx",
        "Firm Ltd/Production - Documents/1. Applications/Other/FY/z.docx"
    ) $root
    if (-not $ref) { return "no refusal" }
    (Expect "reason" "root sits above an Applications folder: $root (2 found)" $ref.Reason),
    (Expect "client named" $true $ref.Guidance[0].Contains('client "Firm Ltd"')),
    (Expect "list header" "Choose one of these folders instead:" $ref.Guidance[1]),
    (Expect "first path" "  $root\Firm Ltd\Production - Documents\1. Applications" $ref.Guidance[2]),
    (Expect "second path" "  $root\Firm Ltd\Archive\Applications [2023]" $ref.Guidance[3]),
    (Expect "guidance lines" 4 @($ref.Guidance).Count) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- root prefix: the auto-detect probe -------------------------------------
$probeParent = Join-Path ([IO.Path]::GetTempPath()) ("banhall-uploader-tests-" + [Guid]::NewGuid().ToString("N"))
try {
    $od1 = Join-Path $probeParent "od1"
    $od2 = Join-Path $probeParent "od2"
    New-Item -ItemType Directory -Path (Join-Path $od1 "1. Applications") -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $od2 "Applications Archive") -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $od2 "Applications") -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path (Join-Path $od2 "Documents") "Other") -Force | Out-Null
    Check "root-prefix Get-ApplicationsGuess offers a loosely named folder and prefers an exact one" {
        (Expect "loose only" (Join-Path $od1 "1. Applications") (Get-ApplicationsGuess $od1)),
        (Expect "exact beats loose" (Join-Path $od2 "Applications") (Get-ApplicationsGuess $od2)),
        (Expect "nothing there" "" (Get-ApplicationsGuess (Join-Path $probeParent "nope"))),
        (Expect "empty root" "" (Get-ApplicationsGuess "")) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    Remove-Item -LiteralPath $probeParent -Recurse -Force -ErrorAction SilentlyContinue
}

# --- AC4: Get-UploadCandidates over a real temp tree ------------------------
$tree = Join-Path ([IO.Path]::GetTempPath()) ("banhall-uploader-tests-" + [Guid]::NewGuid().ToString("N"))
try {
    New-Item -ItemType Directory -Path $tree -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $tree "sub") -Force | Out-Null
    $real = Join-Path $tree "sub/real.docx"
    Set-Content -LiteralPath $real -Value "real" -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $tree 'sub/~$real.docx') -Value "temp" -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $tree "sub/.hidden.docx") -Value "hidden" -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $tree "notes.md") -Value "notes" -Encoding UTF8

    $linkMade = $false
    try {
        New-Item -ItemType SymbolicLink -Path (Join-Path $tree "link.docx") -Target $real -ErrorAction Stop | Out-Null
        $linkMade = $true
    } catch {
        Write-Host ("SKIP  AC4 symlink sub-case - this platform refused to create a symlink: {0}" -f $_.Exception.Message)
    }

    $walked = @(Get-ChildItem -LiteralPath $tree -Recurse -File -ErrorAction SilentlyContinue)
    $dotEnumerated = @($walked | Where-Object { $_.Name -eq ".hidden.docx" }).Count -eq 1
    if (-not $dotEnumerated) {
        Write-Host "SKIP  AC4 dotfile sub-case - this platform hides dotfiles from Get-ChildItem without -Force"
    }

    $scan = Get-UploadCandidates $tree $allowed

    Check "AC4 exactly one candidate, the real .docx" {
        (Expect "candidate count" 1 $scan.Candidates.Count),
        (Expect "candidate name" "real.docx" $scan.Candidates[0].Name) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "AC4 temp and extension skips are tallied" {
        (Expect "temp" 1 $scan.Skipped["temp"]),
        (Expect "extension" 1 $scan.Skipped["extension"]) |
            Where-Object { $_ } | Select-Object -First 1
    }
    if ($linkMade) {
        Check "AC4 the symlink is skipped as link" {
            Expect "link" 1 $scan.Skipped["link"]
        }
    }
    if ($dotEnumerated) {
        Check "AC4 the dotfile is skipped as dotfile" {
            Expect "dotfile" 1 $scan.Skipped["dotfile"]
        }
    }
    Check "AC4 walk reports counts and no errors" {
        (Expect "walked" $walked.Count $scan.Walked),
        (Expect "errors" 0 $scan.Errors.Count) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "AC4 a missing root yields zero candidates and a recorded error" {
        $missing = Get-UploadCandidates (Join-Path $tree "does-not-exist") $allowed
        (Expect "candidates" 0 $missing.Candidates.Count),
        (Expect "errors" 1 $missing.Errors.Count) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "zero-diag AC1 the scan records an extension histogram of every file it walked" {
        $hist = @($scan.Extensions)
        $counted = 0
        foreach ($bucket in $hist) { $counted += $bucket.Count }
        $md = @($hist | Where-Object { $_.Extension -eq ".md" })
        (Expect "every walked file is counted" $walked.Count $counted),
        (Expect ".docx is the biggest bucket" ".docx" "$($hist[0].Extension)"),
        (Expect ".md bucket" 1 @($md).Count),
        (Expect ".md count" 1 $md[0].Count) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "zero-diag AC4 Test-RootUsable separates a folder, a file and a missing path" {
        (Expect "folder" "ok" (Test-RootUsable $tree)),
        (Expect "file" "is_file" (Test-RootUsable $real)),
        (Expect "missing" "missing" (Test-RootUsable (Join-Path $tree "does-not-exist"))),
        (Expect "empty" "missing" (Test-RootUsable "")) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    Remove-Item -LiteralPath $tree -Recurse -Force -ErrorAction SilentlyContinue
}

# --- review fix: a root whose name holds wildcard characters ---------------
# "Applications [2024]" is a real client folder shape. Every root check has to
# read it as a literal path; a wildcard read matches nothing and hands the rest
# of the run an empty root.
$bracketParent = Join-Path ([IO.Path]::GetTempPath()) ("banhall-uploader-tests-" + [Guid]::NewGuid().ToString("N"))
try {
    $bracketRoot = Join-Path $bracketParent "Applications [2024]"
    New-Item -ItemType Directory -Path $bracketRoot -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $bracketRoot "real.docx") -Value "real" -Encoding UTF8

    Check "review-fix a bracket-named root is usable and yields its candidate" {
        $scan = Get-UploadCandidates $bracketRoot $allowed
        (Expect "root state" "ok" (Test-RootUsable $bracketRoot)),
        (Expect "walked" 1 $scan.Walked),
        (Expect "candidates" 1 $scan.Candidates.Count),
        (Expect "errors" 0 $scan.Errors.Count) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "review-fix a wildcard read of that root is what loses it" {
        (Expect "wildcard match" 0 @(Get-Item $bracketRoot -ErrorAction SilentlyContinue).Count),
        (Expect "literal match" 1 @(Get-Item -LiteralPath $bracketRoot).Count) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    Remove-Item -LiteralPath $bracketParent -Recurse -Force -ErrorAction SilentlyContinue
}

# --- root prefix: a real tree in the screenshot's shape, scanned below the
# client level, at the dragged-client level, from a no-anchor corpus folder,
# from a no-anchor folder below the client level, and from one level above
# the Applications folder. The rel is composed exactly the way the uploader
# composes it, so a regression in either half shows here.
$uploaderSource = Join-Path (Split-Path -Parent $PSScriptRoot) "banhall-uploader.ps1"
$corpusParent = Join-Path ([IO.Path]::GetTempPath()) ("banhall-uploader-tests-" + [Guid]::NewGuid().ToString("N"))
try {
    $above = Join-Path $corpusParent "Production - Documents"
    $appsRoot = Join-Path $above "1. Applications"
    $clientRoot = Join-Path $appsRoot "Client Co"
    $submitted = Join-Path (Join-Path $clientRoot "2025-03-31") "Submitted"
    New-Item -ItemType Directory -Path $submitted -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $submitted "x.docx") -Value "x" -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $submitted "y.pdf") -Value "y" -Encoding UTF8
    $sred = Join-Path $corpusParent "SRED Files"
    New-Item -ItemType Directory -Path (Join-Path (Join-Path $sred "Client") "FY2025") -Force | Out-Null
    Set-Content -LiteralPath (Join-Path (Join-Path (Join-Path $sred "Client") "FY2025") "x.docx") -Value "x" -Encoding UTF8
    $scans = Join-Path (Join-Path (Join-Path $corpusParent "Scans") "Client") "FY2025"
    New-Item -ItemType Directory -Path $scans -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $scans "secret-memo.docx") -Value "x" -Encoding UTF8

    function Get-ComposedRels([string]$root) {
        $prefix = Get-RootPrefix $root
        $scan = Get-UploadCandidates $root $allowed
        $rels = @($scan.Candidates | ForEach-Object {
            $prefix + ($_.FullName.Substring($root.Length).TrimStart("\", "/") -replace "\\", "/")
        } | Sort-Object)
        # The comma keeps a one-element array an array on the way out.
        return ,$rels
    }

    Check "root-prefix a root below the client level sends Client/Fiscal year/... rels with 3+ segments" {
        $rels = Get-ComposedRels $submitted
        $short = @($rels | Where-Object { @($_ -split "/").Count -lt 3 })
        (Expect "rels" "Client Co/2025-03-31/Submitted/x.docx|Client Co/2025-03-31/Submitted/y.pdf" ($rels -join "|")),
        (Expect "rels shorter than 3 segments" 0 $short.Count),
        (Expect "summary" "Labels: Client Co / 2025-03-31 (2 files)" @(Format-LabelSummary $rels)[0]) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "root-prefix a dragged client folder and the Applications folder itself yield the same rels" {
        (Expect "dragged client" "Client Co/2025-03-31/Submitted/x.docx" (Get-ComposedRels $clientRoot)[0]),
        (Expect "Applications folder" "Client Co/2025-03-31/Submitted/x.docx" (Get-ComposedRels $appsRoot)[0]),
        (Expect "Applications prefix stays empty" "" (Get-RootPrefix $appsRoot)) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "root-prefix a no-anchor corpus folder keeps its rels, labels and no refusal, as before this fix" {
        $rels = Get-ComposedRels $sred
        (Expect "anchor" -1 (Get-RootAnchorIndex $sred)),
        (Expect "rel" "Client/FY2025/x.docx" $rels[0]),
        (Expect "label" "Labels: Client / FY2025 (1 file)" @(Format-LabelSummary $rels)[0]),
        (Expect "refusal" $null (Get-UploadRefusal $rels $sred)) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "root-prefix a no-anchor folder below the client level is refused without naming the document" {
        $rels = Get-ComposedRels $scans
        $ref = Get-UploadRefusal $rels $scans
        if (-not $ref) { return "no refusal for rels: $($rels -join '|')" }
        $text = $ref.Reason + " " + ($ref.Guidance -join " ")
        if ($text -match "secret-memo") { return "leaked a file name: $text" }
        (Expect "rel is bare" "secret-memo.docx" $rels[0]),
        (Expect "reason" "1 of 1 files under $scans would be sent without Client and Fiscal-year folders" $ref.Reason) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "root-prefix a root one level above the Applications folder is refused and the child is named" {
        $rels = Get-ComposedRels $above
        $ref = Get-UploadRefusal $rels $above
        if (-not $ref) { return "no refusal for rels: $($rels -join '|')" }
        (Expect "first segment is the child" $true $rels[0].StartsWith("1. Applications/")),
        (Expect "reason" "root sits above an Applications folder: $above (1 found)" $ref.Reason),
        (Expect "child named" "Choose this folder instead: $appsRoot" $ref.Guidance[1]) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "root-prefix a root two levels above the Applications folder is refused too" {
        $rels = Get-ComposedRels $corpusParent
        $ref = Get-UploadRefusal $rels $corpusParent
        if (-not $ref) { return "no refusal for rels: $($rels -join '|')" }
        (Expect "reason" "root sits above an Applications folder: $corpusParent (1 found)" $ref.Reason),
        (Expect "child named" "Choose this folder instead: $appsRoot" $ref.Guidance[1]) |
            Where-Object { $_ } | Select-Object -First 1
    }

    # --- executed runs: the uploader main path in drop mode ------------------
    # Everything above proves the helpers; this proves the wiring by running
    # banhall-uploader.ps1 itself against a throwaway kit (copied script and
    # lib, fake config, its own upload-log.txt) with stdin closed, so every
    # prompt reads EOF and the run can only cancel. Drop mode needs no
    # WinForms and no OneDrive. bash is the only way to redirect stdin here.
    $kitTmp = Join-Path $corpusParent "kit"
    New-Item -ItemType Directory -Path $kitTmp -Force | Out-Null
    Copy-Item -LiteralPath $uploaderSource -Destination (Join-Path $kitTmp "banhall-uploader.ps1")
    Copy-Item -LiteralPath (Join-Path (Split-Path -Parent $PSScriptRoot) "uploader-lib.ps1") -Destination (Join-Path $kitTmp "uploader-lib.ps1")
    Set-Content -LiteralPath (Join-Path $kitTmp "uploader-config.json") -Encoding UTF8 -Value (
        '{ "url": "https://example.invalid", "key": "' + ("k" * 40) + '", "root": "" }')
    $kitLog = Join-Path $kitTmp "upload-log.txt"
    Set-Content -LiteralPath (Join-Path $appsRoot "stray.docx") -Value "stray" -Encoding UTF8

    function Invoke-UploaderDrop([string]$folder) {
        Remove-Item -LiteralPath $kitLog -Force -ErrorAction SilentlyContinue
        $bash = Get-Command bash -ErrorAction SilentlyContinue
        if (-not $bash) { return $null }
        $out = & $bash.Source -c '"$1" -NoProfile -File "$2" "$3" < /dev/null 2>&1' bash (Get-Process -Id $PID).Path (Join-Path $kitTmp "banhall-uploader.ps1") $folder
        $log = ""
        if (Test-Path -LiteralPath $kitLog) { $log = (Get-Content -LiteralPath $kitLog -Raw) }
        return [pscustomobject]@{ Exit = $LASTEXITCODE; Out = ("$out" -join "`n"); Log = "$log" }
    }
    $prompt = "Upload them to the Banhall review queue now?"
    if (-not (Get-Command bash -ErrorAction SilentlyContinue)) {
        Write-Host "SKIP  executed-run cases - bash is not on PATH, so stdin cannot be redirected to /dev/null for the uploader"
    } else {
        Check "executed a no-anchor folder below the client level exits 1 with a REFUSED record and never reaches the prompt" {
            $run = Invoke-UploaderDrop $scans
            if ($run.Out -match "secret-memo" -and $run.Out -notmatch "Scanning \(read-only\)") { return "leaked a file name" }
            (Expect "exit" 1 $run.Exit),
            (Expect "REFUSED record" $true ($run.Log -match "(?m)^REFUSED`t1 of 1 files under ")),
            (Expect "prompt never reached" $false $run.Out.Contains($prompt)),
            (Expect "not cancelled, refused" $true $run.Out.Contains("Nothing was uploaded.")) |
                Where-Object { $_ } | Select-Object -First 1
        }
        Check "executed a no-anchor corpus folder logs WARN, reaches the prompt and cancels on EOF" {
            $run = Invoke-UploaderDrop $sred
            (Expect "exit" 0 $run.Exit),
            (Expect "LABELS payload" $true ($run.Log -match "(?m)^LABELS`tClient / FY2025 \(1 file\)$")),
            (Expect "WARN record" $true ($run.Log -match "(?m)^WARN`tNo ""Applications"" folder above ")),
            (Expect "no REFUSED" $false ($run.Log -match "(?m)^REFUSED`t")),
            (Expect "prompt reached" $true $run.Out.Contains($prompt)),
            (Expect "cancelled" $true $run.Out.Contains("Cancelled. Nothing was uploaded.")) |
                Where-Object { $_ } | Select-Object -First 1
        }
        Check "executed a root above the Applications folder exits 1 with REFUSED naming the child" {
            $run = Invoke-UploaderDrop $above
            (Expect "exit" 1 $run.Exit),
            (Expect "REFUSED record" $true ($run.Log -match "(?m)^REFUSED`troot sits above an Applications folder: ")),
            (Expect "child named on screen" $true $run.Out.Contains("Choose this folder instead: $appsRoot")),
            (Expect "prompt never reached" $false $run.Out.Contains($prompt)) |
                Where-Object { $_ } | Select-Object -First 1
        }
        Check "executed an anchored root with a stray file directly inside Applications is not refused and reaches the prompt" {
            $run = Invoke-UploaderDrop $appsRoot
            (Expect "exit" 0 $run.Exit),
            (Expect "no REFUSED" $false ($run.Log -match "(?m)^REFUSED`t")),
            (Expect "no WARN" $false ($run.Log -match "(?m)^WARN`t")),
            (Expect "stray counted without its name" $true ($run.Log -match "(?m)^LABELS`t\(missing Client/Fiscal year folders\) \(1 file\)$")),
            (Expect "no file name in the log" $false ($run.Log -match "stray")),
            (Expect "prompt reached" $true $run.Out.Contains($prompt)),
            (Expect "cancelled" $true $run.Out.Contains("Cancelled. Nothing was uploaded.")) |
                Where-Object { $_ } | Select-Object -First 1
        }
    }
} finally {
    Remove-Item -LiteralPath $corpusParent -Recurse -Force -ErrorAction SilentlyContinue
}

# --- AC6: the shipped scripts, read as source ------------------------------
# Token and AST checks, not text searches: banhall-uploader.ps1 holds a "?" in
# an upload URI, which a ternary regex matches and a tokenizer does not.
$kitDir = Split-Path -Parent $PSScriptRoot
$repoRoot = Split-Path -Parent (Split-Path -Parent $kitDir)
$uploaderPath = Join-Path $kitDir "banhall-uploader.ps1"
$ps7TokenKinds = @("QuestionQuestion", "QuestionQuestionEquals", "QuestionDot", "QuestionLBracket")

function Get-ParsedScript([string]$path) {
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
    return [pscustomobject]@{ Ast = $ast; Tokens = @($tokens); Errors = @($errors) }
}

# $null when the file would run on Windows PowerShell 5.1, otherwise the first
# PS7-only construct found and its line.
function Test-Ps51Compatible([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return "missing file $path" }
    $parsed = Get-ParsedScript $path

    if ($parsed.Errors.Count -gt 0) {
        return "parse error line $($parsed.Errors[0].Extent.StartLineNumber): $($parsed.Errors[0].Message)"
    }
    $ternaries = @($parsed.Ast.FindAll({ param($node) $node.GetType().Name -eq "TernaryExpressionAst" }, $true))
    if ($ternaries.Count -gt 0) { return "ternary at line $($ternaries[0].Extent.StartLineNumber)" }

    $ps7Ops = @($parsed.Tokens | Where-Object { $ps7TokenKinds -contains "$($_.Kind)" })
    if ($ps7Ops.Count -gt 0) {
        return "PS7 operator '$($ps7Ops[0].Text)' at line $($ps7Ops[0].Extent.StartLineNumber)"
    }
    $parallel = @($parsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandParameterAst]) -and $node.ParameterName -eq "Parallel"
    }, $true))
    if ($parallel.Count -gt 0) { return "-Parallel at line $($parallel[0].Extent.StartLineNumber)" }

    $req = $parsed.Ast.ScriptRequirements
    if ($req -and $req.RequiredPSVersion -and $req.RequiredPSVersion.Major -ge 6) {
        return "#Requires -Version $($req.RequiredPSVersion)"
    }
    return $null
}

foreach ($scanned in @($uploaderPath, (Join-Path $kitDir "uploader-lib.ps1"), $PSCommandPath)) {
    $leaf = Split-Path -Leaf $scanned
    Check ("AC6 {0} parses and stays Windows PowerShell 5.1 compatible" -f $leaf) {
        Test-Ps51Compatible $scanned
    }
}

$uploaderParsed = Get-ParsedScript $uploaderPath

Check "AC6 one Get-UploadCandidates call site, inside the foreach over roots" {
    $calls = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandAst]) -and
        "$($node.GetCommandName())" -eq "Get-UploadCandidates"
    }, $true))
    if ($calls.Count -ne 1) { return "expected 1 call site, found $($calls.Count)" }

    $call = $calls[0]
    $fedWith = "$($call.CommandElements[1].Extent.Text)"
    if ($fedWith -ne '$r') { return "call site is fed '$fedWith', not the loop variable" }

    $loop = $call.Parent
    while ($loop -and -not ($loop -is [System.Management.Automation.Language.ForEachStatementAst])) {
        $loop = $loop.Parent
    }
    if (-not $loop) { return "the call site is not inside a foreach" }
    $walks = "$($loop.Condition.Extent.Text)"
    if ("$($loop.Variable.Extent.Text)" -ne '$r' -or $walks -ne '$roots') {
        return "enclosing foreach binds $($loop.Variable.Extent.Text) over $walks"
    }
    return $null
}

# The prefix is derived from the root in every mode: the same foreach that
# scans each root computes it with Get-RootPrefix, with no mode switch in the
# way, and the old drop-only helper is gone from the uploader.
Check "root-prefix every root gets Get-RootPrefix inside the foreach over roots" {
    $defs = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.FunctionDefinitionAst]) -and $node.Name -eq "Get-DropPrefix"
    }, $true))
    if ($defs.Count -gt 0) { return "Get-DropPrefix is still defined at line $($defs[0].Extent.StartLineNumber)" }

    $prefixAssignments = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.AssignmentStatementAst]) -and
        "$($node.Left.Extent.Text)" -eq '$prefix'
    }, $true))
    if ($prefixAssignments.Count -ne 1) { return "expected one prefix assignment, found $($prefixAssignments.Count)" }
    $rhs = "$($prefixAssignments[0].Right.Extent.Text)"
    if ($rhs -ne 'Get-RootPrefix $r') { return "prefix is assigned from '$rhs', not from Get-RootPrefix on the loop variable" }

    $loop = $prefixAssignments[0].Parent
    while ($loop -and -not ($loop -is [System.Management.Automation.Language.ForEachStatementAst])) {
        $loop = $loop.Parent
    }
    if (-not $loop) { return "the prefix assignment is not inside a foreach" }
    if ("$($loop.Condition.Extent.Text)" -ne '$roots') { return "enclosing foreach walks $($loop.Condition.Extent.Text), not roots" }

    # Computing the prefix is worthless unless the rel is built from it: the
    # one $rel assignment in that loop has to start with "$prefix +".
    $relAssignments = @($loop.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.AssignmentStatementAst]) -and
        "$($node.Left.Extent.Text)" -eq '$rel'
    }, $true))
    if ($relAssignments.Count -ne 1) { return "expected one rel assignment in the roots loop, found $($relAssignments.Count)" }
    $relRhs = "$($relAssignments[0].Right.Extent.Text)"
    if (-not $relRhs.StartsWith('$prefix +')) { return "rel is built from '$relRhs', which does not start with '`$prefix +'" }

    # The no-anchor check runs on each root's own rels, only for roots with
    # no anchor: an anchored root's stray top-level file is the server's
    # per-file REJECTED, not a reason to refuse the batch.
    $refusalCalls = @($loop.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandAst]) -and
        "$($node.GetCommandName())" -eq "Get-UploadRefusal"
    }, $true))
    if ($refusalCalls.Count -ne 1) { return "expected one Get-UploadRefusal call in the roots loop, found $($refusalCalls.Count)" }
    $guard = $refusalCalls[0].Parent
    while ($guard -and -not ($guard -is [System.Management.Automation.Language.IfStatementAst])) { $guard = $guard.Parent }
    if (-not $guard) { return "Get-UploadRefusal is not guarded by an if" }
    $guardText = "$($guard.Clauses[0].Item1.Extent.Text)"
    if (-not ($guardText.Contains("Get-RootAnchorIndex") -and $guardText.Contains("-lt 0"))) {
        return "Get-UploadRefusal is guarded by '$guardText', not by a missing anchor"
    }
    return $null
}

# Drag-drop appends each dropped folder; the JSON root and the chooser both
# write $root, which becomes @($root). One filter serves all three.
Check "AC6 all three input modes converge on roots" {
    $assignments = @($uploaderParsed.Ast.FindAll({
        param($node)
        $node -is [System.Management.Automation.Language.AssignmentStatementAst]
    }, $true))
    $toRoots = @($assignments | Where-Object { "$($_.Left.Extent.Text)" -eq '$roots' })
    $toRoot = @($assignments | Where-Object { "$($_.Left.Extent.Text)" -eq '$root' })
    $dropped = @($toRoots | Where-Object { "$($_.Operator)" -eq "PlusEquals" })
    $single = @($toRoots | Where-Object { "$($_.Right.Extent.Text)" -eq '@($root)' })
    $fromConfig = @($toRoot | Where-Object { "$($_.Right.Extent.Text)" -like "*config.root*" })
    $fromChooser = @($toRoot | Where-Object { "$($_.Right.Extent.Text)" -like "Pick-Folder*" })

    if ($dropped.Count -lt 1) { return "no drag-drop append to roots" }
    if ($single.Count -ne 1) { return "expected one 'roots = @(root)', found $($single.Count)" }
    if ($fromConfig.Count -lt 1) { return "root is never read from the JSON config" }
    if ($fromChooser.Count -lt 1) { return "root is never set by the folder chooser" }
    return $null
}

# A path typed, remembered or dropped by a client is data, not a pattern:
# "Applications [2024]" read as a wildcard matches nothing, and the cmdlet
# returns nothing instead of failing - an empty root, then a null hash. Every
# path read in the uploader parses literally.
Check "review-fix every path the uploader reads is a literal path" {
    foreach ($cmdlet in @("Get-Item", "Get-FileHash")) {
        $calls = @($uploaderParsed.Ast.FindAll({
            param($node)
            ($node -is [System.Management.Automation.Language.CommandAst]) -and
            "$($node.GetCommandName())" -eq $cmdlet
        }, $true))
        if ($calls.Count -lt 1) { return "no $cmdlet call site left to check" }
        foreach ($call in $calls) {
            $literal = @($call.CommandElements | Where-Object {
                ($_ -is [System.Management.Automation.Language.CommandParameterAst]) -and
                $_.ParameterName -eq "LiteralPath"
            })
            if ($literal.Count -ne 1) {
                return "$cmdlet at line $($call.Extent.StartLineNumber) lacks -LiteralPath"
            }
        }
    }
    return $null
}

# -InFile is the one path with no -LiteralPath twin, so the wildcard has to be
# escaped instead. Unescaped, every file under a bracket-named client folder
# fails to open.
Check "review-fix the upload body path is wildcard-escaped" {
    $inFile = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandParameterAst]) -and
        $node.ParameterName -eq "InFile"
    }, $true))
    if ($inFile.Count -ne 1) { return "expected 1 -InFile, found $($inFile.Count)" }
    $fed = "$($inFile[0].Parent.CommandElements[[array]::IndexOf($inFile[0].Parent.CommandElements, $inFile[0]) + 1].Extent.Text)"
    $escapes = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.AssignmentStatementAst]) -and
        "$($node.Right.Extent.Text)".Contains("WildcardPattern]::Escape")
    }, $true))
    $escaped = @($escapes | Where-Object { "$($_.Left.Extent.Text)" -eq $fed })
    if ($escaped.Count -ne 1) { return "-InFile is fed '$fed', which is never wildcard-escaped" }
    return $null
}

# The bug was an inline Attributes -band ReparsePoint filter in the uploader.
# The vocabulary belongs to uploader-lib.ps1 now; a comment here would mean it
# is creeping back.
Check "regression banhall-uploader.ps1 never mentions ReparsePoint again" {
    $hits = @($uploaderParsed.Tokens | Where-Object { "$($_.Text)" -match "ReparsePoint" })
    if ($hits.Count -gt 0) { return "ReparsePoint at line $($hits[0].Extent.StartLineNumber)" }
    return $null
}

# --- zero-found diagnostics: the uploader's wiring, read as AST -------------
# The zero-result run cannot be driven here (the folder chooser is WinForms),
# so the order the uploader writes the log in is asserted on the source.
function Find-SmallestAstContaining($ast, [string]$needle) {
    $hits = @($ast.FindAll({ param($node) "$($node.Extent.Text)".Contains($needle) }, $true))
    if ($hits.Count -eq 0) { return $null }
    return ($hits | Sort-Object { $_.Extent.Text.Length } | Select-Object -First 1)
}

function Get-EnclosingIf($node) {
    $current = $node
    while ($current -and -not ($current -is [System.Management.Automation.Language.IfStatementAst])) {
        $current = $current.Parent
    }
    return $current
}

function Get-CommandLine($ast, [string]$name, [string]$argNeedle) {
    $calls = @($ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandAst]) -and
        "$($node.GetCommandName())" -eq $name
    }, $true))
    if ($argNeedle) { $calls = @($calls | Where-Object { "$($_.Extent.Text)".Contains($argNeedle) }) }
    if ($calls.Count -eq 0) { return -1 }
    return $calls[0].Extent.StartLineNumber
}

# The names Test-RootUsable results are stored under. AC4 is about what each
# of those states does next, so the checks below follow the variables rather
# than hard-coded names.
function Get-RootStateVariables($ast) {
    $assignments = @($ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.AssignmentStatementAst]) -and
        "$($node.Right.Extent.Text)".Contains("Test-RootUsable")
    }, $true))
    return @(@($assignments | ForEach-Object { "$($_.Left.Extent.Text)" }) | Select-Object -Unique)
}

# The nearest enclosing if that actually ends the run.
function Get-EnclosingExitingIf($node) {
    $branch = Get-EnclosingIf $node
    while ($branch) {
        $exits = @($branch.FindAll({
            param($inner)
            $inner -is [System.Management.Automation.Language.ExitStatementAst]
        }, $true))
        if ($exits.Count -gt 0) { return $branch }
        $branch = Get-EnclosingIf $branch.Parent
    }
    return $null
}

Check "zero-diag AC4 every root-is-a-file message stops the run from a Test-RootUsable state" {
    $usable = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandAst]) -and
        "$($node.GetCommandName())" -eq "Test-RootUsable"
    }, $true))
    if ($usable.Count -lt 2) {
        return "expected Test-RootUsable at both root checks, found $($usable.Count) call site(s)"
    }
    $stateVars = Get-RootStateVariables $uploaderParsed.Ast
    if ($stateVars.Count -lt 2) {
        return "expected the remembered and chosen roots to each keep a Test-RootUsable result, found: $($stateVars -join ', ')"
    }

    # Both the remembered (JSON) root and the chosen one: a file there is a
    # dead end, never a reason to fall through to the auto-detect guess.
    $messages = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandAst]) -and
        "$($node.Extent.Text)".Contains("That path is a file, not a folder")
    }, $true))
    if ($messages.Count -ne 2) {
        return "expected the root-is-a-file message at both root checks, found $($messages.Count)"
    }
    foreach ($message in $messages) {
        $line = $message.Extent.StartLineNumber
        $branch = Get-EnclosingExitingIf $message
        if (-not $branch) { return "the root-is-a-file message on line $line never reaches an exit" }
        $condition = "$($branch.Clauses[0].Item1.Extent.Text)"
        if (@($stateVars | Where-Object { $condition.Contains($_) }).Count -eq 0) {
            return "the exiting branch around line $line tests '$condition', not a Test-RootUsable result"
        }
    }

    $missing = Find-SmallestAstContaining $uploaderParsed.Ast "That folder does not exist"
    if (-not $missing) { return "the root-does-not-exist message is missing" }
    $missingBranch = Get-EnclosingIf $missing
    if (-not $missingBranch) { return "the root-does-not-exist message is not inside an if" }
    $missingCondition = "$($missingBranch.Clauses[0].Item1.Extent.Text)"
    if (@($stateVars | Where-Object { $missingCondition.Contains($_) }).Count -eq 0) {
        return "the root-does-not-exist message branches on '$missingCondition', not on a Test-RootUsable result"
    }
    return $null
}

Check "review-fix the uploader only claims a log was saved when a write succeeded" {
    $writeLog = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.FunctionDefinitionAst]) -and $node.Name -eq "Write-Log"
    }, $true))
    if ($writeLog.Count -ne 1) { return "expected one Write-Log definition, found $($writeLog.Count)" }
    $flagSets = @($writeLog[0].FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.AssignmentStatementAst]) -and
        "$($node.Left.Extent.Text)" -eq '$script:logWritten' -and
        "$($node.Right.Extent.Text)" -eq '$true'
    }, $true))
    if ($flagSets.Count -ne 1) { return "Write-Log never records that a line reached the file" }

    # Add-Content throws on a read-only kit folder; the flag has to sit after
    # it, or a swallowed failure still reports success.
    $add = @($writeLog[0].FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandAst]) -and
        "$($node.GetCommandName())" -eq "Add-Content"
    }, $true))
    if ($add.Count -ne 1) { return "expected one Add-Content in Write-Log, found $($add.Count)" }
    if (-not ($add[0].Extent.StartLineNumber -lt $flagSets[0].Extent.StartLineNumber)) {
        return "logWritten is set before the write that can fail"
    }

    $claims = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandAst]) -and
        "$($node.Extent.Text)".Contains("saved to upload-log.txt")
    }, $true))
    if ($claims.Count -lt 2) { return "expected the zero-found and end-of-run log claims, found $($claims.Count)" }
    foreach ($claim in $claims) {
        $branch = Get-EnclosingIf $claim
        if (-not $branch) { return "the log claim on line $($claim.Extent.StartLineNumber) is unconditional" }
        if (-not "$($branch.Clauses[0].Item1.Extent.Text)".Contains('$script:logWritten')) {
            return "the log claim on line $($claim.Extent.StartLineNumber) is guarded by '$($branch.Clauses[0].Item1.Extent.Text)', not by logWritten"
        }
        if (-not $branch.ElseClause) {
            return "the log claim on line $($claim.Extent.StartLineNumber) has no message for the run that could not write"
        }
    }
    return $null
}

Check "zero-diag AC2 the log is truncated before the scan and the SCAN lines beat the zero exit" {
    $truncations = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandAst]) -and
        "$($node.GetCommandName())" -eq "Set-Content" -and
        "$($node.Extent.Text)".Contains('$logPath')
    }, $true))
    if ($truncations.Count -ne 1) { return "expected 1 log truncation, found $($truncations.Count)" }

    # An unwritable kit folder must not kill the run before it prints the
    # diagnostics: the truncation runs on the first logged line, inside the
    # same try/catch as the write.
    $scope = $truncations[0].Parent
    $inTry = $false
    $inWriteLog = $false
    while ($scope) {
        if ($scope -is [System.Management.Automation.Language.TryStatementAst]) { $inTry = $true }
        if (($scope -is [System.Management.Automation.Language.FunctionDefinitionAst]) -and $scope.Name -eq "Write-Log") {
            $inWriteLog = $true
        }
        $scope = $scope.Parent
    }
    if (-not $inWriteLog) { return "the log truncation runs outside Write-Log, so a failed one is fatal" }
    if (-not $inTry) { return "the log truncation is not inside a try/catch" }

    $truncate = $truncations[0].Extent.StartLineNumber
    $collect = Get-CommandLine $uploaderParsed.Ast "Get-UploadCandidates" ""
    $scanLog = Get-CommandLine $uploaderParsed.Ast "Write-Log" "SCAN"
    $zeroExit = -1
    $nothing = Find-SmallestAstContaining $uploaderParsed.Ast "Nothing to upload"
    $zeroBranch = Get-EnclosingIf $nothing
    if ($zeroBranch) {
        $exits = @($zeroBranch.FindAll({
            param($node)
            $node -is [System.Management.Automation.Language.ExitStatementAst]
        }, $true))
        if ($exits.Count -gt 0) { $zeroExit = $exits[0].Extent.StartLineNumber }
    }
    if ($collect -lt 0) { return "no Get-UploadCandidates call site" }
    if ($scanLog -lt 0) { return "nothing writes SCAN lines to the log" }
    if ($zeroExit -lt 0) { return "no exit inside the zero-found branch" }
    if (-not ($truncate -lt $collect)) { return "log truncation (line $truncate) runs after the scan (line $collect)" }
    if (-not ($collect -lt $scanLog)) { return "the SCAN write (line $scanLog) runs before the scan (line $collect)" }
    if (-not ($scanLog -lt $zeroExit)) { return "the SCAN write (line $scanLog) runs after the zero exit (line $zeroExit)" }
    return $null
}

Check "zero-diag AC3 the cloud-only line is printed only when the count is above zero" {
    $calls = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.CommandAst]) -and
        "$($node.GetCommandName())" -eq "Test-CloudOnly"
    }, $true))
    if ($calls.Count -lt 1) { return "the uploader never calls Test-CloudOnly" }
    $message = Find-SmallestAstContaining $uploaderParsed.Ast "cloud-only and will be downloaded by OneDrive while uploading"
    if (-not $message) { return "the cloud-only announcement is missing" }
    $branch = Get-EnclosingIf $message
    if (-not $branch) { return "the cloud-only line is not guarded by an if" }
    $condition = "$($branch.Clauses[0].Item1.Extent.Text)"
    if (-not $condition.Contains("-gt 0")) { return "cloud-only line is guarded by '$condition', not by a count above zero" }
    return $null
}

Check "zero-diag AC1 the zero-found branch prints the formatter's lines and never a file name" {
    $branch = Get-EnclosingIf (Find-SmallestAstContaining $uploaderParsed.Ast "Nothing to upload")
    if (-not $branch) { return "no zero-found branch" }
    $body = "$($branch.Extent.Text)"
    if (-not $body.Contains("Format-ScanDiagnostics")) { return "the zero-found branch never calls Format-ScanDiagnostics" }
    foreach ($leak in @("FullName", ".Name", "Candidates")) {
        if ($body.Contains($leak)) { return "the zero-found branch touches '$leak' - it must print counts only" }
    }
    return $null
}

# The summary, the WARN note and the refusal sit between the found count and
# the first question, so the user sees the labels before typing y and a wrong
# pick never reaches the question. Each of the three also lands in the log as
# a LABELS, WARN or REFUSED record.
Check "root-prefix the uploader prints and logs labels, warnings and refusals before asking" {
    $summary = Get-CommandLine $uploaderParsed.Ast "Get-LabelLines" ""
    $found = -1
    $foundNode = Find-SmallestAstContaining $uploaderParsed.Ast "Found {0} document(s)"
    if ($foundNode) { $found = $foundNode.Extent.StartLineNumber }
    $ask = -1
    $askNode = Find-SmallestAstContaining $uploaderParsed.Ast "Upload them to the Banhall review queue now?"
    if ($askNode) { $ask = $askNode.Extent.StartLineNumber }
    if ($summary -lt 0) { return "the uploader never calls Get-LabelLines" }
    if ($found -lt 0) { return "the found count line is missing" }
    if ($ask -lt 0) { return "the upload question is missing" }
    if (-not ($found -lt $summary)) { return "the summary (line $summary) prints before the found count (line $found)" }
    if (-not ($summary -lt $ask)) { return "the summary (line $summary) prints after the upload question (line $ask)" }

    foreach ($record in @('LABELS`t', 'WARN`t', 'REFUSED`t')) {
        $line = Get-CommandLine $uploaderParsed.Ast "Write-Log" $record
        if ($line -lt 0) { return "nothing writes a $record record to the log" }
        if (-not ($found -lt $line -and $line -lt $ask)) { return "the $record write (line $line) is not between the found count and the question" }
    }

    $refused = Find-SmallestAstContaining $uploaderParsed.Ast 'REFUSED`t'
    $branch = Get-EnclosingExitingIf $refused
    if (-not $branch) { return "the REFUSED write never reaches an exit" }
    $condition = "$($branch.Clauses[0].Item1.Extent.Text)"
    if (-not $condition.Contains('$refusals.Count -gt 0')) { return "the refusal branch tests '$condition', not the refusal list" }
    $body = "$($branch.Extent.Text)"
    if (-not $body.Contains(".Guidance")) { return "the refusal branch never prints the guidance" }
    if (-not $body.Contains("Nothing was uploaded")) { return "the refusal branch never says nothing was uploaded" }
    foreach ($leak in @("FullName", ".Name", "Candidates", ".Rel")) {
        if ($body.Contains($leak)) { return "the refusal branch touches '$leak' - it must print folders only" }
    }
    $exit = @($branch.FindAll({ param($node) $node -is [System.Management.Automation.Language.ExitStatementAst] }, $true))[0]
    if (-not ($exit.Extent.StartLineNumber -lt $ask)) { return "the refusal exit (line $($exit.Extent.StartLineNumber)) comes after the question" }

    # The probe goes through the lib helper so the harness can prove it.
    $probe = Get-CommandLine $uploaderParsed.Ast "Get-ApplicationsGuess" ""
    if ($probe -lt 0) { return "the auto-detect probe does not use Get-ApplicationsGuess" }
    return $null
}

# Read-Host returns $null on closed stdin, and `$null -notmatch` is an empty
# array (falsy): an unquoted guard would fall through to uploading. Every
# answer is compared as a string.
Check "regression every Read-Host answer is compared as a string, so closed stdin cancels" {
    $reads = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.AssignmentStatementAst]) -and
        "$($node.Right.Extent.Text)".StartsWith("Read-Host") -and
        "$($node.Left.Extent.Text)" -ne '$null'
    }, $true))
    $answers = @($reads | ForEach-Object { "$($_.Left.Extent.Text)" } | Select-Object -Unique)
    if ($answers.Count -lt 3) { return "expected the answer variables, found: $($answers -join ', ')" }
    $bare = @($uploaderParsed.Ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.BinaryExpressionAst]) -and
        ("$($node.Operator)" -match "^(I|C)?(Not)?match$") -and
        ($answers -contains "$($node.Left.Extent.Text)")
    }, $true))
    if ($bare.Count -gt 0) { return "bare answer in a -match at line $($bare[0].Extent.StartLineNumber): $($bare[0].Extent.Text)" }
    return $null
}

# --- import at scale: file rules match the server ---------------------------
# The server's list is INGEST_EXTENSIONS in convex/lib/ingestionClassify.ts.
# These cases fail when the uploader and the server drift apart.
$classifyPath = Join-Path $repoRoot "convex/lib/ingestionClassify.ts"
# Every `const NAME = new Set([...])` in the file, spreads of earlier sets
# resolved, as NAME -> sorted ".ext" list.
function Get-ServerSets([string]$src) {
    $sets = @{}
    foreach ($m in [regex]::Matches($src, '(?s)const\s+([A-Z_]+)\s*(?::[^=]*)?=\s*new Set\(\s*\[(.*?)\]\s*\)')) {
        $items = New-Object System.Collections.Generic.List[string]
        foreach ($piece in ($m.Groups[2].Value -split ",")) {
            $t = ($piece -replace '[\s"]', "")
            if (-not $t) { continue }
            if ($t.StartsWith("...")) { foreach ($x in @($sets[$t.Substring(3)])) { if ($x) { $items.Add($x) } } }
            else { $items.Add("." + $t.ToLower()) }
        }
        $sets[$m.Groups[1].Value] = @($items | Sort-Object)
    }
    return $sets
}
function Get-ServerMb([string]$src, [string]$name) {
    if ($src -match ($name + '\s*=\s*(\d+)\s*\*\s*1024\s*\*\s*1024')) { return [int]$Matches[1] }
    return $null
}
Check "scale the uploader's file types match INGEST_EXTENSIONS in ingestionClassify.ts" {
    if (-not (Test-Path -LiteralPath $classifyPath)) { return "missing $classifyPath" }
    $sets = Get-ServerSets (Get-Content -LiteralPath $classifyPath -Raw)
    if (-not $sets.ContainsKey("INGEST_EXTENSIONS")) { return "INGEST_EXTENSIONS not found" }
    Expect "extensions" ($sets["INGEST_EXTENSIONS"] -join ",") (@(Get-AllowedExtensions | Sort-Object) -join ",")
}
# Once the server takes spreadsheets it must also name the 50 MB limit and
# the types allowed it; both have to match the uploader.
Check "scale the size limits and the 50 MB types match ingestionClassify.ts" {
    $src = Get-Content -LiteralPath $classifyPath -Raw
    $sets = Get-ServerSets $src
    $small = Get-ServerMb $src "MAX_FILE_BYTES"
    if ($null -eq $small) { return "MAX_FILE_BYTES not found" }
    $problem = Expect "MAX_FILE_BYTES MB" $small ((Get-MaxUploadBytes ".docx" $true) / 1MB)
    if ($problem) { return $problem }
    if (@($sets["INGEST_EXTENSIONS"]) -notcontains ".xlsx") { return $null }
    $large = Get-ServerMb $src "MAX_LARGE_FILE_BYTES"
    if ($null -eq $large) { return "MAX_LARGE_FILE_BYTES not found" }
    if (-not $sets.ContainsKey("LARGE_FILE_EXTENSIONS")) { return "LARGE_FILE_EXTENSIONS not found" }
    (Expect "MAX_LARGE_FILE_BYTES MB" $large ((Get-MaxUploadBytes ".pdf" $true) / 1MB)),
    (Expect "LARGE_FILE_EXTENSIONS" ($sets["LARGE_FILE_EXTENSIONS"] -join ",") (@(Get-LargeUploadExtensions | Sort-Object) -join ",")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale the drift reader resolves spreads in a multi-line Set" {
    $sample = @"
export const SPREADSHEET_EXTENSIONS: ReadonlySet<string> = new Set(["xlsx", "xls", "csv"]);
export const INGEST_EXTENSIONS: ReadonlySet<string> = new Set([
  "docx",
  "pdf",
  ...SPREADSHEET_EXTENSIONS,
]);
export const MAX_LARGE_FILE_BYTES = 50 * 1024 * 1024;
"@
    $sets = Get-ServerSets $sample
    (Expect "ingest" ".csv,.docx,.pdf,.xls,.xlsx" ($sets["INGEST_EXTENSIONS"] -join ",")),
    (Expect "large MB" 50 (Get-ServerMb $sample "MAX_LARGE_FILE_BYTES")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale size limits: 50 MB for PDFs through upload URLs, 15 MB for spreadsheets, other types and the old route" {
    (Expect "pdf new" 50MB (Get-MaxUploadBytes ".PDF" $true)),
    (Expect "xlsx new" 15MB (Get-MaxUploadBytes ".xlsx" $true)),
    (Expect "xls new" 15MB (Get-MaxUploadBytes ".xls" $true)),
    (Expect "csv new" 15MB (Get-MaxUploadBytes ".csv" $true)),
    (Expect "large types" ".pdf" (@(Get-LargeUploadExtensions) -join ",")),
    (Expect "words" "Too large (over 15 MB, or 50 MB for PDFs)" (Get-SkipReasonText "too_large")),
    (Expect "docx new" 15MB (Get-MaxUploadBytes ".docx" $true)),
    (Expect "pdf old" 15MB (Get-MaxUploadBytes ".pdf" $false)) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale the old route takes only the first five types" {
    Expect "old" ".docx,.doc,.pdf,.txt,.vtt" ((Get-OldRouteExtensions) -join ",")
}
Check "scale spreadsheets are candidates, images are not" {
    $all = Get-AllowedExtensions
    (Expect "xlsx" $null (Get-UploadSkipReason (New-FakeFile "Halden budget.xlsx" $null $null) $all)),
    (Expect "csv" $null (Get-UploadSkipReason (New-FakeFile "hours.CSV" $null $null) $all)),
    (Expect "png" "extension" (Get-UploadSkipReason (New-FakeFile "scan.png" $null $null) $all)) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- import at scale: settings ----------------------------------------------
Check "scale parallel uploads default to 5 and stay within 1 to 6" {
    (Expect "unset" 5 (Get-WorkerCount $null)),
    (Expect "3" 3 (Get-WorkerCount 3)),
    (Expect "string" 4 (Get-WorkerCount "4")),
    (Expect "too many" 6 (Get-WorkerCount 40)),
    (Expect "zero" 1 (Get-WorkerCount 0)),
    (Expect "junk" 5 (Get-WorkerCount "fast")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale freeing OneDrive space is on unless the config turns it off" {
    (Expect "unset" $true (Test-SettingOn $null)),
    (Expect "true" $true (Test-SettingOn $true)),
    (Expect "false" $false (Test-SettingOn $false)),
    (Expect "string off" $false (Test-SettingOn "off")),
    (Expect "string No" $false (Test-SettingOn "No")),
    (Expect "string yes" $true (Test-SettingOn "yes")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale left-out folders: defaults, a typed list, none" {
    (Expect "defaults" "template,potential,archive" ((Get-DefaultExcludeFolders) -join ",")),
    (Expect "typed" "Template,Old drafts" ((ConvertTo-FolderList " Template, Old drafts ,template,") -join ",")),
    (Expect "array" "a,b" ((ConvertTo-FolderList @("a", "b")) -join ",")),
    (Expect "none" 0 @(ConvertTo-FolderList "none").Count) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale a left-out folder is matched on folders below the chosen one, never on the file name" {
    $p = Get-DefaultExcludeFolders
    (Expect "template" "Client Template" (Get-ExcludedFolderMatch "Client Template/2026 - Jul 31/PD.docx" $p)),
    (Expect "nested archive" "Archive 2019" (Get-ExcludedFolderMatch "Halden Foods/Archive 2019/PD.docx" $p)),
    (Expect "file name only" $null (Get-ExcludedFolderMatch "Halden Foods/2026 - Jul 31/archive notes.docx" $p)),
    (Expect "engagement letters kept" $null (Get-ExcludedFolderMatch "Halden Foods/Engagement letters/letter.pdf" $p)),
    (Expect "nothing listed" $null (Get-ExcludedFolderMatch "Archive/x/PD.docx" @())) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- import at scale: picking companies -------------------------------------
Check "scale company folders are counted by first segment; loose files have none" {
    $rows = @(Get-CompanyFolders @("Halden Foods/2026/a.pdf", "Cedarline Systems/2025/b.pdf", "Halden Foods/2025/c.pdf", "loose.pdf"))
    (Expect "count" 2 $rows.Count),
    (Expect "first" "Cedarline Systems" $rows[0].Name),
    (Expect "halden" 2 $rows[1].Count),
    (Expect "loose" "" (Get-CompanyOf "loose.pdf")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale a company pick reads numbers, ranges and names, and lists what matched nothing" {
    $names = @("Cedarline Systems", "Halden Foods", "Northgate Labs", "Okafor Ltd")
    $all = Resolve-CompanyPick "" $names
    $pick = Resolve-CompanyPick "1, 3-4, halden foods, 9, Nowhere" $names
    (Expect "blank is all" $true $all.All),
    (Expect "names" "Cedarline Systems,Halden Foods,Northgate Labs,Okafor Ltd" (@($pick.Names) -join ",")),
    (Expect "unknown" "9,Nowhere" (@($pick.Unknown) -join ",")),
    (Expect "not all" $false $pick.All) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- import at scale: files not taken in ------------------------------------
Check "scale scan skips map to the server's reason codes" {
    (Expect "extension" "file_type" (Get-ScanSkipCode "extension")),
    (Expect "temp" "junk" (Get-ScanSkipCode "temp")),
    (Expect "link" "junk" (Get-ScanSkipCode "link")),
    (Expect "dotfile" "junk" (Get-ScanSkipCode "dotfile")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale every reason code has plain words, and the CSV quotes commas and quotes" {
    foreach ($code in @("file_type", "too_large", "empty", "junk", "unreadable", "upload_failed", "refused", "in_deleted", "excluded_folder", "read_failed")) {
        if ((Get-SkipReasonText $code) -eq "Not taken in") { return "no words for $code" }
        if ((Get-SkipReasonText $code) -match "[\u2013\u2014]") { return "dash in the words for $code" }
    }
    $line = Format-SkipCsvLine ([pscustomobject]@{ Path = 'Halden Foods/2026/a, "b".pdf'; Size = 12; Reason = "refused"; Detail = "bad path" })
    Expect "csv" '"Halden Foods/2026/a, ""b"".pdf",12,"Banhall refused it",refused,"bad path"' $line
}
Check "scale the closing line counts what was added, already there and not taken in" {
    (Expect "with list" "Done. Added: 3   Already there: 7   Not taken in: 2 (listed in C:\kit\skipped-files.csv)" (Format-RunSummary 3 7 2 "C:\kit\skipped-files.csv")),
    (Expect "nothing left out" "Done. Added: 1   Already there: 0   Not taken in: 0" (Format-RunSummary 1 0 0 "C:\kit\skipped-files.csv")) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- import at scale: the resume log ----------------------------------------
Check "scale a finished file is remembered by path, size and date, for one server only" {
    $server = "https://halden.convex.site"
    $lines = @(
        (Format-ResumeLine 'Société Halden/2026 - Jul 31/PD "final".docx' 1200 1767225600000 "added" $server),
        (Format-ResumeLine "Cedarline Systems/2025/PD.pdf" 99 5 "here" $server),
        (Format-ResumeLine "Northgate Labs/2025/PD.pdf" 99 5 "added" "https://other.convex.site"),
        (Format-ResumeLine "Northgate Labs/2025/failed.pdf" 99 5 "upload_failed" $server),
        '{"path":"Northgate Labs/2025/torn.pdf","size":9'
    )
    $keys = Read-ResumeKeys $lines $server
    (Expect "count" 2 $keys.Count),
    (Expect "accented" $true $keys.Contains((Get-ResumeKey 'Société Halden/2026 - Jul 31/PD "final".docx' 1200 1767225600000))),
    (Expect "changed size" $false $keys.Contains((Get-ResumeKey 'Société Halden/2026 - Jul 31/PD "final".docx' 1201 1767225600000))),
    (Expect "here" $true $keys.Contains((Get-ResumeKey "Cedarline Systems/2025/PD.pdf" 99 5))),
    (Expect "other server" $false $keys.Contains((Get-ResumeKey "Northgate Labs/2025/PD.pdf" 99 5))) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale each server gets its own resume log file" {
    $a = Get-ResumeLogName "https://halden.convex.site"
    $b = Get-ResumeLogName "https://halden.convex.site/"
    $c = Get-ResumeLogName "https://cedarline.convex.site"
    (Expect "same server" $a $b),
    (Expect "different server" $true ($a -ne $c)),
    (Expect "shape" $true ($a -match '^upload-done-[0-9a-f]{10}\.txt$')) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale only a lasting refusal counts as finished; a passing one is tried again" {
    foreach ($r in @("type", "size", "junk", "empty", "path", "path_taken")) {
        if (-not (Test-LastingRefusal $r)) { return "$r should be lasting" }
    }
    foreach ($r in @("missing", "not_this_batch", "in_use", "bytes_missing", "hash", "", "Type", "something new")) {
        if (Test-LastingRefusal $r) { return "'$r' should be passing" }
    }
    return $null
}

# --- import at scale: skips Banhall already has ------------------------------
Check "scale a skip sent to one server is remembered by path and reason" {
    $server = "https://halden.convex.site"
    $lines = @(
        (Format-SentSkipLine 'Société Halden/2026 - Jul 31/scan "a".png' "file_type" $server),
        (Format-SentSkipLine "Cedarline Systems/2025/blank.pdf" "empty" $server),
        (Format-SentSkipLine "Northgate Labs/2025/x.png" "file_type" "https://other.convex.site"),
        '{"path":"Northgate Labs/2025/torn.png","reason":"fi'
    )
    $keys = Read-SentSkipKeys $lines $server
    (Expect "count" 2 $keys.Count),
    (Expect "accented, quoted" $true $keys.Contains((Get-SentSkipKey 'Société Halden/2026 - Jul 31/scan "a".png' "file_type"))),
    (Expect "other reason" $false $keys.Contains((Get-SentSkipKey "Cedarline Systems/2025/blank.pdf" "too_large"))),
    (Expect "other server" $false $keys.Contains((Get-SentSkipKey "Northgate Labs/2025/x.png" "file_type"))),
    (Expect "file name" "skips-sent-c2db70767e.txt" (Get-SentSkipsLogName "https://halden.convex.site/")),
    (Expect "same tag as the resume log" "upload-done-c2db70767e.txt" (Get-ResumeLogName "https://halden.convex.site/")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale walk skips already sent are left out; a changed reason and this run's outcomes are sent" {
    $server = "https://halden.convex.site"
    $keys = Read-SentSkipKeys @(
        (Format-SentSkipLine "Halden Foods/2026/scan.png" "file_type" $server),
        (Format-SentSkipLine "Halden Foods/2026/big.pdf" "empty" $server),
        (Format-SentSkipLine "Halden Foods/2026/PD.pdf" "refused" $server)
    ) $server
    $skips = @(
        [pscustomobject]@{ Path = "Halden Foods/2026/scan.png"; Size = 1; Reason = "file_type"; Detail = "extension" },
        [pscustomobject]@{ Path = "Halden Foods/2026/big.pdf"; Size = 60MB; Reason = "too_large"; Detail = "" },
        [pscustomobject]@{ Path = "Halden Foods/2026/PD.pdf"; Size = 9; Reason = "refused"; Detail = "in_use" },
        [pscustomobject]@{ Path = "Halden Foods/2026/new.png"; Size = 2; Reason = "file_type"; Detail = "extension" }
    )
    $send = (Select-SkipsToSend $skips $keys).ToArray()
    $remember = (Get-SentSkipLines $skips $server).ToArray()
    (Expect "sent" "Halden Foods/2026/big.pdf|Halden Foods/2026/PD.pdf|Halden Foods/2026/new.png" (@($send | ForEach-Object { $_.Path }) -join "|")),
    (Expect "nothing remembered yet" 4 (Select-SkipsToSend $skips $null).Count),
    (Expect "outcomes are not remembered" 3 $remember.Count),
    (Expect "line" (Format-SentSkipLine "Halden Foods/2026/new.png" "file_type" $server) $remember[2]) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale picking companies keeps only their skips" {
    $keep = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    [void]$keep.Add("Halden Foods")
    $all = New-Object System.Collections.Generic.List[object]
    foreach ($p in @("Halden Foods/2026/a.png", "Cedarline Systems/2025/b.png", "loose.png", "Halden Foods Archive/2026/c.png")) {
        $all.Add([pscustomobject]@{ Path = $p; Size = 1; Reason = "file_type"; Detail = "" })
    }
    $kept = Select-SkipsForCompanies $all $keep
    (Expect "kept" "Halden Foods/2026/a.png" (@($kept | ForEach-Object { $_.Path }) -join "|")),
    (Expect "still a list" $true ($kept -is [System.Collections.Generic.List[object]])) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale the uploader builds the skips to send with GetRange, not +=, and filters them by company and test batch" {
    $src = Get-Content -LiteralPath $uploaderPath -Raw
    (Expect "GetRange" $true $src.Contains('$script:skips.GetRange(')),
    (Expect "no += on the skips" $false ($src -match '\$fresh \+=')),
    (Expect "company filter" $true $src.Contains('Select-SkipsForCompanies $script:skips $keep')),
    (Expect "remembered" $true $src.Contains('Get-SentSkipsLogName $appUrl')) |
        Where-Object { $_ } | Select-Object -First 1
}

Check "scale a run id looks like uploader-<date>-<time>-<8 hex>" {
    $k = New-BatchKey
    Expect "shape" $true ($k -match '^uploader-\d{8}-\d{6}-[0-9a-f]{8}$')
}

# --- import at scale: progress ----------------------------------------------
Check "scale the progress line shows files, data and time left" {
    (Expect "early" "Sent 0 of 10 files   0.0 MB of 2.00 GB" (Format-ProgressLine 0 10 0 (2GB) 1)),
    (Expect "running" "Sent 5 of 10 files   1.00 GB of 2.00 GB   about 2 min left" (Format-ProgressLine 5 10 (1GB) (2GB) 100)),
    (Expect "hours" "2 h 00 min" (Format-Duration 7200)),
    (Expect "seconds" "40 s" (Format-Duration 40)) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- import at scale: freeing OneDrive space --------------------------------
Check "scale only a file that was online-only before the run is made online-only again" {
    $script:freed = @()
    $runner = { param($p) $script:freed += $p }
    $cloud = [pscustomobject]@{ Name = "a.pdf"; FullName = "C:\od\a.pdf"; Attributes = ([int][IO.FileAttributes]::Offline) }
    $local = [pscustomobject]@{ Name = "b.pdf"; FullName = "C:\od\b.pdf"; Attributes = ([int][IO.FileAttributes]::Archive) }
    $r1 = Invoke-FreeSpace $cloud $runner
    $r2 = Invoke-FreeSpace $local $runner
    (Expect "cloud freed" $true $r1),
    (Expect "local kept" $false $r2),
    (Expect "runner calls" "C:\od\a.pdf" ($script:freed -join "|")) |
        Where-Object { $_ } | Select-Object -First 1
}
Check "scale the uploader frees space only with the setting on, on Windows, after the bytes were read" {
    $src = Get-Content -LiteralPath $uploaderPath -Raw
    (Expect "attrib call" $true $src.Contains("attrib.exe +U -P")),
    (Expect "guard" $true $src.Contains('if ($freeUpSpace -and $onWindows -and $bytesRead -gt 0)')) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- import at scale: matching answers to files ------------------------------
Check "scale answers are matched by path, then by position when a path comes back changed" {
    $sent = @([pscustomobject]@{ Rel = "a" }, [pscustomobject]@{ Rel = "b" })
    $byPath = @(Get-ResultsByPath @([pscustomobject]@{ path = "b"; state = "here" }, [pscustomobject]@{ path = "a"; state = "new" }) $sent)
    $byPos = @(Get-ResultsByPath @([pscustomobject]@{ path = "x"; state = "here" }, [pscustomobject]@{ path = "y"; state = "new" }) $sent)
    $short = @(Get-ResultsByPath @([pscustomobject]@{ path = "x"; state = "here" }) $sent)
    (Expect "by path a" "new" $byPath[0].state),
    (Expect "by path b" "here" $byPath[1].state),
    (Expect "by position" "here" $byPos[0].state),
    (Expect "no guess when counts differ" $true ($null -eq $short[0])) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- import at scale: a whole run against a fake Banhall --------------------
# A real HTTP server on 127.0.0.1 in its own runspace stands in for the
# deployment: the same routes, bodies and status codes. Nothing is mocked
# inside the lib, so this proves the request and response boundary.
function Start-FakeBanhall($state) {
    $probe = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, 0)
    $probe.Start(); $port = $probe.LocalEndpoint.Port; $probe.Stop()
    $listener = New-Object System.Net.HttpListener
    $listener.Prefixes.Add("http://127.0.0.1:$port/")
    $listener.Start()
    $state.Base = "http://127.0.0.1:$port"
    $ps = [PowerShell]::Create()
    [void]$ps.AddScript({
        param($listener, $state)
        $n = 0
        while ($listener.IsListening) {
            try { $ctx = $listener.GetContext() } catch { break }
            try {
                $req = $ctx.Request
                $ms = New-Object System.IO.MemoryStream
                $req.InputStream.CopyTo($ms)
                $raw = $ms.ToArray()
                $route = $req.Url.AbsolutePath
                $status = 200
                $out = ""
                $authOk = ($req.Headers["Authorization"] -eq ("Bearer " + $state.Key))
                if ($route.StartsWith("/ingestion/") -and -not $authOk) {
                    $status = 401; $out = '{"error":"bad key"}'
                } elseif ($route -eq "/ingestion/upload") {
                    $state.OldUploads += [Uri]::UnescapeDataString(($req.Url.Query -replace '^\?path=([^&]*).*$', '$1'))
                    $out = '{"skipped":false,"docKind":"pd"}'
                } elseif ($state.Old) {
                    $status = 404; $out = '{"error":"not found"}'
                } elseif ($route -eq "/ingestion/check") {
                    $body = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
                    $state.Checked += @($body.files)
                    $results = @(@($body.files) | ForEach-Object {
                        $s = "new"
                        if ($state.States.ContainsKey("$($_.path)")) { $s = $state.States["$($_.path)"] }
                        [ordered]@{ path = "$($_.path)"; state = $s }
                    })
                    $out = ConvertTo-Json -InputObject ([ordered]@{ results = $results }) -Depth 5 -Compress
                } elseif ($route -eq "/ingestion/upload-url") {
                    $body = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
                    $urls = @()
                    for ($i = 0; $i -lt [int]$body.count; $i++) { $n++; $urls += ($state.Base + "/upload/" + $n) }
                    $state.UrlCalls += [int]$body.count
                    $out = ConvertTo-Json -InputObject ([ordered]@{ urls = $urls }) -Compress
                } elseif ($route.StartsWith("/upload/")) {
                    $sha = [Security.Cryptography.SHA256]::Create()
                    $hex = (($sha.ComputeHash($raw) | ForEach-Object { $_.ToString("x2") }) -join "")
                    if ($state.FailOnce.ContainsKey($hex) -and -not $state.Failed.ContainsKey($hex)) {
                        $state.Failed[$hex] = $true
                        $status = 500; $out = '{"error":"try later"}'
                    } else {
                        $sid = "sid-" + $route.Substring(8)
                        $state.Blobs[$sid] = $hex
                        $state.ContentTypes[$sid] = "$($req.ContentType)"
                        $out = '{"storageId":"' + $sid + '"}'
                    }
                } elseif ($route -eq "/ingestion/stage") {
                    $body = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
                    $state.Staged += @($body.files)
                    $state.BatchKeys += "$($body.batchKey)"
                    $results = @(@($body.files) | ForEach-Object {
                        if ("$($_.path)" -like "*refuse*") { [ordered]@{ path = "$($_.path)"; outcome = "refused"; reason = "type" } }
                        elseif ("$($_.path)" -like "*retry*") { [ordered]@{ path = "$($_.path)"; outcome = "refused"; reason = "in_use" } }
                        elseif ("$($_.path)" -like "*no answer*") { [ordered]@{ path = "$($_.path)"; reason = "still saving" } }
                        else { [ordered]@{ path = "$($_.path)"; outcome = "staged" } }
                    })
                    $out = ConvertTo-Json -InputObject ([ordered]@{ results = $results }) -Depth 5 -Compress
                } elseif ($route -eq "/ingestion/skips") {
                    $body = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
                    $state.Skips += @($body.skips)
                    $out = '{"recorded":' + @($body.skips).Count + '}'
                } else {
                    $status = 404; $out = '{"error":"not found"}'
                }
                $bytes = [Text.Encoding]::UTF8.GetBytes($out)
                $ctx.Response.StatusCode = $status
                $ctx.Response.ContentType = "application/json"
                $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
                $ctx.Response.Close()
            } catch {
                $state.ServerErrors += "$($_.Exception.Message)"
                try { $ctx.Response.StatusCode = 500; $ctx.Response.Close() } catch { }
            }
        }
    }).AddArgument($listener).AddArgument($state)
    $handle = $ps.BeginInvoke()
    return [pscustomobject]@{ Listener = $listener; PS = $ps; Handle = $handle }
}
function Stop-FakeBanhall($server) {
    try { $server.Listener.Stop(); $server.Listener.Close() } catch { }
    try { $server.PS.Stop(); $server.PS.Dispose() } catch { }
}
function New-FakeState {
    $s = [hashtable]::Synchronized(@{})
    $s.Key = "k" * 40; $s.Old = $false; $s.States = @{}; $s.FailOnce = @{}; $s.Failed = @{}
    $s.Blobs = @{}; $s.ContentTypes = @{}; $s.Checked = @(); $s.Staged = @(); $s.BatchKeys = @()
    $s.Skips = @(); $s.UrlCalls = @(); $s.ServerErrors = @(); $s.OldUploads = @()
    return $s
}
function Get-TestHash([string]$path) {
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLower()
}

$script:BanhallRetryUnitMs = 5
$e2eDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-e2e-" + [Guid]::NewGuid().ToString("N"))
$e2eState = New-FakeState
$e2eServer = $null
try {
    New-Item -ItemType Directory -Path $e2eDir -Force | Out-Null
    $e2eItems = New-Object System.Collections.Generic.List[object]
    $specs = @(
        @("Halden Foods/2026 - Jul 31/Submitted/PD final.pdf", "pdf one"),
        @("Halden Foods/2026 - Jul 31/Drafts/PD draft.docx", "docx two"),
        @("Société Northgate/2025 - Dec 31/Supporting documents/hours é.xlsx", "xlsx three"),
        @("Cedarline Systems/2025 - Mar 31/Submitted/already.pdf", "already here"),
        @("Cedarline Systems/2025 - Mar 31/Submitted/deleted.pdf", "in deleted"),
        @("Cedarline Systems/2025 - Mar 31/Submitted/refuse me.txt", "refuse"),
        @("Cedarline Systems/2025 - Mar 31/Audio/flaky.vtt", "fails once"),
        @("Cedarline Systems/2025 - Mar 31/Audio/gone.vtt", "removed before reading")
    )
    $i = 0
    foreach ($spec in $specs) {
        $i++
        $full = Join-Path $e2eDir ("f$i" + [IO.Path]::GetExtension($spec[0]))
        [IO.File]::WriteAllText($full, $spec[1] + " " + ("x" * (1000 * $i)))
        $fi = Get-Item -LiteralPath $full
        $e2eItems.Add([pscustomobject]@{ File = $fi; Rel = $spec[0]; FullName = $fi.FullName; Size = [long]$fi.Length; MtimeMs = (Get-FileMtimeMs $fi); Ext = "$($fi.Extension)".ToLower() })
    }
    $e2eState.States["Cedarline Systems/2025 - Mar 31/Submitted/already.pdf"] = "here"
    $e2eState.States["Cedarline Systems/2025 - Mar 31/Submitted/deleted.pdf"] = "in_deleted"
    $e2eState.FailOnce[(Get-TestHash $e2eItems[6].FullName)] = $true
    $e2eServer = Start-FakeBanhall $e2eState
    $base = $e2eState.Base

    $check = Invoke-CheckFiles $base $e2eState.Key $e2eItems.ToArray() $null
    Check "scale e2e the check sends path, size and date and reads back every state" {
        $sent = @($e2eState.Checked)
        (Expect "mode" "new" $check.Mode),
        (Expect "checked" 8 $sent.Count),
        (Expect "accented path round-trips" $true ($sent[2].path -eq $e2eItems[2].Rel)),
        (Expect "size" $e2eItems[0].Size ([long]$sent[0].size)),
        (Expect "mtime" $e2eItems[0].MtimeMs ([long]$sent[0].mtime)),
        (Expect "no hash sent" $null $sent[0].hash),
        (Expect "here" "here" $check.States[$e2eItems[3].Rel]),
        (Expect "in deleted" "in_deleted" $check.States[$e2eItems[4].Rel]),
        (Expect "accented state" "new" $check.States[$e2eItems[2].Rel]) |
            Where-Object { $_ } | Select-Object -First 1
    }

    $toSend = @($e2eItems | Where-Object { $check.States[$_.Rel] -eq "new" -or $check.States[$_.Rel] -eq "changed" })
    Remove-Item -LiteralPath $e2eItems[7].FullName
    $script:e2eDone = @()
    $script:e2eTicks = 0
    $run = Invoke-UploadQueue $base $e2eState.Key "uploader-test-run" $toSend 3 {
        param($item, $outcome, $code, $detail, $bytesRead)
        $script:e2eDone += [pscustomobject]@{ Rel = $item.Rel; Outcome = $outcome; Code = $code; Detail = $detail; Bytes = $bytesRead }
    } { $script:e2eTicks++ }
    $done = @{}
    foreach ($d in $script:e2eDone) { $done[$d.Rel] = $d }

    Check "scale e2e new files are read once, sent in parallel and staged with the hash of the bytes sent" {
        if ($run.Aborted) { return "aborted: $($run.Aborted) $($run.Detail)" }
        $staged = @{}
        foreach ($s in @($e2eState.Staged)) { $staged["$($s.path)"] = $s }
        foreach ($idx in @(0, 1, 2)) {
            $it = $e2eItems[$idx]
            if (-not $staged.ContainsKey($it.Rel)) { return "not staged: $($it.Rel)" }
            $row = $staged[$it.Rel]
            $hash = Get-TestHash $it.FullName
            if ("$($row.hash)" -ne $hash) { return "hash for $($it.Rel) is $($row.hash), not $hash" }
            if ($e2eState.Blobs["$($row.storageId)"] -ne $hash) { return "storage id $($row.storageId) does not hold the bytes of $($it.Rel)" }
            if ([long]$row.size -ne $it.Size) { return "size for $($it.Rel)" }
            if ([long]$row.mtime -ne $it.MtimeMs) { return "mtime for $($it.Rel)" }
            if ($done[$it.Rel].Outcome -ne "added") { return "outcome for $($it.Rel) is $($done[$it.Rel].Outcome)" }
        }
        $xlsxSid = "$($staged[$e2eItems[2].Rel].storageId)"
        (Expect "xlsx content type" "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" $e2eState.ContentTypes[$xlsxSid]),
        (Expect "batch key" "uploader-test-run" (@($e2eState.BatchKeys | Select-Object -Unique) -join ",")),
        (Expect "server errors" "" (@($e2eState.ServerErrors) -join ";")) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "scale e2e a failed upload is tried again with a fresh URL and then filed" {
        $it = $e2eItems[6]
        (Expect "failed once" $true $e2eState.Failed.ContainsKey((Get-TestHash $it.FullName))),
        (Expect "outcome" "added" $done[$it.Rel].Outcome) |
            Where-Object { $_ } | Select-Object -First 1
    }
    Check "scale e2e a refused file comes back with the server's reason, a missing file as unreadable" {
        (Expect "refused" "refused" $done[$e2eItems[5].Rel].Outcome),
        (Expect "reason" "type" $done[$e2eItems[5].Rel].Detail),
        (Expect "unreadable" "unreadable" $done[$e2eItems[7].Rel].Code),
        (Expect "unreadable outcome" "skipped" $done[$e2eItems[7].Rel].Outcome),
        (Expect "here and deleted never sent" 0 @($e2eState.Staged | Where-Object { "$($_.path)" -like "*already*" -or "$($_.path)" -like "*deleted*" }).Count),
        (Expect "every file reported once" 6 $script:e2eDone.Count),
        (Expect "ticks ran" $true ($script:e2eTicks -gt 0)) |
            Where-Object { $_ } | Select-Object -First 1
    }

    $script:e2eSentGroups = @()
    $recorded = Send-ImportSkips $base $e2eState.Key "uploader-test-run" @(
        [pscustomobject]@{ Path = "Halden Foods/2026/scan.png"; Size = 10; Reason = "file_type"; Detail = "extension" },
        [pscustomobject]@{ Path = "Halden Foods/2026/blank.pdf"; Size = $null; Reason = "empty"; Detail = "" }
    ) { param($sent) $script:e2eSentGroups += ,@($sent) }
    $badSent = 0
    [void](Send-ImportSkips $base ("z" * 40) "uploader-test-run" @(
        [pscustomobject]@{ Path = "Halden Foods/2026/x.png"; Size = 1; Reason = "file_type"; Detail = "" }
    ) { param($sent) $script:badSent++ })
    Check "scale e2e files not taken in reach the skips route with their reasons" {
        $rows = @($e2eState.Skips)
        (Expect "recorded" 2 $recorded),
        (Expect "one accepted group" 1 @($script:e2eSentGroups).Count),
        (Expect "group holds both" 2 @($script:e2eSentGroups[0]).Count),
        (Expect "a refused group is not reported as sent" 0 $script:badSent),
        (Expect "reason" "file_type" "$($rows[0].reason)"),
        (Expect "size" 10 ([long]$rows[0].size)),
        (Expect "no size when unknown" $null $rows[1].size),
        (Expect "no empty detail" $null $rows[1].detail) |
            Where-Object { $_ } | Select-Object -First 1
    }

    $badKey = Invoke-CheckFiles $base ("z" * 40) $e2eItems.ToArray() $null
    Check "scale e2e a rejected key stops the run before anything is sent" {
        (Expect "aborted" "key" $badKey.Aborted),
        (Expect "mode" "" $badKey.Mode) |
            Where-Object { $_ } | Select-Object -First 1
    }

    $e2eState.Old = $true
    $old = Invoke-CheckFiles $base $e2eState.Key $e2eItems.ToArray() $null
    Check "scale e2e a server without /ingestion/check falls back to the old route" {
        (Expect "mode" "old" $old.Mode),
        (Expect "aborted" "" $old.Aborted) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($e2eServer) { Stop-FakeBanhall $e2eServer }
    Remove-Item -LiteralPath $e2eDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- import at scale: the whole uploader, run for real ----------------------
# banhall-uploader.ps1 itself, in a child process with the answers piped in,
# against the fake Banhall: walk, ask first, send, file, list what was left
# out, then a second run that the resume log skips. Only the https check is
# switched off in a temp copy (the fake server is plain http on 127.0.0.1).
$fullDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-full-" + [Guid]::NewGuid().ToString("N"))
$fullState = New-FakeState
$fullServer = $null
$pwshPath = (Get-Process -Id $PID).Path
function Invoke-KitRun([string]$kit, [string]$root, [string]$answers) {
    $out = $answers | & $pwshPath -NoProfile -File (Join-Path $kit "banhall-uploader.ps1") $root 2>&1
    return [pscustomobject]@{ Exit = $LASTEXITCODE; Text = (@($out) -join "`n") }
}
try {
    $kit = Join-Path $fullDir "kit"
    $apps = Join-Path $fullDir "Applications"
    New-Item -ItemType Directory -Path $kit -Force | Out-Null
    $uploaderText = (Get-Content -LiteralPath $uploaderPath -Raw).Replace('if (-not $appUrl.StartsWith("https://")) {', 'if ($false) {')
    Set-Content -LiteralPath (Join-Path $kit "banhall-uploader.ps1") -Value $uploaderText -Encoding UTF8
    Copy-Item -LiteralPath (Join-Path $kitDir "uploader-lib.ps1") -Destination $kit
    $files = @{
        "Halden Foods/2026 - Jul 31/Submitted/PD final.pdf" = "halden pd"
        "Halden Foods/2026 - Jul 31/Supporting documents/hours.xlsx" = "halden hours"
        "Halden Foods/2026 - Jul 31/Submitted/scan.png" = "halden scan"
        "Cedarline Systems/2025 - Mar 31/Drafts/PD draft.docx" = "cedarline draft"
        "Cedarline Systems/2025 - Mar 31/Submitted/old.pdf" = "already there"
        "Cedarline Systems/2025 - Mar 31/Submitted/photo.png" = "not a document"
        "Cedarline Systems/2025 - Mar 31/Submitted/blank.pdf" = ""
        "Cedarline Systems/2025 - Mar 31/Submitted/refuse me.txt" = "refused for good"
        "Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt" = "refused for now"
        "Client Template/2026 - Jul 31/Submitted/template.docx" = "template"
    }
    foreach ($rel in $files.Keys) {
        $full = Join-Path $apps $rel
        New-Item -ItemType Directory -Path (Split-Path -Parent $full) -Force | Out-Null
        [IO.File]::WriteAllText($full, $files[$rel])
    }
    $fullState.States["Cedarline Systems/2025 - Mar 31/Submitted/old.pdf"] = "here"
    $fullServer = Start-FakeBanhall $fullState
    $config = [ordered]@{ url = $fullState.Base; key = $fullState.Key; root = ""; parallel = 2 }
    Set-Content -LiteralPath (Join-Path $kit "uploader-config.json") -Value (ConvertTo-Json -InputObject $config) -Encoding UTF8

    $first = Invoke-KitRun $kit $apps "a`ny`n`n"
    # BANHALL_TEST_VERBOSE=1 prints what the client would see.
    if ($env:BANHALL_TEST_VERBOSE) { Write-Host $first.Text }
    $doneLog = @(Get-ChildItem -LiteralPath $kit -Filter "upload-done-*.txt")
    $sentLog = Join-Path $kit (Get-SentSkipsLogName $fullState.Base)
    $csvPath = Join-Path $kit "skipped-files.csv"
    Check "scale full run sends the new files, skips what Banhall has, and lists what it left out" {
        $staged = @($fullState.Staged | ForEach-Object { "$($_.path)" } | Sort-Object)
        $skipReasons = @($fullState.Skips | ForEach-Object { "$($_.reason)" } | Sort-Object)
        $doneText = ""
        if ($doneLog.Count -eq 1) { $doneText = Get-Content -LiteralPath $doneLog[0].FullName -Raw }
        $csv = ""
        if (Test-Path -LiteralPath $csvPath) { $csv = Get-Content -LiteralPath $csvPath -Raw }
        (Expect "exit" 0 $first.Exit),
        (Expect "staged" "Cedarline Systems/2025 - Mar 31/Drafts/PD draft.docx|Cedarline Systems/2025 - Mar 31/Submitted/refuse me.txt|Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt|Halden Foods/2026 - Jul 31/Submitted/PD final.pdf|Halden Foods/2026 - Jul 31/Supporting documents/hours.xlsx" ($staged -join "|")),
        (Expect "skips sent" "empty,excluded_folder,file_type,file_type,refused,refused" ($skipReasons -join ",")),
        (Expect "one batch key" 1 @($fullState.BatchKeys + @($fullState.Skips | ForEach-Object { "" }) | Where-Object { $_ } | Select-Object -Unique).Count),
        (Expect "summary" $true $first.Text.Contains("Done. Added: 3   Already there: 1   Not taken in: 6")),
        (Expect "resume log" 1 $doneLog.Count),
        (Expect "lasting refusal finished" $true $doneText.Contains('refuse me.txt')),
        (Expect "passing refusal not finished" $false $doneText.Contains('retry me.txt')),
        (Expect "walk skips remembered" 4 @(Get-Content -LiteralPath $sentLog).Count),
        (Expect "csv lists the png" $true $csv.Contains("photo.png")),
        (Expect "csv lists the template" $true $csv.Contains("In a folder that is left out")),
        (Expect "server errors" "" (@($fullState.ServerErrors) -join ";")) |
            Where-Object { $_ } | Select-Object -First 1
    }

    $checkedBefore = @($fullState.Checked).Count
    $stagedBefore = @($fullState.Staged).Count
    $skipsBefore = @($fullState.Skips).Count
    $second = Invoke-KitRun $kit $apps "a`ny`n`n"
    Check "scale full run a second run skips every finished file, tries a passing refusal again, and sends no skip twice" {
        $newChecks = @(@($fullState.Checked) | Select-Object -Skip $checkedBefore | ForEach-Object { "$($_.path)" })
        $newStaged = @(@($fullState.Staged) | Select-Object -Skip $stagedBefore | ForEach-Object { "$($_.path)" })
        $newSkips = @(@($fullState.Skips) | Select-Object -Skip $skipsBefore | ForEach-Object { "$($_.path)=$($_.reason)" })
        (Expect "exit" 0 $second.Exit),
        (Expect "resumed" $true $second.Text.Contains("5 file(s) were finished in an earlier run")),
        (Expect "only the passing refusal is asked about" "Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt" ($newChecks -join "|")),
        (Expect "and sent again" "Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt" ($newStaged -join "|")),
        (Expect "only its outcome is sent, no walk skip again" "Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt=refused" ($newSkips -join "|")) |
            Where-Object { $_ } | Select-Object -First 1
    }

    # An older deployment: no /ingestion/check, so one file at a time
    # through /ingestion/upload, first five types only.
    $fullState.Old = $true
    $doneLog | Remove-Item
    $third = Invoke-KitRun $kit $apps "a`ny`n`n"
    Check "scale full run an older server gets the old route, without spreadsheets" {
        $paths = @($fullState.OldUploads | Sort-Object)
        (Expect "exit" 0 $third.Exit),
        (Expect "old uploads" "Cedarline Systems/2025 - Mar 31/Drafts/PD draft.docx|Cedarline Systems/2025 - Mar 31/Submitted/old.pdf|Cedarline Systems/2025 - Mar 31/Submitted/refuse me.txt|Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt|Halden Foods/2026 - Jul 31/Submitted/PD final.pdf" ($paths -join "|")),
        (Expect "says so" $true $third.Text.Contains("older upload route")) |
            Where-Object { $_ } | Select-Object -First 1
    }

    # Picking one company sends only that company's skips. The remembered
    # skips are cleared first, so only the pick keeps the others out.
    $fullState.Old = $false
    Remove-Item -LiteralPath $sentLog -ErrorAction SilentlyContinue
    [IO.File]::WriteAllText((Join-Path $apps "Halden Foods/2026 - Jul 31/Submitted/new.docx"), "halden new")
    $skipsBefore = @($fullState.Skips).Count
    $fourth = Invoke-KitRun $kit $apps "p`nHalden Foods`ny`n`n"
    Check "scale full run a company pick sends only that company's skips" {
        $newSkips = @(@($fullState.Skips) | Select-Object -Skip $skipsBefore | ForEach-Object { "$($_.path)=$($_.reason)" })
        $csv = ""
        if (Test-Path -LiteralPath $csvPath) { $csv = Get-Content -LiteralPath $csvPath -Raw }
        (Expect "exit" 0 $fourth.Exit),
        (Expect "skips" "Halden Foods/2026 - Jul 31/Submitted/scan.png=file_type" ($newSkips -join "|")),
        (Expect "csv leaves the other company out" $false $csv.Contains("Cedarline")),
        (Expect "summary" $true $fourth.Text.Contains("Not taken in: 1")) |
            Where-Object { $_ } | Select-Object -First 1
    }

    # A test batch sends none of the walk's skips. A cap of 1 stands in for
    # the 100-file test batch.
    $capText = (Get-Content -LiteralPath $uploaderPath -Raw).Replace('if (-not $appUrl.StartsWith("https://")) {', 'if ($false) {').Replace('$testCap = 100', '$testCap = 1')
    Set-Content -LiteralPath (Join-Path $kit "banhall-uploader.ps1") -Value $capText -Encoding UTF8
    Remove-Item -LiteralPath $sentLog -ErrorAction SilentlyContinue
    [IO.File]::WriteAllText((Join-Path $apps "Halden Foods/2026 - Jul 31/Submitted/new2.docx"), "halden new 2")
    [IO.File]::WriteAllText((Join-Path $apps "Halden Foods/2026 - Jul 31/Submitted/new3.docx"), "halden new 3")
    $skipsBefore = @($fullState.Skips).Count
    $stagedBefore = @($fullState.Staged).Count
    $fifth = Invoke-KitRun $kit $apps "a`nt`n`n"
    Check "scale full run a test batch sends none of the walk's skips" {
        (Expect "exit" 0 $fifth.Exit),
        (Expect "test mode" $true $fifth.Text.Contains("Test mode: uploading the first 1 documents")),
        (Expect "one file sent" 1 (@($fullState.Staged).Count - $stagedBefore)),
        (Expect "no skips sent" 0 (@($fullState.Skips).Count - $skipsBefore)),
        (Expect "nothing remembered" $false (Test-Path -LiteralPath $sentLog)) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($fullServer) { Stop-FakeBanhall $fullServer }
    Remove-Item -LiteralPath $fullDir -Recurse -Force -ErrorAction SilentlyContinue
}

# The macOS shell uploader, the same way: same fake Banhall, same tree.
$bashForKit = Get-Command bash -ErrorAction SilentlyContinue
if (-not $bashForKit) {
    Write-Host "SKIP  scale full run (macOS shell) - bash is not on PATH"
} else {
    $shDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-sh-" + [Guid]::NewGuid().ToString("N"))
    $shState = New-FakeState
    $shServer = $null
    try {
        $kit = Join-Path $shDir "kit"
        $apps = Join-Path $shDir "Applications"
        New-Item -ItemType Directory -Path $kit -Force | Out-Null
        $shText = (Get-Content -LiteralPath (Join-Path $kitDir "banhall-uploader.sh") -Raw).Replace('  https://*) : ;;', '  http*) : ;;')
        [IO.File]::WriteAllText((Join-Path $kit "banhall-uploader.sh"), $shText)
        $files = @{
            "Halden Foods/2026 - Jul 31/Submitted/PD final.pdf" = "halden pd"
            "Halden Foods/2026 - Jul 31/Supporting documents/hours.xlsx" = "halden hours"
            'Société Northgate/2025 - Dec 31/Drafts/PD "draft".docx' = "northgate draft"
            "Cedarline Systems/2025 - Mar 31/Submitted/old.pdf" = "already there"
            "Cedarline Systems/2025 - Mar 31/Submitted/photo.png" = "not a document"
            "Cedarline Systems/2025 - Mar 31/Submitted/blank.pdf" = ""
            "Cedarline Systems/2025 - Mar 31/Submitted/refuse me.txt" = "refused"
            "Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt" = "refused for now"
            "Cedarline Systems/2025 - Mar 31/Submitted/no answer.txt" = "no outcome"
            "Client Template/2026 - Jul 31/Submitted/template.docx" = "template"
        }
        foreach ($rel in $files.Keys) {
            $full = Join-Path $apps $rel
            New-Item -ItemType Directory -Path (Split-Path -Parent $full) -Force | Out-Null
            [IO.File]::WriteAllText($full, $files[$rel])
        }
        $shState.States["Cedarline Systems/2025 - Mar 31/Submitted/old.pdf"] = "here"
        $shState.FailOnce[(Get-TestHash (Join-Path $apps "Halden Foods/2026 - Jul 31/Submitted/PD final.pdf"))] = $true
        $shServer = Start-FakeBanhall $shState
        [IO.File]::WriteAllText((Join-Path $kit "uploader-config.json"), "{`n  ""url"": ""$($shState.Base)"",`n  ""key"": ""$($shState.Key)"",`n  ""root"": """",`n  ""parallel"": 3`n}`n")
        $env:RETRY_UNIT = "0"
        $out = "y`n`n" | & $bashForKit.Source (Join-Path $kit "banhall-uploader.sh") $apps 2>&1
        $shExit = $LASTEXITCODE
        $shText1 = (@($out) -join "`n")
        if ($env:BANHALL_TEST_VERBOSE) { Write-Host $shText1 }
        $csvPath = Join-Path $kit "skipped-files.csv"
        Check "scale full run (macOS shell) sends new files with their hashes, skips what Banhall has, lists the rest" {
            $staged = @($shState.Staged | ForEach-Object { "$($_.path)" } | Sort-Object)
            $skipReasons = @($shState.Skips | ForEach-Object { "$($_.reason)" } | Sort-Object)
            $draft = @($shState.Staged | Where-Object { "$($_.path)" -like "Soci*" })
            $draftHash = Get-TestHash (Join-Path $apps 'Société Northgate/2025 - Dec 31/Drafts/PD "draft".docx')
            $csv = ""
            if (Test-Path -LiteralPath $csvPath) { $csv = Get-Content -LiteralPath $csvPath -Raw }
            $doneText = ""
            $doneFile = @(Get-ChildItem -LiteralPath $kit -Filter "upload-done-*.txt")
            if ($doneFile.Count -eq 1) { $doneText = Get-Content -LiteralPath $doneFile[0].FullName -Raw }
            $noAnswer = @($shState.Skips | Where-Object { "$($_.path)" -like "*no answer*" })
            $photoRow = @(($csv -split "`n") | Where-Object { $_ -like "*photo.png*" })
            (Expect "exit" 0 $shExit),
            (Expect "staged" 6 $staged.Count),
            (Expect "accented, quoted path" 'Société Northgate/2025 - Dec 31/Drafts/PD "draft".docx' "$($draft[0].path)"),
            (Expect "hash" $draftHash "$($draft[0].hash)"),
            (Expect "storage holds the bytes" $draftHash $shState.Blobs["$($draft[0].storageId)"]),
            (Expect "retried after a failed upload" 1 $shState.Failed.Count),
            (Expect "skips sent" "empty,excluded_folder,file_type,refused,refused,upload_failed" ($skipReasons -join ",")),
            (Expect "batch key" $true ("$($shState.BatchKeys[0])" -match '^uploader-\d{8}-\d{6}-[0-9a-f]{8}$')),
            (Expect "summary" $true $shText1.Contains("Done. Added: 3   Already there: 1   Not taken in: 6")),
            (Expect "csv" $true $csv.Contains("Banhall refused it")),
            (Expect "empty size stays empty, reason stays in its column" '"Cedarline Systems/2025 - Mar 31/Submitted/photo.png",,"This type of file is not taken in",file_type,"extension"' "$($photoRow[0])".Trim()),
            (Expect "no size sent for a walk skip" $null @($shState.Skips | Where-Object { "$($_.path)" -like "*photo.png" })[0].size),
            (Expect "a missing outcome keeps the server's words" "still saving" "$($noAnswer[0].detail)"),
            (Expect "lasting refusal finished" $true $doneText.Contains('refuse me.txt')),
            (Expect "passing refusal not finished" $false $doneText.Contains('retry me.txt')),
            (Expect "server errors" "" (@($shState.ServerErrors) -join ";")) |
                Where-Object { $_ } | Select-Object -First 1
        }
        $checkedBefore = @($shState.Checked).Count
        $skipsBefore = @($shState.Skips).Count
        $out2 = "y`n`n" | & $bashForKit.Source (Join-Path $kit "banhall-uploader.sh") $apps 2>&1
        $shExit2 = $LASTEXITCODE
        $shText2 = (@($out2) -join "`n")
        Check "scale full run (macOS shell) a second run skips every finished file and sends no skip twice" {
            $newChecks = @(@($shState.Checked) | Select-Object -Skip $checkedBefore | ForEach-Object { "$($_.path)" } | Sort-Object)
            $newSkips = @(@($shState.Skips) | Select-Object -Skip $skipsBefore | ForEach-Object { "$($_.reason)" } | Sort-Object)
            (Expect "exit" 0 $shExit2),
            (Expect "resumed" $true $shText2.Contains("5 file(s) were finished in an earlier run")),
            (Expect "only unfinished files are asked about" "Cedarline Systems/2025 - Mar 31/Submitted/no answer.txt|Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt" ($newChecks -join "|")),
            (Expect "only their outcomes are sent" "refused,upload_failed" ($newSkips -join ",")) |
                Where-Object { $_ } | Select-Object -First 1
        }
        Get-ChildItem -LiteralPath $kit -Filter "upload-done-*.txt" | Remove-Item
        $shState.Old = $true
        $out3 = "y`n`n" | & $bashForKit.Source (Join-Path $kit "banhall-uploader.sh") $apps 2>&1
        $shText3 = (@($out3) -join "`n")
        Check "scale full run (macOS shell) an older server gets the old route, without spreadsheets" {
            $paths = @($shState.OldUploads | Sort-Object)
            (Expect "says so" $true $shText3.Contains("older upload route")),
            (Expect "no xlsx" 0 @($paths | Where-Object { $_ -like "*.xlsx" }).Count),
            (Expect "old uploads" 6 $paths.Count) |
                Where-Object { $_ } | Select-Object -First 1
        }

        # A test batch sends none of the walk's skips. A cap of 1 stands in
        # for the 100-file test batch.
        $shState.Old = $false
        [IO.File]::WriteAllText((Join-Path $kit "banhall-uploader.sh"), $shText.Replace('TEST_CAP=100', 'TEST_CAP=1'))
        Get-ChildItem -LiteralPath $kit -Filter "upload-done-*.txt" | Remove-Item
        Get-ChildItem -LiteralPath $kit -Filter "skips-sent-*.txt" | Remove-Item
        $skipsBefore = @($shState.Skips).Count
        $stagedBefore = @($shState.Staged).Count
        $out4 = "t`n`n" | & $bashForKit.Source (Join-Path $kit "banhall-uploader.sh") $apps 2>&1
        $shExit4 = $LASTEXITCODE
        $shText4 = (@($out4) -join "`n")
        Check "scale full run (macOS shell) a test batch sends none of the walk's skips" {
            $newSkips = @(@($shState.Skips) | Select-Object -Skip $skipsBefore | ForEach-Object { "$($_.reason)" })
            $walk = @($newSkips | Where-Object { @("file_type", "junk", "excluded_folder", "empty", "too_large") -contains $_ })
            (Expect "exit" 0 $shExit4),
            (Expect "test mode" $true $shText4.Contains("Test mode: uploading the first 1 documents")),
            (Expect "one file sent" 1 (@($shState.Staged).Count - $stagedBefore)),
            (Expect "no walk skips" 0 $walk.Count),
            (Expect "only outcomes of the file it sent" $true (@($newSkips | Where-Object { @("refused", "upload_failed", "in_deleted", "unreadable") -notcontains $_ }).Count -eq 0)),
            (Expect "nothing remembered" 0 @(Get-ChildItem -LiteralPath $kit -Filter "skips-sent-*.txt").Count) |
                Where-Object { $_ } | Select-Object -First 1
        }
    } finally {
        Remove-Item Env:RETRY_UNIT -ErrorAction SilentlyContinue
        if ($shServer) { Stop-FakeBanhall $shServer }
        Remove-Item -LiteralPath $shDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Check "scale Get-UploadCandidates lists every file it leaves out, with the reason" {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-skips-" + [Guid]::NewGuid().ToString("N"))
    try {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $dir "keep.pdf") -Value "a"
        Set-Content -LiteralPath (Join-Path $dir "photo.png") -Value "b"
        Set-Content -LiteralPath (Join-Path $dir '~$temp.docx') -Value "c"
        $scan = Get-UploadCandidates $dir (Get-AllowedExtensions)
        $reasons = @($scan.Skips | ForEach-Object { "$($_.File.Name)=$($_.Reason)" })
        (Expect "candidates" 1 @($scan.Candidates).Count),
        (Expect "skip count" 2 $reasons.Count),
        (Expect "png" $true ($reasons -contains "photo.png=extension")),
        (Expect "temp" $true ($reasons -contains "~`$temp.docx=temp")) |
            Where-Object { $_ } | Select-Object -First 1
    } finally {
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# The upload loop is a runspace pool, not -Parallel, so it runs on Windows
# PowerShell 5.1 too; the old route stays as the fallback.
Check "scale the uploader asks first, keeps the old route, and never uses -Parallel" {
    $src = Get-Content -LiteralPath $uploaderPath -Raw
    (Expect "check before upload" $true ($src.IndexOf("Invoke-CheckFiles") -lt $src.IndexOf("Invoke-UploadQueue"))),
    (Expect "old route kept" $true $src.Contains('/ingestion/upload?path=')),
    (Expect "fallback branch" $true $src.Contains('if ($check.Mode -eq "old")')),
    (Expect "connection limit" $true $src.Contains("DefaultConnectionLimit")),
    (Expect "resume filter" $true $src.Contains("Read-ResumeKeys")) |
        Where-Object { $_ } | Select-Object -First 1
}

# --- AC5: the gate wiring, and that a failing case actually fails it --------
Check "AC5 loop-verify.sh runs the harness under set -e" {
    $gatePath = Join-Path $repoRoot "scripts/loop-verify.sh"
    if (-not (Test-Path -LiteralPath $gatePath)) { return "missing $gatePath" }
    $lines = @(Get-Content -LiteralPath $gatePath)
    (Expect "set -euo pipefail lines" 1 @($lines | Where-Object { $_.Trim() -eq "set -euo pipefail" }).Count),
    (Expect "harness invocations" 1 @($lines | Where-Object { $_ -notmatch "^\s*#" -and $_ -match "run-tests\.ps1" }).Count) |
        Where-Object { $_ } | Select-Object -First 1
}

$bash = Get-Command bash -ErrorAction SilentlyContinue
if ($InjectFailure) {
    # The child run: spawning another one would recurse forever.
} elseif (-not $bash) {
    Write-Host "SKIP  AC5 fail-path sub-case - bash is not on PATH"
} else {
    Check "AC5 an injected failing case exits 1 and stops a set -e gate" {
        $fragment = 'set -euo pipefail' + "`n" +
            '"$1" -NoProfile -File "$2" -InjectFailure > /dev/null 2>&1' + "`n" +
            'echo REACHED_THE_NEXT_GATE_COMMAND'
        $out = & $bash.Source -c $fragment bash (Get-Process -Id $PID).Path $PSCommandPath 2>&1
        (Expect "gate exit code" 1 $LASTEXITCODE),
        (Expect "output after the harness" "" "$out".Trim()) |
            Where-Object { $_ } | Select-Object -First 1
    }
}

Write-Host ""
Write-Host ("{0} passed, {1} failed" -f $script:pass, $script:fail)
if ($script:fail -gt 0) { exit 1 }
exit 0
