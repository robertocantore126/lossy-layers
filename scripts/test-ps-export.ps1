# Tests scripts/ps-export-selections.jsx against a real Photoshop, without a GUI.
#
# Builds a document, makes a rectangular selection, runs the exporter's
# `saveMask`, then reads the PNG it wrote and compares the white region against
# the selection: same bounds, same area, black everywhere else.
#
# The file is read here rather than sampled inside Photoshop because
# `ColorSampler.gray` does not report luminance on an RGB document — sampled
# that way a correct mask reads as inverted, which sends the debugging the
# wrong way. The PNG bytes are the only thing the bench will ever see, so they
# are what gets checked.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-ps-export.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$jsxPath = (Join-Path $root 'scripts\ps-export-selections.jsx').Replace('\', '/')
$outPath = (Join-Path $root '.ps-probe').Replace('\', '/')
$pngPath = Join-Path $outPath 'probe__mask.png'

$test = @'
(function () {
  var out = new Folder('__OUT__');
  if (!out.exists) out.create();

  // Define the exporter's functions without letting it export anything.
  $.global.__psExportNoAutoRun = true;
  $.evalFile(new File('__JSX__'));

  var doc = app.documents.add(200, 100, 72, 'probe', NewDocumentMode.RGB);
  var before = app.documents.length;
  var white = new SolidColor();
  white.rgb.hexValue = 'FFFFFF';
  doc.selection.selectAll();
  doc.selection.fill(white);
  doc.selection.deselect();
  var report = '';

  function exportAs(name) {
    var file = new File(out.fsName + '/' + name + '.png');
    saveMask(doc, file);
    report += 'RESULT|' + name + '|exists=' + file.exists + '|bytes=' + (file.exists ? file.length : 0) +
              '|bounds=' + selectionBounds(doc) + '\n';
    return file;
  }

  // A crisp rectangle: bounds and area are exact, so any offset or inversion
  // shows up as a number rather than an impression.
  doc.selection.select([[50, 25], [150, 25], [150, 75], [50, 75]]);
  exportAs('rect');

  // An ellipse with a feathered, antialiased edge — the shape a real Select
  // Subject answer has. Its bounds are a band, and the greys between black and
  // white are the whole point: a mask thresholded on the way out would score
  // better on IoU and worse on every edge.
  doc.selection.deselect();
  doc.selection.select([[60, 30], [140, 30], [140, 70], [60, 70]], SelectionType.REPLACE, 2, true);
  exportAs('ellipse');

  // The export duplicates the picture to work in; if that copy were left open
  // the user would find a stray document behind every export.
  var left = app.documents.length - before;
  var stray = '';
  for (var i = 0; i < app.documents.length; i++) {
    stray += (i ? ',' : '') + app.documents[i].name;
  }
  doc.close(SaveOptions.DONOTSAVECHANGES);
  return 'RESULT|stray|leftOpen=' + left + '|documents=' + stray + '\n' + report;
})()
'@.Replace('__OUT__', $outPath).Replace('__JSX__', $jsxPath)

# A session the user already had open is not ours to close.
$alreadyRunning = @(Get-Process Photoshop -ErrorAction SilentlyContinue).Count -gt 0

$app = $null
$report = $null
try {
  $app = New-Object -ComObject Photoshop.Application
  $app.DisplayDialogs = 3   # psDisplayNoDialogs: a stray dialog would hang the call.
  Write-Output ("version=" + $app.Version)
  $report = $app.DoJavaScript($test)
  Write-Output $report
} finally {
  if ($app -and -not $alreadyRunning) {
    # Close anything this test left open first: Quit() alone raises a save
    # prompt, and a prompt makes the application busy for every later call.
    try { foreach ($d in $app.Documents) { $d.Close(2) } } catch { }
    for ($i = 0; $i -lt 6; $i++) {
      try { $app.Quit(); break } catch { Start-Sleep -Milliseconds 500 }
    }
    Start-Sleep -Milliseconds 1500
    # COM Quit reports "application is busy" while the app is tearing down, so
    # the instance this script started is stopped outright if it is still up.
    if (@(Get-Process Photoshop -ErrorAction SilentlyContinue).Count -gt 0) {
      Stop-Process -Name Photoshop -Force -ErrorAction SilentlyContinue
      Write-Output 'photoshop stopped after a refused quit'
    }
  }
}

$failures = 0
function Check($ok, $what) {
  if ($ok) { Write-Output "PASS $what" } else { Write-Output "FAIL $what"; $script:failures++ }
}

Add-Type -AssemblyName System.Drawing

# White area, its bounds, and how many distinct greys sit between black and
# white — the last is what says a soft edge survived instead of being thresholded.
function Measure-Mask($path) {
  $bmp = New-Object System.Drawing.Bitmap($path)
  try {
    $x0 = 9999; $y0 = 9999; $x1 = -1; $y1 = -1; $white = 0
    $hist = New-Object 'int[]' 256
    for ($y = 0; $y -lt $bmp.Height; $y++) {
      for ($x = 0; $x -lt $bmp.Width; $x++) {
        $v = $bmp.GetPixel($x, $y).R
        $hist[$v]++
        if ($v -gt 128) {
          $white++
          if ($x -lt $x0) { $x0 = $x }; if ($x -gt $x1) { $x1 = $x }
          if ($y -lt $y0) { $y0 = $y }; if ($y -gt $y1) { $y1 = $y }
        }
      }
    }
    $greys = 0
    for ($v = 1; $v -lt 255; $v++) { if ($hist[$v] -gt 0) { $greys++ } }
    return [pscustomobject]@{
      Width = $bmp.Width; Height = $bmp.Height; White = $white; Greys = $greys
      Bounds = "$x0,$y0,$($x1 + 1),$($y1 + 1)"
    }
  } finally { $bmp.Dispose() }
}

if (-not $report) { Write-Output 'FAIL the exporter produced no report'; exit 1 }
$lines = $report -split "`r?`n"
$stray = @($lines | Where-Object { $_ -match '^RESULT\|stray\|' })[0]
$leftOpen = if ($stray -and $stray -match 'leftOpen=(\d+)') { [int]$Matches[1] } else { -1 }
Check ($leftOpen -eq 0) "the temporary copy is closed again (leftOpen=$leftOpen)"

function Export-Line($name) { @($lines | Where-Object { $_ -like "RESULT|$name|*" })[0] }

$rect = Export-Line 'rect'
if (-not $rect -or $rect -notmatch '\|exists=true') {
  Write-Output "FAIL the rectangular export wrote no file: $rect"
  exit 1
}
Check ($rect -match '\|bounds=50,25,150,75') 'Photoshop reports the expected selection bounds'

$m = Measure-Mask (Join-Path $outPath 'rect.png')
Check ($m.Width -eq 200 -and $m.Height -eq 100) "mask is the document's size: $($m.Width)x$($m.Height)"
Check ($m.White -gt 0) 'the mask has a selected region at all'
Check ($m.White -lt 200 * 100) 'the whole canvas is not selected'
Check ($m.Bounds -eq '50,25,150,75') "the white region sits where the selection was: $($m.Bounds)"
Check ([Math]::Abs($m.White - 100 * 50) -le 50) "and covers its area: $($m.White) px for a 5000 px selection"
Check ($m.Greys -eq 0) "a hard-edged selection stays hard: $($m.Greys) intermediate greys"

$ellipse = Export-Line 'ellipse'
if (-not $ellipse -or $ellipse -notmatch '\|exists=true') {
  Write-Output "FAIL the feathered export wrote no file: $ellipse"
  exit 1
}
$e = Measure-Mask (Join-Path $outPath 'ellipse.png')
Check ($e.White -gt 0 -and $e.White -lt 200 * 100) "the feathered mask is neither empty nor everything: $($e.White) px"
Check ($e.Greys -gt 20) "the feathered edge keeps its greys instead of being flattened: $($e.Greys) shades"
Check ($e.Bounds -match '^6[01],3[01],14[01],7[01]$') "and sits on the ellipse: $($e.Bounds)"

if ($failures) { Write-Output "$failures FAILED"; exit 1 }
Write-Output 'ALL PASS'
