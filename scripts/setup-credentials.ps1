# setup-credentials.ps1
# Stores RAVEN settings and credentials in a DPAPI-encrypted file (~/.raven/.env.dpapi).
# DPAPI binds encryption to the current Windows user account on this machine -
# the resulting file cannot be decrypted by other users or on other machines.
#
# RAVEN no longer reads ~/.raven/.env. Every setting, secret or not, lives in
# this file (or in a real environment variable, which always wins).
#
# Usage (from repo root):
#   powershell -ExecutionPolicy Bypass -File scripts\setup-credentials.ps1
#       Create or update the stored settings, prompt by prompt.
#   powershell -ExecutionPolicy Bypass -File scripts\setup-credentials.ps1 -Verify
#       List the stored setting names, values masked.
#   powershell -ExecutionPolicy Bypass -File scripts\setup-credentials.ps1 -ImportEnv [-EnvFile path]
#       Move a plain-text .env file into the encrypted file (default ~/.raven/.env).
#   powershell -ExecutionPolicy Bypass -File scripts\setup-credentials.ps1 -Set NAME
#       Store one setting. The value is prompted, never passed as an argument.
#   powershell -ExecutionPolicy Bypass -File scripts\setup-credentials.ps1 -Unset NAME
#       Remove one setting.
#
# To delete all stored credentials:
#   Remove-Item "$env:USERPROFILE\.raven\.env.dpapi"

[CmdletBinding()]
param(
    [switch]$Verify,
    [switch]$ImportEnv,
    [string]$EnvFile,
    [string]$Set,
    [string]$Unset
)

$CredDir   = Join-Path $env:USERPROFILE ".raven"
$CredFile  = Join-Path $CredDir ".env.dpapi"
$LegacyEnv = Join-Path $CredDir ".env"

function Protect-String([string]$plain) {
    $secStr = ConvertTo-SecureString $plain -AsPlainText -Force
    return ConvertFrom-SecureString $secStr   # DPAPI-encrypts, returns base64 blob
}

function Unprotect-String([string]$encrypted) {
    $secStr = ConvertTo-SecureString $encrypted
    $bstr   = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secStr)
    try   { return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

# Setting names are environment-variable names.
function Test-SettingName([string]$name) {
    return $name -cmatch '^[A-Z][A-Z0-9_]*$'
}

# True when a setting's value should not be echoed while it is typed.
function Test-SensitiveName([string]$name) {
    return $name -cmatch 'PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|_PAT$|_KEY$|FEDAUTH|RTFA'
}

# True when a value contains a line break. Such a value is never stored: RAVEN
# reads this file back one line per setting, so the value would be cut short.
function Test-LineBreak([string]$value) {
    return $value -match '[\r\n]'
}

# Set by Read-Store when the stored file exists but could not be read in full.
$script:StoreProblem = $null

# Decrypt the stored file into a name -> plain value table. Values that cannot
# be decrypted (file created by another user or machine) are left out, and
# $script:StoreProblem then says what could not be read.
function Read-Store {
    $table = [ordered]@{}
    $script:StoreProblem = $null
    if (-not (Test-Path $CredFile)) { return $table }
    $stored = $null
    try {
        $raw = Get-Content $CredFile -Raw -ErrorAction Stop
        if (-not [string]::IsNullOrWhiteSpace($raw)) { $stored = $raw | ConvertFrom-Json -ErrorAction Stop }
    } catch { $stored = $null }
    # Only a JSON object is a store. A scalar such as 0 or true has no
    # properties, so it would pass for an empty store and be overwritten.
    if ($stored -isnot [System.Management.Automation.PSCustomObject]) {
        $script:StoreProblem = "$CredFile could not be read (empty or not a JSON object)."
        return $table
    }
    $failed = @()
    foreach ($prop in $stored.PSObject.Properties) {
        try { $table[$prop.Name] = Unprotect-String $prop.Value }
        catch { $failed += $prop.Name }
    }
    if ($failed.Count -gt 0) {
        $script:StoreProblem = "$($failed.Count) value(s) in $CredFile could not be decrypted (stored by a different user or machine?): $($failed -join ', ')"
    }
    return $table
}

# A store that could not be read in full must not be replaced: saving would
# drop every value that failed to decrypt. The one-shot modes stop here and
# leave the file as it is.
function Stop-IfStoreUnreadable {
    if (-not $script:StoreProblem) { return }
    Write-Host "Error: $($script:StoreProblem)" -ForegroundColor Red
    Write-Host "Nothing was changed. Check the file with -Verify. To replace it, run this script with no arguments and answer yes to the overwrite question."
    exit 1
}

# Encrypt every value and replace the stored file, readable only by this user.
function Save-Store($table) {
    $encrypted = [ordered]@{}
    foreach ($name in $table.Keys) { $encrypted[$name] = Protect-String $table[$name] }
    # A failed write must stop the run: the callers go on to report success
    # and may advise deleting the plain-text copy.
    try {
        if (-not (Test-Path $CredDir)) {
            New-Item -ItemType Directory -Path $CredDir -Force -ErrorAction Stop | Out-Null
        }
        $encrypted | ConvertTo-Json | Set-Content $CredFile -Encoding UTF8 -ErrorAction Stop
    } catch {
        Write-Host "Error: could not write ${CredFile}: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host "Nothing was stored."
        exit 1
    }

    # Restrict permissions: remove inherited ACEs, grant only the current user full control
    # icacls is used instead of Set-Acl to avoid requiring SeSecurityPrivilege
    if (Get-Command icacls -ErrorAction SilentlyContinue) {
        $currentUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        icacls $CredFile /inheritance:r /grant:r "*${currentUserSid}:(F)" | Out-Null
        # /inheritance:r only drops inherited entries. Where the folder passes
        # none down, Windows gives a new file explicit entries for SYSTEM and
        # Administrators; remove whatever is left that is not the current user.
        foreach ($rule in (Get-Acl $CredFile).GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
            $otherSid = $rule.IdentityReference.Value
            if ($otherSid -ne $currentUserSid) { icacls $CredFile /remove "*$otherSid" | Out-Null }
        }
    } else {
        Write-Host "Warning: icacls was not found, so file permissions were not restricted." -ForegroundColor Yellow
    }
}

# Parse a plain-text .env file with the same rules RAVEN used to read it.
# The parsing runs in Node (bundled runtime first, then PATH) so quoting and
# '#' handling match exactly. Returns $null when the file or Node is missing.
# The script below contains no double quotes: Windows PowerShell mangles them
# in native-command arguments. Output is ASCII-only JSON for the same reason.
function Read-EnvFile([string]$path) {
    if (-not (Test-Path $path)) { return $null }
    $module = Join-Path $PSScriptRoot "../packages/auth/dist/load-env.js"
    if (-not (Test-Path $module)) {
        $module = Join-Path $PSScriptRoot "../runtime/node_modules/@nrs/auth/dist/load-env.js"
    }
    $node = Join-Path $PSScriptRoot "../runtime/node.exe"
    if (-not (Test-Path $node)) {
        $found = Get-Command node -ErrorAction SilentlyContinue
        if ($found) { $node = $found.Source } else { $node = $null }
    }
    if (-not $node -or -not (Test-Path $module)) {
        Write-Host "Cannot read ${path}: Node.js or the built RAVEN auth package was not found (run 'npm run build')." -ForegroundColor Red
        return $null
    }
    $js = @'
import { pathToFileURL } from 'node:url';
const m = await import(pathToFileURL(process.argv[1]).href);
const f = m.readLegacyEnvFile(process.argv[2]);
process.stdout.write(JSON.stringify(f).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
'@
    $json = & $node --input-type=module -e $js (Resolve-Path $module).Path (Resolve-Path $path).Path
    if ($LASTEXITCODE -ne 0 -or -not $json) { return $null }
    $parsed = ($json -join "") | ConvertFrom-Json
    if ($null -eq $parsed) { return $null }
    $truncated = @($parsed.truncatedKeys)
    $values = [ordered]@{}
    foreach ($prop in $parsed.values.PSObject.Properties) {
        # A value an unquoted '#' cut short is left out: half a password would
        # break authentication with no explanation.
        if ($truncated -notcontains $prop.Name) { $values[$prop.Name] = [string]$prop.Value }
    }
    return @{ Values = $values; Truncated = $truncated }
}

function Write-Truncated($truncated, [string]$path) {
    if ($truncated.Count -eq 0) { return }
    Write-Host "Not imported from $path, because an unquoted '#' cuts the value short there:" -ForegroundColor Yellow
    Write-Host "  $($truncated -join ', ')"
    Write-Host "  Store each one with: scripts\setup-credentials.ps1 -Set NAME"
    Write-Host ""
}

function Write-Multiline($names) {
    if (@($names).Count -eq 0) { return }
    Write-Host "Not stored, because the value contains a line break: $($names -join ', ')" -ForegroundColor Yellow
}

# Closing advice about the plain-text file. Deleting it is only suggested when
# nothing in it is still missing from the encrypted file.
function Write-LegacyAdvice([string]$path, $pending, [bool]$unreadable = $false) {
    if (-not (Test-Path $path)) { return }
    if ($unreadable) {
        Write-Host "Keep ${path}: it could not be read, so nothing was taken from it." -ForegroundColor Yellow
        Write-Host "  Fix the problem reported above and run this script with -ImportEnv, then delete the file."
        return
    }
    if (@($pending).Count -eq 0) {
        Write-Host "RAVEN no longer reads $path. Once the stored keys look right, delete it:" -ForegroundColor Yellow
        Write-Host "  Remove-Item `"$path`""
    } else {
        Write-Host "Keep $path for now. It holds values that are not stored yet, or that differ from the stored ones:" -ForegroundColor Yellow
        Write-Host "  $($pending -join ', ')"
        Write-Host "  Store each one with: scripts\setup-credentials.ps1 -Set NAME. Delete the file after that."
    }
}

function Format-Masked([string]$val) {
    if ($val.Length -le 4) { return "****" }
    return $val.Substring(0,2) + ("*" * ($val.Length - 4)) + $val.Substring($val.Length - 2)
}

$modes = @($Verify.IsPresent, $ImportEnv.IsPresent, [bool]$Set, [bool]$Unset) | Where-Object { $_ }
if (@($modes).Count -gt 1) {
    Write-Host "Error: use only one of -Verify, -ImportEnv, -Set, -Unset." -ForegroundColor Red
    exit 2
}
if ($EnvFile -and -not $ImportEnv) {
    Write-Host "Error: -EnvFile is only valid with -ImportEnv." -ForegroundColor Red
    exit 2
}
foreach ($name in @($Set, $Unset)) {
    if ($name -and -not (Test-SettingName $name)) {
        Write-Host "Error: `"$name`" is not a valid setting name (expected UPPER_SNAKE_CASE)." -ForegroundColor Red
        exit 2
    }
}

# --- Verify mode ---
if ($Verify) {
    if (-not (Test-Path $CredFile)) {
        Write-Host "No encrypted credential file found at: $CredFile" -ForegroundColor Yellow
        Write-Host "Run this script without -Verify to create one."
        exit 1
    }
    $stored = $null
    try { $stored = Get-Content $CredFile -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop } catch { $stored = $null }
    if ($stored -isnot [System.Management.Automation.PSCustomObject]) {
        Write-Host "$CredFile could not be read (empty or not a JSON object)." -ForegroundColor Red
        exit 1
    }
    Write-Host "Stored credential keys: $($stored.PSObject.Properties.Name -join ', ')" -ForegroundColor Cyan
    foreach ($prop in $stored.PSObject.Properties) {
        try {
            $val = Unprotect-String $prop.Value
            Write-Host "  $($prop.Name): $(Format-Masked $val)" -ForegroundColor Green
        } catch {
            Write-Host "  $($prop.Name): [decryption failed - was this encrypted by a different user/machine?]" -ForegroundColor Red
        }
    }
    exit 0
}

# --- Import mode ---
if ($ImportEnv) {
    $path = if ($EnvFile) { $EnvFile } else { $LegacyEnv }
    $file = Read-EnvFile $path
    if ($null -eq $file) {
        Write-Host "Could not read $path." -ForegroundColor Red
        exit 1
    }
    $store = Read-Store
    Stop-IfStoreUnreadable
    $imported = @(); $alreadyStored = @(); $invalid = @(); $multiline = @()
    foreach ($name in $file.Values.Keys) {
        $value = $file.Values[$name]
        if (-not (Test-SettingName $name)) { $invalid += $name }
        elseif ([string]::IsNullOrEmpty($value)) { continue }
        elseif (Test-LineBreak $value) { $multiline += $name }
        elseif ($store.Contains($name)) { $alreadyStored += $name }
        else { $store[$name] = $value; $imported += $name }
    }
    Write-Host ""
    Write-Truncated $file.Truncated $path
    if ($imported.Count -gt 0) {
        Save-Store $store
        Write-Host "Imported $($imported.Count) setting(s) into ${CredFile}:" -ForegroundColor Green
        Write-Host "  $($imported -join ', ')"
    } else {
        Write-Host "Nothing to import."
    }
    if ($alreadyStored.Count -gt 0) {
        Write-Host "Already stored, left unchanged (use -Set NAME to replace): $($alreadyStored -join ', ')"
    }
    if ($invalid.Count -gt 0) {
        Write-Host "Ignored, not valid setting names: $($invalid -join ', ')"
    }
    Write-Multiline $multiline
    Write-Host ""
    Write-Host "Run this script with -Verify to confirm the stored keys."
    $skipped = @($file.Truncated) + $multiline
    Write-LegacyAdvice $path (@($skipped) + @($alreadyStored | Where-Object { $skipped -notcontains $_ }))
    # A skipped value makes the import partial; the exit code says so.
    if (@($skipped).Count -gt 0) { exit 1 }
    exit 0
}

# --- Unset mode ---
if ($Unset) {
    $store = Read-Store
    Stop-IfStoreUnreadable
    if ($store.Contains($Unset)) {
        $store.Remove($Unset)
        Save-Store $store
        Write-Host "Removed $Unset."
    } else {
        Write-Host "$Unset is not stored; nothing changed."
    }
    exit 0
}

# --- Set mode ---
if ($Set) {
    # Read the store first, so a problem stops the run before a secret is typed.
    $store = Read-Store
    Stop-IfStoreUnreadable
    if (Test-SensitiveName $Set) {
        $sec = Read-Host "Value for $Set" -AsSecureString
        $value = ""
        if ($sec.Length -gt 0) {
            $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
            try { $value = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
            finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
        }
    } else {
        $value = Read-Host "Value for $Set"
    }
    if ([string]::IsNullOrEmpty($value)) {
        Write-Host "No value entered; nothing changed."
        exit 1
    }
    if (Test-LineBreak $value) {
        Write-Host "Error: $Set was not stored: the value contains a line break." -ForegroundColor Red
        exit 1
    }
    $store[$Set] = $value
    Save-Store $store
    Write-Host "Stored $Set in $CredFile." -ForegroundColor Green
    exit 0
}

# --- Setup mode ---
Write-Host ""
Write-Host "RAVEN Credential Setup (Windows DPAPI Encryption)" -ForegroundColor Cyan
Write-Host "==================================================" -ForegroundColor Cyan
Write-Host "Credentials are encrypted with DPAPI and bound to your Windows user"
Write-Host "account on this machine. They cannot be read by other users or copied"
Write-Host "to another machine."
Write-Host "Settings without a prompt here (see .env.example) are stored with -Set NAME."
Write-Host ""

# Load existing values for defaults
$existing = Read-Store
if ($script:StoreProblem) {
    Write-Host $script:StoreProblem -ForegroundColor Yellow
    Write-Host "Continuing replaces the file. The values that could not be read will be lost."
    $answer = Read-Host "Overwrite? (yes/no)"
    if ("$answer".Trim().ToLower() -ne "yes") {
        Write-Host "Nothing changed."
        exit 1
    }
}
if ($existing.Count -gt 0) {
    Write-Host "Existing encrypted credentials found - press Enter to keep each value, or type :clear to erase it." -ForegroundColor Yellow
    Write-Host ""
}

# First run after the move away from ~/.raven/.env: its settings become
# defaults for any prompt left blank, and the ones without a prompt are
# carried into the encrypted file as they are. Stored values win.
$legacy = Read-EnvFile $LegacyEnv
# The file is there but could not be read (no Node.js, no built auth package,
# no permission): nothing is imported from it, and the closing advice must
# not suggest deleting it.
$legacyUnreadable = ($null -eq $legacy) -and (Test-Path $LegacyEnv)
if ($legacyUnreadable) {
    Write-Host "$LegacyEnv could not be read; its settings are not offered as defaults." -ForegroundColor Yellow
    Write-Host ""
}
$fromEnv = @()
$legacyMultiline = @()
# Names answered at a prompt (a typed value or :clear): the answer stands, so
# a different value in the plain-text file is not something still to store.
$script:Answered = @()
if ($null -ne $legacy) {
    Write-Truncated $legacy.Truncated $LegacyEnv
    foreach ($name in $legacy.Values.Keys) {
        $value = $legacy.Values[$name]
        if ((Test-SettingName $name) -and (Test-LineBreak $value)) { $legacyMultiline += $name; continue }
        if ((Test-SettingName $name) -and -not [string]::IsNullOrEmpty($value) -and -not $existing.Contains($name)) {
            $existing[$name] = $value
            $fromEnv += $name
        }
    }
    if ($fromEnv.Count -gt 0) {
        Write-Host "Found in ${LegacyEnv} and offered as defaults (press Enter to keep): $($fromEnv -join ', ')" -ForegroundColor Yellow
        Write-Host ""
    }
}

function Prompt-Value([string]$name, [string]$prompt, [bool]$isSensitive = $false) {
    $current = $existing[$name]
    $hint    = if ($current) { " [Enter to keep; :clear to erase]" } else { "" }
    if ($isSensitive) {
        $sec  = Read-Host "${prompt}${hint}" -AsSecureString
        $plain = if ($sec.Length -gt 0) {
            $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
            try {
                [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
            }
            finally {
                [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
            }
        } else { $current }
        if ($sec.Length -gt 0) { $script:Answered += $name }
    } else {
        $plain = Read-Host "${prompt}${hint}"
        if ([string]::IsNullOrEmpty($plain)) { $plain = $current } else { $script:Answered += $name }
    }
    if ($plain -ceq ":clear") {
        $existing.Remove($name)
        return $null
    }
    if ($plain -and (Test-LineBreak $plain)) {
        Write-Host "  $name was not changed: the value contains a line break." -ForegroundColor Yellow
        return $current
    }
    return $plain
}

Write-Host "Atlassian (leave blank to skip)" -ForegroundColor Cyan
$baseUrl  = Prompt-Value "ATLASSIAN_BASE_URL"  "Atlassian base URL (e.g. https://apps.example.gov.bc.ca)"
$email    = Prompt-Value "ATLASSIAN_EMAIL"      "IDIR email (e.g. Jane.Smith@gov.bc.ca)"
$password = Prompt-Value "ATLASSIAN_PASSWORD"   "IDIR password" -isSensitive $true
$srvPass  = Prompt-Value "SERVER_A_PASSWORD"    "_A account password (leave blank to skip)" -isSensitive $true

Write-Host ""
Write-Host "Azure DevOps (leave blank to skip)" -ForegroundColor Cyan
$adoBaseUrl       = Prompt-Value "ADO_BASE_URL"            "ADO HTTPS base URL (required with PAT; Cloud: https://dev.azure.com)"
$adoCollection    = Prompt-Value "ADO_DEFAULT_COLLECTION"  "ADO Cloud organization or Server collection (e.g. DefaultCollection)"
$adoPat           = Prompt-Value "ADO_PAT"                 "ADO Personal Access Token" -isSensitive $true
$adoProject       = Prompt-Value "ADO_DEFAULT_PROJECT"     "ADO default project name (leave blank to skip)"
$adoApiVersion    = Prompt-Value "ADO_API_VERSION"          "ADO API version (optional; default 7.1)"

Write-Host ""
Write-Host "Jarvis API (leave blank to skip)" -ForegroundColor Cyan
$jarvisToken      = Prompt-Value "JARVIS_TOKEN"            "Jarvis Authorization Token" -isSensitive $true
$jarvisBaseUrl    = Prompt-Value "JARVIS_BASE_URL"         "Jarvis base URL (required with token; e.g. https://jarvis-api.example.gov.bc.ca)"

Write-Host ""
Write-Host "SonarQube (leave blank to skip)" -ForegroundColor Cyan
$sonarUrl   = Prompt-Value "SONARQUBE_URL"     "SonarQube HTTPS base URL (required with token; Cloud: https://sonarcloud.io)"
$sonarToken = Prompt-Value "SONARQUBE_TOKEN"   "SonarQube user token" -isSensitive $true
$sonarBin   = Prompt-Value "SONAR_SCANNER_BIN" "SonarQube scanner binary path (optional when sonar-scanner is on PATH)"

Write-Host ""
Write-Host "RFC Buddy (leave blank to skip)" -ForegroundColor Cyan
$rfcbuddyUrl   = Prompt-Value "RFCBUDDY_URL"   "RFC Buddy base URL (e.g. https://rfcbuddy.example.com/api/v1/)"
$rfcbuddyPat   = Prompt-Value "RFCBUDDY_PAT"   "RFC Buddy Personal Access Token (PAT)" -isSensitive $true

Write-Host ""
Write-Host "Artifactory (leave blank to skip)" -ForegroundColor Cyan
$artifactoryUrl      = Prompt-Value "ARTIFACTORY_URL"      "Internal Artifactory HTTPS base URL"
$artifactoryEmail    = Prompt-Value "ARTIFACTORY_EMAIL"    "Artifactory IDIR email"
$artifactoryPassword = Prompt-Value "ARTIFACTORY_PASSWORD" "Artifactory IDIR password" -isSensitive $true

Write-Host ""
Write-Host "Jenkins (leave blank to skip; API token is recommended for writes)" -ForegroundColor Cyan
$jenkinsUrl      = Prompt-Value "JENKINS_URL"      "Jenkins HTTPS base URL (e.g. https://jenkins.example.gov.bc.ca/jenkins)"
$jenkinsUser     = Prompt-Value "JENKINS_USER"     "Jenkins username"
$jenkinsToken    = Prompt-Value "JENKINS_TOKEN"    "Jenkins API token" -isSensitive $true
$jenkinsPassword = Prompt-Value "JENKINS_PASSWORD" "Jenkins password (leave blank when using an API token)" -isSensitive $true

Write-Host ""
Write-Host "GitHub (leave blank to skip)" -ForegroundColor Cyan
Write-Host "Required token scopes: security_events, issues, pull_requests, contents, metadata"
$githubToken = Prompt-Value "GITHUB_TOKEN" "GitHub Personal Access Token (PAT)" -isSensitive $true
$githubApiUrl = Prompt-Value "GITHUB_API_URL" "GitHub API URL (default: https://api.github.com)"
$githubAllowList = Prompt-Value "GITHUB_REPOSITORY_ALLOWLIST" "GitHub repository allow-list (comma-separated, e.g. octo-org/example-repo,octo-org/*)"
$githubAutofix = Prompt-Value "GITHUB_ENABLE_AUTOFIX" "Enable GitHub autofix tools? (true/false; default false)"
$githubMerge = Prompt-Value "GITHUB_ENABLE_MERGE" "Enable GitHub PR merge tool? (true/false; default false)"
$githubTimeout = Prompt-Value "GITHUB_TIMEOUT_MS" "GitHub request timeout in ms (default 30000)"

Write-Host ""
Write-Host "SSH key authentication for server tools (leave blank to use the _A password everywhere)" -ForegroundColor Cyan
$sshKeyPath       = Prompt-Value "SSH_KEY_PATH"       "Private key path (e.g. C:\Users\you\.ssh\id_ed25519)"
$sshKeyHosts      = Prompt-Value "SSH_KEY_HOSTS"      "Hosts that accept the key (comma-separated, or * for all)"
$sshKeyPassphrase = Prompt-Value "SSH_KEY_PASSPHRASE" "Key passphrase (leave blank if the key has none)" -isSensitive $true

Write-Host ""
Write-Host "Email alerts from the server dashboard (leave blank to skip)" -ForegroundColor Cyan
$smtpHost     = Prompt-Value "SMTP_HOST"     "SMTP relay host"
$smtpPort     = Prompt-Value "SMTP_PORT"     "SMTP port (default 25)"
$smtpFrom     = Prompt-Value "SMTP_FROM"     "From address for alerts"
$smtpUser     = Prompt-Value "SMTP_USER"     "SMTP username (leave blank for an unauthenticated relay)"
$smtpPassword = Prompt-Value "SMTP_PASSWORD" "SMTP password" -isSensitive $true

Write-Host ""

if ($githubToken -and -not $githubAllowList) {
    Write-Host "Error: GITHUB_REPOSITORY_ALLOWLIST is required when configuring GITHUB_TOKEN." -ForegroundColor Red
    exit 1
}
if ($jarvisToken -and [string]::IsNullOrWhiteSpace($jarvisBaseUrl)) {
    Write-Host "Error: JARVIS_BASE_URL is required when configuring JARVIS_TOKEN." -ForegroundColor Red
    exit 1
}
if ($adoPat -and [string]::IsNullOrWhiteSpace($adoBaseUrl)) {
    Write-Host "Error: ADO_BASE_URL is required when configuring ADO_PAT." -ForegroundColor Red
    exit 1
}
if ($sonarToken -and [string]::IsNullOrWhiteSpace($sonarUrl)) {
    Write-Host "Error: SONARQUBE_URL is required when configuring SONARQUBE_TOKEN." -ForegroundColor Red
    exit 1
}

# Collect the answers; Save-Store encrypts each value
$creds = [ordered]@{}
if ($baseUrl)       { $creds["ATLASSIAN_BASE_URL"] = $baseUrl }
if ($email)         { $creds["ATLASSIAN_EMAIL"] = $email }
if ($password)      { $creds["ATLASSIAN_PASSWORD"] = $password }
if ($srvPass)       { $creds["SERVER_A_PASSWORD"]      = $srvPass }
if ($adoBaseUrl)    { $creds["ADO_BASE_URL"]           = $adoBaseUrl }
if ($adoCollection) { $creds["ADO_DEFAULT_COLLECTION"] = $adoCollection }
if ($adoPat)        { $creds["ADO_PAT"]                = $adoPat }
if ($adoProject)    { $creds["ADO_DEFAULT_PROJECT"]    = $adoProject }
if ($adoApiVersion) { $creds["ADO_API_VERSION"]        = $adoApiVersion }
if ($jarvisToken)   { $creds["JARVIS_TOKEN"]           = $jarvisToken }
if ($jarvisBaseUrl) { $creds["JARVIS_BASE_URL"]        = $jarvisBaseUrl }
if ($sonarUrl)      { $creds["SONARQUBE_URL"]          = $sonarUrl }
if ($sonarToken)    { $creds["SONARQUBE_TOKEN"]        = $sonarToken }
if ($sonarBin)      { $creds["SONAR_SCANNER_BIN"]      = $sonarBin }
if ($rfcbuddyUrl)   { $creds["RFCBUDDY_URL"]           = $rfcbuddyUrl }
if ($rfcbuddyPat)   { $creds["RFCBUDDY_PAT"]           = $rfcbuddyPat }
if ($artifactoryUrl)      { $creds["ARTIFACTORY_URL"]      = $artifactoryUrl }
if ($artifactoryEmail)    { $creds["ARTIFACTORY_EMAIL"]    = $artifactoryEmail }
if ($artifactoryPassword) { $creds["ARTIFACTORY_PASSWORD"] = $artifactoryPassword }
if ($jenkinsUrl)      { $creds["JENKINS_URL"]      = $jenkinsUrl }
if ($jenkinsUser)     { $creds["JENKINS_USER"]     = $jenkinsUser }
if ($jenkinsToken)    { $creds["JENKINS_TOKEN"]    = $jenkinsToken }
if ($jenkinsPassword) { $creds["JENKINS_PASSWORD"] = $jenkinsPassword }
if ($githubToken)     { $creds["GITHUB_TOKEN"]     = $githubToken }
if ($githubApiUrl)    { $creds["GITHUB_API_URL"]  = $githubApiUrl }
if ($githubAllowList) { $creds["GITHUB_REPOSITORY_ALLOWLIST"] = $githubAllowList }
if ($githubAutofix)   { $creds["GITHUB_ENABLE_AUTOFIX"] = $githubAutofix }
if ($githubMerge)     { $creds["GITHUB_ENABLE_MERGE"] = $githubMerge }
if ($githubTimeout)   { $creds["GITHUB_TIMEOUT_MS"] = $githubTimeout }
if ($sshKeyPath)       { $creds["SSH_KEY_PATH"]       = $sshKeyPath }
if ($sshKeyHosts)      { $creds["SSH_KEY_HOSTS"]      = $sshKeyHosts }
if ($sshKeyPassphrase) { $creds["SSH_KEY_PASSPHRASE"] = $sshKeyPassphrase }
if ($smtpHost)     { $creds["SMTP_HOST"]     = $smtpHost }
if ($smtpPort)     { $creds["SMTP_PORT"]     = $smtpPort }
if ($smtpFrom)     { $creds["SMTP_FROM"]     = $smtpFrom }
if ($smtpUser)     { $creds["SMTP_USER"]     = $smtpUser }
if ($smtpPassword) { $creds["SMTP_PASSWORD"] = $smtpPassword }

# Carry forward any extra keys that were already stored (e.g. IMIS_CSV_PATH)
# or that came from ~/.raven/.env without a prompt above. A key answered with
# :clear was removed from $existing, so it does not come back here.
foreach ($name in @($existing.Keys)) {
    if (-not $creds.Contains($name)) {
        $creds[$name] = $existing[$name]
    }
}

Save-Store $creds

Write-Host "Credentials saved to: $CredFile" -ForegroundColor Green
Write-Host "The file is DPAPI-encrypted and restricted to your Windows account." -ForegroundColor Green
Write-Host ""
Write-Host "Run this script again with -Verify to confirm decryption works."
Write-Multiline $legacyMultiline

# What the plain-text file still holds that is not stored: values that were
# skipped, and values that differ from the stored one (the stored one won).
$pending = @()
if ($null -ne $legacy) {
    $pending += @($legacy.Truncated) + $legacyMultiline
    foreach ($name in $legacy.Values.Keys) {
        $value = $legacy.Values[$name]
        if ((Test-SettingName $name) -and -not [string]::IsNullOrEmpty($value) -and
            ($script:Answered -notcontains $name) -and ($pending -notcontains $name) -and
            ($creds[$name] -cne $value)) {
            $pending += $name
        }
    }
}
Write-LegacyAdvice $LegacyEnv $pending $legacyUnreadable
