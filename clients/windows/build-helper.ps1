# Compatibility entry point: both products use the same native service and driver pins.
[CmdletBinding()]
param([string]$VendorRoot, [string]$OutDir)
$ErrorActionPreference = 'Stop'
if (!$VendorRoot) { $VendorRoot = Join-Path $PSScriptRoot 'vendor\usbip' }
if (!$OutDir) { $OutDir = Join-Path $PSScriptRoot 'bin' }
& (Join-Path $PSScriptRoot '../../packages/windows-usb/build-helper.ps1') -VendorRoot $VendorRoot -OutDir $OutDir
