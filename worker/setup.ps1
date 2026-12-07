# Setup (or upgrade) of the Telegram bot's Cloudflare Worker.
# Run from PowerShell 7:  pwsh -ExecutionPolicy Bypass -File worker\setup.ps1
# Safe to run again: it skips what is already done, redeploys, and reconnects Telegram.
# Needs: Node.js, and the GitHub CLI (gh) logged in to the repo's account.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

function Step($n, $text) { Write-Host "`n$n/7  $text" -ForegroundColor Cyan }
function New-Secret { $b = New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Fill($b); -join ($b | ForEach-Object { $_.ToString("x2") }) }

Step 1 "Installing wrangler (Cloudflare's tool)..."
npm install --no-fund --no-audit --loglevel=error
if ($LASTEXITCODE) { throw "npm install failed" }

Step 2 "Cloudflare login..."
npx wrangler whoami *> $null
if ($LASTEXITCODE) {
    npx wrangler login
    if ($LASTEXITCODE) { throw "login failed" }
} else { Write-Host "already logged in" }

Step 3 "Database for users and their teams..."
if ((Get-Content wrangler.toml -Raw) -match "REPLACE_WITH_D1_ID") {
    $existing = (npx wrangler d1 list --json | Out-String) | ConvertFrom-Json | Where-Object { $_.name -eq "football-report" }
    if (-not $existing) {
        npx wrangler d1 create football-report
        if ($LASTEXITCODE) { throw "creating the database failed" }
        $existing = (npx wrangler d1 list --json | Out-String) | ConvertFrom-Json | Where-Object { $_.name -eq "football-report" }
    }
    $id = $existing.uuid
    if (-not $id) { throw "couldn't find the football-report database; run 'npx wrangler d1 list'" }
    [IO.File]::WriteAllText("$PSScriptRoot\wrangler.toml", ((Get-Content wrangler.toml -Raw) -replace "REPLACE_WITH_D1_ID", $id))
    Write-Host "database $id"
} else { Write-Host "already set up" }
# the delivery queue and its dead-letter queue ("already exists" when run again)
foreach ($q in "football-report-deliveries", "football-report-deliveries-dlq") {
    npx wrangler queues create $q *> $null
}

Step 4 "Deploying the worker..."
$out = npx wrangler deploy 2>&1 | Tee-Object -Variable log | Out-String
Write-Host $out
if ($LASTEXITCODE) { throw "deploy failed" }
$url = [regex]::Match($out, "https://[\w.-]+\.workers\.dev").Value
while ($url -notmatch "^https://[\w.-]+\.workers\.dev$") {
    $url = (Read-Host "Paste the https://....workers.dev address printed above").Trim().TrimEnd("/")
}

Step 5 "Secrets (pasted straight into Cloudflare, not saved here)..."
$have = ((npx wrangler secret list --format json | Out-String) | ConvertFrom-Json).name
if ($have -notcontains "TELEGRAM_BOT_TOKEN") {
    Write-Host "Telegram bot token (from @BotFather):" -ForegroundColor Yellow
    npx wrangler secret put TELEGRAM_BOT_TOKEN
}
if ($have -notcontains "TELEGRAM_CHAT_ID") {
    Write-Host "Your Telegram chat id (same as the GitHub secret TELEGRAM_CHAT_ID):" -ForegroundColor Yellow
    npx wrangler secret put TELEGRAM_CHAT_ID
}
if ($have -notcontains "GITHUB_TOKEN") {
    Write-Host "GitHub token (fine-grained, this repo only, Actions read/write):" -ForegroundColor Yellow
    npx wrangler secret put GITHUB_TOKEN
}
$hook = New-Secret
$hook | npx wrangler secret put WEBHOOK_SECRET | Out-Null
if ($LASTEXITCODE) { throw "saving WEBHOOK_SECRET failed" }

Step 6 "Linking GitHub Actions to the worker..."
$key = New-Secret
$key | npx wrangler secret put BOT_API_KEY | Out-Null
if ($LASTEXITCODE) { throw "saving BOT_API_KEY failed" }
$key | gh secret set BOT_API_KEY
if ($LASTEXITCODE) { throw "gh secret set failed (is the GitHub CLI logged in?)" }
gh variable set BOT_API_URL --body $url
if ($LASTEXITCODE) { throw "gh variable set failed" }

Step 7 "Creating the tables and connecting Telegram..."
Start-Sleep -Seconds 8   # let the new secrets reach the worker
$r = Invoke-RestMethod "$url/setup?key=$hook"
if (-not $r.webhook) { throw "setup failed: $($r | ConvertTo-Json -Depth 5)" }
Write-Host "`nDone. Send /help to your bot; friends can now send it /start." -ForegroundColor Green
