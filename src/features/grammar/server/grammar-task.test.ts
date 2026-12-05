import { describe, expect, it } from 'vitest';
import { aiConfig, type AiConfig } from '../../../lib/config/ai-config.ts';
import { DATA_RULE, SHAPE_PROBLEM } from '../../lookup/index.ts';
import { DEMO_GRAMMAR_SENTENCE, demoGrammarRawOutput } from '../testing.ts';
import { sentenceGrammarTask } from './grammar-task.ts';

const articleId = '0b5f8a2e-3c1d-4e6f-8a9b-1c2d3e4f5a6b';
const ownerId = '1c6f9b3e-4d2e-4f7a-9b0c-2d3e4f5a6b7c';

const task = sentenceGrammarTask({
  sentence: DEMO_GRAMMAR_SENTENCE,
  articleId,
  ownerId,
  config: aiConfig,
});

describe('sentenceGrammarTask', () => {
  it('sends the sentence as JSON data, carries DATA_RULE, and configures grammar call and usage', () => {
    expect(JSON.parse(task.input)).toEqual({ sentence: DEMO_GRAMMAR_SENTENCE });
    expect(task.instructions).not.toContain(DEMO_GRAMMAR_SENTENCE);
    expect(task.instructions).toContain(DATA_RULE);
    expect(task.format.name).toBe('sentence_grammar');
    expect(task.call).toEqual(aiConfig.grammar);
    expect(task.usage).toEqual({
      kind: 'grammar',
      ownerId,
      resourceType: 'article',
      resourceId: articleId,
    });
  });

  it('uses custom grammar call parameters when a custom config is supplied', () => {
    const customConfig: AiConfig = {
      ...aiConfig,
      grammar: {
        model: 'gpt-custom-grammar',
        requestTimeoutMs: 25_000,
        maxOutputTokens: 3500,
        reasoningEffort: 'medium',
      },
    };
    const custom = sentenceGrammarTask({
      sentence: DEMO_GRAMMAR_SENTENCE,
      articleId,
      ownerId,
      config: customConfig,
    });
    expect(custom.call).toEqual(customConfig.grammar);
  });

  it('unrolls four strict tree levels in JSON schema without $ref and omits children at depth 4', () => {
    const schema = task.format.schema as Record<string, unknown>;
    expect(schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['chunks', 'mainVerbs', 'tree', 'translationZh'],
    });
    const text = JSON.stringify(schema);
    expect(text).not.toContain('$ref');

    type ObjectSchema = {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, { items?: ObjectSchema; type?: unknown }>;
    };
    const props = schema.properties as Record<string, { items: ObjectSchema }>;
    const level1 = props.tree.items;
    const level2 = level1.properties.children.items as ObjectSchema;
    const level3 = level2.properties.children.items as ObjectSchema;
    const level4 = level3.properties.children.items as ObjectSchema;

    for (const level of [level1, level2, level3]) {
      expect(level.additionalProperties).toBe(false);
      expect(level.required).toEqual(['role', 'text', 'occurrence', 'noteZh', 'children']);
      expect(level.properties.noteZh.type).toEqual(['string', 'null']);
    }
    expect(level4.additionalProperties).toBe(false);
    expect(level4.required).toEqual(['role', 'text', 'occurrence', 'noteZh']);
    expect(level4.properties.children).toBeUndefined();
  });

  it('accepts valid output and resolves UTF-16 ranges for chunks, mainVerbs and tree', () => {
    const result = task.check(demoGrammarRawOutput);
    expect(result).toEqual({
      ok: true,
      value: {
        chunks: [
          [0, 23],
          [24, 50],
          [51, 59],
        ],
        mainVerbs: [[10, 15]],
        tree: [
          { role: '主语', start: 0, end: 9, noteZh: null, children: [] },
          { role: '谓语动词', start: 10, end: 15, noteZh: '主句核心动词', children: [] },
          {
            role: '宾语',
            start: 16,
            end: 23,
            noteZh: null,
            children: [
              {
                role: '定语从句',
                start: 24,
                end: 58,
                noteZh: '修饰 rover',
                children: [
                  { role: '介词短语', start: 51, end: 58, noteZh: '地点状语', children: [] },
                ],
              },
            ],
          },
        ],
        translationZh: demoGrammarRawOutput.translationZh,
      },
    });
  });

  it('normalizes depth-4 nodes (which omit children) to children: []', () => {
    const withDepth4 = {
      ...demoGrammarRawOutput,
      tree: [
        { role: '主语', text: 'Engineers', occurrence: 1, noteZh: null, children: [] },
        { role: '谓语动词', text: 'built', occurrence: 1, noteZh: null, children: [] },
        {
          role: '宾语',
          text: 'a rover',
          occurrence: 1,
          noteZh: null,
          children: [
            {
              role: '定语从句',
              text: 'that collects soil samples on Mars',
              occurrence: 1,
              noteZh: '修饰 rover',
              children: [
                {
                  role: '介词短语',
                  text: 'on Mars',
                  occurrence: 1,
                  noteZh: '地点状语',
                  children: [{ role: '定语', text: 'Mars', occurrence: 1, noteZh: '火星' }],
                },
              ],
            },
          ],
        },
      ],
    };

    const result = task.check(withDepth4);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const level4 = result.value.tree[2].children[0].children[0].children[0];
      expect(level4).toEqual({
        role: '定语',
        start: 54,
        end: 58,
        noteZh: '火星',
        children: [],
      });
    }
  });

  it('rejects malformed shape, extra properties, non-JSON, or depth-4 children as SHAPE_PROBLEM', () => {
    expect(task.check(undefined)).toEqual({ ok: false, problems: [SHAPE_PROBLEM] });
    expect(task.check({ ...demoGrammarRawOutput, extraField: 'bad' })).toEqual({
      ok: false,
      problems: [SHAPE_PROBLEM],
    });
    expect(
      task.check({
        ...demoGrammarRawOutput,
        tree: [
          {
            role: '宾语',
            text: 'a rover',
            occurrence: 1,
            noteZh: null,
            children: [
              {
                role: '定语从句',
                text: 'that collects soil samples on Mars',
                occurrence: 1,
                noteZh: null,
                children: [
                  {
                    role: '介词短语',
                    text: 'on Mars',
                    occurrence: 1,
                    noteZh: null,
                    children: [
                      {
                        role: '定语',
                        text: 'Mars',
                        occurrence: 1,
                        noteZh: null,
                        children: [],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ).toEqual({ ok: false, problems: [SHAPE_PROBLEM] });
  });

  it('reports specific semantic problems for invalid role, missing span, broken chunks and missing main verb', () => {
    const badRole = task.check({
      ...demoGrammarRawOutput,
      tree: [{ role: '谓语', text: 'built', occurrence: 1, noteZh: null, children: [] }],
    });
    expect(badRole).toEqual({
      ok: false,
      problems: expect.arrayContaining([
        'unknown grammar role "谓语"',
        'tree must include at least one "谓语动词" node',
      ]),
    });

    const missingSpan = task.check({
      ...demoGrammarRawOutput,
      mainVerbs: [{ text: 'launched', occurrence: 1 }],
    });
    expect(missingSpan).toEqual({
      ok: false,
      problems: ['mainVerbs[0] ("launched", occurrence 1) was not found in the sentence'],
    });

    const brokenChunks = task.check({
      ...demoGrammarRawOutput,
      chunks: ['Engineers built a rover', 'on Mars.'],
    });
    expect(brokenChunks).toEqual({
      ok: false,
      problems: ['chunk 2 ("on Mars.") does not match the sentence in order'],
    });

    const missingMainVerb = task.check({
      ...demoGrammarRawOutput,
      mainVerbs: [],
    });
    expect(missingMainVerb).toEqual({
      ok: false,
      problems: ['mainVerbs must have 1 to 4 items'],
    });
  });
});
