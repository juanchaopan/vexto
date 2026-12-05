import { describe, expect, it } from 'vitest';
import { ApiError } from '../../../lib/api/errors.ts';
import {
  grammarRefreshPath,
  grammarSentencePath,
  refreshGrammarRequest,
} from './grammar-request.ts';

const articleId = '0b5f8a2e-3c1d-4e6f-8a9b-1c2d3e4f5a6b';
const analysisId = '9d4e3f2a-1b0c-4d5e-8f7a-6b5c4d3e2f1a';
const operationId = '3e4f5a6b-7c8d-4e9f-8a0b-1c2d3e4f5a6b';

describe('grammarSentencePath', () => {
  it('parses valid UUID articleId and non-negative 32-bit integer sentenceIndex', () => {
    expect(grammarSentencePath({ id: articleId, index: '0' })).toEqual({
      articleId,
      sentenceIndex: 0,
    });
    expect(grammarSentencePath({ id: articleId, index: '42' })).toEqual({
      articleId,
      sentenceIndex: 42,
    });
    expect(grammarSentencePath({ id: articleId, index: '2147483647' })).toEqual({
      articleId,
      sentenceIndex: 2_147_483_647,
    });
  });

  it('throws 404 NOT_FOUND when articleId is not a UUID', () => {
    expect(() => grammarSentencePath({ id: 'not-a-uuid', index: '0' })).toThrow(ApiError);
    try {
      grammarSentencePath({ id: 'not-a-uuid', index: '0' });
    } catch (error) {
      expect(error).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    }
  });

  it('throws 422 INVALID_INPUT when sentenceIndex is negative, leading-zero, non-integer, or out of 32-bit range', () => {
    for (const bad of ['-1', '01', '1.5', 'abc', '', '+1', ' 0', '2147483648', '99999999999']) {
      try {
        grammarSentencePath({ id: articleId, index: bad });
        expect.unreachable(`expected ${JSON.stringify(bad)} to be rejected`);
      } catch (error) {
        expect(error).toMatchObject({ code: 'INVALID_INPUT', status: 422 });
      }
    }
  });
});

describe('grammarRefreshPath', () => {
  it('parses valid articleId, sentenceIndex and analysisId', () => {
    expect(grammarRefreshPath({ id: articleId, index: '3', analysisId })).toEqual({
      articleId,
      sentenceIndex: 3,
      analysisId,
    });
  });

  it('throws 404 NOT_FOUND when analysisId or articleId is not a UUID', () => {
    for (const params of [
      { id: 'bad', index: '0', analysisId },
      { id: articleId, index: '0', analysisId: 'not-a-uuid' },
    ]) {
      try {
        grammarRefreshPath(params);
        expect.unreachable('expected NOT_FOUND');
      } catch (error) {
        expect(error).toMatchObject({ code: 'NOT_FOUND', status: 404 });
      }
    }
  });

  it('throws 422 INVALID_INPUT when sentenceIndex is invalid', () => {
    try {
      grammarRefreshPath({ id: articleId, index: '-2', analysisId });
      expect.unreachable('expected INVALID_INPUT');
    } catch (error) {
      expect(error).toMatchObject({ code: 'INVALID_INPUT', status: 422 });
    }
  });
});

describe('refreshGrammarRequest', () => {
  it('accepts a strict object with a UUID operationId and rejects missing, invalid or extra fields', () => {
    expect(refreshGrammarRequest.safeParse({ operationId }).success).toBe(true);
    expect(refreshGrammarRequest.safeParse({}).success).toBe(false);
    expect(refreshGrammarRequest.safeParse({ operationId: 'bad' }).success).toBe(false);
    expect(refreshGrammarRequest.safeParse({ operationId, extra: true }).success).toBe(false);
  });
});
