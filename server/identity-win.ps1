# Windows PowerShell 5.1 / .NET Framework 4.8. The private key is never a command-line argument.
$ErrorActionPreference='Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
function Assert-Private([string] $path) {
    $entry = Get-Item -LiteralPath $path -Force
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked state path" }
    $acl = $entry.GetAccessControl()
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw "Invalid state owner" }
    foreach ($ace in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($ace.AccessControlType -eq 'Allow' -and $ace.IdentityReference.Value -notin $trusted) { throw 'State directory must be private' }
    }
}
if ($inputData.action -eq 'protect') {
    $homePath = $inputData.folder
    if (!(Test-Path -LiteralPath $homePath)) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true,$false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit, ObjectInherit','None','Allow'))
        [void][IO.Directory]::CreateDirectory($homePath,$acl)
    }
    Assert-Private $homePath
    foreach ($relative in @('device-tls','device-tls.spki','device-tls\key.pem','device-tls\cert.pem')) {
        $entry = Join-Path $homePath $relative
        if (Test-Path -LiteralPath $entry) { Assert-Private $entry }
    }
    return
}
if ($inputData.action -ne 'issue') { throw 'Invalid operation' }
$key = [Security.Cryptography.CngKey]::Import([Convert]::FromBase64String($inputData.der),[Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob)
try {
    $signer = [Security.Cryptography.ECDsaCng]::new($key)
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=CloudWork',$signer,[Security.Cryptography.HashAlgorithmName]::SHA256)
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('DigitalSignature',$true))
    $usage = [Security.Cryptography.OidCollection]::new()
    [void]$usage.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usage,$false))
    $names = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    foreach ($item in $inputData.san) {
        if ($item.StartsWith('DNS:')) { $names.AddDnsName($item.Substring(4)) }
        else { $names.AddIpAddress([Net.IPAddress]::Parse($item.Substring(3))) }
    }
    $request.CertificateExtensions.Add($names.Build())
    $now = [DateTimeOffset]::UtcNow
    # CertificateRequest.CreateSelfSigned also imports an exportable PFX on older
    # Framework versions. Only the public certificate is needed here.
    $generator = [Security.Cryptography.X509Certificates.X509SignatureGenerator]::CreateForECDsa($signer)
    $serial = [byte[]]::new(16)
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $random.GetBytes($serial) } finally { $random.Dispose() }
    $cert = $request.Create($request.SubjectName,$generator,$now.AddMinutes(-1),$now.AddDays(365),$serial)
    [Console]::Write([Convert]::ToBase64String($cert.RawData))
} finally {
    if ($cert) { $cert.Dispose() }
    if ($signer) { $signer.Dispose() }
    $key.Dispose()
}
