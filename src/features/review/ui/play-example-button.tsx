'use client';

// The Play example button shared by Spell and Speak review prompts: plays the full example
// audio requested by card and example IDs only, without exposing the hidden word or example text.
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import type { Speech } from '../../../lib/ui/speech-audio.ts';

export type PlayExampleButtonProps = {
  speech: Speech;
  cardId: string;
  exampleId?: string;
  disabled?: boolean;
  onBeforePlay?: () => void;
};

export function PlayExampleButton({
  speech,
  cardId,
  exampleId,
  disabled = false,
  onBeforePlay,
}: PlayExampleButtonProps) {
  const generating = speech.pending !== null;
  return (
    <Button
      disabled={disabled}
      aria-label={generating ? 'Generating example audio' : 'Play the full example'}
      aria-busy={generating || undefined}
      onClick={() => {
        if (!generating && !disabled && exampleId) {
          onBeforePlay?.();
          speech.play('example', { kind: 'card-example', cardId, exampleId });
        }
      }}
    >
      <Icon name={generating ? 'loader-circle' : 'volume-2'} spin={generating} />
      Play example
    </Button>
  );
}
