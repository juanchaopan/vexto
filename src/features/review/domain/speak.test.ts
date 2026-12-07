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
});
