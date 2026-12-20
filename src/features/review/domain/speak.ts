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

/** The `no_speech_prob` from which a segment counts as silence (a hallucination risk). */
export const NO_SPEECH_PROB_THRESHOLD = 0.6;

/**
 * Whether a transcription carries no usable speech: the normalized text is empty, the model
 * reported an empty detected-languages list, or every reported segment is probably silence.
 * Missing languages or missing segments are not blank by themselves.
 */
export function isBlankTranscription(
  text: string,
  languages?: readonly string[] | null,
  noSpeechProbs?: readonly number[] | null,
): boolean {
  if (Array.isArray(languages) && languages.length === 0) {
    return true;
  }
  if (
    noSpeechProbs &&
    noSpeechProbs.length > 0 &&
    noSpeechProbs.every((probability) => probability >= NO_SPEECH_PROB_THRESHOLD)
  ) {
    return true;
  }
  return normalizeSpokenText(text).length === 0;
}

/** The most vocabulary entries a transcription prompt carries. */
export const MAX_SPEAK_VOCABULARY = 30;

/**
 * The transcription prompt `Vocabulary: a, b, c`: the current card's lemma first, then the other
 * lemmas in the given order, deduplicated by normalized text and cut to the limit. Only lemmas
 * (never accepted forms) are used.
 */
export function buildSpeakVocabularyPrompt(
  currentLemma: string,
  otherLemmas: readonly string[],
  limit = MAX_SPEAK_VOCABULARY,
): string {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const lemma of [currentLemma, ...otherLemmas]) {
    const key = normalizeSpokenText(lemma);
    if (key.length === 0 || seen.has(key) || words.length >= limit) {
      continue;
    }
    seen.add(key);
    words.push(lemma.trim());
  }
  return `Vocabulary: ${words.join(', ')}`;
}
