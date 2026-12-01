# HitzQMS Bundled Video Tools — FFmpeg / FFprobe Notice

## Distribution

This package includes Windows x64 shared-library builds of **FFmpeg** and **FFprobe** from the
community BtbN FFmpeg Builds project:

- Build identity: `N-128293-gb034eb5e7e-20261102`
- Variant: `win64-gpl-shared` (GPL, shared DLLs)
- Binaries: `ffmpeg.exe`, `ffprobe.exe`, and required companion DLLs

These tools are provisioned **only on Main Server** installations for server-side video
advertisement processing. Workstation (client) installations do not require local FFmpeg/FFprobe.

## License

FFmpeg is free software licensed under the **GNU General Public License version 3 (GPLv3)**
(and LGPL components where applicable to the FFmpeg project). This bundled build was configured
with `--enable-gpl --enable-version3`.

The full GPLv3 text is included as `LICENSE.txt` in this directory.

## Source / Compliance Offer

Corresponding source for this exact build is available from the FFmpeg project and the BtbN
build pipeline that produced the binaries. See `SOURCE_OFFER.txt` in this directory.

HitzQMS does not download FFmpeg binaries from the public Internet during installation.
The binaries shipped in this installer payload are the verified copies staged under
`installer/video-tools/` at build time.

## Runtime Location (Main Server)

On successful Main Server install / upgrade / repair, tools are copied to the stable
application-controlled directory:

`C:\QMS-VideoTools\`

License and notice files are copied alongside the executables.
