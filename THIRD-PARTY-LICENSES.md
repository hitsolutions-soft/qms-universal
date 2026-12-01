# Third-Party Software Notices and Licenses

Hospital Queue Management System incorporates or interfaces with several open-source software packages and runtimes. The applicable licenses and notices are summarized below.

---

### 1. Hospital Queue Management System
**License:** MIT License  
**Copyright (c) 2026 Razi Hospital**

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

### 2. PostgreSQL
**License:** PostgreSQL License (Open Source, BSD-style)  
**Copyright (c) 1996-2023, PostgreSQL Global Development Group**

Portions Copyright (c) 1994, The Regents of the University of California.
Permission to use, copy, modify, and distribute this software and its documentation for any purpose, without fee, and without a written agreement is hereby granted, provided that the above copyright notice and this paragraph and the following two paragraphs appear in all copies.

---

### 3. Chromium / Puppeteer
**License:** BSD-style License  
**Copyright 2017 Google Inc.**

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:
1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

---

### 4. SumatraPDF
**License:** GPLv3 / BSD (MuPDF component)  
**Copyright (c) Krzysztof Kowalczyk and SumatraPDF contributors**

SumatraPDF is bundled as an external helper utility for ESC/POS and Windows thermal printer document spooling. Source code and license information are available at https://www.sumatrapdfreader.org.

---

### 5. Electron
**License:** MIT License  
**Copyright (c) Electron contributors, GitHub Inc.**

---

### 6. Node.js Ecosystem Libraries
The following core libraries are used under the MIT or Apache 2.0 license:
- `express` (MIT)
- `pg` (MIT)
- `socket.io` (MIT)
- `bcryptjs` (MIT)
- `jsonwebtoken` (MIT)
- `react`, `react-dom` (MIT)

---

### 7. FFmpeg / FFprobe (Main Server video processing)
**License:** GNU General Public License version 3 (GPLv3) — this package ships a GPL-enabled shared Windows x64 build  
**Distribution:** BtbN FFmpeg Builds (`win64-gpl-shared`), build identity `N-128293-gb034eb5e7e-20261102`  
**Bundled files:** `installer/video-tools/` (`ffmpeg.exe`, `ffprobe.exe`, required DLLs, `LICENSE.txt`, `NOTICE.md`, `SOURCE_OFFER.txt`)  
**Runtime (Main Server only):** provisioned to `C:\QMS-VideoTools\` by the universal installer  

FFmpeg is free software. The complete corresponding source for the FFmpeg project and this build
lineage is available via the FFmpeg project and BtbN FFmpeg-Builds as described in
`installer/video-tools/SOURCE_OFFER.txt`. The GPLv3 text is included as
`installer/video-tools/LICENSE.txt` and is copied next to the provisioned binaries.

Workstation (client) installations do **not** require or provision local FFmpeg/FFprobe; video
processing remains server-side on the Main Server.
