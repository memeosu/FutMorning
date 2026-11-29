# One-time setup of the Telegram commands (Cloudflare Worker).
# Run from PowerShell:  powershell -ExecutionPolicy Bypass -File worker\setup.ps1
# Safe to run again: it redeploys and re-registers the webhook.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

Write-Host "`n1/6  Installing wrangler (Cloudflare's tool)..." -ForegroundColor Cyan
npm install --no-fund --no-audit --loglevel=error
if ($LASTEXITCODE) { throw "npm install failed" }

Write-Host "`n2/6  Logging in to Cloudflare (a browser window opens)..." -ForegroundColor Cyan
npx wrangler login
if ($LASTEXITCODE) { throw "login failed" }

Write-Host "`n3/6  Storage for message clear-up..." -ForegroundColor Cyan
if ((Get-Content wrangler.toml -Raw) -match "REPLACE_WITH_KV_ID") {
    Write-Host "If wrangler asks to add the namespace to your config, answer No (this script does it)." -ForegroundColor Yellow
    npx wrangler kv namespace create MESSAGES
    $list = (npx wrangler kv namespace list | Out-String) | ConvertFrom-Json
    $ns = $list | Where-Object { $_.title -match "MESSAGES$" } | Select-Object -First 1
    if (-not $ns) { throw "couldn't find the MESSAGES namespace; run 'npx wrangler kv namespace list'" }
    $toml = (Get-Content wrangler.toml -Raw) -replace "REPLACE_WITH_KV_ID", $ns.id
    [IO.File]::WriteAllText("$PSScriptRoot\wrangler.toml", $toml)
}

Write-Host "`n4/6  Deploying the worker..." -ForegroundColor Cyan
npx wrangler deploy
if ($LASTEXITCODE) { throw "deploy failed" }
$url = ""
while ($url -notmatch "^https://[\w.-]+\.workers\.dev$") {
    $url = (Read-Host "Paste the https://....workers.dev address printed above").Trim().TrimEnd("/")
}

Write-Host "`n5/6  Secrets (each is pasted straight into Cloudflare, not saved here)..." -ForegroundColor Cyan
Write-Host "Telegram bot token (from @BotFather):" -ForegroundColor Yellow
npx wrangler secret put TELEGRAM_BOT_TOKEN
Write-Host "Your Telegram chat id (same as the GitHub secret TELEGRAM_CHAT_ID):" -ForegroundColor Yellow
npx wrangler secret put TELEGRAM_CHAT_ID
Write-Host "GitHub token (fine-grained, this repo only, Contents + Actions read/write):" -ForegroundColor Yellow
npx wrangler secret put GITHUB_TOKEN
$bytes = New-Object byte[] 24
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$hook = -join ($bytes | ForEach-Object { $_.ToString("x2") })
$hook | npx wrangler secret put WEBHOOK_SECRET
if ($LASTEXITCODE) { throw "saving the secrets failed" }

Write-Host "`n6/6  Connecting Telegram to the worker..." -ForegroundColor Cyan
Start-Sleep -Seconds 5   # let the new secrets reach the worker
$r = Invoke-RestMethod "$url/setup?key=$hook"
if (-not $r.webhook) { throw "Telegram didn't accept the webhook: $($r | ConvertTo-Json -Depth 5)" }
Write-Host "`nDone. Send /help to your bot in Telegram." -ForegroundColor Green
