param(
  [Parameter(Mandatory = $true)][string]$InPath,
  [Parameter(Mandatory = $true)][string]$OutPath
)

$ErrorActionPreference = 'Stop'
$excel = $null
$workbook = $null
$created = $false

try {
  if (-not (Test-Path -LiteralPath $InPath)) { throw "源文件不存在：$InPath" }
  $dir = Split-Path -Parent $OutPath
  if (-not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
  if (Test-Path -LiteralPath $OutPath) { Remove-Item -LiteralPath $OutPath -Force }
  $created = $true

  $excel = New-Object -ComObject Excel.Application
  $excel.Visible = $false
  $excel.DisplayAlerts = $false
  $excel.AskToUpdateLinks = $false
  $excel.EnableEvents = $false
  # Open(FileName, UpdateLinks=0, ReadOnly=$true) —— 只读打开，不改源文件
  $workbook = $excel.Workbooks.Open($InPath, 0, $true)
  # 51 = xlOpenXMLWorkbook (.xlsx)
  $workbook.SaveAs($OutPath, 51)
  if (-not (Test-Path -LiteralPath $OutPath)) { throw "转换后没有生成文件：$OutPath" }
  Write-Output "OK"
}
finally {
  if ($workbook -ne $null) {
    try { $workbook.Close($false) } catch { }
    try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($workbook) | Out-Null } catch { }
  }
  if ($excel -ne $null) {
    try { $excel.Quit() } catch { }
    try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($excel) | Out-Null } catch { }
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
  if ($created -and -not (Test-Path -LiteralPath $OutPath)) {
    # 失败时不留半截文件
    try { Remove-Item -LiteralPath $OutPath -Force } catch { }
  }
}
