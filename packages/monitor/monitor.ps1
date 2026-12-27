# Runtime shared by the Hub and desktop clients.
# One read-only worker per active connection. Stdin accepts only two fixed tokens.
# ASCII source for Windows PowerShell 5.1; JSON replies are always UTF-8.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try { Add-Type -AssemblyName System.Windows.Forms } catch {}
$clock = [Diagnostics.Stopwatch]::StartNew()

function Get-Configuration {
    $info = @{}
    try {
        $os = Get-CimInstance Win32_OperatingSystem -Property Caption,Version -OperationTimeoutSec 3
        if ($os.Caption) { $info.os = ($os.Caption + ' ' + $os.Version).Trim() }
    } catch {}
    try {
        $processors = Get-CimInstance Win32_Processor -Property NumberOfCores -OperationTimeoutSec 3
        $cores = ($processors | Measure-Object -Property NumberOfCores -Sum).Sum
        if ($cores -gt 0) { $info.cores = [int]$cores }
    } catch {}
    try {
        $info.gpus = @(foreach ($card in (Get-CimInstance Win32_VideoController -Property Name,AdapterRAM -OperationTimeoutSec 3)) {
            if (!$card.Name) { continue }
            $gpu = @{name = $card.Name}
            # AdapterRAM is a uint32; its saturated value is not actual VRAM.
            if ($card.AdapterRAM -gt 0 -and $card.AdapterRAM -lt 4294967295) { $gpu.vram = $card.AdapterRAM }
            $gpu
        })
    } catch {}
    return $info
}

function Update-StorageAndPower($info) {
    try {
        $info.disks = @(foreach ($drive in [IO.DriveInfo]::GetDrives()) {
            if ($drive.DriveType -ne 'Fixed') { continue }
            try {
                if ($drive.IsReady) { @{ name = $drive.Name; total = $drive.TotalSize; free = $drive.TotalFreeSpace } }
            } catch {}
        })
    } catch { $info.Remove('disks') }
    try {
        $info.displays = @(foreach ($screen in [Windows.Forms.Screen]::AllScreens) {
            @{ width = $screen.Bounds.Width; height = $screen.Bounds.Height }
        })
    } catch { $info.Remove('displays') }
    $info.Remove('battery'); $info.Remove('charging')
    $info.Remove('batteryState'); $info.Remove('batteryWatts')
    try {
        $power = [Windows.Forms.SystemInformation]::PowerStatus
        $status = [int]$power.BatteryChargeStatus
        if ($status -ne 255 -and !($status -band 128) -and $power.BatteryLifePercent -ge 0 -and $power.BatteryLifePercent -le 1) {
            $info.battery = [int][Math]::Round(100 * $power.BatteryLifePercent)
            $info.charging = [bool]($status -band 8)
            $info.batteryState = if ($info.charging) { 'charging' }
                elseif ([int]$power.PowerLineStatus -eq 0) { 'discharging' }
                elseif ([int]$power.PowerLineStatus -ne 1) { 'unknown' }
                elseif ($info.battery -eq 100) { 'full' } else { 'plugged' }
            if ($info.batteryState -in 'charging','discharging') {
                $packs = @(Get-CimInstance -Namespace root/wmi -ClassName BatteryStatus -Property Active,ChargeRate,DischargeRate -OperationTimeoutSec 1 | Where-Object Active)
                $field = if ($info.charging) { 'ChargeRate' } else { 'DischargeRate' }
                if ($packs.Count -gt 0 -and !($packs | Where-Object { $null -eq $_.$field -or $_.$field -ge 5000000 })) {
                    $mw = ($packs | Measure-Object -Property $field -Sum).Sum
                    if ($mw -gt 0) { $info.batteryWatts = $mw / 1000 }
                }
            }
        }
    } catch {}
}

function Get-Adapters {
    foreach ($nic in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
        if ($nic.NetworkInterfaceType -eq 'Loopback') { continue }
        $row = @{name = $nic.Name; type = [string]$nic.NetworkInterfaceType; up = ($nic.OperationalStatus -eq 'Up')}
        try {
            $row.addresses = @(foreach ($ip in $nic.GetIPProperties().UnicastAddresses) { $ip.Address.ToString() })
        } catch {}
        if ($row.up) {
            try { if ($nic.Speed -gt 0) { $row.speed = $nic.Speed / 1e6 } } catch {}
            try {
                $stats = $nic.GetIPStatistics()
                $row.rx = $stats.BytesReceived; $row.tx = $stats.BytesSent
            } catch {}
        }
        $row
    }
}

# Compare cumulative engine times per process and report the busiest physical
# engine, not a sum over unrelated engines (which can exceed 100 percent).
function Get-GpuLoad {
    $engines = Get-CimInstance Win32_PerfRawData_GPUPerformanceCounters_GPUEngine -Property Name,RunningTime,Timestamp_Sys100NS -OperationTimeoutSec 3
    $latest = @{}; $totals = @{}
    foreach ($item in $engines) {
        if ($null -eq $item.RunningTime -or !$item.Timestamp_Sys100NS) { continue }
        $key = $item.Name
        $latest[$key] = @([long]$item.RunningTime, [long]$item.Timestamp_Sys100NS)
        $prior = $lastGpu[$key]
        if (!$prior) { continue }
        $time = $latest[$key][1] - $prior[1]; $busy = $latest[$key][0] - $prior[0]
        if ($time -gt 0 -and $busy -ge 0) {
            $engine = $key -replace '^pid_\d+_', ''
            $totals[$engine] += 100.0 * $busy / $time
        }
    }
    $script:lastGpu = $latest
    if ($totals.Count) { return [Math]::Min(100.0, [double]($totals.Values | Measure-Object -Maximum).Maximum) }
}

# Only on request. No command lines, executable paths or process owners.
function Get-ProcessUsage {
    foreach ($proc in [Diagnostics.Process]::GetProcesses()) {
        try {
            if ($proc.Id -eq 0) { continue }
            $row = @{pid = $proc.Id; name = $proc.ProcessName; mem = $proc.WorkingSet64}
            try {
                $row.start = $proc.StartTime.Ticks
                $row.ms = $proc.TotalProcessorTime.TotalMilliseconds
                $row.at = $clock.ElapsedMilliseconds
            } catch {}
            $row
        } catch {} finally { $proc.Dispose() }
    }
}
function Get-TopProcesses {
    $prior = @{}
    foreach ($item in Get-ProcessUsage) { $prior[$item.pid] = $item }
    [Threading.Thread]::Sleep(300)
    $rows = @(foreach ($item in Get-ProcessUsage) {
        $first = $prior[$item.pid]
        $result = @{name = $item.name; pid = $item.pid; mem = $item.mem}
        if ($first -and $item.at -gt $first.at -and $null -ne $first.at -and $item.start -eq $first.start) {
            $cpu = 100.0 * ($item.ms - $first.ms) / ($item.at - $first.at) / [Environment]::ProcessorCount
            if ($cpu -ge 0) { $result.cpu = [Math]::Min(100.0, $cpu) }
        }
        $result
    })
    $top = @($rows | Sort-Object { $_.cpu } -Descending | Select-Object -First 10)
    $top += @($rows | Sort-Object { $_.mem } -Descending | Select-Object -First 10)
    $seen = @{}
    foreach ($item in $top) {
        if (!$seen[$item.pid]) { $seen[$item.pid] = $true; $item }
    }
}

$nextConfig = 0; $nextDisk = 0; $nextGpu = 0; $lastGpu = @{}
while ($null -ne ($request = [Console]::ReadLine())) {
    if ($request -cne 'sample' -and $request -cne 'processes') { break }
    $now = $clock.ElapsedMilliseconds
    if ($now -ge $nextConfig) {
        $config = Get-Configuration; $nextConfig = $now + 300000; $nextDisk = 0
    }
    if ($now -ge $nextDisk) { Update-StorageAndPower $config; $nextDisk = $now + 30000 }
    $reply = @{info = $config}
    try { $reply.interfaces = @(Get-Adapters) } catch {}
    try {
        $disk = Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -Property DiskReadBytesPersec,DiskWriteBytesPersec -OperationTimeoutSec 3
        if ($null -ne $disk.DiskReadBytesPersec) { $reply.read = $disk.DiskReadBytesPersec }
        if ($null -ne $disk.DiskWriteBytesPersec) { $reply.write = $disk.DiskWriteBytesPersec }
    } catch {}
    if ($now -ge $nextGpu) {
        try { $load = Get-GpuLoad; $nextGpu = $now + 4500 }
        catch { $load = $null; $lastGpu = @{}; $nextGpu = $now + 60000 }
    }
    if ($null -ne $load) { $reply.gpu = $load }
    if ($request -ceq 'processes') { try { $reply.processes = @(Get-TopProcesses) } catch {} }
    [Console]::WriteLine((ConvertTo-Json -InputObject $reply -Compress -Depth 6))
}
