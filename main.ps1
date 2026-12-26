$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $node) {
    [Console]::Error.WriteLine('Node.js is required. Install Node.js 22 or later and retry.')
    exit 1
}

& $node.Source (Join-Path $PSScriptRoot 'src/index.js')
exit $LASTEXITCODE
