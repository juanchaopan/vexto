import { describe, expect, it } from 'vitest';
import { buildEnglishArticleBody, splitEnglishSentences } from './sentence-splitter.ts';

describe('splitEnglishSentences', () => {
  it('returns an empty list for empty or blank input', () => {
    expect(splitEnglishSentences('')).toEqual([]);
    expect(splitEnglishSentences('   \t\n  ')).toEqual([]);
  });

  it('keeps common English abbreviations, titles, reference labels and initials intact', () => {
    const paragraph =
      'Dr. J. K. Smith met Mr. Jones, Mrs. Brown, Prof. Lee vs. Ms. Kim in the U.S. economy ' +
      'briefing. See Fig. 2 and No. 5 in Vol. 3, Ch. 4 (pp. 12-15; e.g., apples, i.e., fruit, ' +
      'etc.). Smith et al. confirmed the U.K. data on p. 42.';

    const sentences = splitEnglishSentences(paragraph);
    expect(sentences).toEqual([
      'Dr. J. K. Smith met Mr. Jones, Mrs. Brown, Prof. Lee vs. Ms. Kim in the U.S. economy briefing.',
      'See Fig. 2 and No. 5 in Vol. 3, Ch. 4 (pp. 12-15; e.g., apples, i.e., fruit, etc.).',
      'Smith et al. confirmed the U.K. data on p. 42.',
    ]);
    expect(sentences.join(' ')).toBe(paragraph);
  });

  it('splits after U.S. and U.K. when they truly end a sentence', () => {
    expect(splitEnglishSentences('They visited the U.S. Then they drove north.')).toEqual([
      'They visited the U.S.',
      'Then they drove north.',
    ]);
    expect(splitEnglishSentences('They lived in the U.K. The next year they moved.')).toEqual([
      'They lived in the U.K.',
      'The next year they moved.',
    ]);
  });

  it('keeps parenthetical citations and quoted speech intact', () => {
    const paragraph =
      'Dr. Smith cited the archive (p. 42). Results were clear (pp. 12–15; e.g., Smith, 2020). ' +
      'He said "Wait. Stop now!" Then he left.';

    const sentences = splitEnglishSentences(paragraph);
    expect(sentences).toEqual([
      'Dr. Smith cited the archive (p. 42).',
      'Results were clear (pp. 12–15; e.g., Smith, 2020).',
      'He said "Wait. Stop now!"',
      'Then he left.',
    ]);
    expect(sentences.join(' ')).toBe(paragraph);
  });

  it('does not split decimals, prices or version numbers', () => {
    const paragraph =
      'The sensor measured 3.14 volts at $3.50 on firmware v2.1.0 and 10.2.4. It passed.';

    const sentences = splitEnglishSentences(paragraph);
    expect(sentences).toEqual([
      'The sensor measured 3.14 volts at $3.50 on firmware v2.1.0 and 10.2.4.',
      'It passed.',
    ]);
    expect(sentences.join(' ')).toBe(paragraph);
  });

  it('keeps a very long single sentence intact without truncation', () => {
    const paragraph =
      'After reviewing four decades of Antarctic ice-core records, comparing trapped air bubbles ' +
      'across twelve drilling sites, cross-checking volcanic ash layers against radiocarbon dates, ' +
      'recalibrating mass spectrometer baselines for subtle isotopic drift, consulting climate ' +
      'modelers from seven national laboratories, and repeating the laboratory extractions on ' +
      'freshly shipped cylinders from Dome C, the research team concluded that regional warming ' +
      'accelerated markedly faster than earlier reconstructions had suggested, prompting a broad ' +
      'reassessment of coastal sea-level forecasts for the coming century.';

    expect(paragraph.length).toBeGreaterThan(500);
    const sentences = splitEnglishSentences(paragraph);
    expect(sentences).toEqual([paragraph]);
    expect(sentences.join(' ')).toBe(paragraph);
  });

  it('splits independent-clause semicolons and leaves list, parenthetical, quoted and citation semicolons intact', () => {
    const independent = 'The rover landed safely; its cameras began scanning the horizon.';
    const colonList =
      'We surveyed three regions: northern tundra, cold; central plains, dry; and coastal marshes, wet.';
    const enumList =
      'Delegations arrived from Paris, France; Berlin, Germany; and Tokyo, Japan last week.';
    const parenthetical =
      'The logs (sensor A stalled early; sensor B took over immediately) confirmed recovery.';
    const quoted =
      'She wrote "The river froze overnight; the barges waited until dawn" in her notes.';
    const citations = 'Smith & Jones, 2020; Lee et al., 2021.';

    expect(splitEnglishSentences(independent)).toEqual([
      'The rover landed safely;',
      'its cameras began scanning the horizon.',
    ]);
    expect(splitEnglishSentences(independent).join(' ')).toBe(independent);
    expect(splitEnglishSentences(colonList)).toEqual([colonList]);
    expect(splitEnglishSentences(enumList)).toEqual([enumList]);
    expect(splitEnglishSentences(parenthetical)).toEqual([parenthetical]);
    expect(splitEnglishSentences(quoted)).toEqual([quoted]);
    expect(splitEnglishSentences(citations)).toEqual([citations]);
  });

  it('keeps stray punctuation attached to an adjacent sentence', () => {
    expect(splitEnglishSentences('It ended. —')).toEqual(['It ended. —']);
    expect(splitEnglishSentences('... First sentence. Second sentence.')).toEqual([
      '... First sentence.',
      'Second sentence.',
    ]);
  });

  it('handles inch and arcsecond prime marks without swallowing following sentences or semicolons', () => {
    expect(
      splitEnglishSentences('The monitor is 27" wide. It uses OLED panels. Colors stay accurate.'),
    ).toEqual(['The monitor is 27" wide.', 'It uses OLED panels.', 'Colors stay accurate.']);

    expect(
      splitEnglishSentences('Coordinates 37°46\'30" N were logged. The drone flew east.'),
    ).toEqual(['Coordinates 37°46\'30" N were logged.', 'The drone flew east.']);

    expect(
      splitEnglishSentences('The screen measures 6" across; the battery lasts all day.'),
    ).toEqual(['The screen measures 6" across;', 'the battery lasts all day.']);

    expect(splitEnglishSentences('She said "Wait. Stop!" Then she left.')).toEqual([
      'She said "Wait. Stop!"',
      'Then she left.',
    ]);

    expect(splitEnglishSentences('She said "42" and left. Next sentence.')).toEqual([
      'She said "42" and left.',
      'Next sentence.',
    ]);
  });
});

describe('buildEnglishArticleBody', () => {
  it('builds exact UTF-16 ranges and normalized paragraphs across multi-paragraph English text', () => {
    const body = buildEnglishArticleBody([
      '  Dr. Smith visited the U.S. (p. 42). The rover landed safely; its cameras began scanning.  ',
      '* * *',
      'We visited Paris, France; Berlin, Germany; and Tokyo, Japan.',
    ]);

    expect(body.text).toBe(
      'Dr. Smith visited the U.S. (p. 42). The rover landed safely; its cameras began scanning.\n\n' +
        'We visited Paris, France; Berlin, Germany; and Tokyo, Japan.',
    );
    expect(body.sentences.map((s) => ({ text: s.text, paragraphIndex: s.paragraphIndex }))).toEqual(
      [
        { text: 'Dr. Smith visited the U.S. (p. 42).', paragraphIndex: 0 },
        { text: 'The rover landed safely;', paragraphIndex: 0 },
        { text: 'its cameras began scanning.', paragraphIndex: 0 },
        { text: 'We visited Paris, France; Berlin, Germany; and Tokyo, Japan.', paragraphIndex: 1 },
      ],
    );
    for (const sentence of body.sentences) {
      expect(body.text.slice(sentence.bodyStart, sentence.bodyEnd)).toBe(sentence.text);
    }
  });
});
