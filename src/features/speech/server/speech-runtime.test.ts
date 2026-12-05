import { beforeEach, describe, expect, it, vi } from 'vitest';
import { speechConfig } from '../../../lib/config/speech-config.ts';

const loadSupertonicMock = vi.hoisted(() => vi.fn());

vi.mock('./supertonic.ts', () => ({
  loadSupertonic: loadSupertonicMock,
}));

import { loadSpeechEngine } from './speech-runtime.ts';

describe('loadSpeechEngine', () => {
  beforeEach(() => {
    loadSupertonicMock.mockReset();
  });

  it('loads Supertonic from an explicit model directory without touching process.env', async () => {
    const fakeEngine = { sampleRate: 44_100, synthesize: vi.fn() };
    loadSupertonicMock.mockResolvedValue(fakeEngine);

    const engine = await loadSpeechEngine(speechConfig, '/local/.models/supertonic-3/abc');

    expect(engine).toBe(fakeEngine);
    expect(loadSupertonicMock).toHaveBeenCalledWith(
      '/local/.models/supertonic-3/abc',
      speechConfig.voice,
      {
        language: speechConfig.language,
        totalSteps: speechConfig.totalSteps,
        speed: speechConfig.speed,
      },
    );
  });

  it('reads MODEL_DIR from the provided environment object', async () => {
    const fakeEngine = { sampleRate: 44_100, synthesize: vi.fn() };
    loadSupertonicMock.mockResolvedValue(fakeEngine);

    await loadSpeechEngine(speechConfig, { MODEL_DIR: '/models/supertonic-3/rev' });

    expect(loadSupertonicMock).toHaveBeenCalledWith(
      '/models/supertonic-3/rev',
      speechConfig.voice,
      expect.objectContaining({ language: speechConfig.language }),
    );
  });

  it('rejects when neither a model directory nor MODEL_DIR is set', async () => {
    await expect(loadSpeechEngine(speechConfig, {})).rejects.toThrow(/MODEL_DIR is not set/);
    await expect(loadSpeechEngine(speechConfig, '')).rejects.toThrow(/MODEL_DIR is not set/);
    expect(loadSupertonicMock).not.toHaveBeenCalled();
  });
});
