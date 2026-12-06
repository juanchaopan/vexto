import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/lib/digest.ts';
import { withTempDir } from './node-tools.ts';
import {
  cardDedupKey,
  EXAMPLE_MAX_CHARACTERS,
  MAX_IMPORT_ACCEPTED_FORMS,
  MAX_IMPORT_EXAMPLES,
  prepareVocabularyCard,
  readLocalVocabularyEntries,
  VocabularyImportError,
} from './vocabulary-import-input.ts';

function deterministicRandom() {
  let idCounter = 0;
  return {
    id: () => `00000000-0000-4000-8000-${String(++idCounter).padStart(12, '0')}`,
    index: () => 0,
  };
}

function validCard(overrides: Record<string, unknown> = {}) {
  return {
    lemma: 'take into account',
    pos: 'phrase',
    meaningZh: '考虑到；顾及',
    acceptedForms: ['takes into account', 'took into account', 'take into account'],
    examples: [
      'Planners must take into account local traffic.',
      'She took into account every minor detail.',
    ],
    distractors: ['无视规定', '推迟决定', '提出异议'],
    ...overrides,
  };
}

describe('readLocalVocabularyEntries', () => {
  it('reads a single JSON file with a single object or array, strips UTF-8 BOM, and uses safe labels', async () => {
    await withTempDir('vexto-vocab-in-', async (dir) => {
      const singlePath = path.join(dir, 'SINGLE.JSON');
      await writeFile(singlePath, `\uFEFF${JSON.stringify(validCard())}`, 'utf8');

      const single = await readLocalVocabularyEntries(singlePath);
      expect(single).toHaveLength(1);
      expect(single[0].label).toBe('item #1');
      expect(single[0].label).not.toContain(dir);

      const arrayPath = path.join(dir, 'cards.json');
      await writeFile(
        arrayPath,
        JSON.stringify([validCard(), validCard({ lemma: 'run' })]),
        'utf8',
      );
      const many = await readLocalVocabularyEntries(arrayPath);
      expect(many.map((item) => item.label)).toEqual(['item #1', 'item #2']);
    });
  });

  it('reads a directory non-recursively, sorts filenames lexicographically, and ignores hidden and non-json files', async () => {
    await withTempDir('vexto-vocab-dir-', async (dir) => {
      await writeFile(path.join(dir, 'b-second.json'), JSON.stringify([validCard()]), 'utf8');
      await writeFile(
        path.join(dir, 'a-first.JSON'),
        JSON.stringify([validCard(), validCard()]),
        'utf8',
      );
      await writeFile(path.join(dir, '.hidden.json'), JSON.stringify(validCard()), 'utf8');
      await writeFile(path.join(dir, 'notes.txt'), 'ignored', 'utf8');
      await mkdir(path.join(dir, 'nested'));
      await writeFile(
        path.join(dir, 'nested', 'ignored.json'),
        JSON.stringify(validCard()),
        'utf8',
      );

      const entries = await readLocalVocabularyEntries(dir);
      expect(entries.map((entry) => entry.label)).toEqual([
        'a-first.JSON#1',
        'a-first.JSON#2',
        'b-second.json#1',
      ]);
      for (const entry of entries) {
        expect(entry.label).not.toContain(dir);
      }
    });
  });

  it('rejects non-json files, empty directories, invalid JSON, and invalid top-level JSON types safely', async () => {
    await withTempDir('vexto-vocab-err-', async (dir) => {
      const txtPath = path.join(dir, 'cards.txt');
      await writeFile(txtPath, '{}', 'utf8');
      await expect(readLocalVocabularyEntries(txtPath)).rejects.toThrow(VocabularyImportError);

      const emptyDir = path.join(dir, 'empty');
      await mkdir(emptyDir);
      await writeFile(path.join(emptyDir, '.dot.json'), '{}', 'utf8');
      await writeFile(path.join(emptyDir, 'readme.md'), '# hi', 'utf8');
      await expect(readLocalVocabularyEntries(emptyDir)).rejects.toThrow(/No \.json files/);

      const secretBody = 'SECRET_RAW_CARD_PAYLOAD_DO_NOT_ECHO';
      const brokenPath = path.join(dir, 'broken.json');
      await writeFile(brokenPath, `{ invalid ${secretBody}`, 'utf8');
      let brokenMessage = '';
      try {
        await readLocalVocabularyEntries(brokenPath);
      } catch (error) {
        brokenMessage = error instanceof Error ? error.message : String(error);
      }
      expect(brokenMessage).toContain('Invalid JSON');
      expect(brokenMessage).not.toContain(secretBody);
      expect(brokenMessage).not.toContain(dir);

      for (const payload of ['null', '"hello"', '42', 'true']) {
        const primitivePath = path.join(dir, 'primitive.json');
        await writeFile(primitivePath, payload, 'utf8');
        await expect(readLocalVocabularyEntries(primitivePath)).rejects.toThrow(
          /Expected a JSON object or array/,
        );
      }
    });
  });
});

describe('prepareVocabularyCard', () => {
  it('prepares a valid card with translation options, normalized forms, target ranges, and content hashes', () => {
    const outcome = prepareVocabularyCard(
      validCard({
        lemma: '  Take   into account ',
        meaningZh: ' 考虑到；顾及 ',
        acceptedForms: ['TAKES into account', 'take into account', 'took into account'],
      }),
      { skipModes: [], random: deterministicRandom() },
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.card.lemma).toBe('Take into account');
    expect(outcome.card.lemmaKey).toBe('take into account');
    expect(outcome.card.pos).toBe('phrase');
    expect(outcome.card.meaningZh).toBe('考虑到；顾及');
    expect(outcome.card.acceptedForms).toEqual([
      'Take into account',
      'TAKES into account',
      'took into account',
    ]);
    expect(outcome.card.examples).toEqual([
      {
        position: 0,
        text: 'Planners must take into account local traffic.',
        targetRanges: [[14, 31]],
        contentHash: sha256Hex('Planners must take into account local traffic.'),
      },
      {
        position: 1,
        text: 'She took into account every minor detail.',
        targetRanges: [[4, 21]],
        contentHash: sha256Hex('She took into account every minor detail.'),
      },
    ]);
    expect(outcome.card.translationSet).not.toBeNull();
    expect(outcome.card.translationSet?.options).toHaveLength(4);
    expect(
      outcome.card.translationSet?.options.some(
        (option) =>
          option.id === outcome.card.translationSet?.correctOptionId &&
          option.meaningZh === '考虑到；顾及',
      ),
    ).toBe(true);
    expect(outcome.card.dedupKey).toBe(cardDedupKey('take into account', 'phrase', '考虑到；顾及'));
  });

  it('omits translationSet and ignores distractors when translate mode is skipped', () => {
    const withoutDistractors = prepareVocabularyCard(validCard({ distractors: undefined }), {
      skipModes: ['translate'],
    });
    expect(withoutDistractors.ok).toBe(true);
    if (withoutDistractors.ok) {
      expect(withoutDistractors.card.translationSet).toBeNull();
    }

    const withBadDistractors = prepareVocabularyCard(validCard({ distractors: ['not-chinese'] }), {
      skipModes: ['translate'],
    });
    expect(withBadDistractors.ok).toBe(true);
    if (withBadDistractors.ok) {
      expect(withBadDistractors.card.translationSet).toBeNull();
    }
  });

  it('accepts short (<8 words) and long (>20 words up to 300 chars) examples without AI word-count limits', () => {
    const shortExample = 'We run fast.';
    const longExample =
      'Every single morning before sunrise the dedicated runners run along the quiet coastal path past the old stone lighthouse while cool ocean breezes sweep gently across the misty harbor waters.';
    expect(shortExample.split(' ').length).toBeLessThan(8);
    expect(longExample.split(' ').length).toBeGreaterThan(20);
    expect(longExample.length).toBeLessThanOrEqual(EXAMPLE_MAX_CHARACTERS);

    const exactLimitPrefix = 'Run ';
    const exact300 = `${exactLimitPrefix}${'a '.repeat(147)}az`;
    expect(exact300.length).toBe(EXAMPLE_MAX_CHARACTERS);

    const outcome = prepareVocabularyCard(
      {
        lemma: 'run',
        pos: 'verb',
        meaningZh: '奔跑',
        acceptedForms: ['run', 'runs', 'ran'],
        examples: [shortExample, longExample, exact300],
      },
      { skipModes: ['translate'] },
    );
    expect(outcome.ok).toBe(true);
  });

  it('returns specific safe invalid reasons for each validation rule', () => {
    expect(prepareVocabularyCard(null, { skipModes: ['translate'] })).toEqual({
      ok: false,
      reason: 'invalid_shape',
    });
    expect(
      prepareVocabularyCard(validCard({ extraField: true }), { skipModes: ['translate'] }),
    ).toEqual({ ok: false, reason: 'invalid_shape' });
    expect(
      prepareVocabularyCard(validCard({ lemma: '中文词' }), { skipModes: ['translate'] }),
    ).toEqual({ ok: false, reason: 'invalid_lemma' });
    expect(
      prepareVocabularyCard(validCard({ lemma: 'a'.repeat(81) }), { skipModes: ['translate'] }),
    ).toEqual({ ok: false, reason: 'invalid_lemma' });
    expect(
      prepareVocabularyCard(validCard({ pos: 'slang' }), { skipModes: ['translate'] }),
    ).toEqual({ ok: false, reason: 'invalid_pos' });
    expect(
      prepareVocabularyCard(validCard({ meaningZh: 'only english' }), { skipModes: ['translate'] }),
    ).toEqual({ ok: false, reason: 'invalid_meaning' });
    expect(
      prepareVocabularyCard(validCard({ meaningZh: '字'.repeat(31) }), {
        skipModes: ['translate'],
      }),
    ).toEqual({ ok: false, reason: 'invalid_meaning' });
    expect(
      prepareVocabularyCard(validCard({ acceptedForms: [] }), { skipModes: ['translate'] }),
    ).toEqual({ ok: false, reason: 'invalid_forms' });
    expect(
      prepareVocabularyCard(validCard({ acceptedForms: ['   '] }), { skipModes: ['translate'] }),
    ).toEqual({ ok: false, reason: 'invalid_forms' });
    expect(
      prepareVocabularyCard(validCard({ acceptedForms: ['take into account', 'a'.repeat(81)] }), {
        skipModes: ['translate'],
      }),
    ).toEqual({ ok: false, reason: 'invalid_forms' });
    expect(
      prepareVocabularyCard(validCard({ examples: [] }), { skipModes: ['translate'] }),
    ).toEqual({ ok: false, reason: 'invalid_examples' });
    expect(
      prepareVocabularyCard(validCard({ examples: ['We take into account 中文 here.'] }), {
        skipModes: ['translate'],
      }),
    ).toEqual({ ok: false, reason: 'invalid_examples' });
    expect(
      prepareVocabularyCard(validCard({ examples: [`take into account ${'x'.repeat(283)}`] }), {
        skipModes: ['translate'],
      }),
    ).toEqual({ ok: false, reason: 'invalid_examples' });
    expect(
      prepareVocabularyCard(
        validCard({
          examples: [
            'Planners take into account traffic.',
            '  planners   take into account traffic. ',
          ],
        }),
        { skipModes: ['translate'] },
      ),
    ).toEqual({ ok: false, reason: 'duplicate_example' });
    expect(
      prepareVocabularyCard(
        validCard({ examples: ['Planners study local traffic patterns carefully.'] }),
        { skipModes: ['translate'] },
      ),
    ).toEqual({ ok: false, reason: 'missing_target_range' });
    expect(prepareVocabularyCard(validCard({ distractors: undefined }), { skipModes: [] })).toEqual(
      { ok: false, reason: 'invalid_distractors' },
    );
    expect(
      prepareVocabularyCard(validCard({ distractors: ['无视规定', '推迟决定'] }), {
        skipModes: [],
      }),
    ).toEqual({ ok: false, reason: 'invalid_distractors' });
    expect(
      prepareVocabularyCard(validCard({ distractors: ['考虑到', '推迟决定', '提出异议'] }), {
        skipModes: [],
      }),
    ).toEqual({ ok: false, reason: 'invalid_distractors' });
    expect(
      prepareVocabularyCard(validCard({ distractors: ['无视规定', '无视规定', '提出异议'] }), {
        skipModes: [],
      }),
    ).toEqual({ ok: false, reason: 'invalid_distractors' });
    expect(
      prepareVocabularyCard(validCard({ distractors: ['english', '推迟决定', '提出异议'] }), {
        skipModes: [],
      }),
    ).toEqual({ ok: false, reason: 'invalid_distractors' });
  });

  it('rejects NUL bytes, non-whitespace control characters, and lone UTF-16 surrogates while allowing tabs and newlines in examples', () => {
    for (const badChar of ['\u0000', '\u0007', '\uD800']) {
      expect(
        prepareVocabularyCard(validCard({ meaningZh: `考虑到${badChar}顾及` }), {
          skipModes: ['translate'],
        }),
      ).toEqual({ ok: false, reason: 'invalid_meaning' });
      expect(
        prepareVocabularyCard(
          validCard({ examples: [`Planners take into account${badChar} traffic.`] }),
          { skipModes: ['translate'] },
        ),
      ).toEqual({ ok: false, reason: 'invalid_examples' });
      expect(
        prepareVocabularyCard(
          validCard({ distractors: [`无视${badChar}规定`, '推迟决定', '提出异议'] }),
          { skipModes: [] },
        ),
      ).toEqual({ ok: false, reason: 'invalid_distractors' });
    }

    const withWhitespace = prepareVocabularyCard(
      validCard({ examples: ['Planners\tmust\ntake into account local traffic.'] }),
      { skipModes: ['translate'] },
    );
    expect(withWhitespace.ok).toBe(true);
    if (withWhitespace.ok) {
      expect(withWhitespace.card.examples[0].text).toBe(
        'Planners must take into account local traffic.',
      );
    }
  });

  it('rejects blank acceptedForms alongside valid ones and excessive acceptedForms or examples counts', () => {
    expect(
      prepareVocabularyCard(validCard({ acceptedForms: ['take into account', '   '] }), {
        skipModes: ['translate'],
      }),
    ).toEqual({ ok: false, reason: 'invalid_forms' });

    const tooManyForms = Array.from(
      { length: MAX_IMPORT_ACCEPTED_FORMS + 1 },
      (_, index) => `form${index}`,
    );
    expect(
      prepareVocabularyCard(validCard({ lemma: 'form0', acceptedForms: tooManyForms }), {
        skipModes: ['translate'],
      }),
    ).toEqual({ ok: false, reason: 'invalid_forms' });

    const tooManyExamples = Array.from(
      { length: MAX_IMPORT_EXAMPLES + 1 },
      (_, index) => `Planners take into account case ${index}.`,
    );
    expect(
      prepareVocabularyCard(validCard({ examples: tooManyExamples }), {
        skipModes: ['translate'],
      }),
    ).toEqual({ ok: false, reason: 'invalid_examples' });
  });

  it('normalizes meaning punctuation in cardDedupKey while keeping distinct pos and meanings separate', () => {
    expect(cardDedupKey('resilient', 'adjective', '坚韧的。')).toBe(
      cardDedupKey('resilient', 'adjective', ' 坚韧的 '),
    );
    expect(cardDedupKey('run', 'verb', '运行')).not.toBe(cardDedupKey('run', 'noun', '运行'));
    expect(cardDedupKey('run', 'verb', '奔跑')).not.toBe(cardDedupKey('run', 'verb', '经营'));
  });
});
