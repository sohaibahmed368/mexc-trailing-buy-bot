# deploy.ps1 - Build frontend and push clean codebase to GitHub
$ErrorActionPreference = "Stop"

$nodePath = "C:\Users\mshah\.gemini\antigravity\scratch\node-portable\node-v20.18.1-win-x64"
if (Test-Path $nodePath) {
    $env:PATH = "$nodePath;$env:PATH"
}

Write-Host "=== 1. Building Frontend ===" -ForegroundColor Cyan
Push-Location frontend
npm run build
Pop-Location

Write-Host "=== 2. Syncing Frontend Dist to backend/public ===" -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path "backend\public" | Out-Null
Copy-Item -Path "frontend\dist\*" -Destination "backend\public\" -Recurse -Force

Write-Host "=== 3. Git Add, Commit, Push ===" -ForegroundColor Cyan
git add -A
git commit -m "Clean rebuild: MEXC OBI + 4h RSI Dip-Buy & Limit-Sell Bot ($(Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))"
git push origin main

Write-Host "=== Done! Run ./deploy-vps.sh on your VPS to update live server. ===" -ForegroundColor Green
