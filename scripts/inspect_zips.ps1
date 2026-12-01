Add-Type -AssemblyName System.IO.Compression.FileSystem
$folder = "c:\Users\bader\Desktop\QMS Updated\Direst Client .bat Upadates"
$zips = Get-ChildItem -LiteralPath $folder -Filter "*.zip"
foreach ($z in $zips) {
    Write-Host "=================================================="
    Write-Host ("ZIP: " + $z.Name + " (" + $z.Length + " bytes)")
    $zipArchive = [System.IO.Compression.ZipFile]::OpenRead($z.FullName)
    foreach ($entry in $zipArchive.Entries) {
        Write-Host ("  " + $entry.FullName + " (" + $entry.Length + " bytes, " + $entry.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss") + ")")
    }
    $zipArchive.Dispose()
}
