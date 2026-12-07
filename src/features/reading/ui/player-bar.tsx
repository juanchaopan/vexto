'use client';

// The player fixed at the bottom of the reader (.docs/design/screens.md, 阅读页上有什么): play or
// pause, previous and next sentence buttons framing `<title> · <sentence>/<count>` over the
// progress slider, the speed button and, during a continuous play, the next article button. When
// the browser refused to start the audio, Tap to continue takes the place of the play button,
// sentence navigation buttons and slider. The player is a named region, so screen readers can jump
// to it from anywhere in the article. It is the screen's bottom bar, so the lookup explanation
// sits just above it.
import { useRef, type RefObject } from 'react';
import { useBottomBar } from '../../../lib/ui/bottom-bar.ts';
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import { blurOnPointerClick } from '../../../lib/ui/keyboard.ts';
import { choiceRowClass, Popover, PopoverTitle, usePopover } from '../../../lib/ui/popover.tsx';
import { sentenceNavAvailability } from '../domain/reading.ts';
import { advance, resume, seek, setSpeed, stepSentence, toggle } from './player.ts';
import { isPlaying, playButtonLabel, speedText, SPEEDS, usePlayerStore } from './player-store.ts';

export type PlayerBarProps = {
  title: string;
  sentenceCount: number;
  /** The sentence to show; the player's own when it holds this article. */
  sentence: number;
  /** Whether the player holds this article. */
  current: boolean;
  /** Optional ref assigned to the speed button so keyboard shortcuts can open its popover. */
  speedTriggerRef?: RefObject<HTMLButtonElement | null>;
};

function SpeedControl({ triggerRef }: { triggerRef?: RefObject<HTMLButtonElement | null> }) {
  const speed = usePlayerStore((state) => state.speed);
  const localAnchor = useRef<HTMLButtonElement>(null);
  const anchor = triggerRef ?? localAnchor;
  const { open, toggle: toggleOpen, close } = usePopover(anchor);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="inline-flex min-h-11 min-w-11 flex-none items-center justify-center rounded border border-line bg-linear-to-b from-surface to-page px-1.5 py-1 text-xs font-medium"
        aria-label={`Playback speed, ${speedText(speed)}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggleOpen}
      >
        {speedText(speed)}
      </button>
      {open ? (
        <Popover anchor={anchor} label="Playback speed" width={200} onClose={close}>
          <PopoverTitle title="Speed" closeLabel="Close speed" onClose={() => close()} />
          <div className="mt-[3px] mb-[9px] grid">
            {SPEEDS.map((value) => (
              <label key={value} className={choiceRowClass}>
                <input
                  type="radio"
                  name="playback-speed"
                  checked={value === speed}
                  onChange={() => {
                    setSpeed(value);
                    close();
                  }}
                />
                <span>{speedText(value)}</span>
              </label>
            ))}
          </div>
        </Popover>
      ) : null}
    </>
  );
}

type SentenceProgressProps = {
  title: string;
  sentence: number;
  sentenceCount: number;
  current: boolean;
  previousDisabled: boolean;
  nextDisabled: boolean;
};

function SentenceProgress({
  title,
  sentence,
  sentenceCount,
  current,
  previousDisabled,
  nextDisabled,
}: SentenceProgressProps) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-0">
      <Button
        variant="flat"
        shape="icon"
        aria-label="Previous sentence"
        disabled={previousDisabled}
        onClick={(event) => {
          blurOnPointerClick(event);
          if (current) {
            stepSentence(-1);
          }
        }}
      >
        <Icon name="chevron-left" />
      </Button>
      <div className="min-w-0 flex-1">
        <span className="flex items-baseline gap-[3px] text-[10px] text-muted">
          <span className="min-w-0 truncate">{title}</span>{' '}
          <span className="flex-none whitespace-nowrap">
            · {sentence + 1}/{sentenceCount}
          </span>
        </span>
        <input
          type="range"
          aria-label="Article progress"
          min={0}
          max={Math.max(0, sentenceCount - 1)}
          value={sentence}
          onChange={(event) => seek(Number(event.target.value))}
          className="m-0 h-7 w-full accent-accent"
        />
      </div>
      <Button
        variant="flat"
        shape="icon"
        aria-label="Next sentence"
        disabled={nextDisabled}
        onClick={(event) => {
          blurOnPointerClick(event);
          if (current) {
            stepSentence(1);
          }
        }}
      >
        <Icon name="chevron-right" />
      </Button>
    </div>
  );
}

export function PlayerBar({
  title,
  sentenceCount,
  sentence,
  current,
  speedTriggerRef,
}: PlayerBarProps) {
  const status = usePlayerStore((state) => (current ? state.status : 'idle'));
  const started = usePlayerStore((state) => current && state.started);
  const queued = usePlayerStore(
    (state) =>
      current && state.queue !== null && state.queue[state.queueIndex] === state.article?.id,
  );
  const playing = isPlaying(status);
  const nav = sentenceNavAvailability(sentence, sentenceCount, queued);
  const bar = useRef<HTMLElement>(null);
  useBottomBar(bar);
  return (
    <section
      ref={bar}
      aria-label="Article player"
      className="sticky bottom-0 z-[5] flex min-h-[58px] items-center gap-[2px] border-t border-line bg-surface px-[5px] pt-2 pb-[calc(8px+env(safe-area-inset-bottom))]"
    >
      {status === 'blocked' ? (
        <Button variant="primary" className="flex-1" onClick={resume}>
          Tap to continue
        </Button>
      ) : (
        <>
          <Button
            variant="primary"
            shape="icon"
            aria-label={playButtonLabel(status, started)}
            onClick={(event) => {
              blurOnPointerClick(event);
              toggle();
            }}
          >
            <Icon name={playing ? 'pause' : 'play'} />
          </Button>
          <SentenceProgress
            title={title}
            sentence={sentence}
            sentenceCount={sentenceCount}
            current={current}
            previousDisabled={!nav.previous}
            nextDisabled={!nav.next}
          />
        </>
      )}
      <SpeedControl triggerRef={speedTriggerRef} />
      {queued ? (
        <Button
          variant="flat"
          shape="icon"
          aria-label="Next article"
          onClick={() => void advance()}
        >
          <Icon name="skip-forward" />
        </Button>
      ) : null}
    </section>
  );
}
