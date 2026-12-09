// Unit tests for the review result row formatting across modes and outcomes.
import { describe, expect, it } from 'vitest';
import { CHANGED_ELSEWHERE } from '../../../lib/ui/messages.ts';
import { COULD_NOT_HEAR, NOT_SAVED, resultRow } from './review-question.tsx';

describe('resultRow', () => {
  it('shows the target answer on a correct Speak result row for intermediate and final rounds', () => {
    expect(
      resultRow(
        {
          kind: 'answered',
          result: { result: 'correct', answer: 'resilient', round: 3, dueAt: null },
        },
        'speak',
      ),
    ).toEqual({ tone: 'plain', text: 'Correct · resilient · Next review in 4 days' });

    expect(
      resultRow(
        {
          kind: 'answered',
          result: { result: 'correct', answer: 'take into account', round: 7, dueAt: null },
        },
        'speak',
      ),
    ).toEqual({ tone: 'plain', text: 'Correct · take into account · Complete' });
  });

  it.each(['spell', 'translate'] as const)(
    'omits the answer on a correct %s result row for intermediate and final rounds',
    (mode) => {
      expect(
        resultRow(
          {
            kind: 'answered',
            result: { result: 'correct', answer: 'resilient', round: 3, dueAt: null },
          },
          mode,
        ),
      ).toEqual({ tone: 'plain', text: 'Correct · Next review in 4 days' });

      expect(
        resultRow(
          {
            kind: 'answered',
            result: { result: 'correct', answer: 'resilient', round: 7, dueAt: null },
          },
          mode,
        ),
      ).toEqual({ tone: 'plain', text: 'Correct · Complete' });
    },
  );

  it('keeps incorrect, invalid, offline, and changed result rows unchanged', () => {
    expect(
      resultRow(
        {
          kind: 'answered',
          result: { result: 'incorrect', answer: 'resilient', round: 1, dueAt: null },
        },
        'speak',
      ),
    ).toEqual({ tone: 'plain', text: 'resilient · Try again in 10 mins' });
    expect(resultRow({ kind: 'invalid' }, 'speak')).toEqual({
      tone: 'warn',
      text: COULD_NOT_HEAR,
    });
    expect(resultRow({ kind: 'offline' }, 'speak')).toEqual({ tone: 'error', text: NOT_SAVED });
    expect(resultRow({ kind: 'changed' }, 'speak')).toEqual({
      tone: 'warn',
      text: CHANGED_ELSEWHERE,
    });
  });
});
