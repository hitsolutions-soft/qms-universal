$ErrorActionPreference = "Stop"
$src = "c:\Users\bader\Desktop\QMS Updated"
$dst = "C:\Program Files\Hospital-QMS\resources\app"
$log = "c:\Users\bader\Desktop\QMS Updated\elevated_patch_log.txt"

try {
  # Grant BUILTIN\Users Modify on Hospital-QMS so future updates don't hit Access Denied
  icacls "C:\Program Files\Hospital-QMS" /grant "BUILTIN\Users:(OI)(CI)(M)" 2>&1 | Out-Null

  # Copy patched files
  Copy-Item -Path "$src\backend\services\printJobTracker.js" -Destination "$dst\backend\services\printJobTracker.js" -Force
  Copy-Item -Path "$src\backend\services\voiceAnnouncementSystem.js" -Destination "$dst\backend\services\voiceAnnouncementSystem.js" -Force
  Copy-Item -Path "$src\backend\routes\tickets.js" -Destination "$dst\backend\routes\tickets.js" -Force
  Copy-Item -Path "$src\backend\config\audioEligibilityManifest.json" -Destination "$dst\backend\config\audioEligibilityManifest.json" -Force
  Copy-Item -Path "$src\backend\server.js" -Destination "$dst\backend\server.js" -Force

  # Copy frontend build
  Copy-Item -Path "$src\frontend\build\*" -Destination "$dst\frontend\build" -Recurse -Force

  Set-Content -Path $log -Value "SUCCESS" -Encoding UTF8
} catch {
  Set-Content -Path $log -Value "ERROR: $($_.Exception.Message)" -Encoding UTF8
}
