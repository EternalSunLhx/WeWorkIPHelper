param([string]$ArtifactDirectory = "", [ValidateSet("default", "bridge", "host", "none")][string]$BuildNetwork = "default")
$ErrorActionPreference = "Stop"
$projectDirectory = Split-Path $PSScriptRoot -Parent
if (-not $ArtifactDirectory) { $ArtifactDirectory = Join-Path $projectDirectory "artifacts" }
New-Item -ItemType Directory -Path $ArtifactDirectory -Force | Out-Null
Push-Location $projectDirectory
try {
    $buildNetworkArguments = @()
    if ($BuildNetwork -ne "default") { $buildNetworkArguments = @("--network", $BuildNetwork) }
    & docker build @buildNetworkArguments --platform linux/amd64 --tag weworkiphelper-browser:1.0.0 ./browser-worker
    if ($LASTEXITCODE -ne 0) { throw "浏览器服务构建失败" }
    & docker build @buildNetworkArguments --platform linux/amd64 --tag weworkiphelper-next:1.0.0 .
    if ($LASTEXITCODE -ne 0) { throw "Docker 构建失败" }
    $archivePath = Join-Path $ArtifactDirectory "weworkiphelper-next-1.0.0-linux-amd64.tar"
    & docker save --output $archivePath weworkiphelper-next:1.0.0 weworkiphelper-browser:1.0.0
    if ($LASTEXITCODE -ne 0) { throw "镜像导出失败" }
    $archiveHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    [System.IO.File]::WriteAllText((Join-Path $ArtifactDirectory "SHA256SUMS"), "$archiveHash  weworkiphelper-next-1.0.0-linux-amd64.tar" + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
    Write-Output $archivePath
} finally { Pop-Location }
