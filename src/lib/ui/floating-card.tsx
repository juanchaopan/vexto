'use client';

// Shared bottom-anchored floating card host and frame used by both lookup explanations and
// sentence grammar cards (.docs/design/screens.md, 查词浮窗 and 句子语法分析). Enforces the
// common height cap (bottom above the player bar or screen bottom, top up to 16 px below the
// visible top bar), keeps the header fixed when content overflows, and shows a 3 px scroll
// indicator plus subtle top/bottom clip shadows only while overflowing.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useBottomBarHeight } from './bottom-bar.ts';
import { Button } from './button.tsx';
import { Icon } from './icon.tsx';
import { hasOpenModalOrPopover } from './keyboard.ts';

const SCREEN_GAP_PX = 16;
const MIN_FLOAT_HEIGHT_PX = 120;
const MIN_THUMB_HEIGHT_PX = 24;
const THUMB_INSET_PX = 4;

/** What pressing does not count as pressing blank space outside a floating card. */
export const KEEPS_FLOATING_CARD =
  '[data-lookup-layer],[data-grammar-layer],[data-lookup-text],button,input,select,textarea,a,label,dialog,[role="dialog"]';

function measureMaxHeight(host: HTMLElement, barHeight: number): number {
  const isFixed = getComputedStyle(host).position === 'fixed';
  const gap = isFixed
    ? Math.max(0, window.innerHeight - host.getBoundingClientRect().bottom)
    : barHeight + SCREEN_GAP_PX;
  const topBar = document.querySelector<HTMLElement>('[data-top-bar]');
  const topBarBottom = topBar ? topBar.getBoundingClientRect().bottom : 0;
  const top = Math.max(0, topBarBottom) + SCREEN_GAP_PX;
  return Math.max(MIN_FLOAT_HEIGHT_PX, Math.floor(window.innerHeight - gap - top));
}

export type FloatingCardHostProps = {
  /** Stacking z-index Tailwind class (e.g. `z-20` for lookup, `z-[19]` for grammar underneath). */
  zIndexClass?: string;
  children: ReactNode;
};

/** Fixed bottom wrapper that anchors floating cards above the player bar and caps their height. */
export function FloatingCardHost({ zIndexClass = 'z-20', children }: FloatingCardHostProps) {
  const barHeight = useBottomBarHeight();
  const hostRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }
    const update = () => {
      host.style.setProperty('--float-max', `${measureMaxHeight(host, barHeight)}px`);
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, { passive: true });
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update);
    };
  }, [barHeight]);

  return (
    <div
      ref={hostRef}
      className={`pointer-events-none fixed right-[max(10px,calc((100vw-600px)/2+10px))] w-[calc(min(100vw,600px)-28px)] ${zIndexClass}`}
      style={{
        bottom:
          barHeight > 0
            ? barHeight + SCREEN_GAP_PX
            : `calc(${SCREEN_GAP_PX}px + env(safe-area-inset-bottom))`,
      }}
    >
      {children}
    </div>
  );
}

type ScrollMetrics = {
  overflows: boolean;
  canScrollUp: boolean;
  canScrollDown: boolean;
  bodyTop: number;
  thumbTop: number;
  thumbHeight: number;
};

const EMPTY_SCROLL: ScrollMetrics = {
  overflows: false,
  canScrollUp: false,
  canScrollDown: false,
  bodyTop: 0,
  thumbTop: 0,
  thumbHeight: 0,
};

function readScrollMetrics(body: HTMLElement): ScrollMetrics {
  const { scrollTop, scrollHeight, clientHeight, offsetTop } = body;
  if (scrollHeight <= clientHeight + 1 || clientHeight <= 0) {
    return EMPTY_SCROLL;
  }
  const track = Math.max(0, clientHeight - THUMB_INSET_PX * 2);
  const rawThumb = (track * clientHeight) / scrollHeight;
  const thumbHeight = Math.min(track, Math.max(MIN_THUMB_HEIGHT_PX, rawThumb));
  const maxScroll = Math.max(1, scrollHeight - clientHeight);
  const travel = Math.max(0, track - thumbHeight);
  const ratio = Math.min(1, Math.max(0, scrollTop / maxScroll));
  return {
    overflows: true,
    canScrollUp: scrollTop > 1,
    canScrollDown: scrollTop + clientHeight < scrollHeight - 1,
    bodyTop: offsetTop,
    thumbTop: offsetTop + THUMB_INSET_PX + ratio * travel,
    thumbHeight,
  };
}

function sameScrollMetrics(a: ScrollMetrics, b: ScrollMetrics): boolean {
  return (
    a.overflows === b.overflows &&
    a.canScrollUp === b.canScrollUp &&
    a.canScrollDown === b.canScrollDown &&
    a.bodyTop === b.bodyTop &&
    Math.abs(a.thumbTop - b.thumbTop) < 0.5 &&
    Math.abs(a.thumbHeight - b.thumbHeight) < 0.5
  );
}

function useOverflowIndicator(
  bodyRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>,
) {
  const [metrics, setMetrics] = useState<ScrollMetrics>(EMPTY_SCROLL);

  const sync = useCallback(() => {
    const body = bodyRef.current;
    if (!body) {
      return;
    }
    const next = readScrollMetrics(body);
    setMetrics((prev) => (sameScrollMetrics(prev, next) ? prev : next));
  }, [bodyRef]);

  useLayoutEffect(() => {
    sync();
    const body = bodyRef.current;
    const content = contentRef.current;
    if (!body) {
      return;
    }
    const observer = new ResizeObserver(sync);
    observer.observe(body);
    if (content) {
      observer.observe(content);
    }
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync);
    };
  }, [bodyRef, contentRef, sync]);

  return { metrics, sync };
}

export type FloatingCardProps = {
  /** Which floating stack layer this card belongs to. */
  layerKind: 'lookup' | 'grammar';
  label: string;
  title: string;
  /** Header controls rendered left of the close button. */
  actions?: ReactNode;
  closeLabel: string;
  /** Called with true when closed via keyboard activation, false for mouse/touch. */
  onClose: (keyboard: boolean) => void;
  /** 0 for the active top card, 1+ for a back card shifted left and marked inert. */
  depth: number;
  /** Stacking z-index inside its host. */
  order?: number;
  /** Marks the scrollable body busy while loading. */
  bodyBusy?: boolean;
  /** Optional ref assigned to the card section element. */
  sectionRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
};

function ScrollChrome({ metrics }: { metrics: ScrollMetrics }) {
  if (!metrics.overflows) {
    return null;
  }
  return (
    <>
      {metrics.canScrollUp ? (
        <div
          aria-hidden="true"
          data-scroll-shadow="top"
          className="pointer-events-none absolute inset-x-0 h-3 bg-[radial-gradient(farthest-side_at_50%_0,#0000002a,transparent)]"
          style={{ top: metrics.bodyTop }}
        />
      ) : null}
      {metrics.canScrollDown ? (
        <div
          aria-hidden="true"
          data-scroll-shadow="bottom"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-3 rounded-b-[7px] bg-[radial-gradient(farthest-side_at_50%_100%,#0000002a,transparent)]"
        />
      ) : null}
      <div
        aria-hidden="true"
        data-scroll-thumb
        className="pointer-events-none absolute right-[3px] w-[3px] rounded-[2px] bg-[color-mix(in_srgb,var(--color-muted)_55%,var(--color-line))]"
        style={{ top: metrics.thumbTop, height: metrics.thumbHeight }}
      />
    </>
  );
}

function cardLayerAttributes(layerKind: 'lookup' | 'grammar') {
  return layerKind === 'lookup' ? { 'data-lookup-layer': '' } : { 'data-grammar-layer': '' };
}

function cardLayerLayout(back: boolean, depth: number, order: number) {
  return {
    style: {
      display: 'flex',
      flexDirection: 'column' as const,
      maxHeight: 'var(--float-max, none)',
      zIndex: order,
      ...(back ? { transform: `translateX(${-8 * depth}px)` } : {}),
    },
    positionClass: back
      ? 'pointer-events-none absolute right-2 bottom-0 -left-2'
      : 'pointer-events-auto relative',
    tabIndex: back ? undefined : -1,
  };
}

/** Non-modal bottom card with a fixed title bar, capped scrollable body and overflow chrome. */
export function FloatingCard({
  layerKind,
  label,
  title,
  actions,
  closeLabel,
  onClose,
  depth,
  order = 0,
  bodyBusy = false,
  sectionRef,
  children,
}: FloatingCardProps) {
  const back = depth > 0;
  const localRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const { metrics, sync } = useOverflowIndicator(bodyRef, contentRef);
  const layout = cardLayerLayout(back, depth, order);

  const assignSection = useCallback(
    (node: HTMLElement | null) => {
      localRef.current = node;
      if (sectionRef) {
        sectionRef.current = node;
      }
    },
    [sectionRef],
  );

  useEffect(() => {
    const element = localRef.current;
    if (back || !element || hasOpenModalOrPopover()) {
      return;
    }
    const active = document.activeElement;
    if (!active || !element.contains(active)) {
      element.focus({ preventScroll: true });
    }
  }, [back]);

  return (
    <section
      ref={assignSection}
      {...cardLayerAttributes(layerKind)}
      data-focus-ring="none"
      aria-label={label}
      inert={back}
      tabIndex={layout.tabIndex}
      style={layout.style}
      className={`flex max-h-[var(--float-max,none)] flex-col rounded-[7px] border border-line bg-surface text-xs [overflow-wrap:anywhere] shadow-[0_10px_35px_#00000022] focus:outline-none ${layout.positionClass}`}
    >
      <header className="flex flex-none items-center gap-1.5 rounded-t-[7px] border-b border-line bg-page pl-[9px] text-[11px] whitespace-nowrap text-muted">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {actions}
        <Button
          variant="flat"
          shape="icon"
          aria-label={closeLabel}
          onClick={(event) => onClose(event.detail === 0)}
        >
          <Icon name="x" />
        </Button>
      </header>
      <div
        ref={bodyRef}
        data-floating-body
        aria-busy={bodyBusy || undefined}
        onScroll={sync}
        style={{ minHeight: 0, flex: '1 1 auto', overflowY: 'auto' }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-b-[7px] p-[11px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <div ref={contentRef}>{children}</div>
      </div>
      <ScrollChrome metrics={metrics} />
    </section>
  );
}
