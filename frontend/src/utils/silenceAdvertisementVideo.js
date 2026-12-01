/**
 * Advertisement videos on waiting-area displays stay silent.
 * Queue announcements use a separate audio path and are not changed here.
 * This sets element state only. It does not measure a physical speaker.
 */
export function silenceAdvertisementVideo(video) {
  if (!video) return;
  video.defaultMuted = true;
  if (!video.muted) video.muted = true;
  if (video.volume !== 0) video.volume = 0;
}
