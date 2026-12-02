// Pure rules of Speak review (.docs/design/rules.md, Speak, and .docs/design/interfaces.md, 提交
// Speak 录音): audio upload bounds, accepted MIME types and their file extensions for blind
// transcription, spoken-text normalization for exact matching, and blank-transcription detection.

/** The largest Speak audio upload accepted by the endpoint, in bytes (1 MiB). */
export const MAX_SPEAK_AUDIO_BYTES = 1_048_576;

/** Base MIME types accepted for Speak recordings; parameters such as `;codecs=opus` are ignored. */
export const ALLOWED_SPEAK_AUDIO_MIMES = [
  'audio/webm',
  'audio/mp4',
  'audio/m4a',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
] as const;

export type SpeakAudioMime = (typeof ALLOWED_SPEAK_AUDIO_MIMES)[number];

const MIME_EXTENSIONS: Readonly<Record<SpeakAudioMime, string>> = {
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
};

/** Lower-case MIME type with any `;...` parameters removed and whitespace trimmed. */
export function baseMimeType(raw: string): string {
  return raw.split(';', 1)[0].trim().toLowerCase();
}

/** Whether `raw` has a base MIME type in the Speak audio whitelist. */
export function isAllowedSpeakAudioMime(raw: string): boolean {
  return Object.hasOwn(MIME_EXTENSIONS, baseMimeType(raw));
}

/** The file extension for an accepted Speak audio MIME type. */
export function extensionForSpeakAudioMime(raw: string): string {
  const base = baseMimeType(raw);
  if (Object.hasOwn(MIME_EXTENSIONS, base)) {
    return MIME_EXTENSIONS[base as SpeakAudioMime];
  }
  throw new Error(`Unsupported Speak audio MIME type: ${raw}`);
}

/**
 * Normalizes a spoken transcript or accepted form for exact matching: NFC, curly apostrophes to
 * straight, lower case, hyphens to spaces, punctuation and word-edge apostrophes stripped, and
 * whitespace collapsed.
 */
export function normalizeSpokenText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\u2018\u2019]/gu, "'")
    .toLowerCase()
    .replace(/-/gu, ' ')
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .split(/\s+/u)
    .map((token) => token.replace(/^'+|'+$/gu, ''))
    .filter((token) => token.length > 0)
    .join(' ');
}

/** Whether the normalized transcript matches any normalized accepted form. */
export function isExactSpokenMatch(transcript: string, acceptedForms: readonly string[]): boolean {
  const heard = normalizeSpokenText(transcript);
  return heard.length > 0 && acceptedForms.some((form) => normalizeSpokenText(form) === heard);
}

/**
 * Whether a transcription carries no usable speech: either the normalized text is empty or the
 * model reported an empty detected-languages list.
 */
export function isBlankTranscription(text: string, languages?: readonly string[] | null): boolean {
  if (Array.isArray(languages) && languages.length === 0) {
    return true;
  }
  return normalizeSpokenText(text).length === 0;
}
