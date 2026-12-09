# L400 Remote launcher (Windows): serves the pages on http://localhost and opens them in Edge.
# Browsers only allow Bluetooth (the remote) and USB (the firmware installer) on localhost or https,
# so the pages can't just be double-clicked. Uses only what ships with Windows.
param([string]$Root, [int]$Port = 8338, [string]$Page = 'index.html', [switch]$NoBrowser)
$ErrorActionPreference = 'Stop'

if (-not $Root) {
  # Release zip: pages are in .\app. Inside the git repo: ..\web.
  $Root = if (Test-Path (Join-Path $PSScriptRoot 'app')) { Join-Path $PSScriptRoot 'app' } else { Join-Path $PSScriptRoot '..\web' }
}
$Root = (Resolve-Path $Root).Path.TrimEnd('\') + '\'
$types = @{ '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'; '.json' = 'application/json'; '.css' = 'text/css'; '.svg' = 'image/svg+xml' }

$listener = $null
foreach ($p in $Port..($Port + 20)) {
  $l = [System.Net.HttpListener]::new()
  $l.Prefixes.Add("http://localhost:$p/")
  try { $l.Start(); $listener = $l; $Port = $p; break } catch { $l.Close() }
}
if (-not $listener) { Write-Host 'Could not start the local server (ports busy?).'; exit 1 }

$url = "http://localhost:$Port/$Page"
Write-Host ''
Write-Host "  L400 Remote is running at $url"
Write-Host '  Keep this window open while you use it. Close it when you are done.'
Write-Host ''
if (-not $NoBrowser) { try { Start-Process 'msedge' $url } catch { Start-Process $url } }   # Edge supports Bluetooth + USB

while ($listener.IsListening) {
  $ctx = $listener.GetContext()
  try {
    $rel = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath).TrimStart('/')
    if (-not $rel) { $rel = 'index.html' }
    $file = [IO.Path]::GetFullPath((Join-Path $Root $rel))
    if ($file.StartsWith($Root, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path $file -PathType Leaf)) {
      $bytes = [IO.File]::ReadAllBytes($file)
      $type = $types[[IO.Path]::GetExtension($file).ToLower()]
      $ctx.Response.ContentType = if ($type) { $type } else { 'application/octet-stream' }
      $ctx.Response.Headers['Cache-Control'] = 'no-store'
      $ctx.Response.ContentLength64 = $bytes.Length
      $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
    } else {
      $ctx.Response.StatusCode = 404
    }
  } catch {
    # client went away mid-request: keep serving
  } finally {
    $ctx.Response.Close()
  }
}
