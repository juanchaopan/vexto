import { describe, expect, it } from 'vitest';
import { buildArticleBody, withinWordLimits, type SentenceSplitter } from './article-body.ts';
import {
  isSupportedImportFile,
  parseJsonImportText,
  parseTextImportFile,
} from './local-article-import.ts';

const IMPORT_LIMITS = { min: 150, max: 3000 };

const punctuationSplitter: SentenceSplitter = (paragraph) =>
  paragraph.split(/(?<=[.!?])\s+/).filter(Boolean);

function sentenceBlock(sentenceCount: number): string[] {
  const sentences = Array.from(
    { length: sentenceCount },
    (_, index) =>
      `Research team member number ${index + 1} recorded clear ocean temperatures today.`,
  );
  const paragraphs: string[] = [];
  for (let start = 0; start < sentences.length; start += 10) {
    paragraphs.push(sentences.slice(start, start + 10).join(' '));
  }
  return paragraphs;
}

describe('isSupportedImportFile', () => {
  it('accepts non-hidden .json, .md and .txt files regardless of extension case', () => {
    expect(isSupportedImportFile('01-essay.md')).toBe(true);
    expect(isSupportedImportFile('batch.JSON')).toBe(true);
    expect(isSupportedImportFile('notes.Txt')).toBe(true);
    expect(isSupportedImportFile('nested/dir/article.MD')).toBe(true);
    expect(isSupportedImportFile('nested\\dir\\article.txt')).toBe(true);
  });

  it('rejects dotfiles, unsupported extensions and extensionless names', () => {
    expect(isSupportedImportFile('.hidden.md')).toBe(false);
    expect(isSupportedImportFile('.json')).toBe(false);
    expect(isSupportedImportFile('dir/.secret.txt')).toBe(false);
    expect(isSupportedImportFile('article.html')).toBe(false);
    expect(isSupportedImportFile('article.markdown')).toBe(false);
    expect(isSupportedImportFile('README')).toBe(false);
    expect(isSupportedImportFile('')).toBe(false);
  });
});

describe('parseJsonImportText', () => {
  it('parses a single article object with paragraphs and optional metadata', () => {
    const outcomes = parseJsonImportText(
      JSON.stringify({
        title: '  Ocean   Currents  ',
        paragraphs: ['First paragraph.\nNext line.', '   ', 'Second paragraph.'],
        author: '  Jane   Doe ',
        sourceUrl: 'https://example.org/ocean-currents?ref=1',
        collectedAt: '2026-12-01T14:30:00Z',
      }),
    );

    expect(outcomes).toEqual([
      {
        ok: true,
        article: {
          title: 'Ocean Currents',
          paragraphs: ['First paragraph. Next line.', 'Second paragraph.'],
          author: 'Jane Doe',
          sourceUrl: 'https://example.org/ocean-currents?ref=1',
          collectedAt: new Date('2026-12-01T14:30:00Z'),
        },
      },
    ]);
  });

  it('parses a single article object using body split on blank lines and null optional fields', () => {
    const outcomes = parseJsonImportText(
      JSON.stringify({
        title: 'Deep Sea Notes',
        body: 'Line one\nline two.\r\n\r\n   \r\nThird line here.',
        author: '   ',
        sourceUrl: null,
        collectedAt: '',
      }),
    );

    expect(outcomes).toEqual([
      {
        ok: true,
        article: {
          title: 'Deep Sea Notes',
          paragraphs: ['Line one line two.', 'Third line here.'],
          author: null,
          sourceUrl: null,
          collectedAt: null,
        },
      },
    ]);
  });

  it('parses a JSON array item by item so valid items succeed alongside invalid ones', () => {
    const outcomes = parseJsonImportText(
      JSON.stringify([
        { title: 'First', paragraphs: ['First body sentence.'] },
        { title: 'Bad', paragraphs: ['Body.'], extraField: true },
        { title: 'Third', body: 'Third body sentence.' },
      ]),
    );

    expect(outcomes).toHaveLength(3);
    expect(outcomes[0]).toMatchObject({ ok: true, article: { title: 'First' } });
    expect(outcomes[1]).toMatchObject({ ok: false, code: 'unknown_field' });
    expect(outcomes[2]).toMatchObject({ ok: true, article: { title: 'Third' } });
  });

  it('supports 1100+ word long texts within 150-3000 import limits and rejects out-of-range counts', () => {
    const longParagraphs = sentenceBlock(120); // 1200 words
    const [longOutcome] = parseJsonImportText(
      JSON.stringify({ title: 'Long Essay', paragraphs: longParagraphs }),
    );
    expect(longOutcome.ok).toBe(true);
    if (longOutcome.ok) {
      const body = buildArticleBody(longOutcome.article.paragraphs, punctuationSplitter);
      expect(body.wordCount).toBeGreaterThanOrEqual(1100);
      expect(withinWordLimits(body.wordCount, IMPORT_LIMITS)).toBe(true);
    }

    const shortBody = buildArticleBody(sentenceBlock(10), punctuationSplitter); // 100 words
    expect(withinWordLimits(shortBody.wordCount, IMPORT_LIMITS)).toBe(false);

    const tooLongBody = buildArticleBody(sentenceBlock(310), punctuationSplitter); // 3100 words
    expect(withinWordLimits(tooLongBody.wordCount, IMPORT_LIMITS)).toBe(false);
  });

  it('strips a leading UTF-8 BOM from JSON import files', () => {
    const outcomes = parseJsonImportText(
      `\uFEFF${JSON.stringify({ title: 'BOM Essay', body: 'Body paragraph.' })}`,
    );
    expect(outcomes).toEqual([
      {
        ok: true,
        article: {
          title: 'BOM Essay',
          paragraphs: ['Body paragraph.'],
          author: null,
          sourceUrl: null,
          collectedAt: null,
        },
      },
    ]);
  });

  it('rejects invalid JSON, empty arrays, non-object roots and non-object items', () => {
    expect(parseJsonImportText('{not valid')).toMatchObject([{ ok: false, code: 'invalid_json' }]);
    expect(parseJsonImportText('[]')).toMatchObject([{ ok: false, code: 'invalid_json' }]);
    expect(parseJsonImportText('null')).toMatchObject([{ ok: false, code: 'invalid_json' }]);
    expect(parseJsonImportText('"text"')).toMatchObject([{ ok: false, code: 'invalid_json' }]);
    expect(parseJsonImportText('[42]')).toMatchObject([{ ok: false, code: 'invalid_json' }]);
  });

  it('rejects missing/ambiguous/empty body and never leaks raw body text in error messages', () => {
    const secretBody = 'CONFIDENTIAL_BODY_MARKER_XYZ_999';
    const both = parseJsonImportText(
      JSON.stringify({ title: 'T', paragraphs: [secretBody], body: secretBody }),
    );
    expect(both[0]).toEqual({ ok: false, code: 'invalid_body' });
    expect(JSON.stringify(both[0])).not.toContain(secretBody);

    expect(parseJsonImportText(JSON.stringify({ title: 'T' }))[0]).toMatchObject({
      ok: false,
      code: 'invalid_body',
    });
    expect(
      parseJsonImportText(JSON.stringify({ title: 'T', paragraphs: ['  '] }))[0],
    ).toMatchObject({
      ok: false,
      code: 'invalid_body',
    });
    expect(parseJsonImportText(JSON.stringify({ title: 'T', paragraphs: [123] }))[0]).toMatchObject(
      {
        ok: false,
        code: 'invalid_body',
      },
    );
    expect(parseJsonImportText(JSON.stringify({ title: 'T', body: '   \n\n  ' }))[0]).toMatchObject(
      {
        ok: false,
        code: 'invalid_body',
      },
    );
  });

  it('validates title, author, sourceUrl and collectedAt strictly', () => {
    expect(parseJsonImportText(JSON.stringify({ title: '   ', body: 'Hi.' }))[0]).toMatchObject({
      ok: false,
      code: 'invalid_title',
    });
    expect(
      parseJsonImportText(JSON.stringify({ title: 'T', body: 'Hi.', author: 42 }))[0],
    ).toMatchObject({ ok: false, code: 'invalid_author' });

    for (const badUrl of [
      'http://example.org/insecure',
      'javascript:alert(1)',
      'ftp://example.org/file',
      'https://example.org/has space',
      'https://example.org/ctrl\u0007char',
      'https://user:pass@example.org/private',
      'https://user@example.org/private',
      'not-a-url',
      123,
    ]) {
      expect(
        parseJsonImportText(JSON.stringify({ title: 'T', body: 'Hi.', sourceUrl: badUrl }))[0],
      ).toMatchObject({ ok: false, code: 'invalid_source_url' });
    }

    expect(
      parseJsonImportText(
        JSON.stringify({ title: 'T', body: 'Hi.', collectedAt: '2026-12-05T10:15:30.250-05:00' }),
      )[0],
    ).toMatchObject({
      ok: true,
      article: { collectedAt: new Date('2026-12-05T10:15:30.250-05:00') },
    });

    for (const badDate of [
      '2026-12-05',
      '2026-12-05T10:15:30',
      '2026-02-30T10:15:30Z',
      '2026-13-01T10:15:30Z',
      '2026-12-05T25:00:00Z',
      '2026-12-05T10:15:30+25:00',
      'not-a-date',
      12345,
    ]) {
      expect(
        parseJsonImportText(JSON.stringify({ title: 'T', body: 'Hi.', collectedAt: badDate }))[0],
      ).toMatchObject({ ok: false, code: 'invalid_collected_at' });
    }
  });
});

describe('parseTextImportFile', () => {
  it('parses frontmatter with single/double quotes and preserves body paragraphs', () => {
    const text = [
      '\uFEFF---',
      'title: "Mars: The \\"Red\\" Planet"',
      "author: 'O''Brien, Sam'",
      'sourceUrl: https://example.org/mars',
      'collectedAt: 2026-11-20T08:00:00+02:00',
      '---',
      '',
      'First line of paragraph one',
      'continues on the next line.',
      '',
      'Second paragraph stands alone.',
    ].join('\r\n');

    expect(parseTextImportFile(text, 'ignored-filename')).toEqual({
      ok: true,
      article: {
        title: 'Mars: The "Red" Planet',
        paragraphs: [
          'First line of paragraph one continues on the next line.',
          'Second paragraph stands alone.',
        ],
        author: "O'Brien, Sam",
        sourceUrl: 'https://example.org/mars',
        collectedAt: new Date('2026-11-20T08:00:00+02:00'),
      },
    });
  });

  it('extracts an initial H1 heading as title and excludes it from paragraphs', () => {
    const text = '\n#   Solar  Wind  \n\nFirst paragraph here.\n\nSecond paragraph here.';
    expect(parseTextImportFile(text, 'fallback-name')).toEqual({
      ok: true,
      article: {
        title: 'Solar Wind',
        paragraphs: ['First paragraph here.', 'Second paragraph here.'],
        author: null,
        sourceUrl: null,
        collectedAt: null,
      },
    });
  });

  it('falls back to normalized filename when neither frontmatter title nor H1 heading exists', () => {
    const text = '## Subheading stays in body\n\nParagraph text follows.';
    expect(parseTextImportFile(text, '  01-solar-wind  ')).toEqual({
      ok: true,
      article: {
        title: '01-solar-wind',
        paragraphs: ['## Subheading stays in body', 'Paragraph text follows.'],
        author: null,
        sourceUrl: null,
        collectedAt: null,
      },
    });
  });

  it('strips a duplicate leading H1 heading when frontmatter specifies title', () => {
    const withBlankLine = [
      '---',
      'title: Ocean Currents',
      '---',
      '#  ocean   currents ',
      '',
      'First paragraph here.',
      '',
      'Second paragraph here.',
    ].join('\n');
    expect(parseTextImportFile(withBlankLine, 'fallback')).toEqual({
      ok: true,
      article: {
        title: 'Ocean Currents',
        paragraphs: ['First paragraph here.', 'Second paragraph here.'],
        author: null,
        sourceUrl: null,
        collectedAt: null,
      },
    });

    const withSingleNewline = [
      '---',
      'title: Ocean Currents',
      '---',
      '# Ocean Currents',
      'First paragraph right after heading.',
    ].join('\n');
    expect(parseTextImportFile(withSingleNewline, 'fallback')).toEqual({
      ok: true,
      article: {
        title: 'Ocean Currents',
        paragraphs: ['First paragraph right after heading.'],
        author: null,
        sourceUrl: null,
        collectedAt: null,
      },
    });

    const withDifferentHeading = [
      '---',
      'title: Ocean Currents',
      '---',
      '# Part One',
      '',
      'First paragraph here.',
    ].join('\n');
    expect(parseTextImportFile(withDifferentHeading, 'fallback')).toEqual({
      ok: true,
      article: {
        title: 'Ocean Currents',
        paragraphs: ['# Part One', 'First paragraph here.'],
        author: null,
        sourceUrl: null,
        collectedAt: null,
      },
    });

    const withoutHeading = [
      '---',
      'title: Ocean Currents',
      '---',
      '',
      'Plain first paragraph.',
    ].join('\n');
    expect(parseTextImportFile(withoutHeading, 'fallback')).toEqual({
      ok: true,
      article: {
        title: 'Ocean Currents',
        paragraphs: ['Plain first paragraph.'],
        author: null,
        sourceUrl: null,
        collectedAt: null,
      },
    });

    const onlyDuplicateHeading = [
      '---',
      'title: Ocean Currents',
      '---',
      '# Ocean Currents',
      '',
    ].join('\n');
    expect(parseTextImportFile(onlyDuplicateHeading, 'fallback')).toEqual({
      ok: false,
      code: 'invalid_body',
    });
  });

  it('rejects unquoted YAML flow collections while allowing quoted brackets and braces', () => {
    expect(parseTextImportFile('---\ntitle: [First, Second]\n---\nBody text.', 'fallback')).toEqual(
      { ok: false, code: 'invalid_frontmatter' },
    );

    expect(
      parseTextImportFile('---\ntitle: Valid\nauthor: {name: Ada}\n---\nBody text.', 'fallback'),
    ).toEqual({ ok: false, code: 'invalid_frontmatter' });

    expect(
      parseTextImportFile(
        '---\ntitle: "[Archive] Story"\nauthor: \'{Editorial}\'\n---\nBody text.',
        'fallback',
      ),
    ).toEqual({
      ok: true,
      article: {
        title: '[Archive] Story',
        paragraphs: ['Body text.'],
        author: '{Editorial}',
        sourceUrl: null,
        collectedAt: null,
      },
    });
  });

  it('treats unquoted null, ~ and empty frontmatter values as null for optional fields', () => {
    const text = [
      '---',
      'author: null',
      'sourceUrl: ~',
      'collectedAt:',
      '---',
      '# Heading Title',
      '',
      'Body sentence.',
    ].join('\n');

    expect(parseTextImportFile(text, 'fallback')).toEqual({
      ok: true,
      article: {
        title: 'Heading Title',
        paragraphs: ['Body sentence.'],
        author: null,
        sourceUrl: null,
        collectedAt: null,
      },
    });
  });

  it('rejects unclosed frontmatter, unknown keys, duplicate keys, malformed quotes and empty bodies', () => {
    const secretBody = 'DO_NOT_ECHO_THIS_TEXT';
    const unclosed = parseTextImportFile(`---\ntitle: Test\n${secretBody}`, 'fallback');
    expect(unclosed).toEqual({ ok: false, code: 'invalid_frontmatter' });
    expect(JSON.stringify(unclosed)).not.toContain(secretBody);

    expect(
      parseTextImportFile('---\nunknownKey: value\n---\nBody text.', 'fallback'),
    ).toMatchObject({ ok: false, code: 'unknown_field' });

    expect(
      parseTextImportFile('---\ntitle: One\ntitle: Two\n---\nBody text.', 'fallback'),
    ).toMatchObject({ ok: false, code: 'invalid_frontmatter' });

    expect(
      parseTextImportFile('---\ntitle: "Unclosed quote\n---\nBody text.', 'fallback'),
    ).toMatchObject({ ok: false, code: 'invalid_frontmatter' });

    expect(
      parseTextImportFile("---\ntitle: 'Bad' extra\n---\nBody text.", 'fallback'),
    ).toMatchObject({ ok: false, code: 'invalid_frontmatter' });

    expect(parseTextImportFile('---\ntitle:   \n---\nBody text.', 'fallback')).toMatchObject({
      ok: false,
      code: 'invalid_title',
    });

    expect(
      parseTextImportFile('---\nsourceUrl: http://insecure.example.org\n---\nBody.', 'fallback'),
    ).toMatchObject({ ok: false, code: 'invalid_source_url' });

    expect(
      parseTextImportFile('---\ncollectedAt: 2026-12-05\n---\nBody.', 'fallback'),
    ).toMatchObject({ ok: false, code: 'invalid_collected_at' });

    expect(parseTextImportFile('# Only Heading\n\n   ', 'fallback')).toMatchObject({
      ok: false,
      code: 'invalid_body',
    });
  });
});
