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
# FR-2: only the company folder (directly under Applications) is left out by
# name, as on the Import page's checklist; a company's own Archive is sent.
Check "scale a left-out folder is matched on the company folder only, never deeper or on the file name" {
    $p = Get-DefaultExcludeFolders
    (Expect "template" "Client Template" (Get-ExcludedFolderMatch "Client Template/2026 - Jul 31/PD.docx" $p)),
    (Expect "potential clients" "Potential client engagement" (Get-ExcludedFolderMatch "Potential client engagement/Northgate Labs/PD.docx" $p)),
    (Expect "any case" "ARCHIVE Clients" (Get-ExcludedFolderMatch "ARCHIVE Clients/2019/PD.docx" $p)),
    (Expect "a company's own archive is sent" $null (Get-ExcludedFolderMatch "Halden Foods/Archive 2019/PD.docx" $p)),
    (Expect "deeper template is sent" $null (Get-ExcludedFolderMatch "Halden Foods/2026 - Jul 31/Template/PD.docx" $p)),
    (Expect "file name only" $null (Get-ExcludedFolderMatch "Halden Foods/2026 - Jul 31/archive notes.docx" $p)),
    (Expect "engagement letters kept" $null (Get-ExcludedFolderMatch "Halden Foods/Engagement letters/letter.pdf" $p)),
    (Expect "loose file" $null (Get-ExcludedFolderMatch "archive.pdf" $p)),
    (Expect "chosen folder is a company: nothing left out" $null (Get-ExcludedFolderMatch "Archive/2019/PD.docx" $p "Halden Foods/")),
    (Expect "chosen folder is an archive company: nothing left out" $null (Get-ExcludedFolderMatch "2019/PD.docx" $p "Archive Clients/")),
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
                    $oldPath = [Uri]::UnescapeDataString(($req.Url.Query -replace '^\?path=([^&]*).*$', '$1'))
                    $state.OldUploads += $oldPath
                    # Like Banhall: a file it took in is "here" when asked again.
                    $state.States[$oldPath] = "here"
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
                        else {
                            # Like Banhall: a file it filed (and read) is "here" when asked again.
                            $state.States["$($_.path)"] = "here"
                            [ordered]@{ path = "$($_.path)"; outcome = "staged" }
                        }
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
        # FR-3: the 3 files logged only as "added" are asked about again (no
        # bytes read), then the passing refusal goes through the usual check.
        # Round 4 (GR-2): old.pdf, logged "here" by the first run, is asked about again too.
        (Expect "the added and here files are asked again, then the passing refusal" "Cedarline Systems/2025 - Mar 31/Drafts/PD draft.docx|Cedarline Systems/2025 - Mar 31/Submitted/old.pdf|Halden Foods/2026 - Jul 31/Submitted/PD final.pdf|Halden Foods/2026 - Jul 31/Supporting documents/hours.xlsx|Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt" ($newChecks -join "|")),
        (Expect "only the passing refusal is sent again" "Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt" ($newStaged -join "|")),
        (Expect "only its outcome is sent, no walk skip again" "Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt=refused" ($newSkips -join "|")) |
            Where-Object { $_ } | Select-Object -First 1
    }

    # Banhall answered "here" for those 3, but "here" can mean still waiting
    # to be read, and that read can still fail: the resume log keeps them as
    # "added" and every later run asks about them again (no bytes read).
    $checkedBefore = @($fullState.Checked).Count
    $stagedBefore = @($fullState.Staged).Count
    $secondB = Invoke-KitRun $kit $apps "a`ny`n`n"
    Check "scale full run a file Banhall said is here is asked about again on later runs, never sent again" {
        $newChecks = @(@($fullState.Checked) | Select-Object -Skip $checkedBefore | ForEach-Object { "$($_.path)" })
        $newStaged = @(@($fullState.Staged) | Select-Object -Skip $stagedBefore | ForEach-Object { "$($_.path)" })
        (Expect "exit" 0 $secondB.Exit),
        (Expect "resumed" $true $secondB.Text.Contains("5 file(s) were finished in an earlier run")),
        # Round 4 (GR-2): old.pdf, logged "here", is asked about again as well.
        (Expect "the added and here files are asked again, then the passing refusal" "Cedarline Systems/2025 - Mar 31/Drafts/PD draft.docx|Cedarline Systems/2025 - Mar 31/Submitted/old.pdf|Halden Foods/2026 - Jul 31/Submitted/PD final.pdf|Halden Foods/2026 - Jul 31/Supporting documents/hours.xlsx|Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt" ($newChecks -join "|")),
        (Expect "only the passing refusal is sent again" "Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt" ($newStaged -join "|")),
        (Expect "no here line written for them" 0 @(@($doneLog | ForEach-Object { Get-Content -LiteralPath $_.FullName }) | Where-Object { "$_".Contains("PD final.pdf") -and "$_".Contains('"outcome":"here"') }).Count) |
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
            # FR-3: the 3 files logged only as "added" are asked about again
            # (no bytes read), besides the unfinished ones. Round 4 (GR-2):
            # old.pdf, logged "here" by the first run, is asked about again too.
            (Expect "unfinished, added and here files are asked about" "Cedarline Systems/2025 - Mar 31/Submitted/no answer.txt|Cedarline Systems/2025 - Mar 31/Submitted/old.pdf|Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt|Halden Foods/2026 - Jul 31/Submitted/PD final.pdf|Halden Foods/2026 - Jul 31/Supporting documents/hours.xlsx|Société Northgate/2025 - Dec 31/Drafts/PD ""draft"".docx" ($newChecks -join "|")),
            (Expect "only their outcomes are sent" "refused,upload_failed" ($newSkips -join ",")) |
                Where-Object { $_ } | Select-Object -First 1
        }
        # Banhall answered "here" for those 3, but "here" can mean still
        # waiting to be read: they stay "added" and a later run asks again.
        $checkedBefore = @($shState.Checked).Count
        $out2b = "y`n`n" | & $bashForKit.Source (Join-Path $kit "banhall-uploader.sh") $apps 2>&1
        $shExit2b = $LASTEXITCODE
        Check "scale full run (macOS shell) a file Banhall said is here is asked about again on later runs" {
            $newChecks = @(@($shState.Checked) | Select-Object -Skip $checkedBefore | ForEach-Object { "$($_.path)" } | Sort-Object)
            (Expect "exit" 0 $shExit2b),
            # Round 4 (GR-2): old.pdf, logged "here", is asked about again as well.
            (Expect "unfinished, added and here files are asked about again" "Cedarline Systems/2025 - Mar 31/Submitted/no answer.txt|Cedarline Systems/2025 - Mar 31/Submitted/old.pdf|Cedarline Systems/2025 - Mar 31/Submitted/retry me.txt|Halden Foods/2026 - Jul 31/Submitted/PD final.pdf|Halden Foods/2026 - Jul 31/Supporting documents/hours.xlsx|Société Northgate/2025 - Dec 31/Drafts/PD ""draft"".docx" ($newChecks -join "|")) |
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
        # The fake server forgets the files the earlier runs filed too (it
        # answers "here" for them now), so the test batch has a file to send.
        $shState.States.Clear()
        $shState.States["Cedarline Systems/2025 - Mar 31/Submitted/old.pdf"] = "here"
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

# ============================================================================
# Adversarial edge-case suite (import-scale test swarm)
# ============================================================================
# Everything below tests edge cases for uploader-lib.ps1, banhall-uploader.ps1,
# and (for concurrent/server tests) banhall-uploader.sh. Kept 5.1-compatible.
if (-not $InjectFailure) {

# Configurable fake Banhall HTTP server for fault injection, batch-size audits,
# timeout simulation and concurrent-run barriers.
function New-EdgeFakeState {
    $s = [hashtable]::Synchronized(@{})
    $s.Key = "k" * 40
    $s.States = [hashtable]::Synchronized(@{})
    $s.Refusals = [hashtable]::Synchronized(@{})
    $s.RouteQueue = [hashtable]::Synchronized(@{})
    $s.RouteCalls = [hashtable]::Synchronized(@{})
    $s.CheckBatchSizes = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $s.UrlCounts = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $s.StageBatchSizes = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $s.SkipBatchSizes = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $s.Staged = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $s.Checked = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $s.Skips = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $s.BatchKeys = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $s.Blobs = [hashtable]::Synchronized(@{})
    $s.ServerErrors = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $s.RecordDetails = $true
    $s.CheckBarrier = $null
    $s.CheckReached = $null
    $s.ActiveChecks = 0
    $s.MaxConcurrentChecks = 0
    $s.StallEvent = $null
    return $s
}

function Start-EdgeFakeBanhall($state) {
    $probe = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, 0)
    $probe.Start(); $port = $probe.LocalEndpoint.Port; $probe.Stop()
    $listener = New-Object System.Net.HttpListener
    $listener.Prefixes.Add("http://127.0.0.1:$port/")
    $listener.Start()
    $state.Base = "http://127.0.0.1:$port"
    $iss = [Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
    $pool = [RunspaceFactory]::CreateRunspacePool(1, 4, $iss, $Host)
    $pool.Open()
    $workers = New-Object System.Collections.Generic.List[object]
    $handler = {
        param($listener, $state)
        while ($listener.IsListening) {
            $ctx = $null
            try { $ctx = $listener.GetContext() } catch { break }
            try {
                $req = $ctx.Request
                $ms = New-Object System.IO.MemoryStream
                $req.InputStream.CopyTo($ms)
                $raw = $ms.ToArray()
                $route = $req.Url.AbsolutePath
                $bucket = $route
                if ($route.StartsWith("/upload/")) { $bucket = "/upload/*" }
                $callNum = 1
                if ($state.RouteCalls.ContainsKey($bucket)) {
                    $callNum = [int]$state.RouteCalls[$bucket] + 1
                }
                $state.RouteCalls[$bucket] = $callNum

                # Scripted fault queue per route (arraylist of @{Status; Body; ContentType; Stall}).
                $fault = $null
                if ($state.RouteQueue.ContainsKey($bucket)) {
                    $q = $state.RouteQueue[$bucket]
                    if ($q.Count -gt 0) {
                        $fault = $q[0]
                        $q.RemoveAt(0)
                    }
                }

                $status = 200
                $out = ""
                $ct = "application/json"

                if ($null -ne $fault) {
                    if ($fault.Stall -and $null -ne $state.StallEvent) {
                        [void]$state.StallEvent.Wait(5000)
                    }
                    $status = [int]$fault.Status
                    $out = "$($fault.Body)"
                    if ($fault.ContentType) { $ct = "$($fault.ContentType)" }
                } elseif ($route.StartsWith("/ingestion/") -and ($req.Headers["Authorization"] -ne ("Bearer " + $state.Key))) {
                    $status = 401
                    $out = '{"error":"bad key"}'
                } elseif ($route -eq "/ingestion/check") {
                    if ($null -ne $state.CheckReached -and $null -ne $state.CheckBarrier) {
                        $state.ActiveChecks = [int]$state.ActiveChecks + 1
                        if ([int]$state.ActiveChecks -gt [int]$state.MaxConcurrentChecks) {
                            $state.MaxConcurrentChecks = [int]$state.ActiveChecks
                        }
                        if ($callNum -eq 1) {
                            $state.CheckReached.Set()
                            [void]$state.CheckBarrier.Wait(5000)
                        } else {
                            # Second concurrent check arrived: release first immediately.
                            $state.CheckBarrier.Set()
                        }
                    }
                    $body = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
                    $filesList = @($body.files)
                    [void]$state.CheckBatchSizes.Add($filesList.Count)
                    $results = New-Object System.Collections.Generic.List[object]
                    foreach ($f in $filesList) {
                        if ($state.RecordDetails) { [void]$state.Checked.Add($f) }
                        $s = "new"
                        if ($state.States.ContainsKey("$($f.path)")) { $s = $state.States["$($f.path)"] }
                        $results.Add([ordered]@{ path = "$($f.path)"; state = $s })
                    }
                    $out = ConvertTo-Json -InputObject ([ordered]@{ results = $results.ToArray() }) -Depth 5 -Compress
                } elseif ($route -eq "/ingestion/upload-url") {
                    $body = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
                    $cnt = [int]$body.count
                    [void]$state.UrlCounts.Add($cnt)
                    $urls = New-Object System.Collections.Generic.List[string]
                    for ($i = 0; $i -lt $cnt; $i++) {
                        $id = [Guid]::NewGuid().ToString("N").Substring(0, 10)
                        $urls.Add(($state.Base + "/upload/" + $id))
                    }
                    $out = ConvertTo-Json -InputObject ([ordered]@{ urls = $urls.ToArray() }) -Compress
                } elseif ($route.StartsWith("/upload/")) {
                    $sha = [Security.Cryptography.SHA256]::Create()
                    try { $hex = (($sha.ComputeHash($raw) | ForEach-Object { $_.ToString("x2") }) -join "") } finally { $sha.Dispose() }
                    $sid = "sid-" + $route.Substring(8)
                    $state.Blobs[$sid] = [pscustomobject]@{ Hash = $hex; Size = $raw.Length }
                    $out = '{"storageId":"' + $sid + '"}'
                } elseif ($route -eq "/ingestion/stage") {
                    $body = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
                    $filesList = @($body.files)
                    [void]$state.StageBatchSizes.Add($filesList.Count)
                    if ("$($body.batchKey)") { [void]$state.BatchKeys.Add("$($body.batchKey)") }
                    $results = New-Object System.Collections.Generic.List[object]
                    foreach ($f in $filesList) {
                        if ($state.RecordDetails) { [void]$state.Staged.Add($f) }
                        $p = "$($f.path)"
                        if ($state.Refusals.ContainsKey($p)) {
                            $results.Add([ordered]@{ path = $p; outcome = "refused"; reason = "$($state.Refusals[$p])" })
                        } else {
                            # Like Banhall: a file it filed (and read) is "here" when asked again.
                            $state.States[$p] = "here"
                            $results.Add([ordered]@{ path = $p; outcome = "staged" })
                        }
                    }
                    $out = ConvertTo-Json -InputObject ([ordered]@{ results = $results.ToArray() }) -Depth 5 -Compress
                } elseif ($route -eq "/ingestion/skips") {
                    $body = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
                    $skipsList = @($body.skips)
                    [void]$state.SkipBatchSizes.Add($skipsList.Count)
                    if ($state.RecordDetails) {
                        foreach ($sk in $skipsList) { [void]$state.Skips.Add($sk) }
                    }
                    $out = '{"recorded":' + $skipsList.Count + '}'
                } else {
                    $status = 404
                    $out = '{"error":"not found"}'
                }

                $bytes = [Text.Encoding]::UTF8.GetBytes($out)
                $ctx.Response.StatusCode = $status
                $ctx.Response.ContentType = $ct
                $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
                $ctx.Response.Close()
            } catch {
                [void]$state.ServerErrors.Add("$($_.Exception.Message)")
                try { $ctx.Response.StatusCode = 500; $ctx.Response.Close() } catch { }
            }
        }
    }
    for ($w = 0; $w -lt 2; $w++) {
        $ps = [PowerShell]::Create()
        $ps.RunspacePool = $pool
        [void]$ps.AddScript($handler).AddArgument($listener).AddArgument($state)
        $workers.Add([pscustomobject]@{ PS = $ps; Handle = $ps.BeginInvoke() })
    }
    return [pscustomobject]@{ Listener = $listener; Pool = $pool; Workers = $workers }
}

function Stop-EdgeFakeBanhall($server, $state) {
    if ($null -ne $state -and $null -ne $state.StallEvent) { try { $state.StallEvent.Set() } catch { } }
    if ($null -ne $state -and $null -ne $state.CheckBarrier) { try { $state.CheckBarrier.Set() } catch { } }
    try { $server.Listener.Stop(); $server.Listener.Close() } catch { }
    foreach ($w in $server.Workers) { try { $w.PS.Stop(); $w.PS.Dispose() } catch { } }
    try { $server.Pool.Close(); $server.Pool.Dispose() } catch { }
}

function Add-RouteFault($state, [string]$route, [int]$status, [string]$body, [string]$contentType = "application/json", [bool]$stall = $false) {
    if (-not $state.RouteQueue.ContainsKey($route)) {
        $state.RouteQueue[$route] = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    }
    [void]$state.RouteQueue[$route].Add([pscustomobject]@{ Status = $status; Body = $body; ContentType = $contentType; Stall = $stall })
}

function New-TempKit([string]$dir, [string]$baseUrl, [string]$key, [int]$parallel = 2) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $psText = (Get-Content -LiteralPath $uploaderPath -Raw).Replace('if (-not $appUrl.StartsWith("https://")) {', 'if ($false) {')
    Set-Content -LiteralPath (Join-Path $dir "banhall-uploader.ps1") -Value $psText -Encoding UTF8
    Copy-Item -LiteralPath (Join-Path $kitDir "uploader-lib.ps1") -Destination (Join-Path $dir "uploader-lib.ps1")
    $cfg = [ordered]@{ url = $baseUrl; key = $key; root = ""; parallel = $parallel }
    Set-Content -LiteralPath (Join-Path $dir "uploader-config.json") -Value (ConvertTo-Json -InputObject $cfg) -Encoding UTF8
}

$script:BanhallRetryUnitMs = 2

# --- edge-names: special characters in file and folder names -----------------
$edgeNamesDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-edge-names-" + [Guid]::NewGuid().ToString("N"))
$edgeNamesState = New-EdgeFakeState
$edgeNamesSrv = $null
try {
    $apps = Join-Path $edgeNamesDir "Applications"
    $kit = Join-Path $edgeNamesDir "kit"
    $specialRels = @(
        "Halden Foods/2026 - Jul 31/Submitted/PD final v2.pdf",
        'Halden Foods/2026 - Jul 31/Submitted/PD "final".docx',
        "Halden Foods/2026 - Jul 31/Submitted/O'Brien's notes.txt",
        "Halden Foods/2026 - Jul 31/Submitted/R&D & Tax.pdf",
        "Client [2026]/2026 - Jul 31/Submitted/PD [1].docx",
        "Halden Foods/2026 - Jul 31/Submitted/100% claim %20.pdf",
        ("Halden Foods/2026 - Jul 31/Submitted/report`tv1.pdf"),
        "Société Éclair/2026 - Jul 31/Submitted/résumé naïve.docx",
        "Halden Foods/2026 - Jul 31/Submitted/launch 🚀 notes.pdf",
        "Halden Foods/2026 - Jul 31/Submitted/-summary.pdf",
        "Halden Foods/2026 - Jul 31/Submitted/--draft.docx"
    )
    $i = 0
    foreach ($rel in $specialRels) {
        $i++
        $full = Join-Path $apps $rel
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $full))
        [IO.File]::WriteAllText($full, ("content-$i-" + $rel))
    }

    Check "edge-names: Get-UploadCandidates walks all 11 special filename shapes cleanly" {
        $scan = Get-UploadCandidates $apps (Get-AllowedExtensions)
        (Expect "walked" 11 $scan.Walked),
        (Expect "candidates" 11 $scan.Candidates.Count),
        (Expect "errors" 0 $scan.Errors.Count) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-names: resume log and sent-skips log round-trip all 11 special filename shapes" {
        $srv = "https://halden.convex.site"
        $rLines = New-Object System.Collections.Generic.List[string]
        $sLines = New-Object System.Collections.Generic.List[string]
        foreach ($rel in $specialRels) {
            $rLines.Add((Format-ResumeLine $rel 123 1767225600000 "added" $srv))
            $sLines.Add((Format-SentSkipLine $rel "file_type" $srv))
        }
        $rKeys = Read-ResumeKeys $rLines.ToArray() $srv
        $sKeys = Read-SentSkipKeys $sLines.ToArray() $srv
        $rMiss = 0; $sMiss = 0
        foreach ($rel in $specialRels) {
            if (-not $rKeys.Contains((Get-ResumeKey $rel 123 1767225600000))) { $rMiss++ }
            if (-not $sKeys.Contains((Get-SentSkipKey $rel "file_type"))) { $sMiss++ }
        }
        (Expect "resume count" 11 $rKeys.Count),
        (Expect "resume misses" 0 $rMiss),
        (Expect "sent-skip count" 11 $sKeys.Count),
        (Expect "sent-skip misses" 0 $sMiss) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-names: Format-SkipCsvLine escapes quotes, commas, ampersands, tabs, unicode and emoji" {
        $skip = [pscustomobject]@{
            Path   = ('Société Éclair/2026/a, "b" & c' + "`t" + '🚀.pdf')
            Size   = 55
            Reason = "refused"
            Detail = 'bad "path", tab'
        }
        $line = Format-SkipCsvLine $skip
        $expected = '"Société Éclair/2026/a, ""b"" & c' + "`t" + '🚀.pdf",55,"Banhall refused it",refused,"bad ""path"", tab"'
        Expect "csv row" $expected $line
    }

    $edgeNamesSrv = Start-EdgeFakeBanhall $edgeNamesState
    New-TempKit $kit $edgeNamesState.Base $edgeNamesState.Key 3
    $run1 = Invoke-KitRun $kit $apps "a`ny`n`n"
    $stagedBefore = $edgeNamesState.Staged.Count
    $checkedBefore = $edgeNamesState.Checked.Count
    $run2 = Invoke-KitRun $kit $apps "a`n`n"

    Check "edge-names: full e2e check, upload, stage and resumed second run handle all 11 special filename shapes" {
        $stagedPaths = @($edgeNamesState.Staged | ForEach-Object { "$($_.path)" })
        $missing = @($specialRels | Where-Object { $stagedPaths -notcontains $_ })
        $badHashes = 0
        foreach ($row in $edgeNamesState.Staged) {
            $blob = $edgeNamesState.Blobs["$($row.storageId)"]
            if ($null -eq $blob -or $blob.Hash -ne "$($row.hash)") { $badHashes++ }
        }
        (Expect "run1 exit" 0 $run1.Exit),
        (Expect "all 11 staged" 11 $stagedPaths.Count),
        (Expect "no missing special paths" "" ($missing -join "|")),
        (Expect "all blobs match staged hashes" 0 $badHashes),
        (Expect "run2 exit" 0 $run2.Exit),
        (Expect "run2 resumed all 11" $true $run2.Text.Contains("11 file(s) were finished in an earlier run")),
        # FR-3: the 11 files logged only as "added" are asked about again by
        # path, size and date (no bytes), and stay skipped when Banhall has them.
        (Expect "run2 asked again about the 11 added files" 11 ($edgeNamesState.Checked.Count - $checkedBefore)),
        (Expect "run2 staged nothing" 0 ($edgeNamesState.Staged.Count - $stagedBefore)),
        (Expect "server errors" "" ($edgeNamesState.ServerErrors -join ";")) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-names: banhall-uploader.ps1 launches from a kit folder whose path contains brackets" {
        $bracketKit = Join-Path $edgeNamesDir "Banhall Kit [2026]"
        New-TempKit $bracketKit $edgeNamesState.Base $edgeNamesState.Key 2
        $res = Invoke-KitRun $bracketKit $apps "a`nn`n`n"
        (Expect "exit 0 on cancel" 0 $res.Exit),
        (Expect "did not fail missing lib" $false $res.Text.Contains("Missing uploader-lib.ps1")),
        (Expect "found documents" $true $res.Text.Contains("Found 11 document(s)")) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($edgeNamesSrv) { Stop-EdgeFakeBanhall $edgeNamesSrv $edgeNamesState }
    Remove-Item -LiteralPath $edgeNamesDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- edge-longpath: paths over 260 characters --------------------------------
$longDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-long-" + [Guid]::NewGuid().ToString("N"))
$longState = New-EdgeFakeState
$longSrv = $null
try {
    $apps = Join-Path $longDir "Applications"
    $kit = Join-Path $longDir "kit"
    $segA = "Halden Foods Manufacturing International Group Corporation"
    $segB = "2026 - Jul 31 Fiscal Year Submission Package"
    $segC = "Submitted Technical Documentation And Supporting Workpapers"
    $segD = "Project 01 Automated Fermentation Control Subsystem Revisions"
    $segE = "Final Reviewed Deliverables Approved By Dana Whitlock"
    $longRel = "$segA/$segB/$segC/$segD/$segE/01 HaldenFoods 2026-07-31 T0.DW.SO FermentationControl.pdf"
    $longFull = Join-Path $apps $longRel
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $longFull))
    [IO.File]::WriteAllText($longFull, "long path document bytes")

    $longSrv = Start-EdgeFakeBanhall $longState
    New-TempKit $kit $longState.Base $longState.Key 2
    $runLong1 = Invoke-KitRun $kit $apps "y`n`n"
    $stagedBefore = $longState.Staged.Count
    $runLong2 = Invoke-KitRun $kit $apps "`n"

    Check "edge-longpath: Get-RootPrefix, Get-UploadCandidates, check, upload, stage and resume handle paths over 260 chars" {
        $pref = Get-RootPrefix (Split-Path -Parent $longFull)
        (Expect "rel exceeds 260 chars" $true ($longRel.Length -gt 260)),
        (Expect "full path exceeds 300 chars" $true ($longFull.Length -gt 300)),
        (Expect "prefix preserves deep ancestry" "$segA/$segB/$segC/$segD/$segE/" $pref),
        (Expect "run1 exit" 0 $runLong1.Exit),
        (Expect "staged exact long rel" $longRel "$($longState.Staged[0].path)"),
        (Expect "run2 exit" 0 $runLong2.Exit),
        (Expect "run2 skipped via resume log" 0 ($longState.Staged.Count - $stagedBefore)) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($longSrv) { Stop-EdgeFakeBanhall $longSrv $longState }
    Remove-Item -LiteralPath $longDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- edge-midrun: 0-byte files and files disappearing or changing size mid-run
$midDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-midrun-" + [Guid]::NewGuid().ToString("N"))
$midState = New-EdgeFakeState
$midSrv = $null
try {
    New-Item -ItemType Directory -Path $midDir -Force | Out-Null
    $midSrv = Start-EdgeFakeBanhall $midState
    $base = $midState.Base
    $key = $midState.Key

    # 1. Walk-time 0-byte file in full run
    $apps0 = Join-Path $midDir "Applications"
    $kit0 = Join-Path $midDir "kit"
    $sub0 = Join-Path (Join-Path (Join-Path $apps0 "Halden Foods") "2026 - Jul 31") "Submitted"
    [void][IO.Directory]::CreateDirectory($sub0)
    [IO.File]::WriteAllText((Join-Path $sub0 "zero.pdf"), "")
    [IO.File]::WriteAllText((Join-Path $sub0 "real.pdf"), "valid pdf bytes")
    New-TempKit $kit0 $base $key 2
    $runZero = Invoke-KitRun $kit0 $apps0 "y`n`n"

    Check "edge-midrun: 0-byte file at walk time is skipped as empty before check and never uploaded" {
        $checkedPaths = @($midState.Checked | ForEach-Object { "$($_.path)" })
        $emptySkips = @($midState.Skips | Where-Object { "$($_.path)" -like "*zero.pdf" -and "$($_.reason)" -eq "empty" })
        (Expect "exit" 0 $runZero.Exit),
        (Expect "zero.pdf never sent to check" $false ($checkedPaths -contains "Halden Foods/2026 - Jul 31/Submitted/zero.pdf")),
        (Expect "real.pdf checked and staged" 1 $midState.Staged.Count),
        (Expect "zero.pdf reported as empty skip" 1 $emptySkips.Count) |
            Where-Object { $_ } | Select-Object -First 1
    }

    # 2. Truncated to 0 bytes, disappeared, changed size, and grown past limit after walk
    $fTrunc = Join-Path $midDir "trunc.pdf"
    $fGone = Join-Path $midDir "gone.docx"
    $fGrown = Join-Path $midDir "grown.txt"
    $fHuge = Join-Path $midDir "huge.txt"
    [IO.File]::WriteAllText($fTrunc, "initially non-empty")
    [IO.File]::WriteAllText($fGone, "will vanish")
    [IO.File]::WriteAllText($fGrown, "short")
    [IO.File]::WriteAllText($fHuge, "initially small")

    $makeItem = {
        param([string]$path, [string]$rel)
        $fi = Get-Item -LiteralPath $path
        return [pscustomobject]@{ File = $fi; Rel = $rel; FullName = $fi.FullName; Size = [long]$fi.Length; MtimeMs = (Get-FileMtimeMs $fi); Ext = "$($fi.Extension)".ToLower() }
    }
    $itTrunc = & $makeItem $fTrunc "Halden Foods/2026/trunc.pdf"
    $itGone = & $makeItem $fGone "Halden Foods/2026/gone.docx"
    $itGrown = & $makeItem $fGrown "Halden Foods/2026/grown.txt"

    # Mutate files AFTER walk metadata was captured
    [IO.File]::WriteAllBytes($fTrunc, [byte[]]@())
    Remove-Item -LiteralPath $fGone
    $newText = "grown content that is much longer than the walk-time size"
    [IO.File]::WriteAllText($fGrown, $newText)
    $expectedGrownBytes = [IO.File]::ReadAllBytes($fGrown)
    $expectedGrownHash = Get-Sha256Hex $expectedGrownBytes

    $stagedStart = $midState.Staged.Count
    $blobsStart = $midState.Blobs.Count
    $script:midDone = @{}
    $qRun = Invoke-UploadQueue $base $key "uploader-midrun" @($itTrunc, $itGone, $itGrown) 2 {
        param($item, $outcome, $code, $detail, $bytesRead)
        $script:midDone[$item.Rel] = [pscustomobject]@{ Outcome = $outcome; Code = $code; Detail = $detail; Bytes = $bytesRead }
    } $null

    Check "edge-midrun: file truncated to 0 bytes after check is skipped as empty by Send-UploadBytes without uploading" {
        $d = $script:midDone[$itTrunc.Rel]
        $stagedTrunc = @($midState.Staged | Where-Object { "$($_.path)" -eq $itTrunc.Rel })
        (Expect "queue not aborted" "" $qRun.Aborted),
        (Expect "outcome" "skipped" $d.Outcome),
        (Expect "code" "empty" $d.Code),
        (Expect "bytes read" 0 $d.Bytes),
        (Expect "never staged" 0 $stagedTrunc.Count) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-midrun: file that disappears after check is reported unreadable and not staged" {
        $d = $script:midDone[$itGone.Rel]
        $stagedGone = @($midState.Staged | Where-Object { "$($_.path)" -eq $itGone.Rel })
        (Expect "outcome" "skipped" $d.Outcome),
        (Expect "code" "unreadable" $d.Code),
        (Expect "bytes read" 0 $d.Bytes),
        (Expect "never staged" 0 $stagedGone.Count) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-midrun: file that changes size and content mid-run stages the actual uploaded size and matching hash" {
        $d = $script:midDone[$itGrown.Rel]
        $row = @($midState.Staged | Where-Object { "$($_.path)" -eq $itGrown.Rel })[0]
        $blob = $midState.Blobs["$($row.storageId)"]
        (Expect "outcome" "added" $d.Outcome),
        (Expect "staged size matches actual bytes" $expectedGrownBytes.Length ([long]$row.size)),
        (Expect "staged hash matches actual bytes" $expectedGrownHash "$($row.hash)"),
        (Expect "stored blob matches staged hash" $expectedGrownHash $blob.Hash),
        (Expect "only one blob uploaded in queue run" 1 ($midState.Blobs.Count - $blobsStart)) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-midrun: file that grows past the size cap mid-run is rejected as too_large by Send-UploadBytes without uploading" {
        [IO.File]::WriteAllBytes($fHuge, (New-Object byte[] 200))
        $blobsBefore = $midState.Blobs.Count
        $res = Send-UploadBytes $fHuge ($base + "/upload/should-not-hit") "text/plain" 100
        (Expect "ok" $false $res.Ok),
        (Expect "code" "too_large" $res.Code),
        (Expect "bytes read recorded" 200 $res.Size),
        (Expect "nothing uploaded" 0 ($midState.Blobs.Count - $blobsBefore)) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($midSrv) { Stop-EdgeFakeBanhall $midSrv $midState }
    Remove-Item -LiteralPath $midDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- edge-onedrive: online-only attributes and attrib +U -P (stubbed) --------
$odDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-onedrive-" + [Guid]::NewGuid().ToString("N"))
$odState = New-EdgeFakeState
$odSrv = $null
try {
    New-Item -ItemType Directory -Path $odDir -Force | Out-Null

    Check "edge-onedrive: Test-CloudOnly handles Offline, RecallOnDataAccess, combined, hydrated, Pinned, negative and bad attributes" {
        $recall = 0x400000
        $pinned = 0x80000
        $offline = [int][IO.FileAttributes]::Offline
        $archive = [int][IO.FileAttributes]::Archive
        $reparse = [int][IO.FileAttributes]::ReparsePoint
        (Expect "Offline" $true (Test-CloudOnly ([pscustomobject]@{ Attributes = $offline }))),
        (Expect "RecallOnDataAccess" $true (Test-CloudOnly ([pscustomobject]@{ Attributes = $recall }))),
        (Expect "Combined OneDrive placeholder" $true (Test-CloudOnly ([pscustomobject]@{ Attributes = ($archive -bor $reparse -bor $offline -bor $recall) }))),
        (Expect "Hydrated local" $false (Test-CloudOnly ([pscustomobject]@{ Attributes = ($archive -bor $reparse) }))),
        (Expect "Hydrated Pinned" $false (Test-CloudOnly ([pscustomobject]@{ Attributes = ($archive -bor $reparse -bor $pinned) }))),
        (Expect "Negative -1" $false (Test-CloudOnly ([pscustomobject]@{ Attributes = -1 }))),
        (Expect "Non-numeric string" $false (Test-CloudOnly ([pscustomobject]@{ Attributes = "not-a-number" }))) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-onedrive: Invoke-FreeSpace calls stubbed attrib +U -P only for cloud-only files and swallows runner errors" {
        $script:attribCalls = New-Object System.Collections.Generic.List[string]
        $stub = { param($p) $script:attribCalls.Add($p) }
        $throwStub = { param($p) throw "attrib failed" }
        $fCloud1 = [pscustomobject]@{ FullName = 'C:\OneDrive\Client [2026]\PD.pdf'; Attributes = ([int][IO.FileAttributes]::Offline) }
        $fCloud2 = [pscustomobject]@{ FullName = 'C:\OneDrive\Société\notes.docx'; Attributes = (0x400000 -bor [int][IO.FileAttributes]::Archive) }
        $fLocal = [pscustomobject]@{ FullName = 'C:\OneDrive\local.pdf'; Attributes = ([int][IO.FileAttributes]::Archive) }
        $fPinned = [pscustomobject]@{ FullName = 'C:\OneDrive\pinned.pdf'; Attributes = (0x80000 -bor [int][IO.FileAttributes]::Archive) }
        $r1 = Invoke-FreeSpace $fCloud1 $stub
        $r2 = Invoke-FreeSpace $fCloud2 $stub
        $r3 = Invoke-FreeSpace $fLocal $stub
        $r4 = Invoke-FreeSpace $fPinned $stub
        $r5 = Invoke-FreeSpace $fCloud1 $throwStub
        (Expect "offline freed" $true $r1),
        (Expect "recall freed" $true $r2),
        (Expect "local skipped" $false $r3),
        (Expect "pinned skipped" $false $r4),
        (Expect "throwing runner swallowed" $true $r5),
        (Expect "called twice" 2 $script:attribCalls.Count),
        (Expect "exact path 1" 'C:\OneDrive\Client [2026]\PD.pdf' $script:attribCalls[0]),
        (Expect "exact path 2" 'C:\OneDrive\Société\notes.docx' $script:attribCalls[1]) |
            Where-Object { $_ } | Select-Object -First 1
    }

    $odSrv = Start-EdgeFakeBanhall $odState
    $fCloudOk = Join-Path $odDir "cloud-ok.pdf"
    $fCloudFail = Join-Path $odDir "cloud-fail.pdf"
    $fCloudEmpty = Join-Path $odDir "cloud-empty.pdf"
    $fCloudGone = Join-Path $odDir "cloud-gone.pdf"
    $fLocalOk = Join-Path $odDir "local-ok.pdf"
    [IO.File]::WriteAllText($fCloudOk, "cloud bytes ok")
    [IO.File]::WriteAllText($fCloudFail, "cloud bytes fail upload")
    [IO.File]::WriteAllBytes($fCloudEmpty, [byte[]]@())
    [IO.File]::WriteAllText($fLocalOk, "local bytes ok")

    # Fail storage upload 4 times for the second file by targeting its single worker run
    $itCloudOk = [pscustomobject]@{ File = [pscustomobject]@{ FullName = $fCloudOk; Attributes = 0x400000 }; Rel = "Halden Foods/2026/cloud-ok.pdf"; FullName = $fCloudOk; Size = 14; MtimeMs = 1000; Ext = ".pdf" }
    $itCloudFail = [pscustomobject]@{ File = [pscustomobject]@{ FullName = $fCloudFail; Attributes = ([int][IO.FileAttributes]::Offline) }; Rel = "Halden Foods/2026/cloud-fail.pdf"; FullName = $fCloudFail; Size = 23; MtimeMs = 1000; Ext = ".pdf" }
    $itCloudEmpty = [pscustomobject]@{ File = [pscustomobject]@{ FullName = $fCloudEmpty; Attributes = 0x400000 }; Rel = "Halden Foods/2026/cloud-empty.pdf"; FullName = $fCloudEmpty; Size = 0; MtimeMs = 1000; Ext = ".pdf" }
    $itCloudGone = [pscustomobject]@{ File = [pscustomobject]@{ FullName = $fCloudGone; Attributes = 0x400000 }; Rel = "Halden Foods/2026/cloud-gone.pdf"; FullName = $fCloudGone; Size = 10; MtimeMs = 1000; Ext = ".pdf" }
    $itLocalOk = [pscustomobject]@{ File = [pscustomobject]@{ FullName = $fLocalOk; Attributes = ([int][IO.FileAttributes]::Archive) }; Rel = "Halden Foods/2026/local-ok.pdf"; FullName = $fLocalOk; Size = 14; MtimeMs = 1000; Ext = ".pdf" }

    $script:freedPaths = New-Object System.Collections.Generic.List[string]
    $odDone = {
        param($item, $outcome, $code, $detail, $bytesRead)
        if ($bytesRead -gt 0) {
            [void](Invoke-FreeSpace $item.File { param($p) $script:freedPaths.Add($p) })
        }
    }
    [void](Invoke-UploadQueue $odState.Base $odState.Key "uploader-od1" @($itCloudOk, $itCloudEmpty, $itCloudGone, $itLocalOk) 2 $odDone $null)
    for ($t = 0; $t -lt 4; $t++) { Add-RouteFault $odState "/upload/*" 500 '{"error":"boom"}' }
    [void](Invoke-UploadQueue $odState.Base $odState.Key "uploader-od2" @($itCloudFail) 1 $odDone $null)

    Check "edge-onedrive: stubbed attrib +U -P frees space only for cloud-only files whose bytes were read" {
        (Expect "freed count" 2 $script:freedPaths.Count),
        (Expect "cloud-ok freed" $true ($script:freedPaths.Contains($fCloudOk))),
        (Expect "cloud-fail freed because bytes were read" $true ($script:freedPaths.Contains($fCloudFail))),
        (Expect "cloud-empty not freed" $false ($script:freedPaths.Contains($fCloudEmpty))),
        (Expect "cloud-gone not freed" $false ($script:freedPaths.Contains($fCloudGone))),
        (Expect "local-ok not freed" $false ($script:freedPaths.Contains($fLocalOk))) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($odSrv) { Stop-EdgeFakeBanhall $odSrv $odState }
    Remove-Item -LiteralPath $odDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- edge-resume: crash mid-batch, corruption, different folder --------------
$resDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-resume-" + [Guid]::NewGuid().ToString("N"))
$resState = New-EdgeFakeState
$resSrv = $null
try {
    $kit = Join-Path $resDir "kit"
    $appsA = Join-Path (Join-Path $resDir "FolderA") "Applications"
    $appsB = Join-Path (Join-Path $resDir "FolderB") "Applications"
    $subA = Join-Path (Join-Path (Join-Path $appsA "Halden Foods") "2026 - Jul 31") "Submitted"
    $subB = Join-Path (Join-Path (Join-Path $appsB "Cedarline Systems") "2025 - Mar 31") "Submitted"
    [void][IO.Directory]::CreateDirectory($subA)
    [void][IO.Directory]::CreateDirectory($subB)

    # Create 28 files in Folder A so upload-url is called twice (25 + 3).
    # Crash on the 2nd /ingestion/upload-url call with 503.
    for ($i = 1; $i -le 28; $i++) {
        $name = ("doc-{0:00}.pdf" -f $i)
        [IO.File]::WriteAllText((Join-Path $subA $name), "body $i")
    }
    [IO.File]::WriteAllText((Join-Path $subA "scan-a.png"), "png a")
    [IO.File]::WriteAllText((Join-Path $subB "cedar.pdf"), "cedar body")
    [IO.File]::WriteAllText((Join-Path $subB "scan-b.png"), "png b")

    $resSrv = Start-EdgeFakeBanhall $resState
    New-TempKit $kit $resState.Base $resState.Key 1

    # Let the first /ingestion/upload-url succeed normally; inject 503 on the second!
    # We use RouteQueue: 1st call null? No, RouteQueue pops from index 0, so let's
    # test crash on 2nd /ingestion/stage instead: easier to control 25 + 3!
    # Wait: with parallel=1, batch 1 stages 25 files on stage call #1, then batch 2
    # calls upload-url #2 (for 3 files). Instead, inject 503 on /ingestion/stage #2!
    # Wait: if we want call #1 to pass and call #2 to fail with 503, queue 25 urls on #1?
    # Better: just use a direct 26-file run where batch 1 stages 25, then call #2 gets 503
    # by injecting 503 on /ingestion/stage after pre-seeding call #1? No, we can test
    # Invoke-UploadQueue + Save-Resume OR seed 1st /ingestion/upload-url response!
    $urls25 = @()
    for ($u = 1; $u -le 25; $u++) { $urls25 += ($resState.Base + "/upload/b1-$u") }
    Add-RouteFault $resState "/ingestion/upload-url" 200 (ConvertTo-Json -InputObject ([ordered]@{ urls = $urls25 }) -Compress)
    Add-RouteFault $resState "/ingestion/upload-url" 503 '{"error":"maintenance"}'

    $crashRun = Invoke-KitRun $kit $appsA "y`n`n"
    $donePath = Join-Path $kit (Get-ResumeLogName $resState.Base)
    $doneAfterCrash = 0
    if (Test-Path -LiteralPath $donePath) { $doneAfterCrash = @(Get-Content -LiteralPath $donePath).Count }
    $checkedBeforeResume = $resState.Checked.Count
    $stagedBeforeResume = $resState.Staged.Count

    # Second run recovers after server is back up
    $recoverRun = Invoke-KitRun $kit $appsA "y`n`n"

    Check "edge-resume: crash mid-batch (503 on second chunk) preserves finished first-batch files and skips them on re-run" {
        $checkedOnResume = $resState.Checked.Count - $checkedBeforeResume
        $stagedOnResume = $resState.Staged.Count - $stagedBeforeResume
        (Expect "crash run exited 1" 1 $crashRun.Exit),
        (Expect "crash run saved 25 finished files" 25 $doneAfterCrash),
        (Expect "recover run exited 0" 0 $recoverRun.Exit),
        (Expect "recover run skipped 25 via resume" $true $recoverRun.Text.Contains("25 file(s) were finished in an earlier run")),
        # FR-3: the 25 files logged only as "added" are asked about again
        # (no bytes), besides the remaining 3.
        (Expect "recover run asked about the 25 added and the remaining 3" 28 $checkedOnResume),
        (Expect "recover run staged only remaining 3" 3 $stagedOnResume) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-resume: corrupted, truncated, garbage, empty and wrong-type lines in upload-done and skips-sent are ignored without losing valid neighbors" {
        $srv = "https://halden.convex.site"
        $badDone = @(
            (Format-ResumeLine "Halden Foods/2026/before.pdf" 10 100 "added" $srv),
            "",
            "   ",
            "not json at all",
            '{"path":"Halden Foods/2026/half.pdf","size":10',
            '{"path":"Halden Foods/2026/badsize.pdf","size":"ten","mtime":100,"outcome":"added","server":"https://halden.convex.site"}',
            '{"path":"Halden Foods/2026/pending.pdf","size":10,"mtime":100,"outcome":"pending","server":"https://halden.convex.site"}',
            ('{"path":"Halden Foods/2026/merged1.pdf","size":10,"mtime":100,"outcome":"added"{"path":"Halden Foods/2026/merged2.pdf","size":20,"mtime":200,"outcome":"added","server":"https://halden.convex.site"}'),
            (Format-ResumeLine "Halden Foods/2026/after.pdf" 20 200 "here" $srv),
            '{"path":"Halden Foods/2026/torn-tail.pdf","size":30,"mt'
        )
        $rKeys = Read-ResumeKeys $badDone $srv
        $badSkips = @(
            (Format-SentSkipLine "Halden Foods/2026/a.png" "file_type" $srv),
            "",
            "garbage line",
            '{"path":"Halden Foods/2026/half.png","reason":"file_',
            '{"path":"Halden Foods/2026/bad.png","reason":"123","server":"https://halden.convex.site"}',
            (Format-SentSkipLine "Halden Foods/2026/b.png" "empty" $srv)
        )
        $sKeys = Read-SentSkipKeys $badSkips $srv
        (Expect "exactly 2 valid resume keys" 2 $rKeys.Count),
        (Expect "before kept" $true $rKeys.Contains((Get-ResumeKey "Halden Foods/2026/before.pdf" 10 100))),
        (Expect "after kept" $true $rKeys.Contains((Get-ResumeKey "Halden Foods/2026/after.pdf" 20 200))),
        (Expect "merged rejected" $false $rKeys.Contains((Get-ResumeKey "Halden Foods/2026/merged1.pdf" 10 100))),
        (Expect "exactly 2 valid skip keys" 2 $sKeys.Count),
        (Expect "skip a kept" $true $sKeys.Contains((Get-SentSkipKey "Halden Foods/2026/a.png" "file_type"))),
        (Expect "skip b kept" $true $sKeys.Contains((Get-SentSkipKey "Halden Foods/2026/b.png" "empty"))) |
            Where-Object { $_ } | Select-Object -First 1
    }

    # Now run Folder B with the SAME kit directory (carrying Folder A's upload-done & skips-sent)
    $stagedBeforeB = $resState.Staged.Count
    $skipsBeforeB = $resState.Skips.Count
    $runB = Invoke-KitRun $kit $appsB "y`n`n"
    $checkedBeforeA2 = $resState.Checked.Count
    $skipsBeforeA2 = $resState.Skips.Count
    $runA2 = Invoke-KitRun $kit $appsA "`n"

    Check "edge-resume: resume log and skips-sent from Folder A do not skip Folder B and preserve Folder A entries" {
        $stagedB = @($resState.Staged)[$stagedBeforeB..($resState.Staged.Count - 1)]
        $skipsB = @($resState.Skips)[$skipsBeforeB..($resState.Skips.Count - 1)]
        (Expect "Folder B exit" 0 $runB.Exit),
        (Expect "Folder B staged cedar.pdf" "Cedarline Systems/2025 - Mar 31/Submitted/cedar.pdf" "$($stagedB[0].path)"),
        (Expect "Folder B sent scan-b.png skip" 1 $skipsB.Count),
        (Expect "Folder A re-run exit" 0 $runA2.Exit),
        (Expect "Folder A still all resumed" $true $runA2.Text.Contains("28 file(s) were finished in an earlier run")),
        # FR-3: all 28 are logged only as "added" ("here" is never written by
        # the recheck, since it can mean still waiting to be read), so all 28
        # are asked about again, without bytes.
        (Expect "Folder A asked again about the 28 added" 28 ($resState.Checked.Count - $checkedBeforeA2)),
        (Expect "Folder A sent no walk skip again" 0 ($resState.Skips.Count - $skipsBeforeA2)) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-resume: same relative path with changed size or mtime is not skipped by resume log" {
        $srv = "https://halden.convex.site"
        $keys = Read-ResumeKeys @((Format-ResumeLine "Halden Foods/2026/PD.pdf" 500 1700000000000 "added" $srv)) $srv
        (Expect "exact match skipped" $true $keys.Contains((Get-ResumeKey "Halden Foods/2026/PD.pdf" 500 1700000000000))),
        (Expect "changed size not skipped" $false $keys.Contains((Get-ResumeKey "Halden Foods/2026/PD.pdf" 501 1700000000000))),
        (Expect "changed mtime not skipped" $false $keys.Contains((Get-ResumeKey "Halden Foods/2026/PD.pdf" 500 1700000001000))) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($resSrv) { Stop-EdgeFakeBanhall $resSrv $resState }
    Remove-Item -LiteralPath $resDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- edge-checkfirst: skipping files that are here without reading them ------
$cfDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-checkfirst-" + [Guid]::NewGuid().ToString("N"))
$cfState = New-EdgeFakeState
$cfSrv = $null
$chmodBin = Get-Command chmod -ErrorAction SilentlyContinue
if (-not $chmodBin) {
    Write-Host "SKIP  edge-checkfirst - chmod not available on this host"
} else {
    try {
        $apps = Join-Path $cfDir "Applications"
        $kit = Join-Path $cfDir "kit"
        $sub = Join-Path (Join-Path (Join-Path $apps "Halden Foods") "2026 - Jul 31") "Submitted"
        [void][IO.Directory]::CreateDirectory($sub)
        $fHere = Join-Path $sub "already-here.pdf"
        $fDel = Join-Path $sub "was-deleted.pdf"
        $fNew = Join-Path $sub "brand-new.pdf"
        [IO.File]::WriteAllText($fHere, "never open me")
        [IO.File]::WriteAllText($fDel, "never open me either")
        [IO.File]::WriteAllText($fNew, "try to open me")
        & $chmodBin.Source 000 $fHere $fDel $fNew

        $canReadLocked = $false
        try { [void][IO.File]::ReadAllBytes($fHere); $canReadLocked = $true } catch { }
        if ($canReadLocked) {
            Write-Host "SKIP  edge-checkfirst - cannot make files unreadable (running as root?)"
        } else {
            $cfState.States["Halden Foods/2026 - Jul 31/Submitted/already-here.pdf"] = "here"
            $cfState.States["Halden Foods/2026 - Jul 31/Submitted/was-deleted.pdf"] = "in_deleted"
            $cfSrv = Start-EdgeFakeBanhall $cfState
            New-TempKit $kit $cfState.Base $cfState.Key 2
            $cfRun = Invoke-KitRun $kit $apps "y`n`n"

            Check "edge-checkfirst: chmod 000 files marked here or in_deleted are skipped without reading, while new reports unreadable" {
                $unreadable = @($cfState.Skips | Where-Object { "$($_.reason)" -eq "unreadable" } | ForEach-Object { "$($_.path)" })
                $inDel = @($cfState.Skips | Where-Object { "$($_.reason)" -eq "in_deleted" } | ForEach-Object { "$($_.path)" })
                $anyHashInCheck = @($cfState.Checked | Where-Object { $null -ne $_.hash }).Count
                (Expect "exit" 0 $cfRun.Exit),
                (Expect "check sent no hashes" 0 $anyHashInCheck),
                (Expect "already there count" $true $cfRun.Text.Contains("Already there: 1")),
                (Expect "here never uploaded" 0 $cfState.Staged.Count),
                (Expect "in_deleted recorded" "Halden Foods/2026 - Jul 31/Submitted/was-deleted.pdf" ($inDel -join "|")),
                (Expect "only new failed unreadable" "Halden Foods/2026 - Jul 31/Submitted/brand-new.pdf" ($unreadable -join "|")) |
                    Where-Object { $_ } | Select-Object -First 1
            }
        }
    } finally {
        try { & $chmodBin.Source -R u+rwX $cfDir 2>$null } catch { }
        if ($cfSrv) { Stop-EdgeFakeBanhall $cfSrv $cfState }
        Remove-Item -LiteralPath $cfDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- edge-refusals: all 11 server refusal codes end-to-end -------------------
$refDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-refusals-" + [Guid]::NewGuid().ToString("N"))
$refState = New-EdgeFakeState
$refSrv = $null
try {
    $apps = Join-Path $refDir "Applications"
    $kit = Join-Path $refDir "kit"
    $sub = Join-Path (Join-Path (Join-Path $apps "Northgate Labs") "2026 - Jul 31") "Submitted"
    [void][IO.Directory]::CreateDirectory($sub)
    $lasting = @("type", "size", "junk", "empty", "path", "path_taken")
    $transient = @("missing", "not_this_batch", "in_use", "bytes_missing", "hash")
    foreach ($code in ($lasting + $transient)) {
        $rel = "Northgate Labs/2026 - Jul 31/Submitted/ref-$code.txt"
        [IO.File]::WriteAllText((Join-Path $sub "ref-$code.txt"), "payload $code")
        $refState.Refusals[$rel] = $code
    }
    $refSrv = Start-EdgeFakeBanhall $refState
    New-TempKit $kit $refState.Base $refState.Key 3
    $r1 = Invoke-KitRun $kit $apps "y`n`n"

    # On run 2, clear refusals so retried transient files now succeed!
    $refState.Refusals.Clear()
    $checkedBefore2 = $refState.Checked.Count
    $stagedBefore2 = $refState.Staged.Count
    $r2 = Invoke-KitRun $kit $apps "y`n`n"

    # On run 3, nothing left to upload. FR-3: the 5 files run 2 filed are
    # logged only as "added", so they are asked about again (no bytes). A
    # "here" answer is not written (it can mean still waiting to be read), so
    # run 4 asks about the same 5 again and sends nothing.
    $checkedBefore3 = $refState.Checked.Count
    $r3 = Invoke-KitRun $kit $apps "`n"
    $checkedBefore4 = $refState.Checked.Count
    $r4 = Invoke-KitRun $kit $apps "`n"

    Check "edge-refusals: full e2e finishes all 6 lasting refusals and retries all 5 transient refusals until they succeed" {
        $retriedPaths = @(@($refState.Checked)[$checkedBefore2..($checkedBefore3 - 1)] | ForEach-Object { "$($_.path)" } | Sort-Object)
        $recheckedPaths = @(@($refState.Checked)[$checkedBefore3..($checkedBefore4 - 1)] | ForEach-Object { "$($_.path)" } | Sort-Object)
        $expectedRetried = @($transient | ForEach-Object { "Northgate Labs/2026 - Jul 31/Submitted/ref-$_.txt" } | Sort-Object)
        (Expect "run1 exit" 0 $r1.Exit),
        (Expect "run2 exit" 0 $r2.Exit),
        (Expect "run2 resumed 6 lasting" $true $r2.Text.Contains("6 file(s) were finished in an earlier run")),
        (Expect "run2 retried exact 5 transient" ($expectedRetried -join "|") ($retriedPaths -join "|")),
        (Expect "run2 staged all 5 transient" 5 ($refState.Staged.Count - $stagedBefore2)),
        (Expect "run3 exit" 0 $r3.Exit),
        (Expect "run3 resumed all 11" $true $r3.Text.Contains("11 file(s) were finished in an earlier run")),
        (Expect "run3 asked again only about the 5 run 2 filed" ($expectedRetried -join "|") ($recheckedPaths -join "|")),
        (Expect "run4 exit" 0 $r4.Exit),
        (Expect "run4 resumed all 11" $true $r4.Text.Contains("11 file(s) were finished in an earlier run")),
        (Expect "run4 asked again about the same 5, sending nothing" 5 ($refState.Checked.Count - $checkedBefore4)) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($refSrv) { Stop-EdgeFakeBanhall $refSrv $refState }
    Remove-Item -LiteralPath $refDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- edge-http: 401, 413, 429, 500, 503, timeouts, non-JSON replies ----------
$httpDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-http-" + [Guid]::NewGuid().ToString("N"))
$httpState = New-EdgeFakeState
$httpSrv = $null
try {
    New-Item -ItemType Directory -Path $httpDir -Force | Out-Null
    $fOne = Join-Path $httpDir "one.pdf"
    [IO.File]::WriteAllText($fOne, "http test bytes")
    $fi = Get-Item -LiteralPath $fOne
    $oneItem = [pscustomobject]@{ File = $fi; Rel = "Halden Foods/2026/one.pdf"; FullName = $fi.FullName; Size = [long]$fi.Length; MtimeMs = (Get-FileMtimeMs $fi); Ext = ".pdf" }

    $httpSrv = Start-EdgeFakeBanhall $httpState
    $base = $httpState.Base
    $key = $httpState.Key

    Check "edge-http: 401 and 503 abort immediately with 1 attempt (no retry) on check, upload-url and stage" {
        $httpState.RouteCalls.Clear()
        Add-RouteFault $httpState "/ingestion/check" 401 '{"error":"revoked"}'
        $c401 = Invoke-CheckFiles $base $key @($oneItem) $null
        $calls401 = [int]$httpState.RouteCalls["/ingestion/check"]

        $httpState.RouteCalls.Clear()
        Add-RouteFault $httpState "/ingestion/check" 503 '{"error":"off"}'
        $c503 = Invoke-CheckFiles $base $key @($oneItem) $null
        $calls503 = [int]$httpState.RouteCalls["/ingestion/check"]

        $httpState.RouteCalls.Clear()
        Add-RouteFault $httpState "/ingestion/upload-url" 401 '{"error":"revoked"}'
        $u401 = Invoke-UploadQueue $base $key "bk" @($oneItem) 1 { param($a,$b,$c,$d,$e) } $null
        $uCalls401 = [int]$httpState.RouteCalls["/ingestion/upload-url"]

        $httpState.RouteCalls.Clear()
        Add-RouteFault $httpState "/ingestion/stage" 503 '{"error":"off"}'
        $s503 = Invoke-UploadQueue $base $key "bk" @($oneItem) 1 { param($a,$b,$c,$d,$e) } $null
        $sCalls503 = [int]$httpState.RouteCalls["/ingestion/stage"]

        (Expect "check 401 aborted" "key" $c401.Aborted),
        (Expect "check 401 1 try" 1 $calls401),
        (Expect "check 503 aborted" "unavailable" $c503.Aborted),
        (Expect "check 503 1 try" 1 $calls503),
        (Expect "upload-url 401 aborted" "key" $u401.Aborted),
        (Expect "upload-url 401 1 try" 1 $uCalls401),
        (Expect "stage 503 aborted" "unavailable" $s503.Aborted),
        (Expect "stage 503 1 try" 1 $sCalls503) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-http: 413 does not retry on check or stage (1 attempt) and fails cleanly" {
        $httpState.RouteCalls.Clear()
        Add-RouteFault $httpState "/ingestion/check" 413 '<html>Payload Too Large</html>' "text/html"
        $c413 = Invoke-CheckFiles $base $key @($oneItem) $null
        $callsCheck = [int]$httpState.RouteCalls["/ingestion/check"]

        $httpState.RouteCalls.Clear()
        Add-RouteFault $httpState "/ingestion/stage" 413 '{"error":"too big"}'
        $script:s413Code = ""
        $q413 = Invoke-UploadQueue $base $key "bk" @($oneItem) 1 { param($it,$o,$code,$det,$b) $script:s413Code = $code } $null
        $callsStage = [int]$httpState.RouteCalls["/ingestion/stage"]

        (Expect "check 413 aborted server" "server" $c413.Aborted),
        (Expect "check 413 1 try" 1 $callsCheck),
        (Expect "stage 413 1 try" 1 $callsStage),
        (Expect "stage 413 marked upload_failed" "upload_failed" $script:s413Code),
        (Expect "stage 413 does not abort queue" "" $q413.Aborted) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-http: transient 429 and 500 recover on retry across check, upload-url, storage upload and stage" {
        $httpState.RouteCalls.Clear()
        Add-RouteFault $httpState "/ingestion/check" 429 '{"error":"slow down"}'
        Add-RouteFault $httpState "/ingestion/check" 500 '<html>Oops</html>' "text/html"
        $chk = Invoke-CheckFiles $base $key @($oneItem) $null
        $chkCalls = [int]$httpState.RouteCalls["/ingestion/check"]

        $httpState.RouteCalls.Clear()
        Add-RouteFault $httpState "/ingestion/upload-url" 429 '{"error":"slow down"}'
        Add-RouteFault $httpState "/upload/*" 429 '{"error":"rate limit"}'
        Add-RouteFault $httpState "/upload/*" 500 '{"error":"storage blip"}'
        Add-RouteFault $httpState "/ingestion/stage" 500 '{"error":"transient"}'
        $script:recOut = ""
        $qRec = Invoke-UploadQueue $base $key "bk" @($oneItem) 1 { param($it,$o,$code,$det,$b) $script:recOut = $o } $null

        (Expect "check recovered" "new" $chk.Mode),
        (Expect "check took 3 attempts" 3 $chkCalls),
        (Expect "queue not aborted" "" $qRec.Aborted),
        (Expect "file eventually added" "added" $script:recOut),
        (Expect "upload-url took 4 calls (1 failed + 3 fresh URLs)" 4 ([int]$httpState.RouteCalls["/ingestion/upload-url"])),
        (Expect "storage upload took 3 tries" 3 ([int]$httpState.RouteCalls["/upload/*"])),
        (Expect "stage took 2 tries" 2 ([int]$httpState.RouteCalls["/ingestion/stage"])) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-http: permanent 429 and 500 exhaust 4 attempts and report failure cleanly" {
        $httpState.RouteCalls.Clear()
        for ($t = 0; $t -lt 4; $t++) { Add-RouteFault $httpState "/ingestion/check" 429 '{"error":"busy"}' }
        $cFail = Invoke-CheckFiles $base $key @($oneItem) $null
        $chkCalls = [int]$httpState.RouteCalls["/ingestion/check"]

        $httpState.RouteCalls.Clear()
        for ($t = 0; $t -lt 4; $t++) { Add-RouteFault $httpState "/ingestion/stage" 500 '{"error":"down"}' }
        $script:pCode = ""
        [void](Invoke-UploadQueue $base $key "bk" @($oneItem) 1 { param($it,$o,$code,$det,$b) $script:pCode = $code } $null)
        $stgCalls = [int]$httpState.RouteCalls["/ingestion/stage"]

        (Expect "check 429 aborted server" "server" $cFail.Aborted),
        (Expect "check tried 4 times" 4 $chkCalls),
        (Expect "stage tried 4 times" 4 $stgCalls),
        (Expect "stage marked upload_failed" "upload_failed" $script:pCode) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-http: Invoke-BanhallApi returns Status 0 cleanly on timeout without throwing" {
        $httpState.StallEvent = New-Object System.Threading.ManualResetEventSlim $false
        Add-RouteFault $httpState "/ingestion/check" 200 '{"results":[]}' "application/json" $true
        $res = Invoke-BanhallApi $base $key "/ingestion/check" ([ordered]@{ files = @() }) 1
        $httpState.StallEvent.Set()
        (Expect "status 0 on timeout" 0 $res.Status),
        (Expect "data null" $true ($null -eq $res.Data)),
        (Expect "error non-empty" $true ($res.Error.Length -gt 0)) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "edge-http: non-JSON HTML 200 and truncated JSON 200 fail cleanly and never mark skips as sent" {
        for ($t = 0; $t -lt 4; $t++) { Add-RouteFault $httpState "/ingestion/skips" 200 '<html><body>Proxy sign-in</body></html>' "text/html" }
        $script:htmlSkipSent = 0
        $rec = Send-ImportSkips $base $key "bk" @(
            [pscustomobject]@{ Path = "Halden Foods/2026/a.png"; Size = 10; Reason = "file_type"; Detail = "extension" }
        ) { param($sent) $script:htmlSkipSent++ }

        for ($t = 0; $t -lt 4; $t++) { Add-RouteFault $httpState "/ingestion/check" 200 '{"results":[{"path":"Halden' "application/json" }
        $chkBad = Invoke-CheckFiles $base $key @($oneItem) $null

        Add-RouteFault $httpState "/upload/*" 200 '<html>Not storage JSON</html>' "text/html"
        $upBad = Send-UploadBytes $fOne ($base + "/upload/html-bad") "application/pdf" 15MB

        (Expect "skips recorded 0 on HTML 200" 0 $rec),
        (Expect "onSent never called on HTML 200" 0 $script:htmlSkipSent),
        (Expect "check fails on truncated JSON 200" "network" $chkBad.Aborted),
        (Expect "storage upload fails on HTML 200" "upload_failed" $upBad.Code) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($httpSrv) { Stop-EdgeFakeBanhall $httpSrv $httpState }
    Remove-Item -LiteralPath $httpDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- edge-limits: batch/count caps (25, 50, 200, 500) ------------------------
$limDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-limits-" + [Guid]::NewGuid().ToString("N"))
$limState = New-EdgeFakeState
$limSrv = $null
try {
    New-Item -ItemType Directory -Path $limDir -Force | Out-Null
    $limSrv = Start-EdgeFakeBanhall $limState
    $base = $limState.Base
    $key = $limState.Key

    # 1001 items -> check batches of 500, 500, 1
    $chkItems = New-Object System.Collections.Generic.List[object]
    for ($i = 1; $i -le 1001; $i++) {
        $chkItems.Add([pscustomobject]@{ Rel = "Halden Foods/2026/f$i.pdf"; Size = 10; MtimeMs = 1000 })
    }
    $chkRes = Invoke-CheckFiles $base $key $chkItems.ToArray() $null

    # 60 files uploaded -> upload-url always 1..25, stage always 1..50
    $upItems = New-Object System.Collections.Generic.List[object]
    for ($i = 1; $i -le 60; $i++) {
        $p = Join-Path $limDir "u$i.txt"
        [IO.File]::WriteAllText($p, "payload $i")
        $fi = Get-Item -LiteralPath $p
        $upItems.Add([pscustomobject]@{ File = $fi; Rel = "Halden Foods/2026/u$i.txt"; FullName = $fi.FullName; Size = [long]$fi.Length; MtimeMs = (Get-FileMtimeMs $fi); Ext = ".txt" })
    }
    $script:limAdded = 0
    $qRes = Invoke-UploadQueue $base $key "uploader-limits" $upItems.ToArray() 5 {
        param($it,$o,$c,$d,$b)
        if ($o -eq "added") { $script:limAdded++ }
    } $null

    # 401 skips -> skip batches of 200, 200, 1
    $skipRows = New-Object System.Collections.Generic.List[object]
    for ($i = 1; $i -le 401; $i++) {
        $skipRows.Add([pscustomobject]@{ Path = "Halden Foods/2026/s$i.png"; Size = 5; Reason = "file_type"; Detail = "extension" })
    }
    $recSkips = Send-ImportSkips $base $key "uploader-limits" $skipRows.ToArray() $null

    Check "edge-limits: check splits at 500, skips at 200, upload-url at 25 and stage at <= 50" {
        $maxCheck = ($limState.CheckBatchSizes | Measure-Object -Maximum).Maximum
        $maxUrl = ($limState.UrlCounts | Measure-Object -Maximum).Maximum
        $minUrl = ($limState.UrlCounts | Measure-Object -Minimum).Minimum
        $maxStage = ($limState.StageBatchSizes | Measure-Object -Maximum).Maximum
        $maxSkip = ($limState.SkipBatchSizes | Measure-Object -Maximum).Maximum
        (Expect "check mode" "new" $chkRes.Mode),
        (Expect "check batch shape" "500,500,1" ($limState.CheckBatchSizes -join ",")),
        (Expect "check max <= 500" $true ($maxCheck -le 500)),
        (Expect "queue ok" "" $qRes.Aborted),
        (Expect "all 60 added" 60 $script:limAdded),
        (Expect "upload-url min >= 1" $true ($minUrl -ge 1)),
        (Expect "upload-url max <= 25" $true ($maxUrl -le 25)),
        (Expect "stage max <= 50" $true ($maxStage -le 50)),
        (Expect "skips recorded" 401 $recSkips),
        (Expect "skip batch shape" "200,200,1" ($limState.SkipBatchSizes -join ",")),
        (Expect "skip max <= 200" $true ($maxSkip -le 200)) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($limSrv) { Stop-EdgeFakeBanhall $limSrv $limState }
    Remove-Item -LiteralPath $limDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- edge-twice: same run started twice (sequential and concurrent) ----------
$twiceDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-twice-" + [Guid]::NewGuid().ToString("N"))
$twiceState = New-EdgeFakeState
$twiceSrv = $null
try {
    $apps = Join-Path $twiceDir "Applications"
    $sub = Join-Path (Join-Path (Join-Path $apps "Okafor Ltd") "2026 - Jul 31") "Submitted"
    [void][IO.Directory]::CreateDirectory($sub)
    [IO.File]::WriteAllText((Join-Path $sub "PD1.pdf"), "pd one bytes")
    [IO.File]::WriteAllText((Join-Path $sub "PD2.pdf"), "pd two bytes")
    [IO.File]::WriteAllText((Join-Path $sub "scan.png"), "img bytes")

    $twiceSrv = Start-EdgeFakeBanhall $twiceState
    $kitSeq = Join-Path $twiceDir "kit-seq"
    New-TempKit $kitSeq $twiceState.Base $twiceState.Key 2
    $seq1 = Invoke-KitRun $kitSeq $apps "y`n`n"
    $chkAfter1 = $twiceState.Checked.Count
    $stgAfter1 = $twiceState.Staged.Count
    $skpAfter1 = $twiceState.Skips.Count
    $seq2 = Invoke-KitRun $kitSeq $apps "`n"

    Check "edge-twice: sequential re-run of the same folder sends zero duplicate files and zero duplicate walk skips" {
        (Expect "run1 exit" 0 $seq1.Exit),
        (Expect "run2 exit" 0 $seq2.Exit),
        # FR-3: the 2 files logged only as "added" are asked about again by
        # path, size and date (no bytes) and stay skipped.
        (Expect "run2 asked again only about the 2 added files" 2 ($twiceState.Checked.Count - $chkAfter1)),
        (Expect "run2 zero stages" 0 ($twiceState.Staged.Count - $stgAfter1)),
        (Expect "run2 zero skips" 0 ($twiceState.Skips.Count - $skpAfter1)) |
            Where-Object { $_ } | Select-Object -First 1
    }

    # Concurrent run test for PowerShell uploader using deterministic server barrier.
    Check "edge-twice: starting banhall-uploader.ps1 twice concurrently blocks the second instance instead of double-uploading" {
        $kitConc = Join-Path $twiceDir "kit-conc-ps"
        New-TempKit $kitConc $twiceState.Base $twiceState.Key 2
        # A fresh kit against a server that has none of these files yet.
        $twiceState.States.Clear()
        $twiceState.Staged.Clear()
        $twiceState.BatchKeys.Clear()
        $twiceState.RouteCalls.Clear()
        $twiceState.ActiveChecks = 0
        $twiceState.MaxConcurrentChecks = 0
        $twiceState.CheckReached = New-Object System.Threading.ManualResetEventSlim $false
        $twiceState.CheckBarrier = New-Object System.Threading.ManualResetEventSlim $false

        $p1 = [PowerShell]::Create()
        [void]$p1.AddScript({
            param($pwsh, $scriptPath, $folder)
            $out = "y`n`n" | & $pwsh -NoProfile -File $scriptPath $folder 2>&1
            return [pscustomobject]@{ Exit = $LASTEXITCODE; Text = (@($out) -join "`n") }
        }).AddArgument($pwshPath).AddArgument((Join-Path $kitConc "banhall-uploader.ps1")).AddArgument($apps)
        $h1 = $p1.BeginInvoke()

        $reached = $twiceState.CheckReached.Wait(5000)
        $run2 = Invoke-KitRun $kitConc $apps "y`n`n"
        $twiceState.CheckBarrier.Set()
        $run1 = @($p1.EndInvoke($h1)) | Select-Object -Last 1
        $p1.Dispose()
        $twiceState.CheckReached = $null
        $twiceState.CheckBarrier = $null

        $uniqueBatches = @($twiceState.BatchKeys | Select-Object -Unique).Count
        (Expect "first run reached check" $true $reached),
        (Expect "first run succeeded" 0 $run1.Exit),
        (Expect "second concurrent run refused" $true ($run2.Exit -ne 0)),
        (Expect "only one batch created" 1 $uniqueBatches),
        (Expect "files staged once, not twice" 2 $twiceState.Staged.Count) |
            Where-Object { $_ } | Select-Object -First 1
    }

    if ($bashForKit) {
        Check "edge-twice: starting banhall-uploader.sh twice concurrently blocks the second instance instead of double-uploading" {
            $kitConcSh = Join-Path $twiceDir "kit-conc-sh"
            New-Item -ItemType Directory -Path $kitConcSh -Force | Out-Null
            $shText = (Get-Content -LiteralPath (Join-Path $kitDir "banhall-uploader.sh") -Raw).Replace('  https://*) : ;;', '  http*) : ;;')
            [IO.File]::WriteAllText((Join-Path $kitConcSh "banhall-uploader.sh"), $shText)
            [IO.File]::WriteAllText((Join-Path $kitConcSh "uploader-config.json"), "{`n  ""url"": ""$($twiceState.Base)"",`n  ""key"": ""$($twiceState.Key)"",`n  ""root"": """",`n  ""parallel"": 2`n}`n")

            # A fresh kit against a server that has none of these files yet.
            $twiceState.States.Clear()
            $twiceState.Staged.Clear()
            $twiceState.BatchKeys.Clear()
            $twiceState.RouteCalls.Clear()
            $twiceState.ActiveChecks = 0
            $twiceState.MaxConcurrentChecks = 0
            $twiceState.CheckReached = New-Object System.Threading.ManualResetEventSlim $false
            $twiceState.CheckBarrier = New-Object System.Threading.ManualResetEventSlim $false

            $p1 = [PowerShell]::Create()
            [void]$p1.AddScript({
                param($bashPath, $scriptPath, $folder)
                $env:RETRY_UNIT = "0"
                $out = "y`n`n" | & $bashPath $scriptPath $folder 2>&1
                return [pscustomobject]@{ Exit = $LASTEXITCODE; Text = (@($out) -join "`n") }
            }).AddArgument($bashForKit.Source).AddArgument((Join-Path $kitConcSh "banhall-uploader.sh")).AddArgument($apps)
            $h1 = $p1.BeginInvoke()

            $reached = $twiceState.CheckReached.Wait(5000)
            $env:RETRY_UNIT = "0"
            $out2 = "y`n`n" | & $bashForKit.Source (Join-Path $kitConcSh "banhall-uploader.sh") $apps 2>&1
            $exit2 = $LASTEXITCODE
            Remove-Item Env:RETRY_UNIT -ErrorAction SilentlyContinue
            $twiceState.CheckBarrier.Set()
            $run1 = @($p1.EndInvoke($h1)) | Select-Object -Last 1
            $p1.Dispose()
            $twiceState.CheckReached = $null
            $twiceState.CheckBarrier = $null

            $uniqueBatches = @($twiceState.BatchKeys | Select-Object -Unique).Count
            (Expect "first run reached check" $true $reached),
            (Expect "first run succeeded" 0 $run1.Exit),
            (Expect "second concurrent run refused" $true ($exit2 -ne 0)),
            (Expect "only one batch created" 1 $uniqueBatches),
            (Expect "files staged once, not twice" 2 $twiceState.Staged.Count) |
                Where-Object { $_ } | Select-Object -First 1
        }
    }
} finally {
    if ($twiceSrv) { Stop-EdgeFakeBanhall $twiceSrv $twiceState }
    Remove-Item -LiteralPath $twiceDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- edge-scale20k: 20,000 files (time, memory, nothing quadratic, >10k split)
$scaleDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-scale20k-" + [Guid]::NewGuid().ToString("N"))
$scaleState = New-EdgeFakeState
$scaleState.RecordDetails = $false
$scaleSrv = $null
try {
    $apps20k = Join-Path $scaleDir "Applications"
    [void][IO.Directory]::CreateDirectory($apps20k)
    for ($c = 0; $c -lt 200; $c++) {
        $d = Join-Path (Join-Path (Join-Path $apps20k ("Company $c")) "2026 - Jul 31") "Submitted"
        [void][IO.Directory]::CreateDirectory($d)
        for ($f = 0; $f -lt 100; $f++) {
            [IO.File]::WriteAllText((Join-Path $d "doc-$f.pdf"), "x")
        }
    }
    $scaleSrv = Start-EdgeFakeBanhall $scaleState

    Check "edge-scale20k: 20,000 real files walk, label, company-tally, resume-filter, check (40x500) and skip-send (51x200) linearly with bounded memory" {
        [GC]::Collect()
        $memBefore = [GC]::GetTotalMemory($true)
        $sw = [Diagnostics.Stopwatch]::StartNew()

        $scan = Get-UploadCandidates $apps20k (Get-AllowedExtensions)
        $rootLen = $apps20k.Length
        $rels = New-Object System.Collections.Generic.List[string] $scan.Candidates.Count
        $items = New-Object System.Collections.Generic.List[object] $scan.Candidates.Count
        foreach ($f in $scan.Candidates) {
            $rel = ($f.FullName.Substring($rootLen).TrimStart("\", "/") -replace "\\", "/")
            $rels.Add($rel)
            $items.Add([pscustomobject]@{ Rel = $rel; Size = [long]$f.Length; MtimeMs = (Get-FileMtimeMs $f) })
        }
        $labels = @(Get-LabelLines $rels)
        $companies = @(Get-CompanyFolders $rels)

        # Resume log with 20,000 entries
        $srvUrl = "https://halden.convex.site"
        $rLines = New-Object System.Collections.Generic.List[string] 20000
        for ($i = 0; $i -lt 20000; $i++) {
            $rLines.Add(('{"path":"Company ' + ($i % 200) + '/2026 - Jul 31/Submitted/doc-' + [int][Math]::Floor($i / 200) + '.pdf","size":1,"mtime":1000,"outcome":"added","server":"' + $srvUrl + '"}'))
        }
        $doneKeys = Read-ResumeKeys $rLines $srvUrl

        # 20,000 items through Invoke-CheckFiles (40 batches of 500)
        $chk = Invoke-CheckFiles $scaleState.Base $scaleState.Key $items.ToArray() $null

        # 10,005 skips through Send-ImportSkips (51 batches of 200)
        $manySkips = New-Object System.Collections.Generic.List[object] 10005
        for ($i = 0; $i -lt 10005; $i++) {
            $manySkips.Add([pscustomobject]@{ Path = "Company $($i % 200)/2026 - Jul 31/scan-$i.png"; Size = 10; Reason = "file_type"; Detail = "extension" })
        }
        $sentSkipsCount = Send-ImportSkips $scaleState.Base $scaleState.Key "uploader-20k" $manySkips.ToArray() $null

        $sw.Stop()
        [GC]::Collect()
        $memAfter = [GC]::GetTotalMemory($true)
        $memDeltaMb = [Math]::Round(($memAfter - $memBefore) / 1MB, 1)

        (Expect "walked 20000" 20000 $scan.Walked),
        (Expect "candidates 20000" 20000 $scan.Candidates.Count),
        (Expect "companies 200" 200 $companies.Count),
        (Expect "labels capped at 5 + tail" 6 $labels.Count),
        (Expect "resume keys 20000" 20000 $doneKeys.Count),
        (Expect "check mode new" "new" $chk.Mode),
        (Expect "check 40 batches of 500" 40 $scaleState.CheckBatchSizes.Count),
        (Expect "check max batch 500" 500 (($scaleState.CheckBatchSizes | Measure-Object -Maximum).Maximum)),
        (Expect "skips recorded 10005" 10005 $sentSkipsCount),
        (Expect "skips 51 batches" 51 $scaleState.SkipBatchSizes.Count),
        (Expect "skips max batch 200" 200 (($scaleState.SkipBatchSizes | Measure-Object -Maximum).Maximum)),
        (Expect "completed under 45s (got $($sw.ElapsedMilliseconds)ms)" $true ($sw.ElapsedMilliseconds -lt 45000)),
        (Expect "memory growth under 250 MB (got ${memDeltaMb}MB)" $true ($memDeltaMb -lt 250)) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($scaleSrv) { Stop-EdgeFakeBanhall $scaleSrv $scaleState }
    Remove-Item -LiteralPath $scaleDir -Recurse -Force -ErrorAction SilentlyContinue
}

# ============================================================================
# Fix round 2: folders the walk cannot open, reads that hang, the resume log
# and the one-run lock
# ============================================================================

# --- F4: a folder the walk cannot open is listed, never lost ----------------
Check "walk-errors: a denied folder and a path over 260 characters become unreadable skips with a plain detail" {
    $root = "C:\Users\Dana Whitlock\OneDrive\Applications"
    $denied = New-Object Management.Automation.ErrorRecord ((New-Object UnauthorizedAccessException "Access to the path 'C:\Users\Dana Whitlock\OneDrive\Applications\Halden Foods\2026 - Jul 31\Locked' is denied.")),
        "DirUnauthorizedAccessError", ([Management.Automation.ErrorCategory]::PermissionDenied), "C:\Users\Dana Whitlock\OneDrive\Applications\Halden Foods\2026 - Jul 31\Locked"
    $tooLong = New-Object Management.Automation.ErrorRecord ((New-Object IO.PathTooLongException "The specified path, file name, or both are too long.")),
        "DirIOError", ([Management.Automation.ErrorCategory]::ReadError), "C:\Users\Dana Whitlock\OneDrive\Applications\Cedarline Systems\2025 - Mar 31\Deep"
    $noTarget = New-Object Management.Automation.ErrorRecord ((New-Object IO.IOException "The cloud file provider is not running.")),
        "DirIOError", ([Management.Automation.ErrorCategory]::ReadError), $null
    $skips = (Get-WalkErrorSkips @($denied, $tooLong, $denied, $noTarget) $root "").ToArray()
    (Expect "one skip per folder, repeats dropped" 3 $skips.Count),
    (Expect "denied path is relative" "Halden Foods/2026 - Jul 31/Locked" $skips[0].Path),
    (Expect "denied reason" "unreadable" $skips[0].Reason),
    (Expect "denied detail" "folder or file could not be opened: access denied" $skips[0].Detail),
    (Expect "no size" $null $skips[0].Size),
    (Expect "long path detail names 260" $true ("$($skips[1].Detail)".Contains("over 260 characters"))),
    (Expect "no target still listed" $true ("$($skips[2].Path)".StartsWith("(a folder under"))),
    (Expect "no target keeps the message" $true ("$($skips[2].Detail)".Contains("cloud file provider"))) |
        Where-Object { $_ } | Select-Object -First 1
}

$weDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-walkerr-" + [Guid]::NewGuid().ToString("N"))
$weState = New-EdgeFakeState
$weSrv = $null
$weChmod = Get-Command chmod -ErrorAction SilentlyContinue
if (-not $weChmod) {
    Write-Host "SKIP  walk-errors full run - chmod not available on this host"
} else {
    try {
        $apps = Join-Path $weDir "Applications"
        $kit = Join-Path $weDir "kit"
        $year = Join-Path (Join-Path $apps "Halden Foods") "2026 - Jul 31"
        $locked = Join-Path $year "Locked"
        [void][IO.Directory]::CreateDirectory($locked)
        [IO.File]::WriteAllText((Join-Path $year "PD final.pdf"), "open pd")
        [IO.File]::WriteAllText((Join-Path $locked "hidden.pdf"), "locked pd")
        & $weChmod.Source 000 $locked
        $lockedReadable = $true
        try { [void][IO.Directory]::GetFiles($locked) } catch { $lockedReadable = $false }
        if ($lockedReadable) {
            Write-Host "SKIP  walk-errors full run - cannot make a folder unreadable (running as root?)"
        } else {
            $weSrv = Start-EdgeFakeBanhall $weState
            New-TempKit $kit $weState.Base $weState.Key 2
            $run = Invoke-KitRun $kit $apps "y`n`n"
            & $weChmod.Source 755 $locked
            Check "walk-errors full run: the locked folder is in skipped-files.csv and Banhall's skips, with a one-line count" {
                $csvPath = Join-Path $kit "skipped-files.csv"
                $csv = ""
                if (Test-Path -LiteralPath $csvPath) { $csv = Get-Content -LiteralPath $csvPath -Raw }
                $sent = @($weState.Skips | Where-Object { "$($_.path)" -eq "Halden Foods/2026 - Jul 31/Locked" })
                (Expect "exit 0" 0 $run.Exit),
                (Expect "warned before the question" $true $run.Text.Contains("1 folder(s) or file(s) could not be opened")),
                (Expect "count in the summary" $true $run.Text.Contains("Folders or files that could not be opened: 1")),
                (Expect "csv row" $true $csv.Contains('"Halden Foods/2026 - Jul 31/Locked",,"Could not be read on this computer",unreadable,')),
                (Expect "sent to Banhall once" 1 $sent.Count),
                (Expect "sent reason" "unreadable" "$($sent[0].reason)"),
                (Expect "the open file still went" 1 @($weState.Staged).Count) |
                    Where-Object { $_ } | Select-Object -First 1
            }
        }
    } finally {
        if ($weChmod) { try { & $weChmod.Source -R 755 $weDir 2>$null } catch { } }
        if ($weSrv) { Stop-EdgeFakeBanhall $weSrv $weState }
        Remove-Item -LiteralPath $weDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- F11: a read that hangs is listed as read_failed and the run moves on ---
Check "read-limit: Get-WorkerTimeout tells a hung read from a slow upload" {
    $script:BanhallReadLimitSec = 10
    $script:BanhallUploadLimitSec = 20
    try {
        $t0 = [DateTime]::UtcNow
        $reading = [pscustomobject]@{ Started = $t0; Mark = [hashtable]::Synchronized(@{}) }
        $read = [hashtable]::Synchronized(@{}); $read["ReadDone"] = $t0.AddSeconds(5)
        $uploading = [pscustomobject]@{ Started = $t0; Mark = $read }
        (Expect "reading, in time" "" (Get-WorkerTimeout $reading $t0.AddSeconds(9))),
        (Expect "reading, too long" "read" (Get-WorkerTimeout $reading $t0.AddSeconds(10))),
        (Expect "read, uploading in time" "" (Get-WorkerTimeout $uploading $t0.AddSeconds(24))),
        (Expect "read, upload too long" "upload" (Get-WorkerTimeout $uploading $t0.AddSeconds(25))) |
            Where-Object { $_ } | Select-Object -First 1
    } finally {
        $script:BanhallReadLimitSec = $null
        $script:BanhallUploadLimitSec = $null
    }
}

$rlDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-readlimit-" + [Guid]::NewGuid().ToString("N"))
$rlState = New-EdgeFakeState
$rlSrv = $null
$mkfifo = Get-Command mkfifo -ErrorAction SilentlyContinue
if (-not $mkfifo) {
    Write-Host "SKIP  read-limit queue - mkfifo not available on this host"
} else {
    $fifos = New-Object System.Collections.Generic.List[string]
    try {
        [void][IO.Directory]::CreateDirectory($rlDir)
        $rlSrv = Start-EdgeFakeBanhall $rlState
        # A FIFO with no writer blocks a read the way a paused OneDrive does.
        $mkItem = {
            param([string]$name, [bool]$hang)
            $p = Join-Path $rlDir $name
            if ($hang) { & $mkfifo.Source $p; $fifos.Add($p) } else { [IO.File]::WriteAllText($p, "bytes of $name") }
            return [pscustomobject]@{ File = $null; Rel = "Halden Foods/2026 - Jul 31/$name"; FullName = $p; Size = [long]20; MtimeMs = [long]1000; Ext = ".pdf" }
        }
        $items = @((& $mkItem "stuck.pdf" $true), (& $mkItem "fine-1.pdf" $false), (& $mkItem "fine-2.pdf" $false))
        $script:BanhallReadLimitSec = 1
        $script:rlOut = New-Object System.Collections.Generic.List[string]
        $sw = [Diagnostics.Stopwatch]::StartNew()
        $q1 = Invoke-UploadQueue $rlState.Base $rlState.Key "uploader-readlimit" $items 2 {
            param($it, $o, $c, $d, $b)
            $script:rlOut.Add(("{0}|{1}|{2}|{3}" -f $it.Rel, $o, $c, $d))
        } $null
        $sw.Stop()
        $stuckLine = @($script:rlOut | Where-Object { $_.StartsWith("Halden Foods/2026 - Jul 31/stuck.pdf|") })
        $added = @($script:rlOut | Where-Object { $_ -like "*|added||" }).Count

        # Every read hangs (OneDrive paused): the run stops as stalled instead
        # of waiting on file after file.
        $stuckItems = @((& $mkItem "p1.pdf" $true), (& $mkItem "p2.pdf" $true), (& $mkItem "p3.pdf" $true), (& $mkItem "p4.pdf" $true), (& $mkItem "p5.pdf" $true))
        $script:rlOut2 = New-Object System.Collections.Generic.List[string]
        $q2 = Invoke-UploadQueue $rlState.Base $rlState.Key "uploader-readlimit-2" $stuckItems 2 {
            param($it, $o, $c, $d, $b)
            $script:rlOut2.Add(("{0}|{1}" -f $it.Rel, $c))
        } $null

        # Hung reads mixed with good ones never stall three in a row, but each
        # one leaves a thread behind: past the abandon limit the run stops.
        $mixed = @((& $mkItem "m1.pdf" $true), (& $mkItem "ok-1.pdf" $false), (& $mkItem "m2.pdf" $true), (& $mkItem "ok-2.pdf" $false),
            (& $mkItem "m3.pdf" $true), (& $mkItem "ok-3.pdf" $false), (& $mkItem "m4.pdf" $true), (& $mkItem "ok-4.pdf" $false))
        $script:BanhallAbandonLimit = 2
        $script:rlOut3 = New-Object System.Collections.Generic.List[string]
        try {
            $q3 = Invoke-UploadQueue $rlState.Base $rlState.Key "uploader-readlimit-3" $mixed 1 {
                param($it, $o, $c, $d, $b)
                $script:rlOut3.Add(("{0}|{1}" -f $it.Rel, $c))
            } $null
        } finally {
            $script:BanhallAbandonLimit = $null
        }

        Check "read-limit queue: a hung read is listed as read_failed after the limit while the other files go through" {
            (Expect "queue not stopped" "" $q1.Aborted),
            (Expect "two files added" 2 $added),
            (Expect "stuck file reported once" 1 $stuckLine.Count),
            (Expect "stuck file is read_failed" $true ("$($stuckLine[0])".Contains("|skipped|read_failed|reading it took over"))),
            (Expect "finished within 20 s (got $($sw.ElapsedMilliseconds) ms)" $true ($sw.ElapsedMilliseconds -lt 20000)) |
                Where-Object { $_ } | Select-Object -First 1
        }
        Check "read-limit queue: a run that abandons too many hung reads stops as stalled even with good files in between (review P3-3)" {
            $failedReads = @($script:rlOut3 | Where-Object { $_.EndsWith("|read_failed") }).Count
            (Expect "stopped as stalled" "stalled" $q3.Aborted),
            (Expect "detail names the abandoned files" $true ("$($q3.Detail)" -like "*could not be read or sent in time*")),
            (Expect "two reads abandoned" 2 $failedReads),
            (Expect "the rest left for the next run" $true ($script:rlOut3.Count -lt $mixed.Count)) |
                Where-Object { $_ } | Select-Object -First 1
        }
        Check "read-limit queue: reads that all hang stop the run as stalled and leave the rest for the next run" {
            $failedReads = @($script:rlOut2 | Where-Object { $_.EndsWith("|read_failed") }).Count
            (Expect "stopped as stalled" "stalled" $q2.Aborted),
            (Expect "at least 3 reads timed out" $true ($failedReads -ge 3)),
            (Expect "not every file was tried" $true ($failedReads -lt 5)) |
                Where-Object { $_ } | Select-Object -First 1
        }
    } finally {
        $script:BanhallReadLimitSec = $null
        # Give each abandoned read a writer so its thread can finish. The
        # writer runs in a shell that gives up after a second: opening a FIFO
        # nobody reads would block this harness instead.
        $shBin = Get-Command sh -ErrorAction SilentlyContinue
        foreach ($f in $fifos) {
            if ($shBin) { & $shBin.Source -c 'printf x > "$1" & w=$!; sleep 1; kill $w 2>/dev/null; wait $w 2>/dev/null; exit 0' fifo-writer $f }
        }
        if ($rlSrv) { Stop-EdgeFakeBanhall $rlSrv $rlState }
        Remove-Item -LiteralPath $rlDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- F6: the resume log skips a file only while its size and date match ----
$rsDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-resume-changed-" + [Guid]::NewGuid().ToString("N"))
$rsState = New-EdgeFakeState
$rsSrv = $null
try {
    $apps = Join-Path $rsDir "Applications"
    $kit = Join-Path $rsDir "kit"
    $sub = Join-Path (Join-Path (Join-Path $apps "Northgate Labs") "2026 - Jul 31") "Submitted"
    [void][IO.Directory]::CreateDirectory($sub)
    $pd = Join-Path $sub "PD final.pdf"
    [IO.File]::WriteAllText($pd, "first bytes")
    [IO.File]::WriteAllText((Join-Path $sub "notes.txt"), "kept as is")
    $rsSrv = Start-EdgeFakeBanhall $rsState
    New-TempKit $kit $rsState.Base $rsState.Key 2
    $r1 = Invoke-KitRun $kit $apps "y`n`n"
    $checkedAfter1 = $rsState.Checked.Count
    $stagedAfter1 = $rsState.Staged.Count
    # Same path, new date: Banhall answers "changed" for it, so it goes again.
    (Get-Item -LiteralPath $pd).LastWriteTimeUtc = [DateTime]::UtcNow.AddMinutes(-5)
    $rsState.States["Northgate Labs/2026 - Jul 31/Submitted/PD final.pdf"] = "changed"
    $r2 = Invoke-KitRun $kit $apps "y`n`n"
    Check "resume: a logged file whose date changed is asked about and sent again; an unchanged one is skipped without its bytes" {
        $asked = @($rsState.Checked | Select-Object -Skip $checkedAfter1 | ForEach-Object { "$($_.path)" })
        $sentAgain = @($rsState.Staged | Select-Object -Skip $stagedAfter1 | ForEach-Object { "$($_.path)" })
        (Expect "run 1 exit" 0 $r1.Exit),
        (Expect "run 1 sent both" 2 $stagedAfter1),
        (Expect "run 2 exit" 0 $r2.Exit),
        (Expect "run 2 skipped the unchanged file" $true $r2.Text.Contains("1 file(s) were finished in an earlier run")),
        # FR-3: the unchanged file, logged only as "added", is asked about
        # again (no bytes) and stays skipped; the changed one goes through
        # the usual check.
        (Expect "run 2 asked again about the added file, then the changed one" "Northgate Labs/2026 - Jul 31/Submitted/notes.txt|Northgate Labs/2026 - Jul 31/Submitted/PD final.pdf" ($asked -join "|")),
        (Expect "run 2 sent it again" "Northgate Labs/2026 - Jul 31/Submitted/PD final.pdf" ($sentAgain -join "|")) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($rsSrv) { Stop-EdgeFakeBanhall $rsSrv $rsState }
    Remove-Item -LiteralPath $rsDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- G-D2: the one-run lock -------------------------------------------------
Check "run-lock: the lock lives in the temp folder, one per kit folder, the same whatever the case (review P3-4)" {
    $kitA = Join-Path ([IO.Path]::GetTempPath()) "Banhall Kit [2026]"
    $kitB = Join-Path ([IO.Path]::GetTempPath()) "Banhall Kit B"
    $a1 = Get-RunLockPath $kitA
    $a2 = Get-RunLockPath ($kitA.ToUpperInvariant() + [IO.Path]::DirectorySeparatorChar)
    $b = Get-RunLockPath $kitB
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd("\", "/")
    (Expect "in the temp folder" $true ([IO.Path]::GetFullPath((Split-Path -Parent $a1)).TrimEnd("\", "/") -eq $tempRoot)),
    (Expect "not in the kit folder" $false ($a1.StartsWith($kitA))),
    (Expect "same kit, same lock" $a1 $a2),
    (Expect "other kit, other lock" $true ($a1 -ne $b)) |
        Where-Object { $_ } | Select-Object -First 1
}

Check "run-lock: a second open is busy while the first holds it, and free once it is let go" {
    $lockDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-lock-" + [Guid]::NewGuid().ToString("N"))
    [void][IO.Directory]::CreateDirectory($lockDir)
    $lockPath = Join-Path $lockDir ".uploader-running"
    try {
        $first = Open-RunLock $lockPath
        $second = Open-RunLock $lockPath
        if ($first.Stream) { $first.Stream.Dispose() }
        # A lock file left behind by a run that ended is no lock.
        $third = Open-RunLock $lockPath
        if ($third.Stream) { $third.Stream.Dispose() }
        (Expect "first holds it" $false $first.Busy),
        (Expect "first has a stream" $true ($null -ne $first.Stream)),
        (Expect "second is busy" $true $second.Busy),
        (Expect "left-behind file is free" $false $third.Busy),
        (Expect "left-behind file is taken" $true ($null -ne $third.Stream)) |
            Where-Object { $_ } | Select-Object -First 1
    } finally {
        Remove-Item -LiteralPath $lockDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# ============================================================================
# Break the fixes (second swarm round)
# ============================================================================
# Adversarial tests targeting regressions, incomplete fixes, and interactions
# across the round 1 and round 2 uploader fixes. PowerShell 5.1 compatible.

# --- break-fixes: bracketed kit folder full lifecycle -----------------------
$brkBracketDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-brk-bracket-" + [Guid]::NewGuid().ToString("N"))
$brkBracketState = New-EdgeFakeState
$brkBracketSrv = $null
try {
    $kitBracket = Join-Path $brkBracketDir "Banhall Kit [2026]"
    $appsBracket = Join-Path $brkBracketDir "Applications [2026]"
    $subBracket = Join-Path (Join-Path (Join-Path $appsBracket "Halden Foods [CA]") "2026 - Jul 31") "Submitted"
    [void][IO.Directory]::CreateDirectory($subBracket)
    [IO.File]::WriteAllText((Join-Path $subBracket "PD [final].pdf"), "bracketed pd bytes")
    [IO.File]::WriteAllText((Join-Path $subBracket "scan [1].png"), "bracketed png bytes")

    $brkBracketSrv = Start-EdgeFakeBanhall $brkBracketState
    New-TempKit $kitBracket $brkBracketState.Base $brkBracketState.Key 2

    # Run 1 with explicit folder arg: upload, write log, csv, resume, sent-skips.
    $rBrk1 = Invoke-KitRun $kitBracket $appsBracket "y`n`n"
    $checkedAfter1 = $brkBracketState.Checked.Count
    $stagedAfter1 = $brkBracketState.Staged.Count
    $skipsAfter1 = $brkBracketState.Skips.Count

    # Run 2 without $Paths (remembered root in config) to exercise Save-Root with -LiteralPath.
    $cfgPath = Join-Path $kitBracket "uploader-config.json"
    $cfgObj = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
    $cfgObj.root = $appsBracket
    $cfgObj | ConvertTo-Json | Set-Content -LiteralPath $cfgPath -Encoding UTF8
    $out2 = "y`n`n" | & $pwshPath -NoProfile -File (Join-Path $kitBracket "banhall-uploader.ps1") 2>&1
    $exit2 = $LASTEXITCODE
    $text2 = (@($out2) -join "`n")

    Check "break-fixes: bracketed kit folder runs a full upload, writes log/csv/resume/sent-skips, saves root and resumes cleanly" {
        $logExists = Test-Path -LiteralPath (Join-Path $kitBracket "upload-log.txt")
        $csvExists = Test-Path -LiteralPath (Join-Path $kitBracket "skipped-files.csv")
        $doneExists = Test-Path -LiteralPath (Join-Path $kitBracket (Get-ResumeLogName $brkBracketState.Base))
        $sentExists = Test-Path -LiteralPath (Join-Path $kitBracket (Get-SentSkipsLogName $brkBracketState.Base))
        $savedCfg = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
        (Expect "run1 exit" 0 $rBrk1.Exit),
        (Expect "run1 staged bracketed pdf" "Halden Foods [CA]/2026 - Jul 31/Submitted/PD [final].pdf" "$($brkBracketState.Staged[0].path)"),
        (Expect "log written in bracketed kit" $true $logExists),
        (Expect "csv written in bracketed kit" $true $csvExists),
        (Expect "resume log written in bracketed kit" $true $doneExists),
        (Expect "sent-skips log written in bracketed kit" $true $sentExists),
        (Expect "run2 exit" 0 $exit2),
        (Expect "run2 saved root to bracketed config" $appsBracket "$($savedCfg.root)"),
        # FR-3: the file logged only as "added" is asked about again (no bytes).
        (Expect "run2 asked again only about the added file" 1 ($brkBracketState.Checked.Count - $checkedAfter1)),
        (Expect "run2 staged nothing" 0 ($brkBracketState.Staged.Count - $stagedAfter1)),
        (Expect "run2 resent no walk skips" 0 ($brkBracketState.Skips.Count - $skipsAfter1)),
        (Expect "run2 reported resumed" $true $text2.Contains("1 file(s) were finished in an earlier run")) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($brkBracketSrv) { Stop-EdgeFakeBanhall $brkBracketSrv $brkBracketState }
    Remove-Item -LiteralPath $brkBracketDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- break-fixes: run lock edge cases ---------------------------------------
Check "break-fixes: Get-RunLockPath resolves relative paths and two distinct kit folders can lock concurrently" {
    $lockBase = Join-Path ([IO.Path]::GetTempPath()) ("banhall-brk-lock-" + [Guid]::NewGuid().ToString("N"))
    $kit1 = Join-Path $lockBase "kit-one"
    $kit2 = Join-Path $lockBase "kit-two"
    $missingParent = Join-Path (Join-Path $lockBase "no-such-dir") "sub.lock"
    [void][IO.Directory]::CreateDirectory($kit1)
    [void][IO.Directory]::CreateDirectory($kit2)
    $l1 = $null; $l2 = $null
    try {
        $relKit1 = Join-Path (Join-Path $kit1 "..") "kit-one"
        $pAbs = Get-RunLockPath $kit1
        $pRel = Get-RunLockPath $relKit1
        $pTwo = Get-RunLockPath $kit2
        $l1 = Open-RunLock $pAbs
        $l2 = Open-RunLock $pTwo
        $missingRes = Open-RunLock $missingParent
        (Expect "relative path resolves to same lock" $pAbs $pRel),
        (Expect "distinct kits get distinct locks" $true ($pAbs -ne $pTwo)),
        (Expect "kit1 acquired" $false $l1.Busy),
        (Expect "kit2 acquired alongside kit1" $false $l2.Busy),
        (Expect "kit2 holds a stream" $true ($null -ne $l2.Stream)),
        (Expect "missing parent is not reported busy" $false $missingRes.Busy),
        (Expect "missing parent returns null stream" $true ($null -eq $missingRes.Stream)) |
            Where-Object { $_ } | Select-Object -First 1
    } finally {
        if ($l1 -and $l1.Stream) { $l1.Stream.Dispose() }
        if ($l2 -and $l2.Stream) { $l2.Stream.Dispose() }
        Remove-Item -LiteralPath (Get-RunLockPath $kit1) -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Get-RunLockPath $kit2) -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $lockBase -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- break-fixes: abandon limit, upload timeout and stall interactions ------
Check "break-fixes: Get-AbandonLimit enforces floor of 12 and 4x workers above 3, and honors BanhallAbandonLimit" {
    try {
        $script:BanhallAbandonLimit = $null
        $w1 = Get-AbandonLimit 1
        $w2 = Get-AbandonLimit 2
        $w3 = Get-AbandonLimit 3
        $w4 = Get-AbandonLimit 4
        $w5 = Get-AbandonLimit 5
        $w6 = Get-AbandonLimit 6
        $script:BanhallAbandonLimit = 5
        $ov = Get-AbandonLimit 6
        (Expect "workers 1" 12 $w1),
        (Expect "workers 2" 12 $w2),
        (Expect "workers 3" 12 $w3),
        (Expect "workers 4" 16 $w4),
        (Expect "workers 5" 20 $w5),
        (Expect "workers 6" 24 $w6),
        (Expect "override" 5 $ov) |
            Where-Object { $_ } | Select-Object -First 1
    } finally {
        $script:BanhallAbandonLimit = $null
    }
}

$brkToDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-brk-timeout-" + [Guid]::NewGuid().ToString("N"))
$brkToState = New-EdgeFakeState
$brkToSrv = $null
try {
    [void][IO.Directory]::CreateDirectory($brkToDir)
    $fRec = Join-Path $brkToDir "recover.pdf"
    $fPerm = Join-Path $brkToDir "perm-slow.pdf"
    [IO.File]::WriteAllText($fRec, "bytes that recover on retry")
    [IO.File]::WriteAllText($fPerm, "bytes whose upload always stalls")
    $fiRec = Get-Item -LiteralPath $fRec
    $fiPerm = Get-Item -LiteralPath $fPerm
    $itRec = [pscustomobject]@{ File = $fiRec; Rel = "Halden Foods/2026 - Jul 31/recover.pdf"; FullName = $fiRec.FullName; Size = [long]$fiRec.Length; MtimeMs = (Get-FileMtimeMs $fiRec); Ext = ".pdf" }
    $itPerm = [pscustomobject]@{ File = $fiPerm; Rel = "Halden Foods/2026 - Jul 31/perm-slow.pdf"; FullName = $fiPerm.FullName; Size = [long]$fiPerm.Length; MtimeMs = (Get-FileMtimeMs $fiPerm); Ext = ".pdf" }

    $brkToSrv = Start-EdgeFakeBanhall $brkToState
    $script:BanhallReadLimitSec = 10
    $script:BanhallUploadLimitSec = 0.4
    $script:BanhallAbandonLimit = 10

    # First upload attempt stalls past upload limit; retry gets fresh URL and succeeds.
    $brkToState.StallEvent = New-Object System.Threading.ManualResetEventSlim $false
    Add-RouteFault $brkToState "/upload/*" 200 '{"storageId":"too-late"}' "application/json" $true
    $script:brkRecDone = @()
    $qRec = Invoke-UploadQueue $brkToState.Base $brkToState.Key "uploader-brk-rec" @($itRec) 1 {
        param($it, $o, $c, $d, $b)
        $script:brkRecDone += [pscustomobject]@{ Outcome = $o; Code = $c; Detail = $d; Bytes = $b }
    } $null
    $brkToState.StallEvent.Set()

    Check "break-fixes: upload timeout retries with a fresh URL and recovers when a later attempt succeeds" {
        (Expect "queue not aborted" "" $qRec.Aborted),
        (Expect "reported once" 1 $script:brkRecDone.Count),
        (Expect "outcome added" "added" $script:brkRecDone[0].Outcome),
        (Expect "staged once" 1 $brkToState.Staged.Count) |
            Where-Object { $_ } | Select-Object -First 1
    }

    $brkToState.StallEvent = New-Object System.Threading.ManualResetEventSlim $false
    for ($t = 0; $t -lt 4; $t++) { Add-RouteFault $brkToState "/upload/*" 200 '{"storageId":"too-late"}' "application/json" $true }
    $script:brkPermDone = @()
    $qPerm = Invoke-UploadQueue $brkToState.Base $brkToState.Key "uploader-brk-perm" @($itPerm) 1 {
        param($it, $o, $c, $d, $b)
        $script:brkPermDone += [pscustomobject]@{ Outcome = $o; Code = $c; Detail = $d; Bytes = $b }
    } $null
    $brkToState.StallEvent.Set()

    Check "break-fixes: upload timeout exhausting all 4 attempts still reports bytesRead > 0 so online-only OneDrive space is freed" {
        (Expect "reported once" 1 $script:brkPermDone.Count),
        (Expect "code upload_failed" "upload_failed" $script:brkPermDone[0].Code),
        (Expect "detail upload took too long" "the upload took too long" $script:brkPermDone[0].Detail),
        (Expect "bytesRead reflects hydrated file size" $fiPerm.Length ([long]$script:brkPermDone[0].Bytes)) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    $script:BanhallReadLimitSec = $null
    $script:BanhallUploadLimitSec = $null
    $script:BanhallAbandonLimit = $null
    if ($brkToSrv) { Stop-EdgeFakeBanhall $brkToSrv $brkToState }
    Remove-Item -LiteralPath $brkToDir -Recurse -Force -ErrorAction SilentlyContinue
}

# Stall abort still flushes already-uploaded files in buffer before returning.
$brkBufDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-brk-buf-" + [Guid]::NewGuid().ToString("N"))
$brkBufState = New-EdgeFakeState
$brkBufSrv = $null
if ($mkfifo) {
    $brkFifos = New-Object System.Collections.Generic.List[string]
    try {
        [void][IO.Directory]::CreateDirectory($brkBufDir)
        $brkBufSrv = Start-EdgeFakeBanhall $brkBufState
        $fGood = Join-Path $brkBufDir "good-before-stall.pdf"
        [IO.File]::WriteAllText($fGood, "good bytes before stall")
        $fiGood = Get-Item -LiteralPath $fGood
        $itemsBuf = New-Object System.Collections.Generic.List[object]
        $itemsBuf.Add([pscustomobject]@{ File = $fiGood; Rel = "Northgate Labs/2026 - Jul 31/good-before-stall.pdf"; FullName = $fiGood.FullName; Size = [long]$fiGood.Length; MtimeMs = (Get-FileMtimeMs $fiGood); Ext = ".pdf" })
        for ($n = 1; $n -le 4; $n++) {
            $fp = Join-Path $brkBufDir "stall-$n.pdf"
            & $mkfifo.Source $fp
            $brkFifos.Add($fp)
            $itemsBuf.Add([pscustomobject]@{ File = $null; Rel = "Northgate Labs/2026 - Jul 31/stall-$n.pdf"; FullName = $fp; Size = [long]20; MtimeMs = [long]1000; Ext = ".pdf" })
        }
        $script:BanhallReadLimitSec = 0.6
        $script:brkBufDone = @()
        $qBuf = Invoke-UploadQueue $brkBufState.Base $brkBufState.Key "uploader-brk-buf" $itemsBuf.ToArray() 2 {
            param($it, $o, $c, $d, $b)
            $script:brkBufDone += ("{0}|{1}|{2}" -f $it.Rel, $o, $c)
        } $null
        Check "break-fixes: stall abort still stages files already uploaded in the buffer before stopping" {
            $goodAdded = @($script:brkBufDone | Where-Object { $_ -eq "Northgate Labs/2026 - Jul 31/good-before-stall.pdf|added|" }).Count
            $goodStaged = @($brkBufState.Staged | Where-Object { "$($_.path)" -eq "Northgate Labs/2026 - Jul 31/good-before-stall.pdf" }).Count
            (Expect "aborted as stalled" "stalled" $qBuf.Aborted),
            (Expect "good file staged before abort" 1 $goodStaged),
            (Expect "good file reported added" 1 $goodAdded) |
                Where-Object { $_ } | Select-Object -First 1
        }
    } finally {
        $script:BanhallReadLimitSec = $null
        $shBin2 = Get-Command sh -ErrorAction SilentlyContinue
        foreach ($f in $brkFifos) {
            if ($shBin2) { & $shBin2.Source -c 'printf x > "$1" & w=$!; sleep 1; kill $w 2>/dev/null; wait $w 2>/dev/null; exit 0' fifo-writer $f }
        }
        if ($brkBufSrv) { Stop-EdgeFakeBanhall $brkBufSrv $brkBufState }
        Remove-Item -LiteralPath $brkBufDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- break-fixes: walk error helpers, zero-candidate csv, and company pick --
Check "break-fixes: Get-WalkErrorSkips handles FileSystemInfo TargetObject, root-level error, prefix and trailing slash" {
    $tmpWalk = Join-Path ([IO.Path]::GetTempPath()) ("banhall-brk-walk-" + [Guid]::NewGuid().ToString("N"))
    $subWalk = Join-Path $tmpWalk "Locked"
    [void][IO.Directory]::CreateDirectory($subWalk)
    try {
        $di = Get-Item -LiteralPath $subWalk
        $errDirInfo = New-Object Management.Automation.ErrorRecord ((New-Object UnauthorizedAccessException "denied")),
            "DirErr", ([Management.Automation.ErrorCategory]::PermissionDenied), $di
        $errRootSelf = New-Object Management.Automation.ErrorRecord ((New-Object UnauthorizedAccessException "denied")),
            "RootErr", ([Management.Automation.ErrorCategory]::PermissionDenied), $tmpWalk
        $errMsgOnly = New-Object Management.Automation.ErrorRecord ((New-Object IO.IOException ("Access to the path '" + (Join-Path $tmpWalk "FromMsg") + "' failed.")),
            "MsgErr", ([Management.Automation.ErrorCategory]::ReadError), $null)
        $res = (Get-WalkErrorSkips @($errDirInfo, $errRootSelf, $errMsgOnly) ($tmpWalk + [IO.Path]::DirectorySeparatorChar) "Halden Foods/2026 - Jul 31/").ToArray()
        (Expect "3 distinct skips" 3 $res.Count),
        (Expect "DirectoryInfo made relative with prefix" "Halden Foods/2026 - Jul 31/Locked" $res[0].Path),
        (Expect "root-level error never empty" $true ($res[1].Path.Length -gt 0)),
        (Expect "message-quoted path extracted with prefix" "Halden Foods/2026 - Jul 31/FromMsg" $res[2].Path) |
            Where-Object { $_ } | Select-Object -First 1
    } finally {
        Remove-Item -LiteralPath $tmpWalk -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$brkWeDir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-brk-we-" + [Guid]::NewGuid().ToString("N"))
$brkWeState = New-EdgeFakeState
$brkWeSrv = $null
if ($weChmod) {
    try {
        # Scenario A: every document is inside an unreadable folder (0 candidates, 1 walk error).
        $appsZero = Join-Path $brkWeDir "ZeroCase/Applications"
        $kitZero = Join-Path $brkWeDir "ZeroCase/kit"
        $lockedZero = Join-Path (Join-Path (Join-Path $appsZero "Halden Foods") "2026 - Jul 31") "Locked"
        [void][IO.Directory]::CreateDirectory($lockedZero)
        [IO.File]::WriteAllText((Join-Path $lockedZero "hidden.pdf"), "cannot read")
        & $weChmod.Source 000 $lockedZero
        $canReadZero = $true
        try { [void][IO.Directory]::GetFiles($lockedZero) } catch { $canReadZero = $false }

        if (-not $canReadZero) {
            $brkWeSrv = Start-EdgeFakeBanhall $brkWeState
            New-TempKit $kitZero $brkWeState.Base $brkWeState.Key 2
            $runZeroWe = Invoke-KitRun $kitZero $appsZero "`n"
            & $weChmod.Source 755 $lockedZero

            Check "break-fixes: walk-errors when every document sits inside an unreadable folder still writes skipped-files.csv" {
                $csvZeroPath = Join-Path $kitZero "skipped-files.csv"
                $csvZero = ""
                if (Test-Path -LiteralPath $csvZeroPath) { $csvZero = Get-Content -LiteralPath $csvZeroPath -Raw }
                (Expect "exit 0" 0 $runZeroWe.Exit),
                (Expect "warned about skipped-files.csv" $true $runZeroWe.Text.Contains("skipped-files.csv")),
                (Expect "skipped-files.csv exists" $true (Test-Path -LiteralPath $csvZeroPath)),
                (Expect "csv lists the locked folder" $true $csvZero.Contains("Halden Foods/2026 - Jul 31/Locked")) |
                    Where-Object { $_ } | Select-Object -First 1
            }

            # Scenario B: company pick excludes the company that had the walk error.
            $appsPick = Join-Path $brkWeDir "PickCase/Applications"
            $kitPick = Join-Path $brkWeDir "PickCase/kit"
            $hSub = Join-Path (Join-Path (Join-Path $appsPick "Halden Foods") "2026 - Jul 31") "Submitted"
            $cSub = Join-Path (Join-Path (Join-Path $appsPick "Cedarline Systems") "2025 - Mar 31") "Submitted"
            $cLocked = Join-Path (Join-Path (Join-Path $appsPick "Cedarline Systems") "2025 - Mar 31") "Locked"
            [void][IO.Directory]::CreateDirectory($hSub)
            [void][IO.Directory]::CreateDirectory($cSub)
            [void][IO.Directory]::CreateDirectory($cLocked)
            [IO.File]::WriteAllText((Join-Path $hSub "PD.pdf"), "halden pd")
            [IO.File]::WriteAllText((Join-Path $cSub "PD.pdf"), "cedarline pd")
            [IO.File]::WriteAllText((Join-Path $cLocked "secret.pdf"), "locked")
            & $weChmod.Source 000 $cLocked
            New-TempKit $kitPick $brkWeState.Base $brkWeState.Key 2
            $runPickWe = Invoke-KitRun $kitPick $appsPick "p`nHalden Foods`ny`n`n"
            & $weChmod.Source 755 $cLocked

            Check "break-fixes: company pick filtering out a walk error updates the closing walk-error summary to match skipped-files.csv" {
                $csvPickExists = Test-Path -LiteralPath (Join-Path $kitPick "skipped-files.csv")
                (Expect "exit 0" 0 $runPickWe.Exit),
                (Expect "no skipped-files.csv when picked company has 0 skips" $false $csvPickExists),
                (Expect "summary does not falsely claim walk errors in skipped-files.csv" $false $runPickWe.Text.Contains("Folders or files that could not be opened:")) |
                    Where-Object { $_ } | Select-Object -First 1
            }
        }
    } finally {
        try { & $weChmod.Source -R 755 $brkWeDir 2>$null } catch { }
        if ($brkWeSrv) { Stop-EdgeFakeBanhall $brkWeSrv $brkWeState }
        Remove-Item -LiteralPath $brkWeDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- break-fixes: 5xx retries, 413 handling, recorded check, 300-char detail
$brkHttpState = New-EdgeFakeState
$brkHttpSrv = $null
try {
    $brkHttpSrv = Start-EdgeFakeBanhall $brkHttpState
    $bBase = $brkHttpState.Base
    $bKey = $brkHttpState.Key

    Check "break-fixes: Test-RetryableStatus retries every non-503 5xx and never retries 503 or 413, and recovers on 524" {
        $retryCodes = @(500, 501, 502, 504, 520, 522, 524, 599, 408, 429, 0)
        $noRetryCodes = @(200, 400, 401, 403, 404, 413, 503)
        $badRetry = @($retryCodes | Where-Object { -not (Test-RetryableStatus $_) })
        $badNoRetry = @($noRetryCodes | Where-Object { Test-RetryableStatus $_ })

        $brkHttpState.RouteCalls.Clear()
        Add-RouteFault $brkHttpState "/ingestion/check" 524 '{"error":"cloudflare timeout"}'
        Add-RouteFault $brkHttpState "/ingestion/check" 520 '{"error":"origin error"}'
        $res52x = Invoke-BanhallApiRetry $bBase $bKey "/ingestion/check" ([ordered]@{ files = @() })
        $calls52x = [int]$brkHttpState.RouteCalls["/ingestion/check"]

        $brkHttpState.RouteCalls.Clear()
        Add-RouteFault $brkHttpState "/ingestion/check" 413 '{"error":"Request too large: send fewer files at once"}'
        $res413 = Invoke-BanhallApiRetry $bBase $bKey "/ingestion/check" ([ordered]@{ files = @() })
        $calls413 = [int]$brkHttpState.RouteCalls["/ingestion/check"]

        (Expect "all retryable codes true" "" ($badRetry -join ",")),
        (Expect "all non-retryable codes false" "" ($badNoRetry -join ",")),
        (Expect "524/520 recovered to 200" 200 $res52x.Status),
        (Expect "524/520 took 3 tries" 3 $calls52x),
        (Expect "413 status preserved" 413 $res413.Status),
        (Expect "413 message surfaced" "Request too large: send fewer files at once" $res413.Error),
        (Expect "413 not retried (1 try)" 1 $calls413) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "break-fixes: Send-ImportSkips does not mark skips as sent on HTTP 200 with empty body or JSON missing recorded" {
        $skipOne = @([pscustomobject]@{ Path = "Halden Foods/2026/a.png"; Size = 10; Reason = "file_type"; Detail = "extension" })
        Add-RouteFault $brkHttpState "/ingestion/skips" 200 '{}' "application/json"
        $script:brkSentEmptyJson = 0
        $recEmptyJson = Send-ImportSkips $bBase $bKey "bk-empty-json" $skipOne { param($s) $script:brkSentEmptyJson++ }

        Add-RouteFault $brkHttpState "/ingestion/skips" 200 '' "text/plain"
        $script:brkSentEmptyBody = 0
        $recEmptyBody = Send-ImportSkips $bBase $bKey "bk-empty-body" $skipOne { param($s) $script:brkSentEmptyBody++ }

        (Expect "recorded 0 on {}" 0 $recEmptyJson),
        (Expect "onSent not called on {}" 0 $script:brkSentEmptyJson),
        (Expect "recorded 0 on empty 200" 0 $recEmptyBody),
        (Expect "onSent not called on empty 200" 0 $script:brkSentEmptyBody) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "break-fixes: Send-ImportSkips stops on HTTP 413 with 1 attempt and does not mark skips as sent" {
        $brkHttpState.RouteCalls.Clear()
        Add-RouteFault $brkHttpState "/ingestion/skips" 413 '{"error":"Request too large: send fewer files at once"}'
        $script:brkSent413 = 0
        $rec413 = Send-ImportSkips $bBase $bKey "bk-413" @(
            [pscustomobject]@{ Path = "Halden Foods/2026/b.png"; Size = 10; Reason = "file_type"; Detail = "extension" }
        ) { param($s) $script:brkSent413++ }
        (Expect "1 attempt on 413" 1 ([int]$brkHttpState.RouteCalls["/ingestion/skips"])),
        (Expect "recorded 0 on 413" 0 $rec413),
        (Expect "onSent not called on 413" 0 $script:brkSent413) |
            Where-Object { $_ } | Select-Object -First 1
    }

    Check "break-fixes: Send-ImportSkips caps detail at 300 chars with quotes, backslashes and unicode and sends valid JSON" {
        $brkHttpState.Skips.Clear()
        $brkHttpState.ServerErrors.Clear()
        $longDetail = ("a" * 297) + '\"' + "é" + ("z" * 100)
        $recDet = Send-ImportSkips $bBase $bKey "bk-det" @(
            [pscustomobject]@{ Path = "Northgate Labs/2026/c.pdf"; Size = 12; Reason = "refused"; Detail = $longDetail }
        ) $null
        $gotDet = ""
        if ($brkHttpState.Skips.Count -gt 0) { $gotDet = "$($brkHttpState.Skips[0].detail)" }
        (Expect "recorded 1" 1 $recDet),
        (Expect "server parse errors empty" "" ($brkHttpState.ServerErrors -join ";")),
        (Expect "detail capped at 300 chars" 300 $gotDet.Length),
        (Expect "detail preserves quotes/backslash/accent" $true $gotDet.EndsWith('\"é')) |
            Where-Object { $_ } | Select-Object -First 1
    }
} finally {
    if ($brkHttpSrv) { Stop-EdgeFakeBanhall $brkHttpSrv $brkHttpState }
}

# ============================================================================
# Fix round 3 (final review): FR-2 and FR-3, for both scripts
# ============================================================================
Check "fixes-r3 FR-3: Read-ResumeKeys -toRecheck keeps only files logged as added or here, and Split-ResumedEntries splits the run once" {
    $srv = "https://halden.convex.site"
    $lines = @(
        (Format-ResumeLine "Halden Foods/2026/a.pdf" 1 10 "added" $srv),
        (Format-ResumeLine "Halden Foods/2026/b.pdf" 2 20 "added" $srv),
        (Format-ResumeLine "Halden Foods/2026/b.pdf" 2 20 "here" $srv),
        (Format-ResumeLine "Halden Foods/2026/c.pdf" 3 30 "in_deleted" $srv),
        (Format-ResumeLine 'Halden Foods/2026/d "q".pdf' 4 40 "added" $srv),
        (Format-ResumeLine "Halden Foods/2026/e.pdf" 5 50 "added" "https://other.convex.site"),
        (Format-ResumeLine "Halden Foods/2026/f.pdf" 6 60 "here" $srv),
        (Format-ResumeLine "Halden Foods/2026/g.pdf" 7 70 "here" $srv),
        (Format-ResumeLine "Halden Foods/2026/g.pdf" 7 70 "refused" $srv)
    )
    $done = Read-ResumeKeys $lines $srv
    $added = Read-ResumeKeys $lines $srv -toRecheck
    $entries = @(
        [pscustomobject]@{ Rel = "Halden Foods/2026/a.pdf"; Size = 1; MtimeMs = 10 },
        [pscustomobject]@{ Rel = "Halden Foods/2026/b.pdf"; Size = 2; MtimeMs = 20 },
        [pscustomobject]@{ Rel = "Halden Foods/2026/c.pdf"; Size = 3; MtimeMs = 30 },
        [pscustomobject]@{ Rel = 'Halden Foods/2026/d "q".pdf'; Size = 4; MtimeMs = 40 },
        [pscustomobject]@{ Rel = "Halden Foods/2026/e.pdf"; Size = 5; MtimeMs = 50 },
        [pscustomobject]@{ Rel = "Halden Foods/2026/a.pdf"; Size = 1; MtimeMs = 11 },
        [pscustomobject]@{ Rel = "Halden Foods/2026/f.pdf"; Size = 6; MtimeMs = 60 },
        [pscustomobject]@{ Rel = "Halden Foods/2026/g.pdf"; Size = 7; MtimeMs = 70 }
    )
    $split = Split-ResumedEntries $entries $done $added
    $none = Split-ResumedEntries $entries $null $null
    # Round 4 (GR-2): "here" is asked about again like "added" (b and f); only
    # in_deleted (c) and a lasting refused (g) are final.
    (Expect "finished keys" 6 $done.Count),
    (Expect "keys to ask about again" 4 $added.Count),
    (Expect "a is asked again" $true $added.Contains((Get-ResumeKey "Halden Foods/2026/a.pdf" 1 10))),
    (Expect "b (added, then here) is asked again" $true $added.Contains((Get-ResumeKey "Halden Foods/2026/b.pdf" 2 20))),
    (Expect "f (here only) is asked again" $true $added.Contains((Get-ResumeKey "Halden Foods/2026/f.pdf" 6 60))),
    (Expect "c (in_deleted) is final" $false $added.Contains((Get-ResumeKey "Halden Foods/2026/c.pdf" 3 30))),
    (Expect "g (here, then refused) is final" $false $added.Contains((Get-ResumeKey "Halden Foods/2026/g.pdf" 7 70))),
    (Expect "kept: other server and a changed date" "Halden Foods/2026/e.pdf|Halden Foods/2026/a.pdf" ((@($split.Keep) | ForEach-Object { $_.Rel }) -join "|")),
    (Expect "resumed" 6 $split.Resumed),
    (Expect "asked again" 'Halden Foods/2026/a.pdf|Halden Foods/2026/b.pdf|Halden Foods/2026/d "q".pdf|Halden Foods/2026/f.pdf' ((@($split.Recheck) | ForEach-Object { $_.Rel }) -join "|")),
    (Expect "no resume log keeps all" 8 @($none.Keep).Count),
    (Expect "no resume log asks nothing again" 0 @($none.Recheck).Count) |
        Where-Object { $_ } | Select-Object -First 1
}

# Each flavor gets its own file names: the fake server is shared, and it
# answers "here" for every path it filed.
$r3Dir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-r3-" + [Guid]::NewGuid().ToString("N"))
$r3State = New-EdgeFakeState
$r3Srv = $null
function New-R3Kit([string]$dir, [string]$flavor) {
    if ($flavor -eq "ps1") { New-TempKit $dir $r3State.Base $r3State.Key 2; return }
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $t = (Get-Content -LiteralPath (Join-Path $kitDir "banhall-uploader.sh") -Raw).Replace('  https://*) : ;;', '  http*) : ;;')
    [IO.File]::WriteAllText((Join-Path $dir "banhall-uploader.sh"), $t)
    $cfg = [ordered]@{ url = $r3State.Base; key = $r3State.Key; root = "" }
    [IO.File]::WriteAllText((Join-Path $dir "uploader-config.json"), (ConvertTo-Json -InputObject $cfg))
}
function Invoke-R3Run([string]$kit, [string]$flavor, [string]$root, [string]$answers) {
    if ($flavor -eq "ps1") { return Invoke-KitRun $kit $root $answers }
    $out = $answers | & $bashForKit.Source (Join-Path $kit "banhall-uploader.sh") $root 2>&1
    return [pscustomobject]@{ Exit = $LASTEXITCODE; Text = (@($out) -join "`n") }
}
function New-R3File([string]$apps, [string]$rel, [string]$text) {
    $full = Join-Path $apps $rel
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $full))
    [IO.File]::WriteAllText($full, $text)
}
function Get-R3Paths($list, [int]$from, [int]$to) {
    if ($to -le $from) { return "" }
    return ((@(@($list)[$from..($to - 1)] | ForEach-Object { "$($_.path)" }) | Sort-Object) -join "|")
}
$r3Flavors = @("ps1")
if ($bashForKit) { $r3Flavors += "sh" } else { Write-Host "SKIP  fixes-r3 (macOS shell) - bash is not on PATH" }
try {
    $r3Srv = Start-EdgeFakeBanhall $r3State
    foreach ($fl in $r3Flavors) {
        # --- FR-3: a file logged as "added" is asked about again -------------
        $apps = Join-Path $r3Dir "$fl-resume/Applications"
        $kit = Join-Path $r3Dir "$fl-resume/kit"
        $relA = "Halden Foods/2026 - Jul 31/Submitted/PD $fl.pdf"
        $relB = "Halden Foods/2026 - Jul 31/Submitted/notes $fl.txt"
        $relC = "Halden Foods/2026 - Jul 31/Submitted/hours $fl.csv"
        New-R3File $apps $relA "pd bytes $fl"
        New-R3File $apps $relB "notes bytes $fl"
        New-R3File $apps $relC "hours bytes $fl"
        New-R3Kit $kit $fl
        $s0 = $r3State.Staged.Count
        $r1 = Invoke-R3Run $kit $fl $apps "y`n`n"
        $c1 = $r3State.Checked.Count; $s1 = $r3State.Staged.Count
        # After run 1, Banhall failed to read A, and B was deleted in Banhall.
        $r3State.States[$relA] = "changed"
        $r3State.States[$relB] = "in_deleted"
        $r2 = Invoke-R3Run $kit $fl $apps "y`n`n"
        $c2 = $r3State.Checked.Count; $s2 = $r3State.Staged.Count
        $r3 = Invoke-R3Run $kit $fl $apps "`n"
        $c3 = $r3State.Checked.Count; $s3 = $r3State.Staged.Count
        $r4 = Invoke-R3Run $kit $fl $apps "`n"
        $c4 = $r3State.Checked.Count
        $doneText = ""
        $donePath = Join-Path $kit (Get-ResumeLogName $r3State.Base)
        if (Test-Path -LiteralPath $donePath) { $doneText = [IO.File]::ReadAllText($donePath) }
        Check "fixes-r3 FR-3 ($fl): a file logged as added that Banhall could not read is asked about again and sent again; in_deleted becomes final, here does not" {
            $abc = ((@($relA, $relB, $relC) | Sort-Object) -join "|")
            (Expect "run 1 exit" 0 $r1.Exit),
            (Expect "run 1 sent 3" 3 ($s1 - $s0)),
            (Expect "run 2 exit" 0 $r2.Exit),
            (Expect "run 2 says one goes again" $true $r2.Text.Contains("Banhall could not use 1 file(s) sent in an earlier run, so they are sent again.")),
            (Expect "run 2 resumed the other 2" $true $r2.Text.Contains("2 file(s) were finished in an earlier run")),
            (Expect "run 2 asked about all 3 again, then A in the usual check" ((@($relA, $relB, $relC, $relA) | Sort-Object) -join "|") (Get-R3Paths $r3State.Checked $c1 $c2)),
            (Expect "run 2 sent only A" $relA (Get-R3Paths $r3State.Staged $s1 $s2)),
            # "here" can mean still waiting to be read: C stays "added" and is asked about again.
            (Expect "C is not logged here" $false ($doneText -match ('"path":"' + [regex]::Escape($relC) + '","size":\d+,"mtime":-?\d+,"outcome":"here"'))),
            (Expect "B is logged in_deleted" $true ($doneText -match ('"path":"' + [regex]::Escape($relB) + '","size":\d+,"mtime":-?\d+,"outcome":"in_deleted"'))),
            (Expect "run 3 exit" 0 $r3.Exit),
            (Expect "run 3 asked again about A and C, still only added" ((@($relA, $relC) | Sort-Object) -join "|") (Get-R3Paths $r3State.Checked $c2 $c3)),
            (Expect "run 3 sent nothing" 0 ($s3 - $s2)),
            (Expect "run 4 exit" 0 $r4.Exit),
            (Expect "run 4 resumed all 3" $true $r4.Text.Contains("3 file(s) were finished in an earlier run")),
            (Expect "run 4 asked again about the same 2" 2 ($c4 - $c3)),
            (Expect "server errors" "" ($r3State.ServerErrors -join ";")) |
                Where-Object { $_ } | Select-Object -First 1
        }

        # --- FR-3: when Banhall cannot be asked, the files stay skipped -------
        $appsF = Join-Path $r3Dir "$fl-fallback/Applications"
        $kitF = Join-Path $r3Dir "$fl-fallback/kit"
        $relF = "Cedarline Systems/2025 - Mar 31/Submitted/fallback $fl.pdf"
        New-R3File $appsF $relF "fallback bytes $fl"
        New-R3Kit $kitF $fl
        $f1 = Invoke-R3Run $kitF $fl $appsF "y`n`n"
        $sF1 = $r3State.Staged.Count
        $r3State.RouteCalls.Clear()
        # An older server without /ingestion/check, then one that is shut.
        Add-RouteFault $r3State "/ingestion/check" 404 '{"error":"not found"}'
        $f2 = Invoke-R3Run $kitF $fl $appsF "`n"
        Add-RouteFault $r3State "/ingestion/check" 503 '{"error":"off"}'
        $f3 = Invoke-R3Run $kitF $fl $appsF "`n"
        Check "fixes-r3 FR-3 ($fl): when Banhall cannot be asked again (404, 503), a file logged as added stays skipped with no alarm" {
            $alarm = "Lost the connection|not accepting uploads|answered with an error|could not use|access key"
            (Expect "run 1 exit" 0 $f1.Exit),
            (Expect "404 run exit" 0 $f2.Exit),
            (Expect "404 run resumed it" $true $f2.Text.Contains("1 file(s) were finished in an earlier run")),
            (Expect "404 run sends nothing" $true $f2.Text.Contains("Nothing new to send")),
            (Expect "404 run no alarm" $false ($f2.Text -match $alarm)),
            (Expect "503 run exit" 0 $f3.Exit),
            (Expect "503 run resumed it" $true $f3.Text.Contains("1 file(s) were finished in an earlier run")),
            (Expect "503 run no alarm" $false ($f3.Text -match $alarm)),
            (Expect "both runs asked" 2 ([int]$r3State.RouteCalls["/ingestion/check"])),
            (Expect "nothing sent again" 0 ($r3State.Staged.Count - $sF1)) |
                Where-Object { $_ } | Select-Object -First 1
        }

        # --- FR-2: only company folders are left out by name ------------------
        $appsX = Join-Path $r3Dir "$fl-exclude/Applications"
        $kitX = Join-Path $r3Dir "$fl-exclude/kit"
        $kitX2 = Join-Path $r3Dir "$fl-exclude/kit2"
        $sentRels = @(
            "Northgate Labs $fl/2026 - Jul 31/Submitted/PD.pdf",
            "Northgate Labs $fl/Archive/2019 - Jul 31/old PD.pdf",
            "Northgate Labs $fl/2026 - Jul 31/Template/notes.docx"
        )
        $leftRels = @(
            "Potential clients $fl/Dana Whitlock/2026/lead.pdf",
            "Archive Clients $fl/2020 - Mar 31/Submitted/a.pdf"
        )
        foreach ($rel in ($sentRels + $leftRels)) { New-R3File $appsX $rel "bytes of $rel" }
        New-R3Kit $kitX $fl
        New-R3Kit $kitX2 $fl
        $sX0 = $r3State.Staged.Count; $kX0 = $r3State.Skips.Count
        # One company is left once the others are left out, so Windows asks
        # no "all or pick" question.
        $x1 = Invoke-R3Run $kitX $fl $appsX "y`n`n"
        $sX1 = $r3State.Staged.Count; $kX1 = $r3State.Skips.Count
        # Choosing the "Archive Clients" company itself sends what is inside it.
        $x2 = Invoke-R3Run $kitX2 $fl (Join-Path $appsX "Archive Clients $fl") "y`n`n"
        $sX2 = $r3State.Staged.Count
        Check "fixes-r3 FR-2 ($fl): only company folders named like the list are left out; a company's own Archive is sent, and so is a chosen archive company" {
            $leftSkips = @(@($r3State.Skips)[$kX0..($kX1 - 1)] | Where-Object { "$($_.reason)" -eq "excluded_folder" } | ForEach-Object { "$($_.path)" } | Sort-Object)
            (Expect "whole folder exit" 0 $x1.Exit),
            (Expect "sent the company's archive and deeper template" ((@($sentRels) | Sort-Object) -join "|") (Get-R3Paths $r3State.Staged $sX0 $sX1)),
            (Expect "left out the company-level folders" ((@($leftRels) | Sort-Object) -join "|") ($leftSkips -join "|")),
            (Expect "says company folders" $true $x1.Text.Contains("Left out: 2 file(s) in company folders whose name contains")),
            (Expect "chosen company exit" 0 $x2.Exit),
            (Expect "chosen archive company is sent" "Archive Clients $fl/2020 - Mar 31/Submitted/a.pdf" (Get-R3Paths $r3State.Staged $sX1 $sX2)) |
                Where-Object { $_ } | Select-Object -First 1
        }
    }
} finally {
    if ($r3Srv) { Stop-EdgeFakeBanhall $r3Srv $r3State }
    Remove-Item -LiteralPath $r3Dir -Recurse -Force -ErrorAction SilentlyContinue
}

# ============================================================================
# Fix round 4 (Greptile review of PR #85): GR-2, GR-7 and GR-8
# ============================================================================
# GR-8: a cell Excel would run as a formula gets a ' in front, as on the
# Import page (csvCell in src/lib/components/import/importSkips.ts).
Check "fixes-r4 GR-8: a CSV cell that starts with = + - @, a tab or a carriage return gets a ' in front" {
    $line = Format-SkipCsvLine ([pscustomobject]@{ Path = "=cmd|calc!A0/2026/x.png"; Size = $null; Reason = "file_type"; Detail = "-bad" })
    $line2 = Format-SkipCsvLine ([pscustomobject]@{ Path = "@Northgate Labs/2026/y.pdf"; Size = 7; Reason = "refused"; Detail = "type" })
    $q = '"'
    (Expect "equals" ($q + "'=SUM(A1)" + $q) (ConvertTo-CsvField "=SUM(A1)")),
    (Expect "plus" ($q + "'+1" + $q) (ConvertTo-CsvField "+1")),
    (Expect "minus" ($q + "'-1" + $q) (ConvertTo-CsvField "-1")),
    (Expect "at" ($q + "'@cmd" + $q) (ConvertTo-CsvField "@cmd")),
    (Expect "tab" ($q + "'`tx" + $q) (ConvertTo-CsvField "`tx")),
    (Expect "carriage return" ($q + "'`rx" + $q) (ConvertTo-CsvField "`rx")),
    (Expect "quotes still doubled" ($q + "'=HYPERLINK(" + $q + $q + "http://x" + $q + $q + ")" + $q) (ConvertTo-CsvField '=HYPERLINK("http://x")')),
    (Expect "plain path unchanged" '"Halden Foods/2026/a.pdf"' (ConvertTo-CsvField "Halden Foods/2026/a.pdf")),
    (Expect "= inside unchanged" '"a=b"' (ConvertTo-CsvField "a=b")),
    (Expect "empty" '""' (ConvertTo-CsvField "")),
    (Expect "null" '""' (ConvertTo-CsvField $null)),
    (Expect "whole row, path and detail guarded" ($q + "'=cmd|calc!A0/2026/x.png" + $q + ",," + $q + "This type of file is not taken in" + $q + ",file_type," + $q + "'-bad" + $q) $line),
    (Expect "whole row, size kept" ($q + "'@Northgate Labs/2026/y.pdf" + $q + ",7," + $q + "Banhall refused it" + $q + ",refused," + $q + "type" + $q) $line2) |
        Where-Object { $_ } | Select-Object -First 1
}

$r4Dir = Join-Path ([IO.Path]::GetTempPath()) ("banhall-r4-" + [Guid]::NewGuid().ToString("N"))
$r4State = New-EdgeFakeState
$r4Srv = $null
function New-R4Kit([string]$dir, [string]$flavor, [string]$base) {
    if ($flavor -eq "ps1") { New-TempKit $dir $base $r4State.Key 2; return }
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $t = (Get-Content -LiteralPath (Join-Path $kitDir "banhall-uploader.sh") -Raw).Replace('  https://*) : ;;', '  http*) : ;;')
    [IO.File]::WriteAllText((Join-Path $dir "banhall-uploader.sh"), $t)
    $cfg = [ordered]@{ url = $base; key = $r4State.Key; root = "" }
    [IO.File]::WriteAllText((Join-Path $dir "uploader-config.json"), (ConvertTo-Json -InputObject $cfg))
}
function Get-R4Calls([string]$route) {
    if ($r4State.RouteCalls.ContainsKey($route)) { return [int]$r4State.RouteCalls[$route] }
    return 0
}
function Get-R4Text([string]$path) {
    if (Test-Path -LiteralPath $path) { return [IO.File]::ReadAllText($path) }
    return ""
}
$r4Flavors = @("ps1")
if ($bashForKit) { $r4Flavors += "sh" } else { Write-Host "SKIP  fixes-r4 (macOS shell) - bash is not on PATH" }
try {
    $r4Srv = Start-EdgeFakeBanhall $r4State
    foreach ($fl in $r4Flavors) {
        # --- GR-2: a file Banhall answered "here" for is asked about again ----
        $apps = Join-Path $r4Dir "$fl-here/Applications"
        $kit = Join-Path $r4Dir "$fl-here/kit"
        $relX = "Halden Foods/2026 - Jul 31/Submitted/X $fl.pdf"
        $relY = "Halden Foods/2026 - Jul 31/Submitted/Y $fl.pdf"
        New-R3File $apps $relX "x bytes $fl"
        New-R3File $apps $relY "y bytes $fl"
        New-R4Kit $kit $fl $r4State.Base
        $donePath = Join-Path $kit (Get-ResumeLogName $r4State.Base)
        # Run 1: X was staged from the Import page and is still waiting to be read.
        $r4State.States[$relX] = "here"
        $c0 = $r4State.Checked.Count; $s0 = $r4State.Staged.Count
        $h1 = Invoke-R3Run $kit $fl $apps "y`n`n"
        $c1 = $r4State.Checked.Count; $s1 = $r4State.Staged.Count
        $done1 = Get-R4Text $donePath
        # Run 2: that read failed, so Banhall no longer has X.
        $r4State.States[$relX] = "new"
        $h2 = Invoke-R3Run $kit $fl $apps "y`n`n"
        $c2 = $r4State.Checked.Count; $s2 = $r4State.Staged.Count
        # Run 3: X was deleted in Banhall; run 4 then asks only about Y.
        $r4State.States[$relX] = "in_deleted"
        $h3 = Invoke-R3Run $kit $fl $apps "`n"
        $c3 = $r4State.Checked.Count; $s3 = $r4State.Staged.Count
        $h4 = Invoke-R3Run $kit $fl $apps "`n"
        $c4 = $r4State.Checked.Count
        $done4 = Get-R4Text $donePath
        Check "fixes-r4 GR-2 ($fl): a file Banhall answered here for is asked about again next run, sent again when its read failed, and final once deleted" {
            $hashed = @(@($r4State.Checked)[$c1..($c2 - 1)] | Where-Object { $_.PSObject.Properties['hash'] }).Count
            (Expect "run 1 exit" 0 $h1.Exit),
            (Expect "run 1 sent only Y" $relY (Get-R3Paths $r4State.Staged $s0 $s1)),
            (Expect "run 1 logged X as here" $true ($done1 -match ('"path":"' + [regex]::Escape($relX) + '","size":\d+,"mtime":-?\d+,"outcome":"here"'))),
            (Expect "run 2 exit" 0 $h2.Exit),
            (Expect "run 2 asked about X and Y again, then X in the usual check" ((@($relX, $relX, $relY) | Sort-Object) -join "|") (Get-R3Paths $r4State.Checked $c1 $c2)),
            (Expect "run 2 asked by path, size and date only" 0 $hashed),
            (Expect "run 2 says one goes again" $true $h2.Text.Contains("Banhall could not use 1 file(s) sent in an earlier run, so they are sent again.")),
            (Expect "run 2 sent X again" $relX (Get-R3Paths $r4State.Staged $s1 $s2)),
            (Expect "run 3 exit" 0 $h3.Exit),
            (Expect "run 3 asked about X and Y" ((@($relX, $relY) | Sort-Object) -join "|") (Get-R3Paths $r4State.Checked $c2 $c3)),
            (Expect "run 3 sent nothing" 0 ($s3 - $s2)),
            (Expect "X is final once deleted" $true ($done4 -match ('"path":"' + [regex]::Escape($relX) + '","size":\d+,"mtime":-?\d+,"outcome":"in_deleted"'))),
            (Expect "run 4 exit" 0 $h4.Exit),
            (Expect "run 4 asked only about Y" $relY (Get-R3Paths $r4State.Checked $c3 $c4)),
            (Expect "server errors" "" ($r4State.ServerErrors -join ";")) |
                Where-Object { $_ } | Select-Object -First 1
        }

        # --- GR-7: a run with nothing to send still sends its skips -----------
        $appsS = Join-Path $r4Dir "$fl-skips/Applications"
        $kitS = Join-Path $r4Dir "$fl-skips/kit"
        $P = "Northgate Labs $fl/2026 - Jul 31/Submitted"
        New-R3File $appsS "$P/PD.pdf" "pd $fl"
        New-R3File $appsS "$P/scan.png" "png $fl"
        $fs = [IO.File]::Create((Join-Path $appsS "$P/big.docx"))
        try { $fs.SetLength(16MB) } finally { $fs.Dispose() }
        # A whole-second date, so the Mac kit (seconds times 1000) and this
        # harness agree on the key of the file finished earlier.
        $pd = Get-Item -LiteralPath (Join-Path $appsS "$P/PD.pdf")
        $pd.LastWriteTimeUtc = [DateTime]::new(2026, 1, 2, 3, 4, 5, [DateTimeKind]::Utc)
        $pd = Get-Item -LiteralPath $pd.FullName
        $probe = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, 0)
        $probe.Start(); $deadBase = "http://127.0.0.1:" + $probe.LocalEndpoint.Port; $probe.Stop()
        New-R4Kit $kitS $fl $r4State.Base
        foreach ($srvUrl in @($r4State.Base, $deadBase)) {
            [IO.File]::WriteAllText((Join-Path $kitS (Get-ResumeLogName $srvUrl)), (Format-ResumeLine "$P/PD.pdf" $pd.Length (Get-FileMtimeMs $pd) "in_deleted" $srvUrl) + "`n")
        }
        $sentPath = Join-Path $kitS (Get-SentSkipsLogName $r4State.Base)
        $csvPathS = Join-Path $kitS "skipped-files.csv"
        $logPathS = Join-Path $kitS "upload-log.txt"
        # A cancelled run sends nothing, as before.
        New-R3File $appsS "$P/new.pdf" "new $fl"
        $k0 = Get-R4Calls "/ingestion/skips"
        $g0 = Invoke-R3Run $kitS $fl $appsS "n`n"
        $k1 = Get-R4Calls "/ingestion/skips"
        Remove-Item -LiteralPath (Join-Path $appsS "$P/new.pdf")
        $q1 = Get-R4Calls "/ingestion/check"; $n1 = $r4State.Skips.Count
        $g1 = Invoke-R3Run $kitS $fl $appsS "`n"
        $k2 = Get-R4Calls "/ingestion/skips"; $q2 = Get-R4Calls "/ingestion/check"; $n2 = $r4State.Skips.Count
        $log1 = Get-R4Text $logPathS
        $g2 = Invoke-R3Run $kitS $fl $appsS "`n"
        $k3 = Get-R4Calls "/ingestion/skips"
        Remove-Item -LiteralPath $sentPath -ErrorAction SilentlyContinue
        Add-RouteFault $r4State "/ingestion/skips" 404 '{"error":"not found"}'
        $g3 = Invoke-R3Run $kitS $fl $appsS "`n"
        $log3 = Get-R4Text $logPathS
        $remembered3 = Test-Path -LiteralPath $sentPath
        Add-RouteFault $r4State "/ingestion/skips" 503 '{"error":"off"}'
        $g4 = Invoke-R3Run $kitS $fl $appsS "`n"
        New-R4Kit $kitS $fl $deadBase
        Remove-Item -LiteralPath $csvPathS -ErrorAction SilentlyContinue
        $env:RETRY_UNIT = "0"
        try { $g5 = Invoke-R3Run $kitS $fl $appsS "`n" } finally { Remove-Item Env:RETRY_UNIT -ErrorAction SilentlyContinue }
        $csv5 = Get-R4Text $csvPathS
        Check "fixes-r4 GR-7 ($fl): a run with nothing to send still sends its skips once, a cancel sends none, and a server that cannot be reached is named" {
            $sent = @(@($r4State.Skips)[$n1..($n2 - 1)] | ForEach-Object { "$($_.path)=$($_.reason)" } | Sort-Object)
            $alarm = "Lost the connection|not accepting uploads|answered with an error|access key"
            (Expect "cancel exit" 0 $g0.Exit),
            (Expect "cancel says so" $true $g0.Text.Contains("Cancelled. Nothing was uploaded.")),
            (Expect "cancel sends no skips" 0 ($k1 - $k0)),
            (Expect "run 1 exit" 0 $g1.Exit),
            (Expect "run 1 has nothing to send" $true $g1.Text.Contains("Nothing new to send.")),
            (Expect "run 1 sent the too large and the wrong type" "$P/big.docx=too_large|$P/scan.png=file_type" ($sent -join "|")),
            (Expect "run 1 one call" 1 ($k2 - $k1)),
            (Expect "the finished file is not asked about" 0 ($q2 - $q1)),
            (Expect "run 1 logged a run id" $true ($log1 -match "(?m)^RUN\tuploader-\d{8}-\d{6}-[0-9a-f]{8}")),
            (Expect "run 2 exit" 0 $g2.Exit),
            (Expect "run 2 sends no skip twice" 0 ($k3 - $k2)),
            (Expect "404 exit" 0 $g3.Exit),
            (Expect "404 no alarm" $false ($g3.Text -match $alarm)),
            (Expect "404 nothing remembered" $false $remembered3),
            (Expect "404 noted in the log" $true ($log3 -match "(?m)^SKIPS\tnot sent: older server")),
            (Expect "503 exit" 1 $g4.Exit),
            (Expect "503 says so" $true $g4.Text.Contains("not accepting uploads right now")),
            (Expect "no connection exit" 1 $g5.Exit),
            (Expect "no connection says so" $true $g5.Text.Contains("Lost the connection to Banhall.")),
            (Expect "no connection still lists them" $true $csv5.Contains("big.docx")),
            (Expect "server errors" "" ($r4State.ServerErrors -join ";")) |
                Where-Object { $_ } | Select-Object -First 1
        }

        # --- GR-7: a folder with no documents at all --------------------------
        $appsZ = Join-Path $r4Dir "$fl-zero/Applications"
        $looseZ = Join-Path $r4Dir "$fl-zero/Pictures"
        $kitZ = Join-Path $r4Dir "$fl-zero/kit"
        $kitZ2 = Join-Path $r4Dir "$fl-zero/kit2"
        New-R3File $appsZ "Cedarline Systems $fl/2025 - Mar 31/Submitted/photo.png" "png $fl"
        New-R3File $looseZ "Cedarline Systems $fl/2025 - Mar 31/holiday.png" "png $fl"
        New-R4Kit $kitZ $fl $r4State.Base
        New-R4Kit $kitZ2 $fl $r4State.Base
        $n3 = $r4State.Skips.Count
        $z1 = Invoke-R3Run $kitZ $fl $appsZ "`n"
        $n4 = $r4State.Skips.Count
        $z2 = Invoke-R3Run $kitZ2 $fl $looseZ "`n"
        $n5 = $r4State.Skips.Count
        Check "fixes-r4 GR-7 ($fl): a folder with no documents sends its skips only when it is under an Applications folder" {
            (Expect "anchored exit" 0 $z1.Exit),
            (Expect "anchored nothing to upload" $true $z1.Text.Contains("Nothing to upload")),
            (Expect "anchored sent the skip" "Cedarline Systems $fl/2025 - Mar 31/Submitted/photo.png=file_type" ((@(@($r4State.Skips)[$n3..($n4 - 1)] | ForEach-Object { "$($_.path)=$($_.reason)" })) -join "|")),
            (Expect "loose exit" 0 $z2.Exit),
            (Expect "loose nothing to upload" $true $z2.Text.Contains("Nothing to upload")),
            (Expect "loose sent nothing" 0 ($n5 - $n4)) |
                Where-Object { $_ } | Select-Object -First 1
        }
    }
} finally {
    if ($r4Srv) { Stop-EdgeFakeBanhall $r4Srv $r4State }
    Remove-Item -LiteralPath $r4Dir -Recurse -Force -ErrorAction SilentlyContinue
}

}

Write-Host ""
Write-Host ("{0} passed, {1} failed" -f $script:pass, $script:fail)
if ($script:fail -gt 0) { exit 1 }
exit 0
