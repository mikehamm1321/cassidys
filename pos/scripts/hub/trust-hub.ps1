# M10-T03c: make a terminal trust the hub's HTTPS certificate (threat T-06). Run once on each
# Windows terminal, as an administrator, with the root file the hub installer made
# (<DataDir>\cert\cassidys-hub-root.cer, copied on a USB stick) and the fingerprint it printed.
# docs/runbooks/hub-install.md.
#
#   powershell -ExecutionPolicy Bypass -File trust-hub.ps1 -CertFile E:\cassidys-hub-root.cer          # check
#   powershell -ExecutionPolicy Bypass -File trust-hub.ps1 -CertFile E:\cassidys-hub-root.cer `
#     -Thumbprint <fingerprint> -Apply                                                              # install
#
# Without -Apply it only shows the certificate. Installing needs the fingerprint the installer
# printed, and the file must hold exactly one certificate: the hub's root (a certificate
# authority named "Cassidy's Hub Root"). What is added is that checked certificate itself, never
# whatever else the file might carry.
param(
  [Parameter(Mandatory = $true)][string]$CertFile,
  [string]$Thumbprint,
  [switch]$Apply
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $CertFile)) { throw "No file $CertFile" }
$bytes = [IO.File]::ReadAllBytes((Resolve-Path $CertFile).Path)
$X509 = [System.Security.Cryptography.X509Certificates.X509Certificate2]
if ($X509::GetCertContentType($bytes) -ne 'Cert') {
  throw 'This file is not a single certificate (it may hold several). Nothing was installed.'
}
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 (, $bytes)
$isCa = $cert.Extensions | Where-Object { $_ -is [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension] -and $_.CertificateAuthority }
if ($cert.Subject -ne "CN=Cassidy's Hub Root" -or -not $isCa) {
  throw "This is not the hub's root certificate (subject: $($cert.Subject)). Nothing was installed."
}
Write-Host "Hub root: $($cert.Subject), thumbprint $($cert.Thumbprint), valid until $($cert.NotAfter.ToString('yyyy-MM-dd'))"
if ($Thumbprint) {
  $given = ($Thumbprint -replace '[^0-9A-Fa-f]', '').ToUpperInvariant()
  if ($given -ne $cert.Thumbprint) {
    throw "The fingerprint does not match the one given ($Thumbprint). Nothing was installed."
  }
  Write-Host 'Fingerprint matches.'
}
$present = Get-ChildItem Cert:\LocalMachine\Root | Where-Object { $_.Thumbprint -eq $cert.Thumbprint }
if ($present) { Write-Host 'Already trusted on this terminal.'; return }
if (-not $Apply) { Write-Host 'Check only: nothing installed. Run again with -Thumbprint <fingerprint> -Apply as an administrator.'; return }
if (-not $Thumbprint) { throw 'Give -Thumbprint (the fingerprint the hub installer printed) to install. Nothing was installed.' }
$store = New-Object System.Security.Cryptography.X509Certificates.X509Store 'Root', 'LocalMachine'
$store.Open('ReadWrite')
try { $store.Add($cert) } finally { $store.Close() }
Write-Host 'Trusted. Open the POS at https://<hub>/pos/ (close and reopen the browser first).'
