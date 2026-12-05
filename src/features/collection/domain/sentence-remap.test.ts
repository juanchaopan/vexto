import { describe, expect, it } from 'vitest';
import type { SentenceSplitter } from './article-body.ts';
import {
  remapArticleSentences,
  resplitBodyText,
  sentencesMatch,
  type ExistingArticleSentence,
} from './sentence-remap.ts';

function sentenceOf(
  bodyText: string,
  text: string,
  sentenceIndex: number,
  paragraphIndex: number,
  startMs: number | null,
  endMs: number | null,
  fromIndex = 0,
): ExistingArticleSentence {
  const bodyStart = bodyText.indexOf(text, fromIndex);
  if (bodyStart === -1) {
    throw new Error(`Test fixture text not found in bodyText: ${text}`);
  }
  return {
    sentenceIndex,
    paragraphIndex,
    text,
    bodyStart,
    bodyEnd: bodyStart + text.length,
    startMs,
    endMs,
  };
}

describe('resplitBodyText', () => {
  it('splits multi-paragraph text with exact UTF-16 offsets including surrogate pairs', () => {
    const bodyText =
      'Launch 🚀 succeeded. Telemetry looked clear.\n\n\n\nSecond paragraph 🌍 arrived! Next line.';
    const split: SentenceSplitter = (paragraph) => paragraph.split(/(?<=[.!])\s+/);

    const sentences = resplitBodyText(bodyText, split);

    expect(sentences.map((s) => s.text)).toEqual([
      'Launch 🚀 succeeded.',
      'Telemetry looked clear.',
      'Second paragraph 🌍 arrived!',
      'Next line.',
    ]);
    expect(sentences.map((s) => s.paragraphIndex)).toEqual([0, 0, 1, 1]);
    for (const sentence of sentences) {
      expect(bodyText.slice(sentence.bodyStart, sentence.bodyEnd)).toBe(sentence.text);
    }
    // Verify surrogate pair length (🚀 takes 2 UTF-16 code units).
    expect(sentences[0].bodyStart).toBe(0);
    expect(sentences[0].bodyEnd).toBe('Launch 🚀 succeeded.'.length);
  });

  it('preserves exact bodyText slices when legacy paragraphs have non-canonical whitespace', () => {
    const bodyText = 'Dr.   Ada\tLovelace wrote notes.\n\nShe\nchecked every step.';
    const split: SentenceSplitter = (paragraph) => [paragraph.replace(/\s+/g, ' ').trim()];

    const sentences = resplitBodyText(bodyText, split);

    expect(sentences).toEqual([
      {
        text: 'Dr.   Ada\tLovelace wrote notes.',
        paragraphIndex: 0,
        bodyStart: 0,
        bodyEnd: 'Dr.   Ada\tLovelace wrote notes.'.length,
      },
      {
        text: 'She\nchecked every step.',
        paragraphIndex: 1,
        bodyStart: 'Dr.   Ada\tLovelace wrote notes.\n\n'.length,
        bodyEnd: bodyText.length,
      },
    ]);
    for (const sentence of sentences) {
      expect(bodyText.slice(sentence.bodyStart, sentence.bodyEnd)).toBe(sentence.text);
    }
  });

  it('returns an empty list for empty or whitespace-only body text', () => {
    const split: SentenceSplitter = (paragraph) => [paragraph];

    expect(resplitBodyText('', split)).toEqual([]);
    expect(resplitBodyText('   \n\n  \t ', split)).toEqual([]);
  });

  it('throws when a splitter emits text that cannot be located in the paragraph', () => {
    const badSplit: SentenceSplitter = () => ['Completely fabricated sentence.'];

    expect(() => resplitBodyText('Original paragraph.', badSplit)).toThrow(
      'Could not locate split sentence',
    );
  });

  it('matches the current position before scanning forward on repeated sentences with irregular spacing', () => {
    const repeatedAbbrev = 'See Ch.  4. See Ch. 4.';
    const abbrevSentences = resplitBodyText(repeatedAbbrev, () => ['See Ch. 4.', 'See Ch. 4.']);
    expect(abbrevSentences.map((s) => s.text)).toEqual(['See Ch.  4.', 'See Ch. 4.']);
    for (const sentence of abbrevSentences) {
      expect(repeatedAbbrev.slice(sentence.bodyStart, sentence.bodyEnd)).toBe(sentence.text);
    }

    const volText = 'See Vol.  3. Next is See Vol. 3.';
    const volSentences = resplitBodyText(volText, () => ['See Vol. 3.', 'Next is See Vol. 3.']);
    expect(volSentences.map((s) => s.text)).toEqual(['See Vol.  3.', 'Next is See Vol. 3.']);
    for (const sentence of volSentences) {
      expect(volText.slice(sentence.bodyStart, sentence.bodyEnd)).toBe(sentence.text);
    }

    const enclosureText = 'Hello.)). Hello. )).';
    const enclosureSentences = resplitBodyText(enclosureText, () => ['Hello. )).', 'Hello. )).']);
    expect(enclosureSentences.map((s) => s.text)).toEqual(['Hello.)).', 'Hello. )).']);
    for (const sentence of enclosureSentences) {
      expect(enclosureText.slice(sentence.bodyStart, sentence.bodyEnd)).toBe(sentence.text);
    }
  });

  it('merges adjacent splits not separated by a single space so paragraph reconstruction stays exact', () => {
    const noSpace = 'First sentence.Second sentence.';
    const noSpaceSentences = resplitBodyText(noSpace, () => [
      'First sentence.',
      'Second sentence.',
    ]);
    expect(noSpaceSentences).toEqual([
      {
        text: 'First sentence.Second sentence.',
        paragraphIndex: 0,
        bodyStart: 0,
        bodyEnd: noSpace.length,
      },
    ]);

    const doubleSpace = 'First sentence.  Second sentence. Third sentence.';
    const doubleSpaceSentences = resplitBodyText(doubleSpace, () => [
      'First sentence.',
      'Second sentence.',
      'Third sentence.',
    ]);
    expect(doubleSpaceSentences.map((s) => s.text)).toEqual([
      'First sentence.  Second sentence.',
      'Third sentence.',
    ]);
    for (let i = 1; i < doubleSpaceSentences.length; i += 1) {
      expect(
        doubleSpace.slice(doubleSpaceSentences[i - 1].bodyEnd, doubleSpaceSentences[i].bodyStart),
      ).toBe(' ');
    }
  });
});

describe('remapArticleSentences', () => {
  it('keeps exact original timings and inter-sentence gaps for unchanged sentences', () => {
    const bodyText = 'First sentence. Second sentence.\n\nThird sentence.';
    const existing = [
      sentenceOf(bodyText, 'First sentence.', 0, 0, 0, 1200),
      sentenceOf(bodyText, 'Second sentence.', 1, 0, 1500, 3100),
      sentenceOf(bodyText, 'Third sentence.', 2, 1, 3400, 5000),
    ];

    const remapped = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: existing,
      audioDurationMs: 5000,
      splitParagraph: (p) => p.split(/(?<=\.)\s+/),
    });

    expect(remapped).toEqual(existing);
    expect(sentencesMatch(existing, remapped)).toBe(true);
  });

  it('spans first-to-last timings when broken fragments merge into one sentence', () => {
    const bodyText = 'Dr. J. K. Smith arrived at the U.S. lab. Next sentence.';
    const existing = [
      sentenceOf(bodyText, 'Dr.', 0, 0, 0, 400),
      sentenceOf(bodyText, 'J.', 1, 0, 700, 1000),
      sentenceOf(bodyText, 'K. Smith arrived at the U.S.', 2, 0, 1300, 3200),
      sentenceOf(bodyText, 'lab.', 3, 0, 3500, 4000),
      sentenceOf(bodyText, 'Next sentence.', 4, 0, 4300, 5600),
    ];

    const remapped = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: existing,
      audioDurationMs: 5600,
      splitParagraph: () => ['Dr. J. K. Smith arrived at the U.S. lab.', 'Next sentence.'],
    });

    expect(remapped).toEqual([
      sentenceOf(bodyText, 'Dr. J. K. Smith arrived at the U.S. lab.', 0, 0, 0, 4000),
      sentenceOf(bodyText, 'Next sentence.', 1, 0, 4300, 5600),
    ]);
  });

  it('splits a single sentence proportionally by character length with seamless cuts', () => {
    const clause1 = 'The rover landed safely;'; // 24 chars
    const clause2 = 'its cameras began scanning the horizon.'; // 39 chars
    const bodyText = `${clause1} ${clause2}`;
    const existing = [sentenceOf(bodyText, bodyText, 0, 0, 1000, 5000)];

    const remapped = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: existing,
      audioDurationMs: 5000,
      splitParagraph: () => [clause1, clause2],
    });

    const expectedCut =
      1000 + Math.round((4000 * clause1.length) / (clause1.length + clause2.length));
    expect(remapped).toEqual([
      sentenceOf(bodyText, clause1, 0, 0, 1000, expectedCut),
      sentenceOf(bodyText, clause2, 1, 0, expectedCut, 5000),
    ]);
    expect(remapped[1].startMs).toBe(remapped[0].endMs);
  });

  it('handles 3-way semicolon splits proportionally and seamlessly', () => {
    const c1 = 'Sensors warmed up;'; // 18 chars
    const c2 = 'motors spun smoothly;'; // 21 chars
    const c3 = 'telemetry streamed home.'; // 24 chars
    const bodyText = `${c1} ${c2} ${c3}`;
    const totalLen = c1.length + c2.length + c3.length;
    const existing = [sentenceOf(bodyText, bodyText, 0, 0, 0, 6300)];

    const remapped = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: existing,
      audioDurationMs: 6300,
      splitParagraph: () => [c1, c2, c3],
    });

    const cut1 = Math.round((6300 * c1.length) / totalLen);
    const cut2 = Math.round((6300 * (c1.length + c2.length)) / totalLen);
    expect(remapped.map((s) => [s.startMs, s.endMs])).toEqual([
      [0, cut1],
      [cut1, cut2],
      [cut2, 6300],
    ]);
  });

  it('remaps compound merge plus semicolon split via piecewise-linear character overlap', () => {
    const bodyText = 'Dr. Ada arrived early; the lab opened promptly.';
    const old0 = 'Dr.';
    const old1 = 'Ada arrived early; the lab opened promptly.';
    const new0 = 'Dr. Ada arrived early;';
    const new1 = 'the lab opened promptly.';
    const existing = [
      sentenceOf(bodyText, old0, 0, 0, 0, 500),
      sentenceOf(bodyText, old1, 1, 0, 800, 4800),
    ];

    const remapped = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: existing,
      audioDurationMs: 4800,
      splitParagraph: () => [new0, new1],
    });

    // Overlap of new0 inside old1 is "Ada arrived early;" (18 chars); new1 is 24 chars.
    const slice0 = 'Ada arrived early;'.length;
    const slice1 = new1.length;
    const expectedCut = 800 + Math.round(((4800 - 800) * slice0) / (slice0 + slice1));
    expect(remapped).toEqual([
      sentenceOf(bodyText, new0, 0, 0, 0, expectedCut),
      sentenceOf(bodyText, new1, 1, 0, expectedCut, 4800),
    ]);
  });

  it('clamps timings to audioDurationMs and enforces monotonicity on unsorted or noisy input', () => {
    const bodyText = 'First clause; second clause. Third sentence.';
    const existing = [
      sentenceOf(bodyText, 'Third sentence.', 1, 0, 2900, 4500),
      sentenceOf(bodyText, 'First clause; second clause.', 0, 0, 500, 3200),
    ];

    const remapped = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: existing,
      audioDurationMs: 3000,
      splitParagraph: () => ['First clause;', 'second clause.', 'Third sentence.'],
    });

    expect(remapped).toHaveLength(3);
    for (let i = 0; i < remapped.length; i += 1) {
      const current = remapped[i];
      expect(current.startMs).not.toBeNull();
      expect(current.endMs).not.toBeNull();
      expect(current.startMs!).toBeGreaterThanOrEqual(0);
      expect(current.startMs!).toBeLessThanOrEqual(current.endMs!);
      expect(current.endMs!).toBeLessThanOrEqual(3000);
      if (i > 0) {
        expect(remapped[i - 1].endMs!).toBeLessThanOrEqual(current.startMs!);
      }
    }
    expect(remapped[2].endMs).toBe(3000);
  });

  it('handles zero-duration and very short audio durations without violating bounds', () => {
    const bodyText = 'Alpha clause here; beta clause here; gamma clause here.';
    const split: SentenceSplitter = () => [
      'Alpha clause here;',
      'beta clause here;',
      'gamma clause here.',
    ];

    const zeroAudio = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: [sentenceOf(bodyText, bodyText, 0, 0, 0, 0)],
      audioDurationMs: 0,
      splitParagraph: split,
    });
    expect(zeroAudio.map((s) => [s.startMs, s.endMs])).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);

    const tinyAudio = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: [sentenceOf(bodyText, bodyText, 0, 0, 0, 1)],
      audioDurationMs: 1,
      splitParagraph: split,
    });
    expect(tinyAudio.map((s) => [s.startMs, s.endMs])).toEqual([
      [0, 0],
      [0, 1],
      [1, 1],
    ]);
  });

  it('falls back to the last existing endMs when audioDurationMs is null', () => {
    const bodyText = 'Clause one here; clause two here.';
    const remapped = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: [sentenceOf(bodyText, bodyText, 0, 0, 100, 2100)],
      audioDurationMs: null,
      splitParagraph: () => ['Clause one here;', 'clause two here.'],
    });

    expect(remapped[0].startMs).toBe(100);
    expect(remapped[0].endMs).toBe(remapped[1].startMs);
    expect(remapped[1].endMs).toBe(2100);
  });

  it('falls back to previous endMs when a new sentence does not overlap any old sentence', () => {
    const bodyText = 'Covered sentence. Uncovered sentence.';
    const remapped = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: [sentenceOf(bodyText, 'Covered sentence.', 0, 0, 0, 1400)],
      audioDurationMs: 2000,
      splitParagraph: () => ['Covered sentence.', 'Uncovered sentence.'],
    });

    expect(remapped.map((s) => [s.startMs, s.endMs])).toEqual([
      [0, 1400],
      [1400, 1400],
    ]);
  });

  it('keeps null timestamps for preparing, failed, empty, or partially untimed articles', () => {
    const bodyText = 'Dr. Smith checked the data.';
    const split: SentenceSplitter = () => [bodyText];

    for (const state of ['preparing', 'failed'] as const) {
      const remapped = remapArticleSentences({
        bodyText,
        state,
        existingSentences: [
          sentenceOf(bodyText, 'Dr.', 0, 0, 0, 300),
          sentenceOf(bodyText, 'Smith checked the data.', 1, 0, 600, 2000),
        ],
        audioDurationMs: 2000,
        splitParagraph: split,
      });
      expect(remapped).toEqual([sentenceOf(bodyText, bodyText, 0, 0, null, null)]);
    }

    const readyEmpty = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: [],
      audioDurationMs: 2000,
      splitParagraph: split,
    });
    expect(readyEmpty).toEqual([sentenceOf(bodyText, bodyText, 0, 0, null, null)]);

    const readyPartial = remapArticleSentences({
      bodyText,
      state: 'ready',
      existingSentences: [
        sentenceOf(bodyText, 'Dr.', 0, 0, 0, 300),
        sentenceOf(bodyText, 'Smith checked the data.', 1, 0, null, null),
      ],
      audioDurationMs: 2000,
      splitParagraph: split,
    });
    expect(readyPartial).toEqual([sentenceOf(bodyText, bodyText, 0, 0, null, null)]);
  });
});

describe('sentencesMatch', () => {
  const base: ExistingArticleSentence = {
    sentenceIndex: 0,
    paragraphIndex: 0,
    text: 'Hello world.',
    bodyStart: 0,
    bodyEnd: 12,
    startMs: 0,
    endMs: 1000,
  };

  it('returns true for identical lists and false on any field or length mismatch', () => {
    expect(sentencesMatch([], [])).toBe(true);
    expect(sentencesMatch([base], [{ ...base }])).toBe(true);
    expect(sentencesMatch([base], [])).toBe(false);
    expect(sentencesMatch([base], [{ ...base, sentenceIndex: 1 }])).toBe(false);
    expect(sentencesMatch([base], [{ ...base, paragraphIndex: 1 }])).toBe(false);
    expect(sentencesMatch([base], [{ ...base, text: 'Hello world!' }])).toBe(false);
    expect(sentencesMatch([base], [{ ...base, bodyStart: 1 }])).toBe(false);
    expect(sentencesMatch([base], [{ ...base, bodyEnd: 11 }])).toBe(false);
    expect(sentencesMatch([base], [{ ...base, startMs: 10 }])).toBe(false);
    expect(sentencesMatch([base], [{ ...base, endMs: null }])).toBe(false);
  });
});
