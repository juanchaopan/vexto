// Browser audio session routing (.docs/design/rules.md, Speak): on browsers supporting the
// AudioSession API (such as iOS Safari 16.4+), media playback requests `'playback'` so audio
// routes through the main speaker at normal media volume instead of staying in low-volume
// telephony routing after microphone capture, and microphone capture switches back to `'auto'`
// before calling `getUserMedia`.

export type AudioSessionType = 'auto' | 'playback';

type NavigatorAudioSession = {
  type: string;
};

type NavigatorWithAudioSession = Navigator & {
  audioSession?: NavigatorAudioSession;
};

/**
 * Sets `navigator.audioSession.type` when supported by the browser, silently ignoring browsers
 * without the AudioSession API or platforms that reject the assignment.
 */
export function setAudioSessionType(type: AudioSessionType): void {
  if (typeof navigator === 'undefined' || !('audioSession' in navigator)) {
    return;
  }
  try {
    const session = (navigator as NavigatorWithAudioSession).audioSession;
    if (typeof session === 'object' && session !== null) {
      session.type = type;
    }
  } catch {
    // Ignore unsupported or read-only AudioSession implementations.
  }
}
