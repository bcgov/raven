# -Verify inspects stored keys offline; -Action verify contacts selected providers.
# setup-credentials.ps1 -ImportEnv [-EnvFile path] explicitly imports a legacy file.
# setup-credentials.ps1 -Set NAME prompts for one setting.
# setup-credentials.ps1 -Unset NAME removes one setting.
[CmdletBinding()]
param(
    [ValidateSet('edit', 'check', 'verify', 'describe', 'inspect', 'help')]
    [string]$Action = 'edit',
    [switch]$Verify,
    [switch]$ImportEnv,
    [string]$EnvFile,
    [string]$Set,
    [string]$Unset,
    [switch]$Clear,
    [string[]]$Servers,
    [string[]]$Fields,
    [string]$ResultFile
)

$ErrorActionPreference = 'Stop'
$hasSet = $PSBoundParameters.ContainsKey('Set')
$hasUnset = $PSBoundParameters.ContainsKey('Unset')
if (($hasSet -and [string]::IsNullOrWhiteSpace($Set)) -or ($hasUnset -and [string]::IsNullOrWhiteSpace($Unset))) {
    Write-Error '-Set and -Unset require a non-empty setting name.' -ErrorAction Continue
    exit 2
}
$legacyModes = @($Verify.IsPresent, $ImportEnv.IsPresent, $hasSet, $hasUnset, $Clear.IsPresent) | Where-Object { $_ }
if (@($legacyModes).Count -gt 1 -or (@($legacyModes).Count -and
    ($PSBoundParameters.ContainsKey('Action') -or $Servers -or $Fields -or $ResultFile))) {
    Write-Error 'Choose one legacy mode, or -Action with scoped options, not both.' -ErrorAction Continue
    exit 2
}
if ($EnvFile -and -not $ImportEnv) {
    Write-Error '-EnvFile is only valid with -ImportEnv.' -ErrorAction Continue
    exit 2
}
$bundledNode = Join-Path $PSScriptRoot '..\runtime\node.exe'
if (Test-Path -LiteralPath $bundledNode) { $node = $bundledNode }
else { $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
$arguments = @((Join-Path $PSScriptRoot 'credential-flow.mjs'))
if ($Verify) { $arguments += '--verify' }
elseif ($ImportEnv) {
    $arguments += '--import-env'
    if ($EnvFile) { $arguments += $EnvFile }
}
elseif ($hasSet) { $arguments += @('--set', $Set) }
elseif ($hasUnset) { $arguments += @('--unset', $Unset) }
elseif ($Clear) { $arguments += '--clear' }
else { $arguments += $Action }
if ($Servers) { $arguments += @('--servers', ($Servers -join ',')) }
if ($Fields) { $arguments += @('--fields', ($Fields -join ',')) }
if ($ResultFile) { $arguments += @('--result-file', $ResultFile) }
& $node @arguments
exit $LASTEXITCODE
