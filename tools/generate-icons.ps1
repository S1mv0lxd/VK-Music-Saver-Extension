#Requires -Version 5.1
<#
    Генератор иконок VK Music Downloader.

    Создаёт icons/icon16.png, icons/icon48.png и icons/icon128.png
    без внешних зависимостей: используется System.Drawing (Windows PowerShell 5.1+).

    Запуск из корня репозитория:
        powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\generate-icons.ps1
#>
[CmdletBinding()]
param(
    [string]$OutputDirectory = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing

if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
    $repositoryRoot = Split-Path -Parent $PSScriptRoot
    $OutputDirectory = Join-Path $repositoryRoot 'icons'
}

if (-not (Test-Path -LiteralPath $OutputDirectory)) {
    New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
}

function New-RoundedRectanglePath {
    param(
        [Parameter(Mandatory = $true)][single]$X,
        [Parameter(Mandatory = $true)][single]$Y,
        [Parameter(Mandatory = $true)][single]$Width,
        [Parameter(Mandatory = $true)][single]$Height,
        [Parameter(Mandatory = $true)][single]$Radius
    )

    $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
    $diameter = [single]($Radius * 2)

    # Верхний левый, верхний правый, нижний правый и нижний левый углы.
    $path.AddArc($X, $Y, $diameter, $diameter, [single]180, [single]90)
    $path.AddArc([single]($X + $Width - $diameter), $Y, $diameter, $diameter, [single]270, [single]90)
    $path.AddArc([single]($X + $Width - $diameter), [single]($Y + $Height - $diameter), $diameter, $diameter, [single]0, [single]90)
    $path.AddArc($X, [single]($Y + $Height - $diameter), $diameter, $diameter, [single]90, [single]90)
    $path.CloseFigure()
    return $path
}

function New-IconBitmap {
    param(
        [Parameter(Mandatory = $true)][int]$Size
    )

    # Рисуем в 4x-масштабе и уменьшаем: так тонкие линии остаются аккуратными на 16 px.
    $masterSize = $Size * 4
    $scale = [single]($masterSize / 128.0)

    $master = [System.Drawing.Bitmap]::new(
        $masterSize,
        $masterSize,
        [System.Drawing.Imaging.PixelFormat]::Format32bppArgb
    )
    $graphics = [System.Drawing.Graphics]::FromImage($master)
    $backgroundPath = $null
    $backgroundBrush = $null
    $pen = $null

    try {
        $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $graphics.Clear([System.Drawing.Color]::Transparent)

        $margin = [single](1.5 * $scale)
        $side = [single]($masterSize - 2 * $margin)
        $radius = [single](27.0 * $scale)

        $backgroundPath = New-RoundedRectanglePath -X $margin -Y $margin -Width $side -Height $side -Radius $radius
        $gradientRect = [System.Drawing.RectangleF]::new(0, 0, $masterSize, $masterSize)
        $colorStart = [System.Drawing.ColorTranslator]::FromHtml('#2F80FF')
        $colorEnd = [System.Drawing.ColorTranslator]::FromHtml('#6A5CFF')
        $backgroundBrush = [System.Drawing.Drawing2D.LinearGradientBrush]::new(
            $gradientRect,
            $colorStart,
            $colorEnd,
            [single]45
        )
        $graphics.FillPath($backgroundBrush, $backgroundPath)

        $strokeWidth = [single](10.0 * $scale)
        $pen = [System.Drawing.Pen]::new([System.Drawing.Color]::White, $strokeWidth)
        $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
        $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
        $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

        # Стрелка вниз.
        $graphics.DrawLine(
            $pen,
            [single](64.0 * $scale), [single](29.0 * $scale),
            [single](64.0 * $scale), [single](74.0 * $scale)
        )
        $graphics.DrawLine(
            $pen,
            [single](44.0 * $scale), [single](55.0 * $scale),
            [single](64.0 * $scale), [single](75.0 * $scale)
        )
        $graphics.DrawLine(
            $pen,
            [single](84.0 * $scale), [single](55.0 * $scale),
            [single](64.0 * $scale), [single](75.0 * $scale)
        )

        # Лоток загрузок.
        $trayPoints = [System.Drawing.PointF[]]@(
            [System.Drawing.PointF]::new([single](32.0 * $scale), [single](87.0 * $scale)),
            [System.Drawing.PointF]::new([single](32.0 * $scale), [single](94.0 * $scale)),
            [System.Drawing.PointF]::new([single](41.0 * $scale), [single](102.0 * $scale)),
            [System.Drawing.PointF]::new([single](87.0 * $scale), [single](102.0 * $scale)),
            [System.Drawing.PointF]::new([single](96.0 * $scale), [single](94.0 * $scale)),
            [System.Drawing.PointF]::new([single](96.0 * $scale), [single](87.0 * $scale))
        )
        $graphics.DrawLines($pen, $trayPoints)

        $finalBitmap = [System.Drawing.Bitmap]::new(
            $Size,
            $Size,
            [System.Drawing.Imaging.PixelFormat]::Format32bppArgb
        )
        $finalGraphics = [System.Drawing.Graphics]::FromImage($finalBitmap)
        try {
            $finalGraphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
            $finalGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $finalGraphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $finalGraphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
            $finalGraphics.Clear([System.Drawing.Color]::Transparent)

            $destinationRect = [System.Drawing.Rectangle]::new(0, 0, $Size, $Size)
            $sourceRect = [System.Drawing.Rectangle]::new(0, 0, $masterSize, $masterSize)
            $finalGraphics.DrawImage(
                $master,
                $destinationRect,
                $sourceRect,
                [System.Drawing.GraphicsUnit]::Pixel
            )
        }
        finally {
            $finalGraphics.Dispose()
        }

        return $finalBitmap
    }
    finally {
        if ($null -ne $pen) { $pen.Dispose() }
        if ($null -ne $backgroundBrush) { $backgroundBrush.Dispose() }
        if ($null -ne $backgroundPath) { $backgroundPath.Dispose() }
        $graphics.Dispose()
        $master.Dispose()
    }
}

$sizes = @(16, 48, 128)

foreach ($size in $sizes) {
    $bitmap = New-IconBitmap -Size $size
    $outputPath = Join-Path $OutputDirectory ("icon{0}.png" -f $size)
    try {
        $bitmap.Save($outputPath, [System.Drawing.Imaging.ImageFormat]::Png)
        Write-Host ("Создан: {0} ({1}x{1})" -f $outputPath, $size)
    }
    finally {
        $bitmap.Dispose()
    }
}

Write-Host 'Готово. Иконки лежат в папке icons/.'
