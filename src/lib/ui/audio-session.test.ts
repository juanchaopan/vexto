import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAudioSessionType } from './audio-session.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('setAudioSessionType', () => {
  it('updates navigator.audioSession.type when the AudioSession API is available', () => {
    const audioSession = { type: 'play-and-record' };
    vi.stubGlobal('navigator', { audioSession });

    setAudioSessionType('playback');
    expect(audioSession.type).toBe('playback');

    setAudioSessionType('auto');
    expect(audioSession.type).toBe('auto');
  });

  it('no-ops cleanly when navigator or navigator.audioSession is absent or null', () => {
    vi.stubGlobal('navigator', undefined);
    expect(() => setAudioSessionType('playback')).not.toThrow();

    vi.stubGlobal('navigator', {});
    expect(() => setAudioSessionType('playback')).not.toThrow();

    vi.stubGlobal('navigator', { audioSession: null });
    expect(() => setAudioSessionType('playback')).not.toThrow();
  });

  it('swallows exceptions thrown by the audioSession getter or type setter', () => {
    vi.stubGlobal('navigator', {
      audioSession: {
        get type() {
          return 'auto';
        },
        set type(_value: string) {
          throw new TypeError('AudioSession type cannot be changed');
        },
      },
    });
    expect(() => setAudioSessionType('playback')).not.toThrow();

    vi.stubGlobal('navigator', {
      get audioSession() {
        throw new Error('Blocked');
      },
    });
    expect(() => setAudioSessionType('auto')).not.toThrow();
  });
});
