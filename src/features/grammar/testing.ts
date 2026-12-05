// Test kit for sentence grammar analysis. Only test files import this module.
//
// - grammarAnswers: default `sentence_grammar` answer for the lookup feature's openAiDouble(),
//   synthesized dynamically from the requested sentence so any English sentence gets a valid
//   strict-schema payload.
// - fixedGrammarOutput(): builds a valid raw AI grammar output for any English sentence, matching
//   the OpenAI strict JSON schema (level-4 nodes omit `children`).
// - DEMO_GRAMMAR_SENTENCE / demoGrammarRawOutput / demoRefreshedGrammarRawOutput: realistic
//   multi-clause fixtures for integration, security and UI tests.

/** Realistic complex English sentence used across grammar fixtures and integration tests. */
export const DEMO_GRAMMAR_SENTENCE = 'Engineers built a rover that collects soil samples on Mars.';

/** Valid raw AI output for DEMO_GRAMMAR_SENTENCE (matching OpenAI strict JSON schema). */
export const demoGrammarRawOutput = {
  chunks: ['Engineers built a rover', 'that collects soil samples', 'on Mars.'],
  mainVerbs: [{ text: 'built', occurrence: 1 }],
  tree: [
    { role: '主语', text: 'Engineers', occurrence: 1, noteZh: null, children: [] },
    { role: '谓语动词', text: 'built', occurrence: 1, noteZh: '主句核心动词', children: [] },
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
              children: [],
            },
          ],
        },
      ],
    },
  ],
  translationZh: '工程师们制造了一台在火星上采集土壤样本的探测车。',
};

/** Distinct valid raw AI output returned on refresh for DEMO_GRAMMAR_SENTENCE. */
export const demoRefreshedGrammarRawOutput = {
  chunks: ['Engineers', 'built a rover', 'that collects soil samples on Mars.'],
  mainVerbs: [{ text: 'built', occurrence: 1 }],
  tree: [
    { role: '主语', text: 'Engineers', occurrence: 1, noteZh: '动作发出者', children: [] },
    { role: '谓语动词', text: 'built', occurrence: 1, noteZh: '过去式主谓', children: [] },
    {
      role: '宾语',
      text: 'a rover that collects soil samples on Mars',
      occurrence: 1,
      noteZh: '含后置定语从句',
      children: [
        {
          role: '定语从句',
          text: 'that collects soil samples on Mars',
          occurrence: 1,
          noteZh: '限定说明 rover',
          children: [],
        },
      ],
    },
  ],
  translationZh: '工程师建造了一辆能够在火星采集土壤样本的探测车。',
};

function occurrenceAt(sentence: string, span: string, targetOffset: number): number {
  let count = 0;
  let from = 0;
  while (from <= targetOffset) {
    const found = sentence.indexOf(span, from);
    if (found === -1) {
      break;
    }
    count += 1;
    if (found === targetOffset) {
      return count;
    }
    from = found + 1;
  }
  return 1;
}

/**
 * Builds a valid raw AI grammar payload for any non-empty English sentence, using exact slices of
 * `sentence` and accurate 1-based occurrences so it always passes `resolveGrammarAnalysis()`.
 */
export function fixedGrammarOutput(
  sentence: string,
  translationZh = '这是该英文句子的自然中文翻译。',
) {
  const trimmed = sentence.trim();
  const tokens = [...trimmed.matchAll(/\S+/gu)].map((match) => ({
    text: match[0],
    offset: match.index + sentence.indexOf(trimmed),
  }));
  if (tokens.length < 3) {
    const only = tokens[0] ?? { text: trimmed, offset: 0 };
    return {
      chunks: [trimmed],
      mainVerbs: [{ text: only.text, occurrence: 1 }],
      tree: [{ role: '谓语动词', text: only.text, occurrence: 1, noteZh: null, children: [] }],
      translationZh,
    };
  }
  const first = tokens[0];
  const verb = tokens[1];
  const restStart = tokens[2].offset;
  const restEnd = tokens[tokens.length - 1].offset + tokens[tokens.length - 1].text.length;
  const restText = sentence.slice(restStart, restEnd);
  const verbOccurrence = occurrenceAt(sentence, verb.text, verb.offset);
  const restOccurrence = occurrenceAt(sentence, restText, restStart);
  return {
    chunks: [sentence.slice(first.offset, verb.offset + verb.text.length), restText],
    mainVerbs: [{ text: verb.text, occurrence: verbOccurrence }],
    tree: [
      { role: '主语', text: first.text, occurrence: 1, noteZh: null, children: [] },
      {
        role: '谓语动词',
        text: verb.text,
        occurrence: verbOccurrence,
        noteZh: '主句谓语',
        children: [],
      },
      {
        role: '宾语',
        text: restText,
        occurrence: restOccurrence,
        noteZh: null,
        children: [],
      },
    ],
    translationZh,
  };
}

/** Default `sentence_grammar` answer for `openAiDouble({ defaults: grammarAnswers })`. */
export const grammarAnswers: Record<string, (data: Record<string, unknown>) => unknown> = {
  sentence_grammar(data) {
    const sentence = String(data.sentence ?? '');
    if (sentence === DEMO_GRAMMAR_SENTENCE) {
      return demoGrammarRawOutput;
    }
    return fixedGrammarOutput(sentence);
  },
};
