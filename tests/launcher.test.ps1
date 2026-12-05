# Tests bin/claude-accounts.ps1 with a stand-in for claude:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests/launcher.test.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$work = Join-Path ([IO.Path]::GetTempPath()) ("ca-test-" + [guid]::NewGuid())
New-Item -ItemType Directory "$work\project" | Out-Null
$env:CLAUDE_ACCOUNTS_HOME = "$work\accounts"
$env:CLAUDE_BIN = "$work\claude.ps1"
$fails = 0
function Check($name, $got, $want) {
  if ("$got" -eq "$want") { "(pass) $name" } else { "(fail) $name`n  expected: $want`n  received: $got"; $script:fails++ }
}

# the stand-in: logs who it runs as and how, writes to the conversation, and does what $work\then says next
@'
$work = Split-Path -Parent $PSCommandPath
$rest = @($args | Select-Object -Skip 2)
Add-Content "$work\log" "$env:CLAUDE_ACCOUNT|$($rest -join ' ')"
$cfg = $env:CLAUDE_CONFIG_DIR
if (-not (Test-Path "$cfg\.claude.json")) { "{`"oauthAccount`":{`"emailAddress`":`"$env:CLAUDE_ACCOUNT@example.com`"}}" | Set-Content "$cfg\.claude.json" }
$key = (Get-Location).Path -replace '[^A-Za-z0-9]', '-'
New-Item -ItemType Directory -Force "$cfg\projects\$key" | Out-Null
Add-Content "$cfg\projects\$key\conversation.jsonl" $env:CLAUDE_ACCOUNT
$steps = @(Get-Content "$work\then" -ErrorAction SilentlyContinue)
if ($steps.Count) {
  if ($steps[0] -like 'switch:*') { [IO.File]::WriteAllText("$env:CLAUDE_ACCOUNTS_HOME\next", $steps[0].Substring(7)) }
  Set-Content "$work\then" @($steps | Select-Object -Skip 1)
}
'@ | Set-Content "$work\claude.ps1"

$tool = Join-Path $root 'bin\claude-accounts.ps1'
Push-Location "$work\project"
try {
  Set-Content "$work\then" @()
  & $tool add main | Out-Null; & $tool add work | Out-Null
  Check 'list shows each profile, not the shared folder' ((& $tool list) -replace '\s+', ' ' -join ';') ' main main@example.com;* work work@example.com'

  $key = (Get-Location).Path -replace '[^A-Za-z0-9]', '-'
  $shared = "$work\accounts\.shared-projects"
  Check 'each profile''s conversations folder is a junction to the shared one' `
    "$((Get-Item "$work\accounts\main\projects" -Force).LinkType)|$((Get-Item "$work\accounts\work\projects" -Force).LinkType)" 'Junction|Junction'

  Remove-Item -Recurse -Force "$shared\$key"
  Set-Content "$work\log" @(); Set-Content "$work\then" @('switch:work', 'switch:main', '')
  & $tool main
  Check 'a switch continues the same conversation on the other account' ((Get-Content "$work\log") -join ';') 'main|;work|--continue;main|--continue'
  Check 'one conversation, written by both accounts in turn' ((Get-Content "$shared\$key\conversation.jsonl") -join ' ') 'main work main'

  # a profile made before conversations were shared
  New-Item -ItemType Directory "$work\accounts\old\projects\-old-project" | Out-Null
  Set-Content "$work\accounts\old\projects\-old-project\earlier.jsonl" 'kept'
  Set-Content "$work\then" @()
  & $tool old
  Check 'an older profile''s conversations move into the shared folder' `
    "$(Get-Content "$shared\-old-project\earlier.jsonl")|$((Get-Item "$work\accounts\old\projects" -Force).LinkType)" 'kept|Junction'
} finally {
  Pop-Location
  Remove-Item Env:CLAUDE_ACCOUNTS_HOME, Env:CLAUDE_BIN
  # junctions first, so removing the test folder never reaches through them
  Get-ChildItem "$work\accounts" -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Join-Path $_.FullName 'projects'
    if ((Get-Item $p -Force -ErrorAction SilentlyContinue).LinkType) { cmd /c rmdir "$p" }
  }
  Remove-Item -Recurse -Force $work
}
''
if ($fails) { "$fails fail"; exit 1 } else { 'all pass' }
