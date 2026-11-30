param(
  [Parameter(Mandatory = $true)]
  [string]$SourceDir,
  [string[]]$Tools = @('qq-mcp', 'comm-publish')
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$destRoot = Join-Path $root 'workbench\tools'

if (-not (Test-Path -LiteralPath $SourceDir)) {
  throw "找不到工具源目录：$SourceDir"
}

foreach ($name in $Tools) {
  $src = Join-Path $SourceDir $name
  if (-not (Test-Path -LiteralPath $src)) {
    Write-Warning "跳过 $name：源目录不存在（$src）"
    continue
  }
  $manifest = Join-Path $src 'manifest.json'
  if (-not (Test-Path -LiteralPath $manifest)) {
    Write-Warning "跳过 $name：没有 manifest.json，工作台不会识别"
    continue
  }
  $dst = Join-Path $destRoot $name
  if (Test-Path -LiteralPath $dst) {
    Write-Host "覆盖已有工具目录：$dst"
  } else {
    New-Item -ItemType Directory -Path $dst -Force | Out-Null
  }
  Get-ChildItem -LiteralPath $src -Force | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $dst -Recurse -Force
  }
  Write-Host "已安装 $name -> $dst"
}

Write-Host ''
Write-Host '完成。重启工作台后，工具页应能看到已安装工具。'
Write-Host '提示：qq-mcp 需要它自己的配置（QQ/NapCat）和依赖，按工具包内 README 配置。'
