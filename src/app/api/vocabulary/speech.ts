import { after } from 'next/server';
import { preSynthesizeSpeechItems } from '../../../features/playback/index.ts';
import type { VocabularySpeechHooks } from '../../../features/vocabulary/index.ts';

/**
 * Wires background speech pre-synthesis through Next.js `after()` so the vocabulary feature stays
 * decoupled from playback and `next/server`.
 */
export function vocabularySpeechHooks(ownerId: string): VocabularySpeechHooks {
  return {
    preSynthesize(items) {
      after(() =>
        preSynthesizeSpeechItems({
          ownerId,
          items: items.map((item) => ({
            text: item.text,
            usageKind: item.kind === 'word' ? 'word_tts' : 'example_tts',
          })),
        }),
      );
    },
  };
}
