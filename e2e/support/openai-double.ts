// The stand-in for OpenAI the end-to-end run points the application at (OPENAI_BASE_URL), since
// the built application runs as its own process where MSW cannot reach it and the tests must
// never call the real service. It answers `POST /v1/responses` like the Responses API, by the name
// of the structured output the request asks for:
//   - a lookup gets the prototype's explanation of the word when it has one and a plain made-up
//     one otherwise;
//   - a new example request gets a new sentence each time;
//   - the same-meaning check of a save names the saved meaning that is written like the new one
//     or is one of the prototype's two meanings of `resilient`, or none;
//   - the Translate options of a save get three fixed wrong meanings;
//   - a Speak homophone check matches known homophone pairs and rejects everything else;
//   - a sentence grammar analysis returns the prototype's confirmed tree for the demo sentence and
//     a deterministic (versioned on repeat calls) valid grammar analysis for any other sentence.
// It also answers `POST /v1/audio/transcriptions` from marker text carried inside the uploaded
// audio bytes (`transcript:<text>`, `transcript-blank`, or a default `Resilient.`).
// `GET /health` tells Playwright it is up.
// Usage: node e2e/support/openai-double.ts <port>
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fixedGrammarOutput } from '../../src/features/grammar/testing.ts';
import { normalizeSpokenText } from '../../src/features/review/domain/speak.ts';

type Explanation = {
  lemma: string;
  pos: string;
  meaningZh: string;
  examples: string[];
  acceptedForms: string[];
};

// The explanations the confirmed prototype shows (.docs/design/screens, screens 21–27).
const KNOWN: Record<string, Explanation> = {
  resilient: {
    lemma: 'resilient',
    pos: 'adjective',
    meaningZh: '有韧性的；经得起损耗的',
    examples: [
      'The new coating keeps the camera resilient in harsh desert conditions.',
      'Resilient materials return to their shape after being bent or pressed.',
    ],
    acceptedForms: ['resilient'],
  },
  coating: {
    lemma: 'coating',
    pos: 'noun',
    meaningZh: '涂层；覆盖层',
    examples: [
      'A thin coating of wax protects the wooden table from water.',
      'The coating on the lens reduces glare in bright sunlight.',
    ],
    acceptedForms: ['coating', 'coatings'],
  },
  adapt: {
    lemma: 'adapt',
    pos: 'verb',
    meaningZh: '使适应；调整',
    examples: [
      'Teams often adapt their plans when the weather changes suddenly.',
      'The cooks had to adapt the recipe for a much smaller oven.',
    ],
    acceptedForms: ['adapt', 'adapts', 'adapted', 'adapting'],
  },
  dust: {
    lemma: 'dust',
    pos: 'noun',
    meaningZh: '灰尘；尘土',
    examples: [
      'A layer of dust covered the old piano in the attic.',
      'Wind carried red dust across the dry fields all afternoon.',
    ],
    acceptedForms: ['dust'],
  },
  sticky: {
    lemma: 'sticky',
    pos: 'adjective',
    meaningZh: '黏的；黏性的',
    examples: [
      'The jam left a sticky mark on the kitchen table.',
      'Warm, sticky air made the long walk feel even longer.',
    ],
    acceptedForms: ['sticky'],
  },
  flexible: {
    lemma: 'flexible',
    pos: 'adjective',
    meaningZh: '灵活的；可弯曲的',
    examples: [
      'Thin rubber keeps the gloves flexible in freezing weather.',
      'A flexible schedule lets the team test new ideas quickly.',
    ],
    acceptedForms: ['flexible'],
  },
};

// The confirmed prototype's grammar analysis for sentence 2 of DEMO_ARTICLES[0]
// (.docs/design/screens, screens 83–84 and 87–90). Always returned deterministically so screen
// comparisons stay pixel-identical across runs and browsers.
const DEMO_GRAMMAR_SENTENCE =
  "While the helmet of a pressure suit protects the astronaut's head, the gloves, designed to keep fingers flexible, often limit how long a spacewalk can last.";

const DEMO_GRAMMAR_ANALYSIS = {
  chunks: [
    'While the helmet of a pressure suit',
    "protects the astronaut's head,",
    'the gloves,',
    'designed to keep fingers flexible,',
    'often limit',
    'how long a spacewalk can last.',
  ],
  mainVerbs: [{ text: 'limit', occurrence: 1 }],
  tree: [
    {
      role: '状语从句',
      text: "While the helmet of a pressure suit protects the astronaut's head",
      occurrence: 1,
      noteZh: '说明背景，与主句形成对比',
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
              noteZh: '修饰 the helmet',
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
          noteZh: '修饰 the gloves，说明手套的用途',
          children: [
            {
              role: '不定式短语',
              text: 'to keep fingers flexible',
              occurrence: 1,
              noteZh: '说明 designed 的目的',
              children: [],
            },
          ],
        },
      ],
    },
    {
      role: '状语',
      text: 'often',
      occurrence: 1,
      noteZh: '修饰 limit',
      children: [],
    },
    {
      role: '谓语动词',
      text: 'limit',
      occurrence: 1,
      noteZh: '主句的谓语',
      children: [],
    },
    {
      role: '名词性从句',
      text: 'how long a spacewalk can last',
      occurrence: 1,
      noteZh: '作 limit 的宾语',
      children: [],
    },
  ],
  translationZh:
    '压力服的头盔保护着宇航员的头部，而为了让手指保持灵活而设计的手套，却常常限制了一次太空行走能持续多久。',
};

const grammarCalls = new Map<string, number>();

/**
 * Meanings that count as the same: the saved `resilient` of the demo account and the one its
 * lookup explains, so saving the lookup offers to replace the saved word (screen 29).
 */
const SAME_MEANINGS = [['有适应力的；能迅速恢复的', '有韧性的；经得起损耗的']];

function sameMeaning(saved: string, explained: string | undefined): boolean {
  return (
    saved === explained ||
    SAME_MEANINGS.some((group) => group.includes(saved) && group.includes(explained ?? ''))
  );
}

/** The wrong Translate options of every saved word. */
const DISTRACTORS = ['迅速消失的', '令人厌烦的', '非常昂贵的'];

/** Homophone groups the Speak homophone check accepts in end-to-end tests. */
const HOMOPHONES = [
  ['c', 'see', 'sea'],
  ['current', 'currant'],
  ['fishing resistant', 'phishing resistant'],
  ['flower', 'flour'],
  ['night', 'knight'],
  ['4', 'four', 'for'],
  ['2', 'to', 'too', 'two'],
];

function matchedHomophone(heard: string, acceptable: readonly string[]): string | undefined {
  const spoken = normalizeSpokenText(heard);
  if (!spoken) {
    return undefined;
  }
  return acceptable.find((form) => {
    const target = normalizeSpokenText(form);
    return (
      target === spoken ||
      HOMOPHONES.some((group) => group.includes(spoken) && group.includes(target))
    );
  });
}

function madeUp(selection: string): Explanation {
  const word = selection.toLowerCase();
  return {
    lemma: word,
    pos: 'phrase',
    meaningZh: '所选词语在当前句子中的含义',
    examples: [
      `In this situation, ${word} is a useful word to remember.`,
      `Teachers often explain ${word} with a short story about daily life.`,
    ],
    acceptedForms: [word],
  };
}

let examples = 0;

type Request = {
  model: string;
  input: { content: string }[];
  text: { format: { name: string } };
};

type Data = Record<string, unknown>;

const answers: Record<string, (data: Data) => unknown> = {
  new_example(data) {
    examples += 1;
    const form = (data.acceptedForms as string[] | undefined)?.[0] ?? 'word';
    return {
      example: `Story ${examples} shows how a ${form} idea can help people every single day.`,
    };
  },
  meaning_match(data) {
    const word = data.word as { meaningZh?: string } | undefined;
    const saved = (data.savedMeanings as { number: number; meaningZh: string }[] | undefined) ?? [];
    return {
      sameMeaning: saved.find((one) => sameMeaning(one.meaningZh, word?.meaningZh))?.number ?? 0,
    };
  },
  translation_options: () => ({ distractors: DISTRACTORS }),
  homophone_check(data) {
    const heard = String(data.heard ?? '');
    const acceptable = (data.acceptable as string[] | undefined) ?? [];
    const matched = matchedHomophone(heard, acceptable);
    const bestCandidate = matched ?? acceptable[0] ?? 'target';
    const heardText = normalizeSpokenText(heard) || 'heard';
    const candidateText = normalizeSpokenText(bestCandidate) || 'target';
    return matched
      ? {
          heardIpa: `/${heardText}/`,
          bestCandidate,
          candidateIpa: `/${heardText}/`,
          reason: 'Exact homophone.',
          match: true,
        }
      : {
          heardIpa: `/${heardText}/`,
          bestCandidate,
          candidateIpa: `/${candidateText}/`,
          reason: 'Different pronunciation.',
          match: false,
        };
  },
  sentence_grammar(data) {
    const sentence = String(data.sentence ?? '');
    if (sentence === DEMO_GRAMMAR_SENTENCE) {
      return DEMO_GRAMMAR_ANALYSIS;
    }
    const count = (grammarCalls.get(sentence) ?? 0) + 1;
    grammarCalls.set(sentence, count);
    const translation =
      count === 1
        ? '这是该英文句子的自然中文翻译。'
        : `这是该英文句子的自然中文翻译（已刷新第 ${count} 版）。`;
    return fixedGrammarOutput(sentence, translation);
  },
};

function answerOf(request: Request): unknown {
  const data = JSON.parse(request.input[0]?.content ?? '{}') as Data;
  const answer = answers[request.text.format.name];
  if (answer) {
    return answer(data);
  }
  const selection = String(data.selection ?? '');
  return KNOWN[selection.toLowerCase()] ?? madeUp(selection);
}

function responseOf(request: Request) {
  return {
    id: `resp_${randomUUID()}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: request.model,
    output: [
      {
        type: 'message',
        id: `msg_${randomUUID()}`,
        status: 'completed',
        role: 'assistant',
        content: [
          { type: 'output_text', text: JSON.stringify(answerOf(request)), annotations: [] },
        ],
      },
    ],
    usage: {
      input_tokens: 600,
      output_tokens: 120,
      total_tokens: 720,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
}

async function bodyBufferOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function transcriptionOf(request: IncomingMessage) {
  const buffer = await bodyBufferOf(request);
  const contentType = request.headers['content-type'] ?? '';
  const form = await new Response(new Uint8Array(buffer), {
    headers: { 'content-type': contentType },
  }).formData();
  const file = form.get('file');
  const raw = file instanceof Blob ? await file.text() : '';
  if (raw.trim().length === 0 || raw.includes('transcript-blank')) {
    return { text: '', languages: [] as string[], usage: { type: 'duration', seconds: 1.2 } };
  }
  const marked = /transcript:([^\r\n]+)/.exec(raw);
  return {
    text: marked ? marked[1].trim() : 'Resilient.',
    languages: ['en'],
    usage: { type: 'duration', seconds: 1.8 },
  };
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'x-request-id': `req_${randomUUID()}`,
  });
  response.end(JSON.stringify(body));
}

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port <= 0) {
  console.error('Usage: node e2e/support/openai-double.ts <port>');
  process.exit(1);
}

createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    send(response, 200, { status: 'ok' });
    return;
  }
  if (request.method === 'POST' && request.url === '/v1/audio/transcriptions') {
    transcriptionOf(request)
      .then((result) => send(response, 200, result))
      .catch(() => send(response, 400, { error: { message: 'The request is not multipart.' } }));
    return;
  }
  if (request.method !== 'POST' || request.url !== '/v1/responses') {
    send(response, 404, { error: { message: 'Not found.' } });
    return;
  }
  bodyBufferOf(request)
    .then((buffer) =>
      send(response, 200, responseOf(JSON.parse(buffer.toString('utf8')) as Request)),
    )
    .catch(() => send(response, 400, { error: { message: 'The request is not JSON.' } }));
}).listen(port, '127.0.0.1');
