# Pinned to the desktop ABI used by Tray.cs. Run in Windows x64 PowerShell.
$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
  $sdk = Split-Path (Split-Path (Get-Command flutter).Source)
  $engine = (Get-Content (Join-Path $sdk 'bin/internal/engine.version') -Raw).Trim()
  if ($engine -ne '95122026668d749d712dbdb069255e7385e5029f') { throw 'Use Flutter 3.50.3' }
  flutter pub get --enforce-lockfile
  if ($LASTEXITCODE) { throw 'pub get failed' }
  flutter test --no-pub
  if ($LASTEXITCODE) { throw 'widget tests failed' }
  $out = 'build/runtime'
  if (Test-Path $out) { throw 'Use a clean build directory (flutter clean)' }
  New-Item -ItemType Directory -Force "$out/data" | Out-Null
  $zip = 'build/windows-engine.zip'
  Invoke-WebRequest -UseBasicParsing "https://storage.googleapis.com/flutter_infra_release/flutter/$engine/windows-x64-release/windows-x64-flutter.zip" -OutFile $zip
  if ((Get-FileHash $zip).Hash -ne '8561d33971716793a83f910196deead224499ef3c1738366dbcf47e24c5cc1c0') { throw 'Wrong Flutter engine hash' }
  Expand-Archive -Force $zip 'build/engine'
  Copy-Item build/engine/flutter_windows.dll,build/engine/LICENSE.windows_flutter.md $out
  Copy-Item (Join-Path $sdk 'bin/cache/artifacts/engine/windows-x64/icudtl.dat') "$out/data"
  flutter assemble --output=build/runtime/data/flutter_assets -dTargetPlatform=windows-x64 -dBuildMode=release '-dTargetFile=lib/main.dart' -dTreeShakeIcons=false copy_flutter_bundle
  if ($LASTEXITCODE) { throw 'Flutter assemble failed' }
  $id = (Get-Content "$out/data/flutter_assets/.last_build_id" -Raw).Trim()
  & .\build\engine\gen_snapshot.exe --deterministic --snapshot_kind=app-aot-elf --elf=build/runtime/data/app.so --strip ".dart_tool/flutter_build/$id/app.dill"
  if ($LASTEXITCODE) { throw 'AOT compilation failed' }
} finally { Pop-Location }
