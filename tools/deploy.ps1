# Puts the portal live on its own Supabase project: new database changes first, then the two functions.
# The website publishes itself from GitHub when web/ changes on main.
# Once per computer:  supabase login      (with the account that owns the project)
# Then:               .\tools\deploy.ps1
param([string]$ProjectRef = "ycjotgbmwgmjipyqulae")
$ErrorActionPreference = "Stop"
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
  supabase link --project-ref $ProjectRef
  if ($LASTEXITCODE -ne 0) { throw "Could not reach the project. Run: supabase login" }
  supabase db push --remote=$ProjectRef
  if ($LASTEXITCODE -ne 0) { throw "The database was not updated, so nothing else was changed." }
  foreach ($f in @("pay", "demo-shop")) {
    supabase functions deploy $f --project-ref $ProjectRef --no-verify-jwt
    if ($LASTEXITCODE -ne 0) { throw "Deploy of $f failed" }
  }
  Write-Host "Done." -ForegroundColor Green
} finally { Pop-Location }
