import { describe, expect, it } from 'vitest';
import {
  cardState,
  FINAL_ROUND,
  newCardProgress,
  newProgress,
  roundLabel,
  type CardProgress,
} from './review-progress.ts';

const COMPLETE = { round: FINAL_ROUND, dueAt: null };
const DUE_SOON = '2026-12-06T01:00:00.000Z';

function progressWith(overrides: Partial<CardProgress> = {}): CardProgress {
  return { ...newCardProgress(), ...overrides };
}

describe('newProgress', () => {
  it('starts a mode at round 0 with no due time', () => {
    expect(newProgress()).toEqual({ round: 0, dueAt: null });
  });
});

describe('newCardProgress', () => {
  it('starts every mode at round 0 with no due time', () => {
    expect(newCardProgress()).toEqual({
      speak: { round: 0, dueAt: null },
      spell: { round: 0, dueAt: null },
      translate: { round: 0, dueAt: null },
    });
  });
});

describe('cardState', () => {
  it('returns new when all three modes are unanswered', () => {
    expect(cardState(newCardProgress())).toBe('new');
  });

  it('returns new when translate is skipped and the other modes are unanswered', () => {
    expect(cardState(progressWith({ translate: COMPLETE }))).toBe('new');
  });

  it('returns new when two modes are skipped and one mode is unanswered', () => {
    expect(cardState(progressWith({ speak: COMPLETE, translate: COMPLETE }))).toBe('new');
  });

  it('returns new when one mode is complete and the remaining two are untouched', () => {
    expect(cardState(progressWith({ speak: COMPLETE }))).toBe('new');
  });

  it('returns ongoing when a mode was answered incorrectly at round 0 with a due time', () => {
    expect(cardState(progressWith({ spell: { round: 0, dueAt: DUE_SOON } }))).toBe('ongoing');
    expect(
      cardState(progressWith({ translate: COMPLETE, speak: { round: 0, dueAt: DUE_SOON } })),
    ).toBe('ongoing');
  });

  it('returns ongoing when a mode has advanced to a middle round', () => {
    expect(cardState(progressWith({ speak: { round: 1, dueAt: DUE_SOON } }))).toBe('ongoing');
    expect(
      cardState(progressWith({ translate: COMPLETE, spell: { round: 3, dueAt: DUE_SOON } })),
    ).toBe('ongoing');
  });

  it('returns archived when all three modes reach the final round', () => {
    expect(
      cardState({
        speak: COMPLETE,
        spell: COMPLETE,
        translate: COMPLETE,
      }),
    ).toBe('archived');
  });
});

describe('roundLabel', () => {
  it('names the round of the next answer, one more than the progress round', () => {
    expect(roundLabel(0)).toBe('Round 1');
    expect(roundLabel(6)).toBe('Round 7');
  });

  it('says Complete at the final round', () => {
    expect(roundLabel(FINAL_ROUND)).toBe('Complete');
  });
});
