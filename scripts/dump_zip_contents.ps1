Add-Type -AssemblyName System.IO.Compression.FileSystem
$folder = "c:\Users\bader\Desktop\QMS Updated\Direst Client .bat Upadates"
$zips = Get-ChildItem -LiteralPath $folder -Filter "*.zip" | Sort-Object Name
$out = @()
foreach ($z in $zips) {
    $out += "=================================================="
    $out += ("ZIP: " + $z.Name + " (" + $z.Length + " bytes, " + $z.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss") + ")")
    $zipArchive = [System.IO.Compression.ZipFile]::OpenRead($z.FullName)
    foreach ($entry in $zipArchive.Entries) {
        $out += ("  " + $entry.FullName + " (" + $entry.Length + " bytes, " + $entry.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss") + ")")
    }
    $zipArchive.Dispose()
}
$out | Out-File -LiteralPath "c:\Users\bader\Desktop\QMS Updated\scratch\all_zip_contents.txt" -Encoding UTF8
Write-Host "Wrote scratch/all_zip_contents.txt"
