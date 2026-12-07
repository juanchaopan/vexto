'use client';

// The Vocabulary screen (.docs/design/screens.md, Vocabulary and 焦点与键鼠操作, screens 30–41,
// 60 and 65–68): the title and the selection mode button; the Speak, Spell and Translate buttons
// with their counts, the only way into a review; the tabs, the search and the count; the round
// filters and the sort; the cards in batches of 20; and page-level keyboard navigation and
// selection shortcuts. Changing the tab, a filter, the sort or the search starts again from the
// first batch. Coming back from card details or a review restores the list; any other way in
// starts it over with no search, Word ascending and one batch, the tab and the round filters kept.
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { offersRetry } from '../../../lib/api/client.ts';
import {
  footerStateOf,
  listTotal,
  loadedItems,
  useLoadMore,
} from '../../../lib/ui/batched-list.ts';
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import {
  hasModifier,
  hasOpenOverlay,
  isPlainKey,
  isTextEditableTarget,
  moveFocusInList,
} from '../../../lib/ui/keyboard.ts';
import { ListFooter } from '../../../lib/ui/list-footer.tsx';
import { RetryStatus } from '../../../lib/ui/retry-status.tsx';
import { showToast } from '../../../lib/ui/toast.tsx';
import { changedSelection } from '../domain/save-decision.ts';
import {
  isNarrowed,
  type VocabularyQuery,
  type VocabularyState,
} from '../domain/vocabulary-query.ts';
import { useDeletion } from './card-deletion.tsx';
import { useNavigationReset, useShowing } from './list-visit.ts';
import { cardPath, cardTitleSelector } from './paths.ts';
import { useVocabularyList, vocabularyListKey, type CardListItem } from './vocabulary-api.ts';
import { ModeButtons, QueryControls, SelectionBar } from './vocabulary-controls.tsx';
import { rememberScroll, setSelection, startOver, useVocabularyStore } from './vocabulary-store.ts';
import { WordCard } from './word-card.tsx';

const LOAD_FAILED = "Couldn't load words.";
const LOAD_MORE_FAILED = "Couldn't load more words.";
const TOO_MANY = 'Select up to 100 words at a time.';

const TAB_KEYS: Record<string, VocabularyState> = {
  '1': 'all',
  '2': 'new',
  '3': 'ongoing',
  '4': 'archived',
};

type VocabularyList = ReturnType<typeof useVocabularyList>;

type VocabularyShortcutRefs = {
  main: RefObject<HTMLElement | null>;
  firstReviewButton: RefObject<HTMLButtonElement | null>;
  searchInput: RefObject<HTMLInputElement | null>;
  firstFilterTrigger: RefObject<HTMLButtonElement | null>;
  sortTrigger: RefObject<HTMLButtonElement | null>;
};

type VocabularyShortcutActions = {
  selecting: boolean;
  selectedCount: number;
  state: VocabularyState;
  hasItems: boolean;
  onChangeState: (state: VocabularyState) => void;
  onEnterSelect: (cardId: string | null) => void;
  onExitSelect: () => void;
  onToggleCard: (cardId: string) => void;
  onToggleLoaded: () => void;
  onDeleteSelected: () => void;
};

const cardTitle = (id: string) => document.querySelector<HTMLElement>(cardTitleSelector(id));

function focusAndReveal(element: HTMLElement): void {
  element.focus();
  if (typeof element.scrollIntoView === 'function') {
    element.scrollIntoView({ block: 'nearest' });
  }
}

function isVocabularyShortcutBlocked(event: KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    hasModifier(event) ||
    isTextEditableTarget(event.target) ||
    hasOpenOverlay()
  );
}

function cardNavigationStep(event: KeyboardEvent): -1 | 1 | null {
  if ((!event.shiftKey && event.key === 'ArrowDown') || isPlainKey(event, 'j')) {
    return 1;
  }
  if ((!event.shiftKey && event.key === 'ArrowUp') || isPlainKey(event, 'k')) {
    return -1;
  }
  return null;
}

function activeWordCard(root: HTMLElement): HTMLElement | null {
  const active = document.activeElement;
  if (!active || !root.contains(active)) {
    return null;
  }
  return active.closest<HTMLElement>('[data-word-card]');
}

function moveWordCardFocus(root: HTMLElement, selecting: boolean, direction: -1 | 1): boolean {
  const selector = selecting ? '[data-card-select]' : '[data-card-title]';
  const targets = Array.from(root.querySelectorAll<HTMLElement>(`[data-word-card] ${selector}`));
  if (targets.length === 0) {
    return false;
  }
  // Resolve any focus inside a card (such as its title or swipe button) to the mode's card focus
  // target so moving up or down advances cleanly to the adjacent card.
  const activeTarget = activeWordCard(root)?.querySelector<HTMLElement>(selector) ?? null;
  moveFocusInList(targets, direction, activeTarget);
  return true;
}

function isUnshiftedDelete(event: KeyboardEvent): boolean {
  return !event.shiftKey && (event.key === 'Delete' || event.key === 'Backspace');
}

function handleSelectModeAction(event: KeyboardEvent, actions: VocabularyShortcutActions): boolean {
  if (!actions.selecting) {
    return false;
  }
  if (!event.shiftKey && event.key === 'Escape') {
    actions.onExitSelect();
    return true;
  }
  if (actions.selectedCount > 0 && isUnshiftedDelete(event)) {
    actions.onDeleteSelected();
    return true;
  }
  if (actions.hasItems && isPlainKey(event, 'a')) {
    actions.onToggleLoaded();
    return true;
  }
  return false;
}

function handleToggleSelectKey(
  event: KeyboardEvent,
  root: HTMLElement | null,
  actions: VocabularyShortcutActions,
): boolean {
  if (!isPlainKey(event, 'x')) {
    return false;
  }
  const cardId = root ? (activeWordCard(root)?.dataset.cardId ?? null) : null;
  if (!actions.selecting) {
    actions.onEnterSelect(cardId);
    return true;
  }
  if (cardId) {
    actions.onToggleCard(cardId);
    return true;
  }
  return false;
}

function handleTabShortcut(
  event: KeyboardEvent,
  root: HTMLElement | null,
  actions: VocabularyShortcutActions,
): boolean {
  const tabState = event.shiftKey ? undefined : TAB_KEYS[event.key];
  if (!tabState) {
    return false;
  }
  if (actions.state !== tabState) {
    actions.onChangeState(tabState);
  }
  if (document.activeElement?.closest('[role="tablist"]')) {
    const tabs = root?.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]');
    tabs?.[Number(event.key) - 1]?.focus();
  }
  return true;
}

function focusFirstReview(button: HTMLButtonElement | null, selecting: boolean): boolean {
  if (selecting || !button || button.disabled) {
    return false;
  }
  focusAndReveal(button);
  return true;
}

function handleControlShortcut(
  event: KeyboardEvent,
  refs: VocabularyShortcutRefs,
  selecting: boolean,
): boolean {
  if (isPlainKey(event, '/')) {
    refs.searchInput.current?.focus();
    return true;
  }
  if (isPlainKey(event, 'r')) {
    return focusFirstReview(refs.firstReviewButton.current, selecting);
  }
  if (isPlainKey(event, 'f') && refs.firstFilterTrigger.current) {
    focusAndReveal(refs.firstFilterTrigger.current);
    return true;
  }
  if (isPlainKey(event, 's') && refs.sortTrigger.current) {
    refs.sortTrigger.current.click();
    return true;
  }
  return false;
}

function useVocabularyShortcuts(
  refs: VocabularyShortcutRefs,
  actions: VocabularyShortcutActions,
): void {
  const latestRef = useRef({ refs, actions });
  useEffect(() => {
    latestRef.current = { refs, actions };
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isVocabularyShortcutBlocked(event)) {
        return;
      }
      const { refs: currentRefs, actions: currentActions } = latestRef.current;
      const step = cardNavigationStep(event);
      if (step !== null) {
        if (
          currentRefs.main.current &&
          moveWordCardFocus(currentRefs.main.current, currentActions.selecting, step)
        ) {
          event.preventDefault();
        }
        return;
      }
      if (event.repeat) {
        return;
      }
      const handled =
        handleSelectModeAction(event, currentActions) ||
        handleToggleSelectKey(event, currentRefs.main.current, currentActions) ||
        handleTabShortcut(event, currentRefs.main.current, currentActions) ||
        handleControlShortcut(event, currentRefs, currentActions.selecting);
      if (handled) {
        event.preventDefault();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);
}

type CardListProps = {
  query: VocabularyQuery;
  list: VocabularyList;
  items: CardListItem[];
  selecting: boolean;
  selected: readonly string[];
  swiped: string | null;
  onSwipe: (id: string | null) => void;
  onSelect: (ids: string[], add: boolean) => void;
  onDelete: (ids: readonly string[]) => void;
};

/** Where the cards go: the failure, the first batch loading, the empty list or the cards. */
function CardList(props: CardListProps) {
  const { query, list, items, selecting, selected, swiped, onSwipe, onSelect, onDelete } = props;
  const router = useRouter();
  const loadMore = useLoadMore(list, items.length, cardTitle);

  if (list.isError && !list.data) {
    return (
      <div className="px-3.5 py-[25px]">
        <RetryStatus
          message={LOAD_FAILED}
          onRetry={offersRetry(list.error) ? () => void list.refetch() : undefined}
        />
      </div>
    );
  }
  if (list.isPending) {
    return <ListFooter state={{ kind: 'loading' }} onLoadMore={() => undefined} />;
  }
  if (items.length === 0) {
    return (
      <div className="px-3.5 py-[25px] text-muted">
        {isNarrowed(query)
          ? 'No words match.'
          : 'No words yet. Select a word while reading to look it up.'}
      </div>
    );
  }

  const activate = (id: string) => {
    if (selecting) {
      onSelect([id], !selected.includes(id));
    } else if (swiped !== null) {
      onSwipe(null);
    } else {
      rememberScroll();
      router.push(cardPath(id));
    }
  };

  const now = new Date();
  return (
    <>
      {items.map((card) => (
        <WordCard
          key={card.id}
          card={card}
          now={now}
          selecting={selecting}
          selected={selected.includes(card.id)}
          open={swiped === card.id}
          onActivate={activate}
          onToggle={(id) => onSelect([id], !selected.includes(id))}
          onSwipe={(id, open) => onSwipe(open ? id : null)}
          onLongPress={(id) => {
            onSwipe(null);
            setSelection(true, [id]);
            showToast('1 word selected.');
          }}
          onDelete={(card) => onDelete([card.id])}
        />
      ))}
      <ListFooter
        state={footerStateOf(list, LOAD_MORE_FAILED, () => loadMore(true))}
        onLoadMore={loadMore}
        autoLoad={!selecting}
      />
    </>
  );
}

type VocabularyActionOptions = {
  query: VocabularyQuery;
  items: readonly CardListItem[];
  selecting: boolean;
  selected: readonly string[];
  setSwiped: (id: string | null) => void;
  mainRef: RefObject<HTMLElement | null>;
  selectButtonRef: RefObject<HTMLButtonElement | null>;
};

function useVocabularyActions(options: VocabularyActionOptions) {
  const { query, items, selecting, selected, setSwiped, mainRef, selectButtonRef } = options;
  const queryClient = useQueryClient();
  const pendingSelectFocusRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selecting) {
      pendingSelectFocusRef.current = null;
      return;
    }
    const cardId = pendingSelectFocusRef.current;
    if (!cardId) {
      return;
    }
    pendingSelectFocusRef.current = null;
    const checkbox = mainRef.current?.querySelector<HTMLElement>(
      `[data-card-id="${CSS.escape(cardId)}"] [data-card-select]`,
    );
    if (checkbox) {
      focusAndReveal(checkbox);
    }
  }, [selecting, mainRef]);

  const startFresh = () => {
    setSwiped(null);
    void queryClient.resetQueries({ queryKey: vocabularyListKey(startOver()), exact: true });
    window.scrollTo(0, 0);
  };

  const changeQuery = (change: Partial<VocabularyQuery>) => {
    const next = { ...query, ...change };
    queryClient.removeQueries({ queryKey: vocabularyListKey(next), exact: true });
    useVocabularyStore.setState({ query: next });
  };

  const select = (ids: string[], add: boolean) => {
    const next = changedSelection(selected, ids, add);
    if (next === null) {
      showToast(TOO_MANY);
    } else {
      setSelection(true, next);
    }
  };

  const selectLoaded = (all: boolean) =>
    select(
      items.map((item) => item.id),
      all,
    );

  const toggleLoaded = () => selectLoaded(!items.every((item) => selected.includes(item.id)));

  const enterSelect = (cardId: string | null) => {
    setSwiped(null);
    pendingSelectFocusRef.current = cardId;
    setSelection(true, cardId ? [cardId] : []);
  };

  const exitSelect = () => {
    setSwiped(null);
    setSelection(false);
    selectButtonRef.current?.focus();
  };

  return { startFresh, changeQuery, select, selectLoaded, toggleLoaded, enterSelect, exitSelect };
}

function VocabularyHeader({
  selecting,
  selectButtonRef,
  onToggleSelect,
}: {
  selecting: boolean;
  selectButtonRef: RefObject<HTMLButtonElement | null>;
  onToggleSelect: () => void;
}) {
  return (
    <div className="mb-[15px] flex items-center justify-between gap-2.5">
      <h1 className="min-w-0 truncate text-[19px] font-semibold tracking-[-0.3px]">Vocabulary</h1>
      <Button
        ref={selectButtonRef}
        shape="icon"
        aria-label={selecting ? 'Finish selecting' : 'Select words'}
        aria-pressed={selecting}
        onClick={onToggleSelect}
      >
        <Icon name={selecting ? 'x' : 'list-checks'} />
      </Button>
    </div>
  );
}

export function VocabularyScreen() {
  const { query, selecting, selected } = useVocabularyStore(
    useShallow((state) => ({
      query: state.query,
      selecting: state.selecting,
      selected: state.selected,
    })),
  );
  const list = useVocabularyList(query);
  const items = loadedItems(list.data);
  const total = listTotal(list);
  const [swiped, setSwiped] = useState<string | null>(null);
  const deletion = useDeletion({ query, items, onDeleted: () => setSwiped(null) });
  const mainRef = useRef<HTMLElement>(null);
  const selectButtonRef = useRef<HTMLButtonElement>(null);
  const firstReviewButtonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const firstFilterTriggerRef = useRef<HTMLButtonElement>(null);
  const sortTriggerRef = useRef<HTMLButtonElement>(null);
  const actions = useVocabularyActions({
    query,
    items,
    selecting,
    selected,
    setSwiped,
    mainRef,
    selectButtonRef,
  });

  useShowing(Boolean(list.data), actions.startFresh);
  useNavigationReset(actions.startFresh);
  useVocabularyShortcuts(
    {
      main: mainRef,
      firstReviewButton: firstReviewButtonRef,
      searchInput: searchInputRef,
      firstFilterTrigger: firstFilterTriggerRef,
      sortTrigger: sortTriggerRef,
    },
    {
      selecting,
      selectedCount: selected.length,
      state: query.state,
      hasItems: items.length > 0,
      onChangeState: (state) => actions.changeQuery({ state }),
      onEnterSelect: actions.enterSelect,
      onExitSelect: actions.exitSelect,
      onToggleCard: (cardId) => actions.select([cardId], !selected.includes(cardId)),
      onToggleLoaded: actions.toggleLoaded,
      onDeleteSelected: () => deletion.confirm(selected),
    },
  );

  return (
    <main ref={mainRef} className="px-3 py-[15px]">
      <VocabularyHeader
        selecting={selecting}
        selectButtonRef={selectButtonRef}
        onToggleSelect={() => {
          setSwiped(null);
          setSelection(!selecting);
        }}
      />
      <ModeButtons disabled={selecting} firstButtonRef={firstReviewButtonRef} />
      <QueryControls
        query={query}
        total={total}
        onChange={actions.changeQuery}
        searchInputRef={searchInputRef}
        firstFilterTriggerRef={firstFilterTriggerRef}
        sortTriggerRef={sortTriggerRef}
      />
      {selecting ? (
        <SelectionBar
          items={items}
          selected={selected}
          onSelectLoaded={actions.selectLoaded}
          onDelete={() => deletion.confirm(selected)}
        />
      ) : null}
      <div className="min-w-0 rounded-[5px] border border-line bg-surface">
        <CardList
          query={query}
          list={list}
          items={items}
          selecting={selecting}
          selected={selected}
          swiped={swiped}
          onSwipe={setSwiped}
          onSelect={actions.select}
          onDelete={deletion.confirm}
        />
      </div>
      {deletion.dialog}
    </main>
  );
}
