// The AI task of sentence grammar analysis (.docs/design/rules.md, 句子语法分析): breaking an
// English sentence into reading sense groups, identifying main-clause predicate verbs, building a
// bounded syntax tree with fixed Simplified Chinese role labels, and giving a natural Chinese
// translation. The rules go into the instructions with DATA_RULE; the sentence goes into the user
// message as JSON data so text inside an article is never treated as instructions.
import { z } from 'zod';
import { aiConfig, type AiConfig } from '../../../lib/config/ai-config.ts';
import {
  DATA_RULE,
  SHAPE_PROBLEM,
  strictObject,
  verdict,
  type JsonSchema,
  type ModelTask,
} from '../../lookup/index.ts';
import {
  GRAMMAR_MAX_CHUNKS,
  GRAMMAR_MAX_MAIN_VERBS,
  GRAMMAR_MAX_NOTE_LENGTH,
  GRAMMAR_MAX_TRANSLATION_LENGTH,
  GRAMMAR_MAX_TREE_DEPTH,
  GRAMMAR_MAX_TREE_NODES,
  GRAMMAR_MIN_CHUNKS,
  GRAMMAR_MIN_MAIN_VERBS,
  GRAMMAR_ROLES,
  resolveGrammarAnalysis,
  type RawTreeNode,
  type SentenceGrammar,
} from '../domain/grammar.ts';

const grammarInstructions = [
  'You analyze the grammatical structure of an English sentence for Chinese-speaking learners of English.',
  'The user message is a JSON object with one field: "sentence", an English sentence from an article.',
  DATA_RULE,
  'Answer with:',
  `- "chunks": ${GRAMMAR_MIN_CHUNKS} to ${GRAMMAR_MAX_CHUNKS} consecutive exact substrings of "sentence" split at natural reading phrase or clause boundaries. Concatenating them in order must cover the entire sentence, omitting only whitespace between chunks.`,
  `- "mainVerbs": ${GRAMMAR_MIN_MAIN_VERBS} to ${GRAMMAR_MAX_MAIN_VERBS} objects of { "text", "occurrence" } identifying the main clause predicate verb(s) only (never verbs inside subordinate clauses). "text" is an exact substring of "sentence" and "occurrence" is its 1-based occurrence count in "sentence".`,
  `- "tree": a non-empty array of top-level syntax tree nodes representing the main clause constituents. For coordinated clauses or coordinated parts, group them under a "并列" node; attach modifiers as children of the noun or phrase they modify. Keep the tree at most ${GRAMMAR_MAX_TREE_DEPTH} levels deep and at most ${GRAMMAR_MAX_TREE_NODES} total nodes, and include at least one "谓语动词" node.`,
  `  Each tree node has "role" (exactly one of: ${GRAMMAR_ROLES.join('、')}), "text" (exact continuous substring of "sentence"), "occurrence" (1-based integer), "noteZh" (a concise Simplified Chinese note of at most ${GRAMMAR_MAX_NOTE_LENGTH} characters explaining what it modifies or its role, or null when obvious), and for levels 1 to ${GRAMMAR_MAX_TREE_DEPTH - 1} a "children" array (empty when a leaf; level-${GRAMMAR_MAX_TREE_DEPTH} nodes omit "children").`,
  `- "translationZh": a natural Simplified Chinese translation of the full sentence, 1 to ${GRAMMAR_MAX_TRANSLATION_LENGTH} characters.`,
].join('\n');

const spanRefSchema: JsonSchema = strictObject({
  text: { type: 'string' },
  occurrence: { type: 'integer' },
});

const treeNodeFields = {
  role: { type: 'string', enum: [...GRAMMAR_ROLES] },
  text: { type: 'string' },
  occurrence: { type: 'integer' },
  noteZh: { type: ['string', 'null'] },
};

// Unroll the 4 allowed tree depths explicitly so OpenAI strict JSON schema enforces the depth
// limit without recursive $ref; level-4 nodes omit `children` and Zod normalizes them to `[]`.
const level4NodeSchema: JsonSchema = strictObject(treeNodeFields);
const level3NodeSchema: JsonSchema = strictObject({
  ...treeNodeFields,
  children: { type: 'array', items: level4NodeSchema },
});
const level2NodeSchema: JsonSchema = strictObject({
  ...treeNodeFields,
  children: { type: 'array', items: level3NodeSchema },
});
const level1NodeSchema: JsonSchema = strictObject({
  ...treeNodeFields,
  children: { type: 'array', items: level2NodeSchema },
});

const grammarSchema: JsonSchema = strictObject({
  chunks: { type: 'array', items: { type: 'string' } },
  mainVerbs: { type: 'array', items: spanRefSchema },
  tree: { type: 'array', items: level1NodeSchema },
  translationZh: { type: 'string' },
});

// Shape limits leave room for resolveGrammarAnalysis() to report specific semantic problems on
// repair while still blocking oversized or malformed payloads.
const spanRefAnswer = z.strictObject({
  text: z.string().max(4000),
  occurrence: z.number().int(),
});

const baseNodeAnswerFields = {
  role: z.string().max(60),
  text: z.string().max(4000),
  occurrence: z.number().int(),
  noteZh: z.string().max(200).nullable(),
};

const level4NodeAnswer: z.ZodType<RawTreeNode> = z
  .strictObject(baseNodeAnswerFields)
  .transform((node) => ({ ...node, children: [] }));

const level3NodeAnswer: z.ZodType<RawTreeNode> = z.strictObject({
  ...baseNodeAnswerFields,
  children: z.array(level4NodeAnswer).max(35),
});

const level2NodeAnswer: z.ZodType<RawTreeNode> = z.strictObject({
  ...baseNodeAnswerFields,
  children: z.array(level3NodeAnswer).max(35),
});

const level1NodeAnswer: z.ZodType<RawTreeNode> = z.strictObject({
  ...baseNodeAnswerFields,
  children: z.array(level2NodeAnswer).max(35),
});

const grammarAnswer = z.strictObject({
  chunks: z.array(z.string().max(10_000)).max(20),
  mainVerbs: z.array(spanRefAnswer).max(10),
  tree: z.array(level1NodeAnswer).max(35),
  translationZh: z.string().max(2000),
});

/** Input to build a sentence grammar analysis task. */
export type SentenceGrammarTaskRequest = {
  sentence: string;
  articleId: string;
  ownerId: string;
  config?: AiConfig;
};

/** The task that analyzes one English sentence's grammatical structure and resolves its offsets. */
export function sentenceGrammarTask(
  request: SentenceGrammarTaskRequest,
): ModelTask<SentenceGrammar> {
  const config = request.config ?? aiConfig;
  return {
    usage: {
      kind: 'grammar',
      ownerId: request.ownerId,
      resourceType: 'article',
      resourceId: request.articleId,
    },
    call: config.grammar,
    instructions: grammarInstructions,
    input: JSON.stringify({ sentence: request.sentence }),
    format: { name: 'sentence_grammar', schema: grammarSchema },
    check(answer) {
      const parsed = grammarAnswer.safeParse(answer);
      if (!parsed.success) {
        return { ok: false, problems: [SHAPE_PROBLEM] };
      }
      const resolved = resolveGrammarAnalysis(request.sentence, parsed.data);
      return verdict(resolved.problems, () => {
        if (!resolved.value) {
          throw new Error('Resolved grammar analysis is missing despite having no problems.');
        }
        return resolved.value;
      });
    },
  };
}
