# Pause or resume every agent on the agent-guard board. Picked up by the plugin within ~5 s.
param([Parameter(Mandatory)][ValidateSet('pause','resume')][string]$Command)
$cfg = if ($env:AGENT_GUARD_CONFIG) { $env:AGENT_GUARD_CONFIG } else { Join-Path $PSScriptRoot 'agent-guard.config.json' }
$dir = $PSScriptRoot
if (Test-Path $cfg) { $c = Get-Content -Raw $cfg | ConvertFrom-Json; if ($c.stateDir) { $dir = if ([IO.Path]::IsPathRooted($c.stateDir)) { $c.stateDir } else { Join-Path (Split-Path $cfg) $c.stateDir } } }
Set-Content -NoNewline -Encoding ascii (Join-Path $dir 'broadcast.txt') $Command
"queued $Command; see the agent-guard log (BROADCAST lines) and the board"