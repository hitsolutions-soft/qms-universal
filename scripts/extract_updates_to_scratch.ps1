Add-Type -AssemblyName System.IO.Compression.FileSystem
$folder = "c:\Users\bader\Desktop\QMS Updated\Direst Client .bat Upadates"
$destRoot = "c:\Users\bader\Desktop\QMS Updated\scratch\extracted_updates"
New-Item -ItemType Directory -Force -Path $destRoot | Out-Null

$zips = Get-ChildItem -LiteralPath $folder -Filter "*.zip"
foreach ($z in $zips) {
    $subDir = Join-Path $destRoot ([IO.Path]::GetFileNameWithoutExtension($z.Name))
    if (-not (Test-Path -LiteralPath $subDir)) {
        New-Item -ItemType Directory -Force -Path $subDir | Out-Null
        Write-Host ("Extracting " + $z.Name + " to " + $subDir)
        [System.IO.Compression.ZipFile]::ExtractToDirectory($z.FullName, $subDir)
    } else {
        Write-Host ($z.Name + " already extracted.")
    }
}
Write-Host "Extraction complete."
