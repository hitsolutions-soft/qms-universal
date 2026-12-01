=====================================================================
                   HITZQMS SOFTWARE UPDATE PACKAGE
=====================================================================

Package:     HitzQMS-Update-2026-10
Target App:  C:\Program Files\Hospital-QMS
Data Dir:    C:\ProgramData\HospitalQMS
Supported:   HitzQMS v1.0.0 through v1.0.10

---------------------------------------------------------------------
SUMMARY OF IMPROVEMENTS
---------------------------------------------------------------------
1. CUSTOMIZABLE TICKET RECEIPTS:
   - Admin-controlled templates (Standard, Compact, Large Number).
   - 58mm and 80mm thermal paper support.
   - Configurable organization name, optional logo, ticket font size
     (24px - 72px), department font size, date/time format, alignment,
     vertical spacing, and custom header/footer.
   - Secure logo handling: strictly validates uploads (/uploads/logo/...)
     and data URIs (<= 500KB); blocks external http(s): and file: URLs.
   - Live realistic thermal POS preview in System Settings -> Ticket Receipts.
   - Hardware test print respects configured routing (server, electron local, bridge).
   - Applicant name rendered on ticket; internal identifiers preserved.

2. PERMANENT CONNECTION RECOVERY:
   - Socket.IO v4 Manager reconnection event binding.
   - Handshake JWT re-authentication race resolved on counter rejoin.
   - Counter presence map restoration prevents spurious 45-second offline drops.
   - Keepalive socket reconnection hooks for background/unfocused kiosks.

3. DISPLAY IDENTITY ENFORCEMENT:
   - Displays never default to WAIT-01 or an arbitrary active display.
   - Resolves registered display using validated route, query, or session storage.
   - If unlinked, fails closed with an explicit configuration prompt, preserving
     department isolation and routing.

4. RECALL ANNOUNCEMENTS DEDUPLICATION:
   - Each authorized ticket recall receives a fresh, timestamped event ID.
   - Deduplication is keyed by unique announcement event ID, ensuring duplicate
     network deliveries are suppressed while legitimate recalls after cooldown play cleanly.

5. IBCC WORDING ALIGNMENT:
   - User-facing labels updated from Patient -> Applicant and Hospital -> Organization.
   - Database columns, APIs, and client-entered names remain intact.

---------------------------------------------------------------------
DEPLOYMENT ROLES AND LAUNCHERS
---------------------------------------------------------------------
A. SERVER PC (Host running Hospital-QMS backend and database):
   - Run APPLY_SERVER_UPDATE.bat (or select option 2 in APPLY_HITZQMS_UPDATE.bat).
   - Updates backend services, routes, utilities, preload, main.js, and frontend.
   - Starts and verifies PostgreSQL and backend services; confirms health checks.

B. REMOTE ELECTRON KIOSKS / DISPLAYS (Client machines running standalone Electron):
   - Run APPLY_KIOSK_UPDATE.bat (or select option 3 in APPLY_HITZQMS_UPDATE.bat).
   - Updates main.js, preload.js, and frontend build on the kiosk.
   - DOES NOT start local backend or PostgreSQL services.
   - Remote central server URL and display assignments are fully preserved.

C. BROWSER-ONLY SCREENS & TABLETS (Smart TVs, iPads, Counter Web Browsers):
   - NO LOCAL UPDATE NEEDED!
   - Devices receive all updated assets, styling, and recovery logic directly
     from the Server PC upon connecting.

---------------------------------------------------------------------
INSTALLATION INSTRUCTIONS
---------------------------------------------------------------------
1. Extract the contents of HITZQMS_UPDATE_PACKAGE.zip to a temporary folder.
2. For Server: Right-click APPLY_SERVER_UPDATE.bat and select "Run as administrator".
   For Kiosk:  Right-click APPLY_KIOSK_UPDATE.bat and select "Run as administrator".
   Interactive: Right-click APPLY_HITZQMS_UPDATE.bat and choose your role.
3. The updater will automatically:
   - Verify payload file checksums against manifest.json.
   - Validate genuine Hospital-QMS baseline in C:\Program Files\Hospital-QMS.
   - Create a full timestamped backup in C:\ProgramData\HospitalQMS\backups.
   - Terminate running Hospital-QMS processes gracefully.
   - Apply the verified updated files to resources\app.
   - Relaunch the service/application according to selected role.
   - Run automated health checks (Server role).
4. Review console output. Upon success, press any key to finish.

---------------------------------------------------------------------
SAFETY & DATA PRESERVATION GUARANTEE
---------------------------------------------------------------------
- Database data (pgdata), passwords, credentials.json, and vault.key
  are 100% untouched and preserved.
- Thermal printer assignments (confirmed-printers.json) and print job
  history (print_jobs.json) are untouched and preserved.
- Remote kiosk configurations and server connection URLs are untouched.
- No development tools (node/npm) are required on the client machine.

---------------------------------------------------------------------
HOW TO ROLL BACK
---------------------------------------------------------------------
If you need to revert to the previous version:
1. Right-click on ROLLBACK_HITZQMS_UPDATE.bat and select "Run as administrator".
2. The script restores all files from the latest pre-update backup and restarts
   the appropriate services.
=====================================================================
