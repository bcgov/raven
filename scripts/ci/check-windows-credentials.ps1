# check-windows-credentials.ps1
# CI check for scripts\setup-credentials.ps1 and the Windows credential loader.
# Runs under Windows PowerShell 5.1 with real DPAPI, a scratch home directory
# and fake values. It never touches the real %USERPROFILE%\.raven.
#
# Not covered here (needs a person): the interactive prompts and -Set, which
# read typed input.
#
# Usage (from repo root, after the auth package is built):
#   powershell -ExecutionPolicy Bypass -File scripts\ci\check-windows-credentials.ps1

# Not "Stop": under Windows PowerShell 5.1 that turns any stderr line from a
# child process into a terminating error. Every step is checked explicitly.
$ErrorActionPreference = "Continue"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$Setup    = Join-Path $RepoRoot "scripts\setup-credentials.ps1"
$Loader   = Join-Path $PSScriptRoot "check-windows-loader.mjs"
$Scratch  = Join-Path ([System.IO.Path]::GetTempPath()) ("raven-cred-check-" + [guid]::NewGuid().ToString("N"))
$HomeDir  = Join-Path $Scratch "home"
$RavenDir = Join-Path $HomeDir ".raven"
$Store    = Join-Path $RavenDir ".env.dpapi"
$LegacyEnv = Join-Path $RavenDir ".env"
New-Item -ItemType Directory -Path $RavenDir -Force | Out-Null

# The setup script resolves its paths from USERPROFILE.
$env:USERPROFILE = $HomeDir

$script:Failures = 0
function Check([string]$what, [bool]$ok) {
    if ($ok) { Write-Host "  ok    $what" }
    else { Write-Host "  FAIL  $what" -ForegroundColor Red; $script:Failures++ }
}

# Run the setup script in a child Windows PowerShell; returns exit code and output.
function Invoke-Setup {
    $output = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Setup @args 2>&1 | Out-String
    return @{ Code = $LASTEXITCODE; Output = $output }
}

# Load the store through the real loader and compare with what is expected.
function Test-Loader([string]$what, $expected) {
    $expectedFile = Join-Path $Scratch "expected.json"
    $expected | ConvertTo-Json -Depth 4 | Set-Content $expectedFile -Encoding UTF8
    $output = & node $Loader $HomeDir $expectedFile 2>&1 | Out-String
    Check "$what ($($output.Trim()))" ($LASTEXITCODE -eq 0)
}

function Get-StoreHash { return (Get-FileHash $Store -Algorithm SHA256).Hash }

Write-Host "PowerShell $($PSVersionTable.PSVersion) ($($PSVersionTable.PSEdition))"
Check "runs under Windows PowerShell 5.1" ($PSVersionTable.PSVersion.Major -eq 5)

# --- 1. Import a plain-text file -------------------------------------------
Write-Host "1. -ImportEnv"
$special = 'p@ss=w0rd!$%^&*()'
# Non-ASCII characters are built from code points: Windows PowerShell 5.1
# reads a script without a byte-order mark in the ANSI code page.
$unicode = "p" + [char]0x00E4 + "ssw" + [char]0x00F6 + "rd-" + [char]0x4E2D + [char]0x6587
$envText = @(
    "RAVEN_TEST_A=alpha",
    "RAVEN_TEST_CUT=pa#ss",
    "RAVEN_TEST_ML=`"line1`nline2`"",
    "RAVEN_TEST_B=`"quoted#ok`"",
    "RAVEN_TEST_SPECIAL='$special'",
    "RAVEN_TEST_UNICODE=$unicode"
) -join "`n"
[System.IO.File]::WriteAllText($LegacyEnv, $envText, (New-Object System.Text.UTF8Encoding($false)))

$r = Invoke-Setup -ImportEnv
Check "exit code 1, because two values were skipped" ($r.Code -eq 1)
Check "the encrypted file was created" (Test-Path $Store)
Check "names the value cut at '#'" ($r.Output -match "RAVEN_TEST_CUT")
Check "refuses the value with a line break" ($r.Output -match '"multiline":\["RAVEN_TEST_ML"\]')
Check "says to keep the plain-text file" ($r.Output -match "Keep .* for now")
Check "does not print a stored value" (-not ($r.Output -match "alpha|quoted#ok"))

$raw = Get-Content $Store -Raw
Check "no value is stored in plain text" (-not ($raw -match "alpha|quoted#ok|w0rd"))

# --- 2. File permissions ----------------------------------------------------
Write-Host "2. File permissions"
$acl = Get-Acl $Store
$me  = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
# Compare SIDs as text; the list is printed so a failure shows who has access.
$sids = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
Check "inherited permissions are removed" $acl.AreAccessRulesProtected
Check "only the current user has access (SIDs with access: $($sids -join ', '); current user: $($me.Value))" (($sids.Count -eq 1) -and ($sids[0] -eq $me.Value))
if (-not (($sids.Count -eq 1) -and ($sids[0] -eq $me.Value))) {
    # Show each entry and whether it is inherited, to tell a script fault from a runner default.
    $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
        Write-Host "        $($_.IdentityReference.Value) $($_.FileSystemRights) inherited=$($_.IsInherited)"
    }
    Write-Host "        owner: $($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value)"
    icacls $Store | ForEach-Object { Write-Host "        icacls: $_" }
}

# --- 3. Verify --------------------------------------------------------------
Write-Host "3. -Verify"
$r = Invoke-Setup -Verify
Check "exit code 0" ($r.Code -eq 0)
Check "lists the stored names" (($r.Output -match "RAVEN_TEST_A") -and ($r.Output -match "RAVEN_TEST_B") -and ($r.Output -match "RAVEN_TEST_SPECIAL"))
Check "masks the values" (-not ($r.Output -match "alpha|quoted#ok|w0rd"))

# --- 4. The loader decrypts what the script stored ---------------------------
Write-Host "4. Loader round trip"
Test-Loader "loads the stored values and never the plain-text file" @{
    present  = @{ RAVEN_TEST_A = "alpha"; RAVEN_TEST_B = "quoted#ok"; RAVEN_TEST_SPECIAL = $special; RAVEN_TEST_UNICODE = $unicode }
    absent   = @("RAVEN_TEST_CUT", "RAVEN_TEST_ML")
    warnings = @("is no longer read", "setup-credentials.ps1 -ImportEnv")
}

# --- 5. Unset ---------------------------------------------------------------
Write-Host "5. -Unset"
Remove-Item $LegacyEnv
$r = Invoke-Setup -Unset RAVEN_TEST_A
Check "exit code 0" ($r.Code -eq 0)
Test-Loader "the removed setting is gone, the others remain, no warning" @{
    present  = @{ RAVEN_TEST_B = "quoted#ok"; RAVEN_TEST_SPECIAL = $special }
    absent   = @("RAVEN_TEST_A")
    warnings = @()
}

# --- 6. A complete import advises deletion -----------------------------------
Write-Host "6. Complete import"
$extra = Join-Path $Scratch "extra.env"
"RAVEN_TEST_C=gamma" | Set-Content $extra -Encoding ASCII
$r = Invoke-Setup -ImportEnv -EnvFile $extra
Check "exit code 0" ($r.Code -eq 0)
Check "advises deleting the imported file" ($r.Output -match "then delete the imported file")

# --- 7. A store that cannot be read in full is never overwritten -------------
Write-Host "7. Unreadable value"
$json = Get-Content $Store -Raw | ConvertFrom-Json
$json.RAVEN_TEST_B = "not-a-dpapi-blob"
$json | ConvertTo-Json | Set-Content $Store -Encoding UTF8
$before = Get-StoreHash

$r = Invoke-Setup -Unset RAVEN_TEST_C
Check "-Unset stops with exit code 1" ($r.Code -eq 1)
Check "-Unset names the unreadable value" ($r.Output -match "RAVEN_TEST_B")
"RAVEN_TEST_D=delta" | Set-Content $extra -Encoding ASCII
$r = Invoke-Setup -ImportEnv -EnvFile $extra
Check "-ImportEnv stops with exit code 1" ($r.Code -eq 1)
Check "the file is unchanged" ((Get-StoreHash) -eq $before)

$r = Invoke-Setup -Verify
Check "-Verify reports failure and names the failed value" (($r.Code -eq 1) -and ($r.Output -match '"failedKeys":\["RAVEN_TEST_B"\]'))
Test-Loader "the loader warns about it and still loads the rest" @{
    present  = @{ RAVEN_TEST_C = "gamma"; RAVEN_TEST_SPECIAL = $special }
    absent   = @("RAVEN_TEST_B")
    warnings = @("could not be decrypted", "RAVEN_TEST_B")
}

# --- 8. A file that is not JSON ----------------------------------------------
Write-Host "8. File that is not JSON"
"garbage{" | Set-Content $Store -Encoding ASCII
$before = Get-StoreHash
$r = Invoke-Setup -Unset RAVEN_TEST_C
Check "-Unset stops with exit code 1" ($r.Code -eq 1)
$r = Invoke-Setup -Verify
Check "-Verify stops with exit code 1" ($r.Code -eq 1)
Check "the file is unchanged" ((Get-StoreHash) -eq $before)
Test-Loader "the loader reports a file that is not JSON" @{
    present  = @{}
    absent   = @("RAVEN_TEST_C")
    warnings = @("could not be read or decrypted")
}
Set-Content $Store -Value $null
Test-Loader "the loader reports an empty file" @{
    present  = @{}
    absent   = @("RAVEN_TEST_C")
    warnings = @("could not be read or decrypted")
}
"null" | Set-Content $Store -Encoding ASCII
Test-Loader "the loader reports a file that holds JSON null" @{
    present  = @{}
    absent   = @("RAVEN_TEST_C")
    warnings = @("could not be read or decrypted")
}
"0" | Set-Content $Store -Encoding ASCII
$before = Get-StoreHash
$r = Invoke-Setup -Unset RAVEN_TEST_C
Check "-Unset stops on a file that holds a JSON number" ($r.Code -eq 1)
"RAVEN_TEST_D=delta" | Set-Content $extra -Encoding ASCII
$r = Invoke-Setup -ImportEnv -EnvFile $extra
Check "-ImportEnv stops on a file that holds a JSON number" ($r.Code -eq 1)
Check "the file is unchanged" ((Get-StoreHash) -eq $before)

# --- 9. Argument checks -------------------------------------------------------
Write-Host "9. Arguments"
$r = Invoke-Setup -Unset lower_case
Check "rejects an invalid setting name with exit code 2" ($r.Code -eq 2)
$r = Invoke-Setup -Verify -Unset RAVEN_TEST_C
Check "rejects two modes at once with exit code 2" ($r.Code -eq 2)

Write-Host ""
if ($script:Failures -gt 0) {
    Write-Host "$($script:Failures) check(s) failed." -ForegroundColor Red
    exit 1
}
Write-Host "All Windows credential checks passed." -ForegroundColor Green
exit 0
