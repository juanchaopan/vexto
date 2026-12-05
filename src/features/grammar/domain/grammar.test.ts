import { describe, expect, it } from 'vitest';
import {
  findSpanOccurrence,
  GRAMMAR_MAX_CHUNKS,
  GRAMMAR_MAX_MAIN_VERBS,
  GRAMMAR_MAX_NOTE_LENGTH,
  GRAMMAR_MAX_TRANSLATION_LENGTH,
  GRAMMAR_MAX_TREE_DEPTH,
  GRAMMAR_MAX_TREE_NODES,
  GRAMMAR_ROLES,
  isGrammarRole,
  resolveChunks,
  resolveGrammarAnalysis,
  resolveGrammarTree,
  resolveMainVerbs,
  validateStoredGrammar,
  type RawGrammarOutput,
  type RawTreeNode,
  type SentenceGrammar,
} from './grammar.ts';

const DEMO_SENTENCE =
  "While the helmet of a pressure suit protects the astronaut's head, the gloves, designed to keep fingers flexible, remain the hardest part to engineer.";

function validDemoRaw(): RawGrammarOutput {
  return {
    chunks: [
      "While the helmet of a pressure suit protects the astronaut's head,",
      'the gloves,',
      'designed to keep fingers flexible,',
      'remain the hardest part to engineer.',
    ],
    mainVerbs: [{ text: 'remain', occurrence: 1 }],
    tree: [
      {
        role: '状语从句',
        text: "While the helmet of a pressure suit protects the astronaut's head",
        occurrence: 1,
        noteZh: '让步对比状语从句',
        children: [
          {
            role: '主语',
            text: 'the helmet of a pressure suit',
            occurrence: 1,
            noteZh: null,
            children: [
              {
                role: '介词短语',
                text: 'of a pressure suit',
                occurrence: 1,
                noteZh: '后置定语修饰 helmet',
                children: [],
              },
            ],
          },
          {
            role: '谓语动词',
            text: 'protects',
            occurrence: 1,
            noteZh: null,
            children: [],
          },
          {
            role: '宾语',
            text: "the astronaut's head",
            occurrence: 1,
            noteZh: null,
            children: [],
          },
        ],
      },
      {
        role: '主语',
        text: 'the gloves',
        occurrence: 1,
        noteZh: null,
        children: [
          {
            role: '过去分词短语（-ed）',
            text: 'designed to keep fingers flexible',
            occurrence: 1,
            noteZh: '非限定性后置定语，修饰 the gloves',
            children: [
              {
                role: '不定式短语',
                text: 'to keep fingers flexible',
                occurrence: 1,
                noteZh: null,
                children: [],
              },
            ],
          },
        ],
      },
      {
        role: '谓语动词',
        text: 'remain',
        occurrence: 1,
        noteZh: '系动词',
        children: [],
      },
      {
        role: '表语',
        text: 'the hardest part to engineer',
        occurrence: 1,
        noteZh: null,
        children: [
          {
            role: '不定式短语',
            text: 'to engineer',
            occurrence: 1,
            noteZh: '修饰 the hardest part',
            children: [],
          },
        ],
      },
    ],
    translationZh:
      '虽然加压服的头盔能保护宇航员的头部，但旨在保持手指灵活的手套仍然是最难设计的部分。',
  };
}

describe('GRAMMAR_ROLES and isGrammarRole', () => {
  it('defines the exact 19 fixed Chinese grammatical role labels', () => {
    expect(GRAMMAR_ROLES).toHaveLength(19);
    expect(new Set(GRAMMAR_ROLES).size).toBe(19);
    for (const role of GRAMMAR_ROLES) {
      expect(isGrammarRole(role)).toBe(true);
    }
    expect(isGrammarRole('主语从句')).toBe(false);
    expect(isGrammarRole('subject')).toBe(false);
    expect(isGrammarRole('')).toBe(false);
  });
});

describe('findSpanOccurrence', () => {
  it('locates 1-based exact occurrences including repeated and overlapping substrings', () => {
    const sentence = 'the cat saw the dog near the gate';
    expect(findSpanOccurrence(sentence, 'the', 1)).toEqual([0, 3]);
    expect(findSpanOccurrence(sentence, 'the', 2)).toEqual([12, 15]);
    expect(findSpanOccurrence(sentence, 'the', 3)).toEqual([25, 28]);
    expect(findSpanOccurrence(sentence, 'the', 4)).toBeNull();

    expect(findSpanOccurrence('aaaa', 'aa', 1)).toEqual([0, 2]);
    expect(findSpanOccurrence('aaaa', 'aa', 2)).toEqual([1, 3]);
    expect(findSpanOccurrence('aaaa', 'aa', 3)).toEqual([2, 4]);
    expect(findSpanOccurrence('aaaa', 'aa', 4)).toBeNull();
  });

  it('rejects empty/whitespace text and non-positive or non-integer occurrences', () => {
    expect(findSpanOccurrence('Hello world.', '', 1)).toBeNull();
    expect(findSpanOccurrence('Hello world.', '   ', 1)).toBeNull();
    expect(findSpanOccurrence('Hello world.', 'Hello', 0)).toBeNull();
    expect(findSpanOccurrence('Hello world.', 'Hello', -1)).toBeNull();
    expect(findSpanOccurrence('Hello world.', 'Hello', 1.5)).toBeNull();
    expect(findSpanOccurrence('Hello world.', 'Hello', Number.NaN)).toBeNull();
  });

  it('handles UTF-16 surrogate pairs accurately and refuses ranges that split a surrogate pair', () => {
    const sentence = 'Launch 🚀 rocket 🚀 soon.';
    const rocket = findSpanOccurrence(sentence, 'rocket', 1);
    expect(rocket).toEqual([10, 16]);
    expect(sentence.slice(rocket![0], rocket![1])).toBe('rocket');

    const emoji2 = findSpanOccurrence(sentence, '🚀', 2);
    expect(emoji2).toEqual([17, 19]);
    expect(sentence.slice(emoji2![0], emoji2![1])).toBe('🚀');

    const highHalf = '🚀'[0];
    const lowHalf = '🚀'[1];
    expect(findSpanOccurrence(sentence, highHalf, 1)).toBeNull();
    expect(findSpanOccurrence(sentence, lowHalf, 1)).toBeNull();
  });
});

describe('resolveChunks', () => {
  it('resolves sequential chunks covering the sentence while skipping only inter-chunk whitespace', () => {
    const { ranges, problems } = resolveChunks(DEMO_SENTENCE, validDemoRaw().chunks);
    expect(problems).toEqual([]);
    expect(ranges.map(([start, end]) => DEMO_SENTENCE.slice(start, end))).toEqual(
      validDemoRaw().chunks,
    );
  });

  it('trims accidental outer whitespace on chunks and accepts leading/trailing sentence whitespace', () => {
    const sentence = '  Alpha—beta gamma.  ';
    const { ranges, problems } = resolveChunks(sentence, [' Alpha— ', 'beta', 'gamma. ']);
    expect(problems).toEqual([]);
    expect(ranges.map(([start, end]) => sentence.slice(start, end))).toEqual([
      'Alpha—',
      'beta',
      'gamma.',
    ]);
  });

  it('enforces 1 to 12 chunks and rejects gaps, reordering, truncation or empty chunks', () => {
    expect(resolveChunks('Hello world.', []).problems).toEqual([
      `chunks must have 1 to ${GRAMMAR_MAX_CHUNKS} items`,
    ]);

    const twelveWords = Array.from({ length: 12 }, (_, i) => `w${i}`).join(' ');
    expect(resolveChunks(twelveWords, twelveWords.split(' ')).problems).toEqual([]);

    const thirteenWords = Array.from({ length: 13 }, (_, i) => `w${i}`).join(' ');
    expect(resolveChunks(thirteenWords, thirteenWords.split(' ')).problems).toEqual([
      `chunks must have 1 to ${GRAMMAR_MAX_CHUNKS} items`,
    ]);

    expect(resolveChunks('A B C', ['A', '   ', 'C']).problems[0]).toContain('must not be empty');
    expect(resolveChunks('A B C', ['A', 'C']).problems[0]).toContain('does not match');
    expect(resolveChunks('A B C', ['B', 'A', 'C']).problems[0]).toContain('does not match');
    expect(resolveChunks('A B C', ['A', 'B']).problems).toEqual([
      'chunks must cover the entire sentence',
    ]);
  });

  it('rejects a chunk that splits a UTF-16 surrogate pair', () => {
    const sentence = 'A 🚀 B';
    const highHalf = '🚀'[0];
    const lowHalf = '🚀'[1];
    const { ranges, problems } = resolveChunks(sentence, [`A ${highHalf}`, `${lowHalf} B`]);
    expect(ranges).toEqual([]);
    expect(problems[0]).toContain('does not match');
  });
});

describe('resolveMainVerbs', () => {
  it('resolves 1 to 4 non-overlapping verbs and sorts them by start offset', () => {
    const sentence = 'Engineers built the probe, tested its sensors, and launched it into orbit.';
    const { ranges, problems } = resolveMainVerbs(sentence, [
      { text: 'launched', occurrence: 1 },
      { text: 'built', occurrence: 1 },
      { text: 'tested', occurrence: 1 },
    ]);
    expect(problems).toEqual([]);
    expect(ranges.map(([s, e]) => sentence.slice(s, e))).toEqual(['built', 'tested', 'launched']);
  });

  it('rejects empty, more than 4, missing or overlapping verbs', () => {
    const sentence = 'She runs, jumps, swims, climbs, and rests.';
    expect(resolveMainVerbs(sentence, []).problems).toEqual([
      `mainVerbs must have 1 to ${GRAMMAR_MAX_MAIN_VERBS} items`,
    ]);
    expect(
      resolveMainVerbs(sentence, [
        { text: 'runs', occurrence: 1 },
        { text: 'jumps', occurrence: 1 },
        { text: 'swims', occurrence: 1 },
        { text: 'climbs', occurrence: 1 },
        { text: 'rests', occurrence: 1 },
      ]).problems,
    ).toEqual([`mainVerbs must have 1 to ${GRAMMAR_MAX_MAIN_VERBS} items`]);

    expect(resolveMainVerbs(sentence, [{ text: 'flies', occurrence: 1 }]).problems[0]).toContain(
      'was not found',
    );
    expect(
      resolveMainVerbs('They have been working hard.', [
        { text: 'have been', occurrence: 1 },
        { text: 'been working', occurrence: 1 },
      ]).problems,
    ).toContain('mainVerbs must not overlap');
  });
});

describe('resolveGrammarTree', () => {
  it('resolves a valid tree where a post-modifier child span sits outside its parent span', () => {
    const raw = validDemoRaw();
    const { tree, problems } = resolveGrammarTree(DEMO_SENTENCE, raw.tree);
    expect(problems).toEqual([]);
    expect(tree).toHaveLength(4);

    // Parent "the gloves" is [67, 77]; its child "designed to keep fingers flexible" is [79, 112].
    const gloves = tree[1];
    expect(DEMO_SENTENCE.slice(gloves.start, gloves.end)).toBe('the gloves');
    const modifier = gloves.children[0];
    expect(DEMO_SENTENCE.slice(modifier.start, modifier.end)).toBe(
      'designed to keep fingers flexible',
    );
    expect(modifier.start).toBeGreaterThan(gloves.end);
    expect(modifier.noteZh).toBe('非限定性后置定语，修饰 the gloves');
  });

  it('rejects empty tree, unknown role, missing predicate verb, missing span and bad notes', () => {
    expect(resolveGrammarTree('Birds fly.', []).problems).toEqual([
      'tree must have at least one top-level node',
    ]);

    const noVerb = resolveGrammarTree('Birds fly.', [
      { role: '主语', text: 'Birds', occurrence: 1, noteZh: null, children: [] },
    ]);
    expect(noVerb.problems).toContain('tree must include at least one "谓语动词" node');

    const unknownRole = resolveGrammarTree('Birds fly.', [
      { role: '不存在的成分', text: 'Birds', occurrence: 1, noteZh: null, children: [] },
      { role: '谓语动词', text: 'fly', occurrence: 1, noteZh: null, children: [] },
    ]);
    expect(unknownRole.problems[0]).toContain('unknown grammar role');

    const badSpan = resolveGrammarTree('Birds fly.', [
      { role: '谓语动词', text: 'swim', occurrence: 1, noteZh: null, children: [] },
    ]);
    expect(badSpan.problems[0]).toContain('was not found');

    const emptyNote = resolveGrammarTree('Birds fly.', [
      { role: '谓语动词', text: 'fly', occurrence: 1, noteZh: '   ', children: [] },
    ]);
    expect(emptyNote.problems).toContain('noteZh must be null or a non-empty note');

    // Exactly 40 Unicode code points (including an emoji surrogate pair) passes; 41 fails.
    const note40 = `${'注'.repeat(GRAMMAR_MAX_NOTE_LENGTH - 1)}🚀`;
    expect([...note40]).toHaveLength(GRAMMAR_MAX_NOTE_LENGTH);
    expect(
      resolveGrammarTree('Birds fly.', [
        { role: '谓语动词', text: 'fly', occurrence: 1, noteZh: `  ${note40}  `, children: [] },
      ]).problems,
    ).toEqual([]);

    const note41 = `${note40}释`;
    expect(
      resolveGrammarTree('Birds fly.', [
        { role: '谓语动词', text: 'fly', occurrence: 1, noteZh: note41, children: [] },
      ]).problems,
    ).toContain(`noteZh must have at most ${GRAMMAR_MAX_NOTE_LENGTH} characters`);
  });

  it('enforces max tree depth of 4 and max total nodes of 30', () => {
    const sentence = 'A B C D E.';
    const depth4: RawTreeNode = {
      role: '主语',
      text: 'A',
      occurrence: 1,
      noteZh: null,
      children: [
        {
          role: '定语',
          text: 'B',
          occurrence: 1,
          noteZh: null,
          children: [
            {
              role: '定语',
              text: 'C',
              occurrence: 1,
              noteZh: null,
              children: [
                { role: '谓语动词', text: 'D', occurrence: 1, noteZh: null, children: [] },
              ],
            },
          ],
        },
      ],
    };
    expect(resolveGrammarTree(sentence, [depth4]).problems).toEqual([]);

    const depth5: RawTreeNode = {
      role: '主语',
      text: 'A',
      occurrence: 1,
      noteZh: null,
      children: [depth4],
    };
    expect(resolveGrammarTree(sentence, [depth5]).problems).toContain(
      `tree depth must be at most ${GRAMMAR_MAX_TREE_DEPTH}`,
    );

    const thirtyNodes: RawTreeNode[] = Array.from({ length: GRAMMAR_MAX_TREE_NODES }, (_, i) => ({
      role: i === 0 ? '谓语动词' : '定语',
      text: 'A',
      occurrence: 1,
      noteZh: null,
      children: [],
    }));
    expect(resolveGrammarTree(sentence, thirtyNodes).problems).toEqual([]);

    const thirtyOneNodes: RawTreeNode[] = [
      ...thirtyNodes,
      { role: '定语', text: 'B', occurrence: 1, noteZh: null, children: [] },
    ];
    expect(resolveGrammarTree(sentence, thirtyOneNodes).problems).toContain(
      `tree must have at most ${GRAMMAR_MAX_TREE_NODES} nodes, got ${GRAMMAR_MAX_TREE_NODES + 1}`,
    );
  });
});

describe('resolveGrammarAnalysis and validateStoredGrammar', () => {
  it('resolves a complete valid output that also passes validateStoredGrammar', () => {
    const result = resolveGrammarAnalysis(DEMO_SENTENCE, validDemoRaw());
    expect(result.problems).toEqual([]);
    expect(result.value).not.toBeNull();
    expect(validateStoredGrammar(DEMO_SENTENCE, result.value!)).toEqual([]);
  });

  it('rejects empty, non-Chinese, or overly long translationZh', () => {
    const emptyTrans = resolveGrammarAnalysis(DEMO_SENTENCE, {
      ...validDemoRaw(),
      translationZh: '   ',
    });
    expect(emptyTrans.value).toBeNull();
    expect(emptyTrans.problems).toContain('translationZh must not be empty');

    const englishTrans = resolveGrammarAnalysis(DEMO_SENTENCE, {
      ...validDemoRaw(),
      translationZh: 'The gloves remain hard to engineer.',
    });
    expect(englishTrans.value).toBeNull();
    expect(englishTrans.problems).toContain('translationZh must be written in Chinese');

    const exact300 = `${'译'.repeat(GRAMMAR_MAX_TRANSLATION_LENGTH - 1)}🚀`;
    expect(
      resolveGrammarAnalysis(DEMO_SENTENCE, { ...validDemoRaw(), translationZh: exact300 })
        .problems,
    ).toEqual([]);

    const over300 = `${exact300}文`;
    expect(
      resolveGrammarAnalysis(DEMO_SENTENCE, { ...validDemoRaw(), translationZh: over300 }).problems,
    ).toContain(`translationZh must have at most ${GRAMMAR_MAX_TRANSLATION_LENGTH} characters`);
  });

  it('detects corrupted stored grammar ranges, order, tree constraints and translation', () => {
    const valid = resolveGrammarAnalysis(DEMO_SENTENCE, validDemoRaw()).value!;

    const badChunks: SentenceGrammar = { ...valid, chunks: [[0, 5]] };
    expect(validateStoredGrammar(DEMO_SENTENCE, badChunks)).toContain(
      'chunks must cover the entire sentence',
    );

    const badChunkBoundary: SentenceGrammar = { ...valid, chunks: [[1, DEMO_SENTENCE.length]] };
    expect(validateStoredGrammar(DEMO_SENTENCE, badChunkBoundary)[0]).toContain('invalid range');

    const badVerbs: SentenceGrammar = {
      ...valid,
      mainVerbs: [
        [10, 20],
        [15, 25],
      ],
    };
    expect(validateStoredGrammar(DEMO_SENTENCE, badVerbs)).toContain(
      'mainVerbs must be sorted and non-overlapping',
    );

    const outOfBoundsTree: SentenceGrammar = {
      ...valid,
      tree: [
        { role: '谓语动词', start: 0, end: DEMO_SENTENCE.length + 1, noteZh: null, children: [] },
      ],
    };
    expect(validateStoredGrammar(DEMO_SENTENCE, outOfBoundsTree)).toContain(
      'tree node has an invalid range',
    );

    const noVerbTree: SentenceGrammar = {
      ...valid,
      tree: [{ role: '主语', start: 0, end: 5, noteZh: null, children: [] }],
    };
    expect(validateStoredGrammar(DEMO_SENTENCE, noVerbTree)).toContain(
      'tree must include at least one "谓语动词" node',
    );
  });
});
