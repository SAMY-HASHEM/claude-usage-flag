# claude-accounts for Windows PowerShell: the same as bin/claude-accounts (bash). Each account its own login,
# all sharing one conversations folder, so a switch continues the same conversation.
#
#   claude-accounts.ps1 add <name>   make a profile and sign in to it (once)
#   claude-accounts.ps1 [<name>]     start as <name> (default: the last one used)
#   claude-accounts.ps1 list         the profiles and who is signed in to each
param([string]$Command = '', [string]$Name = '')

$HomeDir = if ($env:CLAUDE_ACCOUNTS_HOME) { $env:CLAUDE_ACCOUNTS_HOME } else { Join-Path $HOME '.claude-accounts' }
$PluginDir = Split-Path -Parent $PSScriptRoot
$ClaudeBin = if ($env:CLAUDE_BIN) { $env:CLAUDE_BIN } else { 'claude' }
New-Item -ItemType Directory -Force $HomeDir | Out-Null

$Shared = Join-Path $HomeDir '.shared-projects'
New-Item -ItemType Directory -Force $Shared | Out-Null

function Test-Profile([string]$n) { $n -match '^[A-Za-z0-9_-][A-Za-z0-9._-]*$' }
# Every profile's conversations folder is a junction to one shared folder, so a switch continues the conversation.
# A profile that kept its own has them moved in first (conversation files are named by unique ids).
function Join-SharedProjects([string]$n) {
  $dir = Join-Path $HomeDir "$n\projects"
  $item = Get-Item $dir -Force -ErrorAction SilentlyContinue
  if ($item -and $item.LinkType) { return }
  if ($item) {
    Copy-Item (Join-Path $dir '*') $Shared -Recurse -Force
    Remove-Item $dir -Recurse -Force
  }
  New-Item -ItemType Junction -Path $dir -Target $Shared | Out-Null
}
function Get-ProfileEmail([string]$n) {
  try { (Get-Content (Join-Path $HomeDir "$n\.claude.json") -Raw | ConvertFrom-Json).oauthAccount.emailAddress } catch { '' }
}
function Test-Conversation([string]$n) {
  $key = (Get-Location).Path -replace '[^A-Za-z0-9]', '-'
  [bool](Get-ChildItem (Join-Path $Shared "$key\*.jsonl") -ErrorAction SilentlyContinue)
}
function Start-Profile([string]$n, [string[]]$extra) {
  Join-SharedProjects $n
  Set-Content -Encoding ascii (Join-Path $HomeDir 'last') $n
  $saved = $env:CLAUDE_CONFIG_DIR, $env:CLAUDE_ACCOUNTS_HOME, $env:CLAUDE_ACCOUNT
  $env:CLAUDE_CONFIG_DIR = Join-Path $HomeDir $n
  $env:CLAUDE_ACCOUNTS_HOME = $HomeDir
  $env:CLAUDE_ACCOUNT = $n
  try { & $ClaudeBin --plugin-dir $PluginDir @extra }
  finally { $env:CLAUDE_CONFIG_DIR, $env:CLAUDE_ACCOUNTS_HOME, $env:CLAUDE_ACCOUNT = $saved }
}

switch ($Command) {
  'add' {
    if (-not (Test-Profile $Name)) { Write-Error 'usage: claude-accounts.ps1 add <name>'; exit 1 }
    $dir = Join-Path $HomeDir $Name
    if (Test-Path $dir) { Write-Error "'$Name' exists already"; exit 1 }
    New-Item -ItemType Directory $dir | Out-Null
    $settings = Join-Path $HOME '.claude\settings.json'
    if (Test-Path $settings) { Copy-Item $settings (Join-Path $dir 'settings.json') }
    Write-Host "New profile '$Name'. Sign in with the account for it (/login if not asked), then /exit."
    Start-Profile $Name @()
    $who = Get-ProfileEmail $Name
    if ($who) { Write-Host "'$Name' is signed in as $who." } else { Write-Host "'$Name' is not signed in yet." }
    exit 0
  }
  'list' {
    $last = Get-Content (Join-Path $HomeDir 'last') -ErrorAction SilentlyContinue
    Get-ChildItem $HomeDir -Directory | Where-Object { -not $_.Name.StartsWith('.') } | ForEach-Object {
      $mark = if ($_.Name -eq $last) { '*' } else { ' ' }
      '{0} {1,-16} {2}' -f $mark, $_.Name, (Get-ProfileEmail $_.Name)
    }
    exit 0
  }
}

$profileName = if ($Command) { $Command } else { Get-Content (Join-Path $HomeDir 'last') -ErrorAction SilentlyContinue }
if (-not $profileName -or -not (Test-Profile $profileName) -or -not (Test-Path (Join-Path $HomeDir $profileName))) {
  Write-Error "no profile '$profileName': claude-accounts.ps1 add <name>"; exit 1
}
$nextFile = Join-Path $HomeDir 'next'
Remove-Item $nextFile -ErrorAction SilentlyContinue

$extra = @()
while ($true) {
  Start-Profile $profileName $extra
  if (-not (Test-Path $nextFile)) { break }
  $next = (Get-Content $nextFile -Raw).Trim(); Remove-Item $nextFile
  if (-not (Test-Profile $next) -or -not (Test-Path (Join-Path $HomeDir $next))) { Write-Error "cannot switch to '$next'"; exit 1 }
  $profileName = $next
  Write-Host "-- switching to $profileName $(Get-ProfileEmail $profileName) --"
  $extra = if (Test-Conversation $profileName) { @('--continue') } else { @() }
}
