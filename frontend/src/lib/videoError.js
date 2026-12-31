/**
 * Why a video cannot be shown (videos.processing_error, set by the backend's
 * videoSource service): a short label for the list and what to do about it.
 */
const ERRORS = {
  not_public: {
    label: 'Not Public Link',
    help : 'This link needs a sign-in, or the file is gone. Set it to "Anyone with the link" where it is stored, then press Re-check in your video list.',
  },
  not_embeddable: {
    label: 'Cannot Be Embedded',
    help : 'OneDrive does not let this link play on other websites. In OneDrive, choose Embed on the file and add the link from inside that code (page visits only). For full watch tracking, use Dropbox, YouTube, Vimeo or a direct MP4 link.',
  },
  unsupported: {
    label: 'Unsupported Link',
    help : 'VidaPulse cannot play this link. Use a link to a single video file (MP4 or HLS), or one from YouTube, Vimeo, Dropbox, Loom, Zoom or Google Drive.',
  },
};

export function videoError(code) {
  return ERRORS[code] ?? null;
}
