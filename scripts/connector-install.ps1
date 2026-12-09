param([Parameter(Mandatory = $true)][string]$Panel)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:MAYPLANE_PAIR_CODE -notmatch '^[\w-]{32}$') { throw 'Скопируйте команду подключения из панели.' }
$connectorRoot = Join-Path $env:USERPROFILE '.mayplane-connector'
$null = New-Item -ItemType Directory -Force $connectorRoot
$work = Join-Path $connectorRoot ('.setup-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory $work
try {
    $runtime = Join-Path $connectorRoot 'node24'
    $node = Join-Path $runtime 'node.exe'
    if (-not (Test-Path -LiteralPath $node)) {
        $existing = Get-Command node.exe -ErrorAction SilentlyContinue
        if ($existing -and [int](& $existing.Source -p "process.versions.node.split('.')[0]") -ge 24 -and
            (Test-Path -LiteralPath (Join-Path (Split-Path $existing.Source) 'node_modules/npm/bin/npm-cli.js'))) {
            $node = $existing.Source
        } else {
            Write-Host 'Загружаем Node.js 24 для текущего пользователя…'
            $cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
            $arch = switch ($cpu) { 'AMD64' { 'x64' }; 'ARM64' { 'arm64' }; default { throw 'Поддерживаются Windows x64 и ARM64.' } }
            $origin = 'https://nodejs.org/dist/latest-v24.x'
            $checksums = Join-Path $work 'SHASUMS256.txt'
            Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 120 -Uri "$origin/SHASUMS256.txt" -OutFile $checksums
            $entry = Select-String -LiteralPath $checksums -Pattern "^([0-9a-f]{64})\s+(node-v24\.\d+\.\d+-win-$arch\.zip)$" | Select-Object -First 1
            if (-not $entry) { throw 'Не найдена контрольная сумма Node.js.' }
            $file = $entry.Matches[0].Groups[2].Value
            $archive = Join-Path $work $file
            Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 120 -Uri "$origin/$file" -OutFile $archive
            $hasher = [Security.Cryptography.SHA256]::Create()
            $stream = [IO.File]::OpenRead($archive)
            try {
                $hash = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '')
            } finally {
                $stream.Dispose()
                $hasher.Dispose()
            }
            if ($hash -ne $entry.Matches[0].Groups[1].Value) { throw 'Контрольная сумма Node.js не совпадает.' }
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [IO.Compression.ZipFile]::ExtractToDirectory($archive, $work)
            try {
                [IO.Directory]::Move((Join-Path $work ([IO.Path]::GetFileNameWithoutExtension($file))), $runtime)
            } catch {
                if (-not (Test-Path -LiteralPath $node)) { throw }
            }
        }
    }
    $installer = Join-Path $work 'install.mjs'
    [IO.File]::WriteAllBytes($installer, [Convert]::FromBase64String('__MAYPLANE_INSTALLER__'))
    & $node $installer $Panel
    if ($LASTEXITCODE -ne 0) { throw 'Подключение не завершилось. См. сообщение выше.' }
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}
