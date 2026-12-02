param(
    [string]$Config = 'D:\AppData\WakeWire\workflows\remnote-todo\config.json',
    [string]$Entry = 'D:\Applications\WakeWire\node_modules\wakewire\dist\workflows\remnote-todo-cli.js',
    [string]$Node = 'C:\Program Files\nodejs\node.exe',
    [ValidateSet('scheduled','run','promote')][string]$Action = 'scheduled'
)
$ErrorActionPreference = 'Stop'
$primary = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
$command = if ($Action -eq 'promote' -or ($Action -eq 'scheduled' -and (Get-Date).Hour -eq 1)) { 'promote' } else { 'run' }
$configs = @($Config) + @($primary.scheduledMaintenanceConfigs | Where-Object { $_ })
$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$visitedKbs = [Collections.Generic.HashSet[string]]::new()
if ($primary.expectedKbId) { [void]$visitedKbs.Add($primary.expectedKbId) }
$status = 0
foreach ($file in $configs) {
    try {
        if (![IO.Path]::IsPathFullyQualified($file)) { throw 'The scheduled command configuration needs an absolute path.' }
        $fullPath = (Resolve-Path -LiteralPath $file -ErrorAction Stop).ProviderPath
        if (!$seen.Add($fullPath)) { continue }
        $settings = Get-Content -LiteralPath $fullPath -Raw | ConvertFrom-Json
        if ($seen.Count -gt 1) {
            $macCommandInbox = $settings.desktopDispatch.sourceHost -ceq 'mac' -and
                $settings.documentRemId -is [string] -and ![string]::IsNullOrWhiteSpace($settings.documentRemId)
            if ((!$settings.maintenanceOnly -and !$macCommandInbox) -or !$settings.expectedKbId -or
                    !$settings.maintenanceDocumentsFile -or !$visitedKbs.Add($settings.expectedKbId)) {
                throw 'Additional scheduled sources require a distinct maintenance knowledge base and an explicit Mac binding when scheduled commands are enabled.'
            }
        }
        $log = Join-Path (Split-Path -Parent $fullPath) 'scheduler.log'
        if ($command -eq 'run' -and $settings.maintenanceConfigFile -and !$settings.maintenanceDocumentsFile) {
            $legacy = Join-Path (Split-Path -Parent $Entry) 'remnote-maintenance-cli.js'
            & $Node $legacy run $settings.maintenanceConfigFile 2>&1 | Tee-Object -FilePath $log -Append
            if ($LASTEXITCODE -ne 0 -and !$status) { $status = $LASTEXITCODE }
        }
        & $Node $Entry $command $fullPath 2>&1 | Tee-Object -FilePath $log -Append
        if ($LASTEXITCODE -ne 0 -and !$status) { $status = $LASTEXITCODE }
    } catch {
        Write-Error -Message $_.Exception.Message -ErrorAction Continue
        if (!$status) { $status = 1 }
    }
}
exit $status
