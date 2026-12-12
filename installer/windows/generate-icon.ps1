<#
.SYNOPSIS
    Generates a crisp multi-resolution Windows .ico file for CobbleVN Setup
    using built-in .NET System.Drawing (zero external dependencies).
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$OutPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Drawing

function New-RoundedRectPath {
    param([float]$x, [float]$y, [float]$w, [float]$h, [float]$r)
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2.0
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Render-IconPngBytes {
    param([int]$Size)
    $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.Clear([System.Drawing.Color]::Transparent)

        $pad = [float]($Size * 0.06)
        $box = [float]($Size - $pad * 2.0)
        $rad = [float]($Size * 0.22)

        $end = [float]($pad + $box)
        $ptStart = New-Object System.Drawing.PointF($pad, $pad)
        $ptEnd = New-Object System.Drawing.PointF($end, $end)

        # Deep navy rounded base with vertical gradient
        $bgPath = New-RoundedRectPath -x $pad -y $pad -w $box -h $box -r $rad
        $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
            $ptStart,
            $ptEnd,
            [System.Drawing.Color]::FromArgb(255, 19, 27, 46),
            [System.Drawing.Color]::FromArgb(255, 8, 12, 26)
        )
        $g.FillPath($bgBrush, $bgPath)
        $bgBrush.Dispose()

        # Subtle outer gold/sky border
        $borderWidth = [Math]::Max(1.0, [float]($Size * 0.04))
        $borderBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
            $ptStart,
            $ptEnd,
            [System.Drawing.Color]::FromArgb(230, 56, 189, 248),
            [System.Drawing.Color]::FromArgb(230, 250, 204, 21)
        )
        $borderPen = New-Object System.Drawing.Pen($borderBrush, $borderWidth)
        $g.DrawPath($borderPen, $bgPath)
        $borderPen.Dispose()
        $borderBrush.Dispose()
        $bgPath.Dispose()

        # Geometric dual-arc crest + central diamond (original non-trademarked emblem)
        $cx = [float]($Size / 2.0)
        $cy = [float]($Size / 2.0)
        $rOuter = [float]($Size * 0.30)
        $ox = [float]($cx - $rOuter)
        $oy = [float]($cy - $rOuter)
        $od = [float]($rOuter * 2.0)
        $cyTop = [float]($cy - $rOuter)
        $cyBot = [float]($cy + $rOuter)

        # Top sky arc
        $topBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
            (New-Object System.Drawing.PointF($cx, $cyTop)),
            (New-Object System.Drawing.PointF($cx, $cy)),
            [System.Drawing.Color]::FromArgb(255, 56, 189, 248),
            [System.Drawing.Color]::FromArgb(255, 14, 165, 233)
        )
        $g.FillPie($topBrush, $ox, $oy, $od, $od, 188, 164)
        $topBrush.Dispose()

        # Bottom warm gold-pearl arc
        $botBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
            (New-Object System.Drawing.PointF($cx, $cy)),
            (New-Object System.Drawing.PointF($cx, $cyBot)),
            [System.Drawing.Color]::FromArgb(255, 250, 204, 21),
            [System.Drawing.Color]::FromArgb(255, 217, 159, 6)
        )
        $g.FillPie($botBrush, $ox, $oy, $od, $od, 8, 164)
        $botBrush.Dispose()

        # Center dark cutout ring
        $bandH = [Math]::Max([float]1.5, [float]($Size * 0.08))
        $bx = [float]($cx - $rOuter - 1.0)
        $by = [float]($cy - $bandH / 2.0)
        $bwRect = [float]($od + 2.0)
        $darkBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 11, 16, 32))
        $g.FillRectangle($darkBrush, $bx, $by, $bwRect, $bandH)
        $rCut = [float]($Size * 0.145)
        $cutX = [float]($cx - $rCut)
        $cutY = [float]($cy - $rCut)
        $cutD = [float]($rCut * 2.0)
        $g.FillEllipse($darkBrush, $cutX, $cutY, $cutD, $cutD)
        $darkBrush.Dispose()

        # Central glowing diamond
        $rDia = [float]($Size * 0.095)
        $dTop = [float]($cy - $rDia)
        $dBot = [float]($cy + $rDia)
        $dLeft = [float]($cx - $rDia)
        $dRight = [float]($cx + $rDia)
        $pts = [System.Drawing.PointF[]]@(
            (New-Object System.Drawing.PointF($cx, $dTop)),
            (New-Object System.Drawing.PointF($dRight, $cy)),
            (New-Object System.Drawing.PointF($cx, $dBot)),
            (New-Object System.Drawing.PointF($dLeft, $cy))
        )
        $diaBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 248, 250, 252))
        $g.FillPolygon($diaBrush, $pts)
        $diaBrush.Dispose()

        $ms = New-Object System.IO.MemoryStream
        try {
            $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
            $pngBytes = $ms.ToArray()
            return ,$pngBytes
        } finally {
            $ms.Dispose()
        }
    } finally {
        $g.Dispose()
        $bmp.Dispose()
    }
}

$sizes = @(16, 32, 48, 256)
$images = New-Object System.Collections.ArrayList
foreach ($s in $sizes) {
    $png = Render-IconPngBytes -Size $s
    [void]$images.Add(@{ Size = $s; Bytes = $png })
}

$parent = Split-Path -Parent $OutPath
if ($parent -and -not (Test-Path $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
}

$fs = [System.IO.File]::Create($OutPath)
$bw = New-Object System.IO.BinaryWriter($fs)
try {
    # ICO header (6 bytes): reserved=0, type=1 (icon), count
    $bw.Write([uint16]0)
    $bw.Write([uint16]1)
    $bw.Write([uint16]$images.Count)

    $offset = [uint32](6 + 16 * $images.Count)
    foreach ($img in $images) {
        $dim = if ($img.Size -ge 256) { [byte]0 } else { [byte]$img.Size }
        $bw.Write($dim)                          # width
        $bw.Write($dim)                          # height
        $bw.Write([byte]0)                       # color count
        $bw.Write([byte]0)                       # reserved
        $bw.Write([uint16]1)                     # color planes
        $bw.Write([uint16]32)                    # bits per pixel
        $bw.Write([uint32]$img.Bytes.Length)     # PNG payload size
        $bw.Write($offset)                       # offset from start of file
        $offset += [uint32]$img.Bytes.Length
    }
    foreach ($img in $images) {
        $bw.Write([byte[]]$img.Bytes)
    }
} finally {
    $bw.Dispose()
    $fs.Dispose()
}
