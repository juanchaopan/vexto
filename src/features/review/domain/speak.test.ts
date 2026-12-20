// Pure Speak domain rules (.docs/design/rules.md, Speak): audio MIME whitelist and extensions,
// spoken-text normalization, exact matching against accepted forms, and blank-transcript checks.
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_SPEAK_AUDIO_MIMES,
  baseMimeType,
  extensionForSpeakAudioMime,
  isAllowedSpeakAudioMime,
  isBlankTranscription,
  isExactSpokenMatch,
  MAX_SPEAK_AUDIO_BYTES,
  MAX_SPEAK_VOCABULARY,
  NO_SPEECH_PROB_THRESHOLD,
  buildSpeakVocabularyPrompt,
  normalizeSpokenText,
} from './speak.ts';

describe('Speak audio MIME rules', () => {
  it('caps audio uploads at 1 MiB and lists all six supported MIME types', () => {
    expect(MAX_SPEAK_AUDIO_BYTES).toBe(1_048_576);
    expect(ALLOWED_SPEAK_AUDIO_MIMES).toEqual([
      'audio/webm',
      'audio/mp4',
      'audio/m4a',
      'audio/mpeg',
      'audio/wav',
      'audio/ogg',
    ]);
  });

  it('extracts the trimmed lower-case base MIME type without parameters', () => {
    expect(baseMimeType('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(baseMimeType('  AUDIO/MP4 ; codecs="mp4a.40.2" ')).toBe('audio/mp4');
    expect(baseMimeType('')).toBe('');
  });

  it('accepts whitelisted MIME types with or without parameters and rejects others', () => {
    expect(isAllowedSpeakAudioMime('audio/webm;codecs=opus')).toBe(true);
    expect(isAllowedSpeakAudioMime('audio/mp4')).toBe(true);
    expect(isAllowedSpeakAudioMime('audio/m4a')).toBe(true);
    expect(isAllowedSpeakAudioMime('audio/mpeg')).toBe(true);
    expect(isAllowedSpeakAudioMime('audio/wav')).toBe(true);
    expect(isAllowedSpeakAudioMime('audio/ogg;codecs=opus')).toBe(true);
    expect(isAllowedSpeakAudioMime('text/plain')).toBe(false);
    expect(isAllowedSpeakAudioMime('audio/flac')).toBe(false);
    expect(isAllowedSpeakAudioMime('')).toBe(false);
    expect(isAllowedSpeakAudioMime('constructor')).toBe(false);
    expect(isAllowedSpeakAudioMime('constructor;codecs=opus')).toBe(false);
    expect(isAllowedSpeakAudioMime('__proto__')).toBe(false);
    expect(isAllowedSpeakAudioMime('toString')).toBe(false);
  });

  it('maps each accepted MIME type to its transcription filename extension', () => {
    expect(extensionForSpeakAudioMime('audio/webm;codecs=opus')).toBe('webm');
    expect(extensionForSpeakAudioMime('audio/mp4')).toBe('m4a');
    expect(extensionForSpeakAudioMime('audio/m4a')).toBe('m4a');
    expect(extensionForSpeakAudioMime('audio/mpeg')).toBe('mp3');
    expect(extensionForSpeakAudioMime('audio/wav')).toBe('wav');
    expect(extensionForSpeakAudioMime('audio/ogg')).toBe('ogg');
    expect(() => extensionForSpeakAudioMime('text/plain')).toThrow();
    expect(() => extensionForSpeakAudioMime('constructor')).toThrow();
    expect(() => extensionForSpeakAudioMime('constructor;codecs=opus')).toThrow();
    expect(() => extensionForSpeakAudioMime('__proto__')).toThrow();
    expect(() => extensionForSpeakAudioMime('toString')).toThrow();
  });
});

describe('spoken text normalization and matching', () => {
  it('normalizes NFC, curly apostrophes, case, hyphens, punctuation and whitespace', () => {
    expect(normalizeSpokenText('  Resilient!  ')).toBe('resilient');
    expect(normalizeSpokenText('Well-known,  really?')).toBe('well known really');
    expect(normalizeSpokenText('Phishing-resistant.')).toBe('phishing resistant');
    expect(normalizeSpokenText('Don\u2019t \u2018stop\u2019.')).toBe("don't stop");
    expect(normalizeSpokenText("'resilient'")).toBe('resilient');
    expect(normalizeSpokenText('\u2018resilient\u2019')).toBe('resilient');
    expect(normalizeSpokenText("don't")).toBe("don't");
    expect(normalizeSpokenText("'")).toBe('');
    expect(normalizeSpokenText('\u2019')).toBe('');
    expect(normalizeSpokenText('e\u0301clair.')).toBe('éclair');
    expect(normalizeSpokenText('... ! ? ')).toBe('');
  });

  it('matches any normalized accepted form and refuses empty transcripts', () => {
    expect(isExactSpokenMatch('Resilient.', ['resilient'])).toBe(true);
    expect(isExactSpokenMatch('well known!', ['well-known'])).toBe(true);
    expect(isExactSpokenMatch('Phishing resistant!', ['phishing-resistant'])).toBe(true);
    expect(isExactSpokenMatch('Fishing resistant.', ['phishing-resistant'])).toBe(false);
    expect(isExactSpokenMatch('Obligation.', ['obligation', 'obligations'])).toBe(true);
    expect(isExactSpokenMatch('Application.', ['obligation', 'obligations'])).toBe(false);
    expect(isExactSpokenMatch("Don't.", ['don\u2019t'])).toBe(true);
    expect(isExactSpokenMatch('running', ['run', 'ran', 'running'])).toBe(true);
    expect(isExactSpokenMatch('current', ['currant'])).toBe(false);
    expect(isExactSpokenMatch('...', ['resilient', ''])).toBe(false);
  });

  it('treats empty normalized text or an empty languages list as blank', () => {
    expect(isBlankTranscription('')).toBe(true);
    expect(isBlankTranscription('  ... ! ')).toBe(true);
    expect(isBlankTranscription("'")).toBe(true);
    expect(isBlankTranscription('\u2019')).toBe(true);
    expect(isBlankTranscription('hello', [])).toBe(true);
    expect(isBlankTranscription('hello', ['en'])).toBe(false);
    expect(isBlankTranscription('hello', undefined)).toBe(false);
    expect(isBlankTranscription('hello', null)).toBe(false);
  });

  it('treats a transcript whose segments are all probably silent as blank', () => {
    expect(NO_SPEECH_PROB_THRESHOLD).toBe(0.6);
    expect(isBlankTranscription('Thank you.', ['en'], [0.6])).toBe(true);
    expect(isBlankTranscription('Thank you.', undefined, [0.95, 0.7, 0.6])).toBe(true);
    expect(isBlankTranscription('hello', ['en'], [0.59])).toBe(false);
    expect(isBlankTranscription('hello', ['en'], [0.9, 0.1])).toBe(false);
  });

  it('does not treat missing or empty segments or missing languages as blank by themselves', () => {
    expect(isBlankTranscription('hello', undefined, undefined)).toBe(false);
    expect(isBlankTranscription('hello', null, null)).toBe(false);
    expect(isBlankTranscription('hello', undefined, [])).toBe(false);
    expect(isBlankTranscription('', undefined, [0.1])).toBe(true);
  });
});

describe('buildSpeakVocabularyPrompt', () => {
  it('puts the current lemma first, then the other lemmas in the given order', () => {
    expect(buildSpeakVocabularyPrompt('fall ill', ['attain', 'land-scarce'])).toBe(
      'Vocabulary: fall ill, attain, land-scarce',
    );
  });

  it('deduplicates by normalized lemma and keeps the first spelling', () => {
    expect(buildSpeakVocabularyPrompt('Attain', ['attain', ' ATTAIN. ', 'goal', 'goal'])).toBe(
      'Vocabulary: Attain, goal',
    );
  });

  it('carries at most 30 lemmas and always the current one', () => {
    const others = Array.from({ length: 50 }, (_, index) => `word${index}`);
    const prompt = buildSpeakVocabularyPrompt('current', others);
    const words = prompt.replace('Vocabulary: ', '').split(', ');

    expect(MAX_SPEAK_VOCABULARY).toBe(30);
    expect(words).toHaveLength(30);
    expect(words[0]).toBe('current');
    expect(words[29]).toBe('word28');
  });

  it('keeps the current lemma when the current card is also in the others', () => {
    const others = ['current', ...Array.from({ length: 40 }, (_, index) => `word${index}`)];
    const words = buildSpeakVocabularyPrompt('current', others)
      .replace('Vocabulary: ', '')
      .split(', ');

    expect(words).toHaveLength(30);
    expect(words.filter((word) => word === 'current')).toHaveLength(1);
  });
});
