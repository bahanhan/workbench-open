param(
  [Parameter(Mandatory = $true)][string]$ManifestPath,
  [Parameter(Mandatory = $true)][string]$ResultPath
)

$ErrorActionPreference = 'Stop'
$excel = $null
$outWb = $null
$tempOut = $null
$result = @{ ok = $false; error = '未开始'; warnings = @(); sheets = @() }

function Write-Result {
  param([hashtable]$Data)
  $json = $Data | ConvertTo-Json -Depth 8
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($ResultPath, $json, $utf8)
}

function Release-Com {
  param($Obj)
  if ($null -ne $Obj) {
    try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($Obj) | Out-Null } catch { }
  }
}

try {
  $manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $samplePath = [string]$manifest.samplePath
  $outputPath = [string]$manifest.outputPath
  $summaryName = [string]$manifest.summarySheetName
  $headerValues = @($manifest.headerValues)
  $dataRows = @($manifest.dataRows)
  $collegeSheets = @($manifest.collegeSheets)
  $headerRow = [int]$manifest.sampleHeaderRow
  $footerStartRow = [int]$manifest.sampleFooterStartRow
  $includeCollegeColumn = [bool]$manifest.includeCollegeColumn
  $keepTitle = if ($null -eq $manifest.keepTitle) { $true } else { [bool]$manifest.keepTitle }
  $keepSignature = if ($null -eq $manifest.keepSignature) { $true } else { [bool]$manifest.keepSignature }
  $summaryTitleText = [string]$manifest.summaryTitleText
  $titleRows = @($manifest.sampleTitleRows)
  $signatureRows = @($manifest.sampleSignatureRows)

  if (-not (Test-Path -LiteralPath $samplePath)) { throw "样表不存在：$samplePath" }
  if ($headerRow -lt 1) { throw "样表表头行无效：$headerRow" }

  $xlShiftDown = -4121
  $xlFormatFromLeftOrAbove = 0
  $xlPasteFormats = -4122
  $xlOpenXMLWorkbook = 51
  $xlSheetVisible = -1

  $excel = New-Object -ComObject Excel.Application
  $excel.Visible = $false
  $excel.DisplayAlerts = $false
  $excel.AskToUpdateLinks = $false
  $excel.EnableEvents = $false
  $excel.ScreenUpdating = $false
  try { $excel.AutomationSecurity = 3 } catch { }

  # 复制样表的第一张工作表到新工作簿：标题、表头、签名栏、备注、列宽、
  # 合并单元格、打印设置都会原样带过来。
  $sampleWb = $excel.Workbooks.Open($samplePath, 0, $true)
  $sampleSheet = $sampleWb.Worksheets(1)

  # 先在“原样表”里记下关键字体样式。复制到新工作簿后主题字体会回落成等线，
  # 如果复制后再取就会拿到错的字体，所以必须在 Copy() 之前取。
  $sampleLastRow = [int]$sampleSheet.UsedRange.Rows.Count
  $titleFontName = $null; $titleFontSize = 0; $titleFontBold = $false; $titleFontColor = 0
  $titleHAlign = 0; $titleVAlign = 0; $titleWrap = $false; $titleRowHeight = 0
  $dataFontName = $null; $dataFontSize = 0; $dataFontBold = $false; $dataFontColor = 0
  $noteFontName = $null; $noteFontSize = 0; $noteFontBold = $false; $noteFontColor = 0
  $noteText = ''
  if ($titleRows.Count -gt 0 -and [int]$titleRows[0] -ge 1) {
    $tc = $sampleSheet.Cells([int]$titleRows[0], 1)
    $titleFontName = [string]$tc.Font.Name
    $titleFontSize = [double]$tc.Font.Size
    $titleFontBold = [bool]$tc.Font.Bold
    $titleFontColor = [int]$tc.Font.Color
    $titleHAlign = [int]$tc.HorizontalAlignment
    $titleVAlign = [int]$tc.VerticalAlignment
    $titleWrap = [bool]$tc.WrapText
    $titleRowHeight = [double]$sampleSheet.Rows([int]$titleRows[0]).RowHeight
  }
  $dataStyleRow = $headerRow + 1
  if ($dataStyleRow -gt $sampleLastRow) { $dataStyleRow = $headerRow }
  $dc = $sampleSheet.Cells($dataStyleRow, 1)
  $dataFontName = [string]$dc.Font.Name
  $dataFontSize = [double]$dc.Font.Size
  $dataFontBold = [bool]$dc.Font.Bold
  $dataFontColor = [int]$dc.Font.Color
  if ($sampleLastRow -gt $headerRow) {
    $nc = $sampleSheet.Cells($sampleLastRow, 1)
    $noteText = [string]$nc.Text
    if ($noteText.Trim().Length -gt 0) {
      $noteFontName = [string]$nc.Font.Name
      $noteFontSize = [double]$nc.Font.Size
      $noteFontBold = [bool]$nc.Font.Bold
      $noteFontColor = [int]$nc.Font.Color
    }
  }

  $sampleSheet.Copy()
  $outWb = $excel.ActiveWorkbook
  $summary = $outWb.Worksheets(1)
  $summary.Name = $summaryName
  $sampleWb.Close($false)
  Release-Com $sampleSheet
  Release-Com $sampleWb

  # 删除复制后可能带进来的其他工作表（正常 Copy 单张只会有一张，这里兜底）。
  while ($outWb.Worksheets.Count -gt 1) {
    $outWb.Worksheets($outWb.Worksheets.Count).Delete()
  }

  $origWidth = [int]$summary.UsedRange.Columns.Count
  if ($origWidth -lt 1) { $origWidth = 1 }

  # 在最前面插入“来源学院”列。插入列后原样表的 A 列变成 B 列，格式跟着走。
  if ($includeCollegeColumn) {
    $summary.Columns(1).Insert() | Out-Null
    $summary.Columns(1).ColumnWidth = 14
    # 新 A 列复制 B 列（原 A 列）的表头/数据格式，避免白底无边框。
    $summary.Cells($headerRow, 2).Copy() | Out-Null
    $summary.Cells($headerRow, 1).PasteSpecial($xlPasteFormats) | Out-Null
    $summary.Cells($headerRow + 1, 2).Copy() | Out-Null
    $summary.Cells($headerRow + 1, 1).PasteSpecial($xlPasteFormats) | Out-Null
  }

  $widthAfterCollege = $origWidth + ($(if ($includeCollegeColumn) { 1 } else { 0 }))
  $finalWidth = $headerValues.Count
  if ($finalWidth -lt 1) { $finalWidth = $widthAfterCollege }
  $extraCount = $finalWidth - $widthAfterCollege
  if ($extraCount -gt 0) {
    $summary.Columns($widthAfterCollege + 1).Resize($extraCount).Insert() | Out-Null
    $summary.Columns($widthAfterCollege + 1).Resize($extraCount).ColumnWidth = $summary.Columns($widthAfterCollege).ColumnWidth
  }

  # 插入“来源学院”列后，样表原本从 A 列开始的跨列标题/备注会整体右移一列，
  # 左边留下一条空白的 A 列。这里把“B 列起、跨到最后一列”的整行合并区
  # 重新扩回 A 列，标题和底部备注才会继续居中铺满。
  if ($includeCollegeColumn) {
    $lastUsedRow = [int]$summary.UsedRange.Rows.Count
    for ($tr = 1; $tr -le $lastUsedRow; $tr++) {
      try {
        if ([string]$summary.Cells($tr, 1).Text -ne '') { continue }
        $b = $summary.Cells($tr, 2)
        $merge = $b.MergeArea
        if ($merge.Cells.Count -le 1) { continue }
        if ($merge.Cells(1, 1).Column -ne 2) { continue }
        $mergeEndCol = $merge.Column + $merge.Columns.Count - 1
        if ($mergeEndCol -ne $finalWidth) { continue }
        $text = [string]$b.Value2
        $b.Copy() | Out-Null
        try { $summary.Rows($tr).UnMerge() | Out-Null } catch { }
        $titleRange = $summary.Range($summary.Cells($tr, 1), $summary.Cells($tr, $finalWidth))
        try { $titleRange.PasteSpecial($xlPasteFormats) | Out-Null } catch { }
        $titleRange.Merge() | Out-Null
        $summary.Cells($tr, 1).Value2 = $text
      } catch { }
    }
  }

  # 标题内容用来源文件里的实际标题（样表标题常常把学年/学期留空），
  # 但格式仍用样表的合并区与字体。
  if ($keepTitle -and $summaryTitleText -and $titleRows.Count -gt 0) {
    try {
      $titleCell = $summary.Cells(([int]$titleRows[0]), 1)
      $titleCell.Value2 = $summaryTitleText
      if ($titleFontName) {
        $titleCell.Font.Name = $titleFontName
        $titleCell.Font.Size = $titleFontSize
        $titleCell.Font.Bold = $titleFontBold
        try { $titleCell.Font.Color = $titleFontColor } catch { }
        $titleCell.HorizontalAlignment = $titleHAlign
        $titleCell.VerticalAlignment = $titleVAlign
        $titleCell.WrapText = $titleWrap
      }
      if ($titleRowHeight -gt 0) { $summary.Rows([int]$titleRows[0]).RowHeight = $titleRowHeight }
    } catch { }
  }

  # 表头：A 列写“来源学院”，其余沿用样表；基准列之外的追加列补上表头并套用最后一列格式。
  for ($c = 1; $c -le $finalWidth; $c++) {
    $cell = $summary.Cells($headerRow, $c)
    try {
      $merge = $cell.MergeArea
      if ($merge.Cells.Count -gt 1 -and $merge.Cells(1, 1).Address() -ne $cell.Address()) { continue }
    } catch { }
    if ($c -le $headerValues.Count) {
      $cell.Value2 = [string]$headerValues[$c - 1]
    }
  }
  if ($extraCount -gt 0) {
    $summary.Cells($headerRow, $widthAfterCollege).Copy() | Out-Null
    $summary.Range($summary.Cells($headerRow, $widthAfterCollege + 1), $summary.Cells($headerRow, $finalWidth)).PasteSpecial($xlPasteFormats) | Out-Null
  }

  # 样表数据区最后一行是否为空（空行夹在数据和签名之间）。
  # 有些样表会刻意留一行空行，这时下面不删；没有留空行时，
  # 插入数据后若多出一行空白，则删掉，保证数据直接接签名栏。
  $sampleBlankBeforeFooter = $true
  if ($footerStartRow -gt ($headerRow + 1)) {
    for ($c = 1; $c -le $finalWidth; $c++) {
      if ([string]$summary.Cells($footerStartRow - 1, $c).Text -ne '') { $sampleBlankBeforeFooter = $false; break }
    }
  }

  # 数据区：保留样表数据行作为“格式模板”，在表头下插入 n 行，再删掉样表原来的空白数据行。
  $sampleDataStart = $headerRow + 1
  $sampleDataCount = [Math]::Max(0, $footerStartRow - $sampleDataStart)
  $dataCount = $dataRows.Count
  $templateRow = if ($sampleDataCount -gt 0) { $sampleDataStart } else { $headerRow }
  $templateHeight = $summary.Rows($templateRow).RowHeight

  $summary.Rows($templateRow).Copy() | Out-Null
  if ($dataCount -gt 0) {
    $summary.Rows($sampleDataStart).Resize($dataCount).Insert($xlShiftDown, $xlFormatFromLeftOrAbove) | Out-Null
    $summary.Rows($sampleDataStart).Resize($dataCount).PasteSpecial($xlPasteFormats) | Out-Null
  }
  if ($sampleDataCount -gt 0) {
    $summary.Rows($sampleDataStart + $dataCount).Resize($sampleDataCount).Delete() | Out-Null
  }

  for ($r = 0; $r -lt $dataCount; $r++) {
    $row = @($dataRows[$r])
    for ($c = 1; $c -le $finalWidth; $c++) {
      $value = ''
      if ($c -le $row.Count -and $null -ne $row[$c - 1]) { $value = [string]$row[$c - 1] }
      try { $summary.Cells($sampleDataStart + $r, $c).Value2 = $value } catch { }
    }
    try { $summary.Rows($sampleDataStart + $r).RowHeight = $templateHeight } catch { }
    if ($dataFontName) {
      try {
        $rowRange = $summary.Range(
          $summary.Cells($sampleDataStart + $r, 1),
          $summary.Cells($sampleDataStart + $r, $finalWidth)
        )
        $rowRange.Font.Name = $dataFontName
        $rowRange.Font.Size = $dataFontSize
        $rowRange.Font.Bold = $dataFontBold
        $rowRange.Font.Color = $dataFontColor
      } catch { }
    }
  }

  if ($extraCount -gt 0 -and $dataCount -gt 0) {
    try {
      $summary.Cells($sampleDataStart, $widthAfterCollege).Copy() | Out-Null
      $summary.Range(
        $summary.Cells($sampleDataStart, $widthAfterCollege + 1),
        $summary.Cells($sampleDataStart + $dataCount - 1, $finalWidth)
      ).PasteSpecial($xlPasteFormats) | Out-Null
    } catch { }
  }

  # 若样表数据区末尾不是空行，插入后多出来的空白行要删掉，避免数据与签名栏之间
  # 凭空多一行；若样表本来就留了空行，则保留原样。
  if ($keepSignature -and $dataCount -gt 0 -and -not $sampleBlankBeforeFooter) {
    $rowAfterData = $sampleDataStart + $dataCount
    $isBlank = $true
    for ($c = 1; $c -le $finalWidth; $c++) {
      if ([string]$summary.Cells($rowAfterData, $c).Text -ne '') { $isBlank = $false; break }
    }
    if ($isBlank) {
      try { $summary.Rows($rowAfterData).Delete() | Out-Null } catch { }
    }
  }

  # 如果用户要求不保留签名栏，清空样表签名区文字（格式保留）；否则原样保留样表签名栏和备注。
  if (-not $keepSignature -and $signatureRows.Count -gt 0) {
    $firstSign = ([int]$signatureRows[0])
    $lastSign = ([int]$signatureRows[$signatureRows.Count - 1])
    try { $summary.Rows("$firstSign`:$lastSign").ClearContents() | Out-Null } catch { }
  }

  # 底部备注行也可能因为整行合并扩列回落到默认字体，最后按样表补回。
  if ($noteFontName -and $noteText.Trim().Length -gt 0) {
    try {
      $noteRowOut = [int]$summary.UsedRange.Rows.Count
      $noteRange = $summary.Range($summary.Cells($noteRowOut, 1), $summary.Cells($noteRowOut, $finalWidth))
      $noteRange.Font.Name = $noteFontName
      $noteRange.Font.Size = $noteFontSize
      $noteRange.Font.Bold = $noteFontBold
      $noteRange.Font.Color = $noteFontColor
    } catch { }
  }

  $warnings = @()
  $sheetResults = @()

  # 每个来源文件复制第一张工作表，保留原文件格式。
  foreach ($def in $collegeSheets) {
    $srcWb = $null
    $srcSheet = $null
    try {
      $srcPath = [string]$def.filePath
      if (-not (Test-Path -LiteralPath $srcPath)) { throw "来源文件不存在：$srcPath" }
      $srcWb = $excel.Workbooks.Open($srcPath, 0, $true)
      $srcSheet = $srcWb.Worksheets(1)
      $srcSheet.Copy([System.Reflection.Missing]::Value, $outWb.Sheets($outWb.Sheets.Count))
      $dest = $outWb.Sheets($outWb.Sheets.Count)
      $dest.Name = [string]$def.name
      try { $dest.Visible = $xlSheetVisible } catch { }
      $sheetResults += [ordered]@{
        name = [string]$def.name
        copied = $true
        rowCount = [int]$dest.UsedRange.Rows.Count
        error = $null
      }
    } catch {
      $warnings += "来源表「$([string]$def.name)」复制失败，已用纯内容兜底：$($_.Exception.Message)"
      try {
        $dest = $outWb.Sheets.Add([System.Reflection.Missing]::Value, $outWb.Sheets($outWb.Sheets.Count))
        $dest.Name = [string]$def.name
        $fallbackRows = @($def.fallbackRows)
        for ($r = 0; $r -lt $fallbackRows.Count; $r++) {
          $row = @($fallbackRows[$r])
          for ($c = 1; $c -le $row.Count; $c++) {
            if ($null -ne $row[$c - 1]) { $dest.Cells($r + 1, $c).Value2 = [string]$row[$c - 1] }
          }
        }
        $sheetResults += [ordered]@{
          name = [string]$def.name
          copied = $false
          rowCount = $fallbackRows.Count
          error = $_.Exception.Message
        }
      } catch {
        $warnings += "来源表「$([string]$def.name)」兜底写出也失败：$($_.Exception.Message)"
        $sheetResults += [ordered]@{
          name = [string]$def.name
          copied = $false
          rowCount = 0
          error = $_.Exception.Message
        }
      }
    } finally {
      if ($null -ne $srcWb) {
        try { $srcWb.Close($false) } catch { }
        Release-Com $srcWb
      }
      Release-Com $srcSheet
    }
  }

  try { $summary.Activate() | Out-Null } catch { }
  try { $outWb.Windows(1).FreezePanes = $false } catch { }

  # 先写临时文件，成功后再替换最终文件，避免写到一半把旧汇总覆盖坏。
  $tempOut = "$outputPath.tmp-$PID-$([DateTime]::Now.Ticks).xlsx"
  $outWb.SaveAs($tempOut, $xlOpenXMLWorkbook)
  $outWb.Close($false)
  Release-Com $outWb
  $outWb = $null

  if (-not (Test-Path -LiteralPath $tempOut)) { throw "保存后没有生成临时文件：$tempOut" }
  Move-Item -LiteralPath $tempOut -Destination $outputPath -Force
  $tempOut = $null

  $shift = $dataCount - $sampleDataCount
  $footerRows = @()
  if ($keepSignature) {
    foreach ($r in $signatureRows) { $footerRows += ([int]$r + $shift) }
  }

  $result = @{
    ok = $true
    error = $null
    warnings = $warnings
    outputPath = $outputPath
    sheets = $sheetResults
    layout = @{
      titleRows = @($titleRows | ForEach-Object { [int]$_ })
      headerRow = $headerRow
      footerRows = @($footerRows)
      dataStartRow = $sampleDataStart
      dataCount = $dataCount
    }
  }
} catch {
  $result = @{
    ok = $false
    error = $_.Exception.Message
    warnings = @($result.warnings)
    sheets = @($result.sheets)
  }
} finally {
  if ($null -ne $outWb) {
    try { $outWb.Close($false) } catch { }
    Release-Com $outWb
  }
  if ($null -ne $excel) {
    try { $excel.Quit() } catch { }
    Release-Com $excel
  }
  if ($null -ne $tempOut -and (Test-Path -LiteralPath $tempOut)) {
    try { Remove-Item -LiteralPath $tempOut -Force } catch { }
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}

Write-Result $result
