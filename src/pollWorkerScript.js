// ============================================================================
// LunaCore - the PowerShell side of the poll worker (src/pollWorker.js)
// ----------------------------------------------------------------------------
// One long-lived powershell.exe answers every ports / GPU / media sample
// instead of three pollers starting a new one each time (up to 75 starts a
// minute, 2-4 s of CPU each on a slow laptop; a sample here costs 20-60 ms).
//
// The script is FIXED TEXT. It reads one line per request from stdin
// ("<id> <name>") and only ever compares <name> with the three it knows, so
// nothing from outside is evaluated. It answers with one line on stdout:
//   "ready"                  once, when the loop starts
//   "<id> ok <json>"         the sample; an empty payload means "nothing"
//   "<id> error <message>"
// End of stdin ends the script, so it cannot outlive LunaCore even when
// LunaCore is killed without a chance to clean up.
//
// Passed with -Command, not -File: PowerShell cannot open a file inside
// app.asar, and a machine policy on script files does not apply to -Command.
//
// The payloads keep the shape of the one-shot scripts they replace, so the
// parsers in platform.js, gpu.js and media.js read both.
// ============================================================================

'use strict';

/** Everything the worker can be asked for. */
const POLL_NAMES = Object.freeze(['ports', 'gpu', 'media']);

const POLL_WORKER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding $false
$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true
$writer.NewLine = [string][char]10

# ---- ports: the full scan costs ~400 ms of CPU, so it runs only when the set
# of listening endpoints or one of the owning processes changed (~20 ms to
# check), and every 15th time regardless.
$portsJson = $null
$portsKey = ''
$portsOwners = @{}
$portsReuse = 0
function Test-PortsSame($key) {
  if ($null -eq $script:portsJson -or $key -ne $script:portsKey -or $script:portsReuse -ge 15) { return $false }
  $alive = 0
  foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
    $name = $script:portsOwners[$p.Id]
    if ($null -ne $name) {
      if ($p.ProcessName -ne $name) { return $false }
      $alive++
    }
  }
  return ($alive -eq $script:portsOwners.Count)
}
function Read-Ports {
  $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
  $key = (@($listeners | ForEach-Object { $_.ToString() }) | Sort-Object) -join '|'
  if (Test-PortsSame $key) { $script:portsReuse++; return $script:portsJson }
  $owners = @{}
  $out = foreach ($x in @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)) {
    $id = [int]$x.OwningProcess
    if (-not $owners.ContainsKey($id)) {
      $p = Get-Process -Id $id -ErrorAction SilentlyContinue
      $owners[$id] = [string]$p.ProcessName
    }
    [pscustomobject]@{ port = [int]$x.LocalPort; procId = $id; name = $owners[$id]; addr = $x.LocalAddress }
  }
  $script:portsJson = [string]($out | ConvertTo-Json -Compress)
  $script:portsKey = $key
  $script:portsOwners = $owners
  $script:portsReuse = 0
  return $script:portsJson
}

# ---- gpu: the counters behind Task Manager's GPU column, summed over the 3D
# engines. The load is the difference between two readings: this one and the
# one of the last request, or one taken a second earlier when that is too old.
$gpuCategory = $null
$gpuLast = $null
$gpuLastAt = [DateTime]::MinValue
function Read-Gpu {
  if ($null -eq $script:gpuCategory) {
    $script:gpuCategory = New-Object System.Diagnostics.PerformanceCounterCategory 'GPU Engine'
  }
  if (([DateTime]::UtcNow - $script:gpuLastAt).TotalSeconds -gt 10) {
    $script:gpuLast = $script:gpuCategory.ReadCategory()['Utilization Percentage']
    Start-Sleep -Milliseconds 1000
  }
  $now = $script:gpuCategory.ReadCategory()['Utilization Percentage']
  if ($null -eq $now) { return '' }
  $sum = 0.0
  $seen = 0
  foreach ($k in $now.Keys) {
    if ($k -notlike '*engtype_3d') { continue }
    $before = if ($script:gpuLast) { $script:gpuLast[$k] } else { $null }
    if ($null -eq $before) { continue }
    $seen++
    $sum += [System.Diagnostics.CounterSample]::Calculate($before.Sample, $now[$k].Sample)
  }
  $script:gpuLast = $now
  $script:gpuLastAt = [DateTime]::UtcNow
  if ($seen -eq 0) { return '' }
  return ([pscustomobject]@{ percent = [math]::Round([math]::Min(100, $sum)) } | ConvertTo-Json -Compress)
}

# ---- media: what Windows itself calls the current media session (GSMTC). The
# same read as helpers/media/now-playing.ps1 -Action get, which still sends
# the transport commands.
$asTask = $null
function Wait-Result($task, $type) {
  $net = $script:asTask.MakeGenericMethod($type).Invoke($null, @($task))
  if (-not $net.Wait(5000)) { throw 'the media session did not answer' }
  return $net.Result
}
function Read-Media {
  $managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  if ($null -eq $script:asTask) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $script:asTask = @([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1'
    })[0]
  }
  $manager = Wait-Result ($managerType::RequestAsync()) $managerType
  $session = if ($manager) { $manager.GetCurrentSession() } else { $null }
  if (-not $session) { return '' }
  $props = Wait-Result ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  $playing = $session.GetPlaybackInfo().PlaybackStatus -eq [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionPlaybackStatus]::Playing
  return ([pscustomobject]@{
    title = $props.Title
    artist = $props.Artist
    appId = $session.SourceAppUserModelId
    isPlaying = [bool]$playing
  } | ConvertTo-Json -Compress)
}

$writer.WriteLine('ready')
while ($null -ne ($line = $reader.ReadLine())) {
  $id, $name = $line.Trim().Split(' ')
  try {
    $payload = switch ($name) {
      'ports' { Read-Ports }
      'gpu' { Read-Gpu }
      'media' { Read-Media }
      default { throw 'unknown request' }
    }
    $writer.WriteLine($id + ' ok ' + [string]$payload)
  } catch {
    $message = ([string]$_.Exception.Message) -replace '\\s+', ' '
    $writer.WriteLine($id + ' error ' + $message)
  }
}
`;

module.exports = { POLL_NAMES, POLL_WORKER_SCRIPT };
