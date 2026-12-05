import { describe, expect, it } from 'vitest';
import { refineParagraphSentences } from './sentence-refinement.ts';

describe('refineParagraphSentences', () => {
  describe('cleaning and merging broken fragments', () => {
    it('trims segments and drops blank entries', () => {
      expect(
        refineParagraphSentences(['  ', ' First sentence. ', '', 'Second sentence.  ']),
      ).toEqual(['First sentence.', 'Second sentence.']);
    });

    it('merges stray punctuation fragments without letters or digits onto an adjacent sentence', () => {
      expect(refineParagraphSentences(['It ended.', '—'])).toEqual(['It ended. —']);
      expect(refineParagraphSentences(['Wait now.', '...', 'Then move on.'])).toEqual([
        'Wait now. ...',
        'Then move on.',
      ]);
      expect(refineParagraphSentences(['...', 'First sentence.', 'Second sentence.'])).toEqual([
        '... First sentence.',
        'Second sentence.',
      ]);
    });

    it('merges fragments while parentheses, brackets or double quotes are unclosed', () => {
      expect(
        refineParagraphSentences(['See the notes (p.', '42).', 'Then continue reading.']),
      ).toEqual(['See the notes (p. 42).', 'Then continue reading.']);

      expect(
        refineParagraphSentences(['The archive [see Vol.', '2, p. 10] held the map.', 'Next.']),
      ).toEqual(['The archive [see Vol. 2, p. 10] held the map.', 'Next.']);

      expect(refineParagraphSentences(['He said "Wait.', 'Stop now!"', 'Then he left.'])).toEqual([
        'He said "Wait. Stop now!"',
        'Then he left.',
      ]);

      expect(
        refineParagraphSentences(['She asked, “Are you sure?', 'Really?”', 'He nodded.']),
      ).toEqual(['She asked, “Are you sure? Really?”', 'He nodded.']);
    });

    it('does not treat contractions or apostrophes as unbalanced quotes', () => {
      expect(
        refineParagraphSentences(["It's ready and scientists' notes agree.", "Don't delay."]),
      ).toEqual(["It's ready and scientists' notes agree.", "Don't delay."]);
    });

    it('treats digit-preceded straight double quotes as prime marks while closing real quotes', () => {
      expect(
        refineParagraphSentences([
          'The monitor is 27" wide.',
          'It uses OLED panels.',
          'Colors stay accurate.',
        ]),
      ).toEqual(['The monitor is 27" wide.', 'It uses OLED panels.', 'Colors stay accurate.']);

      expect(
        refineParagraphSentences(['Coordinates 37°46\'30" N were logged.', 'The drone flew east.']),
      ).toEqual(['Coordinates 37°46\'30" N were logged.', 'The drone flew east.']);

      expect(refineParagraphSentences(['She said "Wait.', 'Stop!"', 'Then she left.'])).toEqual([
        'She said "Wait. Stop!"',
        'Then she left.',
      ]);

      expect(refineParagraphSentences(['She said "42" and left.', 'Next sentence.'])).toEqual([
        'She said "42" and left.',
        'Next sentence.',
      ]);
    });

    it('merges leading closing enclosures and broken citation tails', () => {
      expect(refineParagraphSentences(['The report cited', '42).', 'Next sentence.'])).toEqual([
        'The report cited 42).',
        'Next sentence.',
      ]);
      expect(refineParagraphSentences(['Finished note', '].', 'Another sentence.'])).toEqual([
        'Finished note ].',
        'Another sentence.',
      ]);
    });

    it('merges split titles and reference labels even before capitalized names or numbers', () => {
      expect(
        refineParagraphSentences([
          'Mr. Jones and Mrs. Brown met Prof. Lee vs. Ms.',
          'Kim.',
          'Next day they left.',
        ]),
      ).toEqual(['Mr. Jones and Mrs. Brown met Prof. Lee vs. Ms. Kim.', 'Next day they left.']);

      expect(
        refineParagraphSentences(['See Fig. 2 and No.', '5 in Vol.', '3, Ch.', '4 (pp. 12-15).']),
      ).toEqual(['See Fig. 2 and No. 5 in Vol. 3, Ch. 4 (pp. 12-15).']);

      expect(refineParagraphSentences(['Dr.', 'Smith arrived.', 'He spoke clearly.'])).toEqual([
        'Dr. Smith arrived.',
        'He spoke clearly.',
      ]);

      expect(refineParagraphSentences(['Read p.', '42 and e.g.', 'Table 1.'])).toEqual([
        'Read p. 42 and e.g. Table 1.',
      ]);
    });

    it('keeps sentence-ending "No." separate from a following sentence', () => {
      expect(refineParagraphSentences(['No.', 'That is wrong.'])).toEqual([
        'No.',
        'That is wrong.',
      ]);
    });

    it('merges U.S., U.K., etc., et al., Jr., Sr. and initials only on continuations', () => {
      expect(refineParagraphSentences(['The U.S.', 'economy grew steadily.'])).toEqual([
        'The U.S. economy grew steadily.',
      ]);
      expect(refineParagraphSentences(['They visited the U.S.', 'Then they drove north.'])).toEqual(
        ['They visited the U.S.', 'Then they drove north.'],
      );
      expect(
        refineParagraphSentences(['They lived in the U.K.', 'The next year they moved.']),
      ).toEqual(['They lived in the U.K.', 'The next year they moved.']);
      expect(
        refineParagraphSentences(['Smith et al.', 'argued for change.', 'Others agreed.']),
      ).toEqual(['Smith et al. argued for change.', 'Others agreed.']);
      expect(
        refineParagraphSentences(['J.', 'K.', 'Rowling wrote novels.', 'Fans read them.']),
      ).toEqual(['J. K. Rowling wrote novels.', 'Fans read them.']);
      expect(refineParagraphSentences(['He earned an A.', 'The teacher smiled.'])).toEqual([
        'He earned an A.',
        'The teacher smiled.',
      ]);
    });

    it('never truncates arbitrarily long sentences', () => {
      const longSentence =
        'Although the northern observatory faced freezing winds, drifting clouds, failing heaters, ' +
        'and intermittent satellite links throughout the winter campaign, the engineers patiently ' +
        'recalibrated every mirror, logged thousands of faint spectral lines, cross-checked the ' +
        'photometric curves against archival plates from three continents, and verified the orbital ' +
        'period with unprecedented precision before publishing the full catalog for astronomers ' +
        'and planetary scientists around the world to inspect and reproduce independently.';

      expect(longSentence.length).toBeGreaterThan(500);
      expect(refineParagraphSentences([longSentence])).toEqual([longSentence]);
    });

    it('merges large pathological fragment runs in linear time', () => {
      const unclosed = ['(', ...Array.from({ length: 5000 }, () => 'Hi.')];
      const closing = ['Hi.', ...Array.from({ length: 5000 }, () => ') Hi.')];
      const initials = Array.from({ length: 5000 }, () => 'A.');

      const started = performance.now();
      expect(refineParagraphSentences(unclosed)).toHaveLength(1);
      expect(refineParagraphSentences(closing)).toHaveLength(1);
      expect(refineParagraphSentences(initials)).toHaveLength(1);
      expect(performance.now() - started).toBeLessThan(200);
    });
  });

  describe('conservative top-level semicolon splitting', () => {
    it('splits independent clauses at top-level semicolons and keeps the semicolon on the first clause', () => {
      expect(
        refineParagraphSentences([
          'The rover landed safely; its cameras began scanning the horizon.',
        ]),
      ).toEqual(['The rover landed safely;', 'its cameras began scanning the horizon.']);
    });

    it('splits multiple independent clauses without list conjunctions', () => {
      expect(
        refineParagraphSentences([
          'The crew checked the seals; the flight director cleared launch; the engines roared to life.',
        ]),
      ).toEqual([
        'The crew checked the seals;',
        'the flight director cleared launch;',
        'the engines roared to life.',
      ]);
    });

    it('does not split semicolons inside parentheses, brackets or double quotes', () => {
      const insideParens =
        'The results were clear (the rover landed safely; its cameras worked well) and timely.';
      const insideBrackets =
        'The note [first stage fired early; second stage compensated quickly] explained the drift.';
      const insideStraightQuotes =
        'She wrote "The storm passed quickly; the skies cleared soon after" in her journal.';
      const insideCurlyQuotes =
        'He said “The engine cooled rapidly; the team resumed testing” before noon.';

      expect(refineParagraphSentences([insideParens])).toEqual([insideParens]);
      expect(refineParagraphSentences([insideBrackets])).toEqual([insideBrackets]);
      expect(refineParagraphSentences([insideStraightQuotes])).toEqual([insideStraightQuotes]);
      expect(refineParagraphSentences([insideCurlyQuotes])).toEqual([insideCurlyQuotes]);
    });

    it('does not split semicolons after a top-level list-introducing colon', () => {
      const colonList =
        'We visited three major cities: Paris, France; Berlin, Germany; and Tokyo, Japan.';
      expect(refineParagraphSentences([colonList])).toEqual([colonList]);

      const twoItemColonList =
        'Two goals guided the work: reducing launch costs significantly; improving orbital safety reliably.';
      expect(refineParagraphSentences([twoItemColonList])).toEqual([twoItemColonList]);
    });

    it('still splits before a colon-introduced list and ignores time or parenthetical colons', () => {
      expect(
        refineParagraphSentences([
          'The mission succeeded; the crew stored three samples: lunar dust, fine; basalt rock, dark; and glass beads, tiny.',
        ]),
      ).toEqual([
        'The mission succeeded;',
        'the crew stored three samples: lunar dust, fine; basalt rock, dark; and glass beads, tiny.',
      ]);

      expect(
        refineParagraphSentences([
          'The train departed at 10:30; the passengers reached the coast by noon.',
        ]),
      ).toEqual(['The train departed at 10:30;', 'the passengers reached the coast by noon.']);

      expect(
        refineParagraphSentences([
          'The report (note: see appendix) was concise; its findings convinced the board.',
        ]),
      ).toEqual([
        'The report (note: see appendix) was concise;',
        'its findings convinced the board.',
      ]);
    });

    it('does not split enumeration lists of three or more items containing "; and" or "; or"', () => {
      const andList =
        'The delegates met in Paris, France; Berlin, Germany; and Tokyo, Japan this spring.';
      const orList =
        'Teams may choose option one today; select option two tomorrow; or request a delay.';

      expect(refineParagraphSentences([andList])).toEqual([andList]);
      expect(refineParagraphSentences([orList])).toEqual([orList]);
    });

    it('does not split when any resulting segment has fewer than three words', () => {
      const shortPair = 'Red apples; green pears.';
      const shortTail = 'The rover landed safely; it waited.';

      expect(refineParagraphSentences([shortPair])).toEqual([shortPair]);
      expect(refineParagraphSentences([shortTail])).toEqual([shortTail]);
    });

    it('does not split pure citation or author-year lists', () => {
      const citations = [
        'Smith, 2020; Jones, 2021.',
        'Smith & Jones, 2020; Lee et al., 2021.',
        'cf. Smith, 2020; see also Brown, 2019, pp. 12–15.',
        'see p. 42; see pp. 12–15.',
        'Vol. 2, No. 3; Vol. 4, No. 1.',
        'Smith et al., 2020; Wang and Chen, 2022.',
      ];

      for (const sentence of citations) {
        expect(refineParagraphSentences([sentence])).toEqual([sentence]);
      }
    });

    it('still splits real independent clauses that mention authors or years', () => {
      expect(
        refineParagraphSentences([
          'Dr. Smith published the study in 2020; Dr. Jones replicated it in 2021.',
        ]),
      ).toEqual(['Dr. Smith published the study in 2020;', 'Dr. Jones replicated it in 2021.']);

      expect(
        refineParagraphSentences([
          'Smith et al. (2020) found a clear signal; Jones et al. (2021) confirmed it.',
        ]),
      ).toEqual(['Smith et al. (2020) found a clear signal;', 'Jones et al. (2021) confirmed it.']);
    });

    it('splits top-level semicolons after inch marks', () => {
      expect(
        refineParagraphSentences(['The screen measures 6" across; the battery lasts all day.']),
      ).toEqual(['The screen measures 6" across;', 'the battery lasts all day.']);
    });

    it('handles adversarial long punctuation and parenthesis runs in linear time', () => {
      const longDots = `One two three${'.'.repeat(20_000)}; four five six.`;
      const longCommas = `One two three ${','.repeat(20_000)} 2020; four five six.`;
      const longParens = `One two three ${'('.repeat(20_000)} 2020${')'.repeat(20_000)}; four five six.`;

      const started = performance.now();
      expect(refineParagraphSentences([longDots])).toHaveLength(2);
      expect(refineParagraphSentences([longCommas])).toHaveLength(2);
      expect(refineParagraphSentences([longParens])).toHaveLength(2);
      expect(performance.now() - started).toBeLessThan(100);
    });
  });
});
