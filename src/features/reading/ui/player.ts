'use client';

// The article player (.docs/design/screens.md, 播放; .docs/design/rules.md, 文章列表、搜索和播放).
// One audio element plays every article, so audio keeps playing while the person moves between
// pages, and an element the person once started may start the next article by itself. The
// element is made on first use; tests give the player a stand-in through setAudioFactory().
//
// The current sentence follows the audio's time and the sentence timings. Both the article play
// buttons and each sentence's own button play continuously to the end of the article (and on to
// the next queued article when a queue is active). The playback address is a presigned URL valid
// for ten minutes; it is fetched again when it is about to expire, and when the audio fails after
// it expired. A browser that refuses to start audio without a tap leaves the player `blocked`, and
// the player bar offers Tap to continue.
//
// A continuous play moves through its queue: in the foreground an article that ends sends the
// person back to the list, where the next article is shown, and about 500 ms later the next
// article opens and plays from its first sentence. In the background or on the lock screen only
// the audio changes. An article of the queue that no longer exists is skipped: with a notice on
// the list in the foreground, straight to the one after it in the background.
//
// When playback fails, the player stops at the current sentence. A play that fails before the
// article was ever started leaves it as it was, not played and with nothing highlighted.
import type { QueryClient } from '@tanstack/react-query';
import {
  ApiRequestError,
  hasErrorCode,
  isAccessError,
  offersRetry,
} from '../../../lib/api/client.ts';
import {
  releaseAudioFocus,
  takeAudioFocus,
  type AudioHolder,
} from '../../../lib/ui/audio-focus.ts';
import { setAudioSessionType } from '../../../lib/ui/audio-session.ts';
import { showToast } from '../../../lib/ui/toast.tsx';
import { queueFrom, sentenceAt } from '../domain/reading.ts';
import {
  fetchArticle,
  fetchPlaybackAddress,
  forgetArticle,
  type ReaderArticle,
} from './article-api.ts';
import { isPlaying, SPEEDS, stoppedPlayer, usePlayerStore } from './player-store.ts';
import { feedName } from './source-mark.tsx';

export const PLAY_FAILED = "Couldn't play this article.";
export const ARTICLE_GONE = 'This article is no longer available.';
export const PLAYBACK_FINISHED = 'Playback finished.';

/** How long the list shows between two articles of a continuous play. */
export const LIST_PAUSE_MS = 500;

/** A playback address is fetched again this long before it expires. */
const ADDRESS_MARGIN_MS = 60_000;

export type PlayerAudio = Pick<
  HTMLAudioElement,
  | 'src'
  | 'currentTime'
  | 'playbackRate'
  | 'play'
  | 'pause'
  | 'load'
  | 'removeAttribute'
  | 'addEventListener'
>;

/** What the player asks of the pages: where the person is, and moving between list and reader. */
export type PlayerNavigator = {
  isForeground(): boolean;
  /** Shows the list, loaded up to and scrolled to `reveal` when it names an article. */
  showList(reveal: string | null): void;
  openArticle(id: string): void;
};

type Connection = { queryClient: QueryClient; navigator: PlayerNavigator };

let createAudio: () => PlayerAudio = () => new Audio();
let audio: PlayerAudio | null = null;
let prepared = false;
let connection: Connection | null = null;
let address: { articleId: string; url: string; expiresAt: number } | null = null;
let frame = 0;
let playToken = 0;
let pendingStep: ReturnType<typeof setTimeout> | undefined;
let loadingFromUnplayed = false;

const state = () => usePlayerStore.getState();
const set = usePlayerStore.setState;

const holder: AudioHolder = { pause: () => pause() };

/** Replaces the audio element the player makes, as the component tests do. */
export function setAudioFactory(factory: () => PlayerAudio): void {
  createAudio = factory;
  audio = null;
  prepared = false;
  address = null;
}

/** Connects the player to the pages; the returned function disconnects it. */
export function connectPlayer(next: Connection): () => void {
  connection = next;
  return () => {
    if (connection === next) {
      connection = null;
    }
  };
}

function element(): PlayerAudio {
  if (!audio) {
    audio = createAudio();
    audio.addEventListener('timeupdate', follow);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onMediaError);
    audio.addEventListener('pause', onOutsidePause);
  }
  return audio;
}

function stopFrames() {
  cancelAnimationFrame(frame);
}

/** Follows the audio's time on every frame while it plays, so the highlight keeps up. */
function runFrames() {
  stopFrames();
  const step = () => {
    follow();
    if (state().status === 'playing') {
      frame = requestAnimationFrame(step);
    }
  };
  frame = requestAnimationFrame(step);
}

function follow() {
  const { article, status, sentence } = state();
  if (!article || !audio || status !== 'playing') {
    return;
  }
  const current = sentenceAt(article.timings, audio.currentTime * 1000);
  if (current !== sentence) {
    set({ sentence: current });
  }
}

function halt() {
  loadingFromUnplayed = false;
  stopFrames();
  audio?.pause();
}

function cancelStep() {
  clearTimeout(pendingStep);
  pendingStep = undefined;
}

function later(work: () => void) {
  cancelStep();
  pendingStep = setTimeout(work, LIST_PAUSE_MS);
}

/**
 * Lets the audio element start later without another tap. Call it in the handler of the tap that
 * starts playback, before anything is awaited: some browsers let an element play by itself only
 * once a tap has started it.
 */
export function preparePlayback(): void {
  setAudioSessionType('playback');
  const target = element();
  if (prepared) {
    return;
  }
  prepared = true;
  if (!target.src) {
    target.play().catch(() => undefined);
    target.pause();
  }
}

async function ensureAddress(
  articleId: string,
  token: number,
  target: PlayerAudio,
  queryClient: QueryClient,
): Promise<boolean> {
  if (address?.articleId === articleId && address.expiresAt - ADDRESS_MARGIN_MS > Date.now()) {
    return stillLoading(articleId, token);
  }
  const fresh = await fetchPlaybackAddress(queryClient, articleId);
  if (!stillLoading(articleId, token)) {
    return false;
  }
  address = { articleId, url: fresh.url, expiresAt: Date.parse(fresh.expiresAt) };
  target.src = fresh.url;
  return true;
}

/** The player stops where it is and says the article could not play. */
function failed(error: unknown, retry: () => void, unplayed = false) {
  halt();
  set(unplayed ? { status: 'idle', started: false, sentence: 0 } : { status: 'paused' });
  releaseAudioFocus(holder);
  if (isAccessError(error)) {
    return;
  }
  const retryable = offersRetry(error) || !(error instanceof ApiRequestError);
  showToast(PLAY_FAILED, retryable ? { retry } : {});
}

function stillLoading(articleId: string, token: number) {
  return playToken === token && state().article?.id === articleId && state().status === 'loading';
}

async function startAudio(
  articleId: string,
  token: number,
  target: PlayerAudio,
  retry: () => void,
  unplayed: boolean,
) {
  setAudioSessionType('playback');
  try {
    await target.play();
  } catch (error) {
    if (!stillLoading(articleId, token)) {
      return;
    }
    if (error instanceof DOMException && error.name === 'NotAllowedError') {
      loadingFromUnplayed = false;
      set({ status: 'blocked' });
    } else {
      failed(error, retry, unplayed);
    }
    return;
  }
  if (stillLoading(articleId, token)) {
    loadingFromUnplayed = false;
    set({ status: 'playing' });
    runFrames();
  }
}

async function playFrom(index: number): Promise<void> {
  const { article, speed, started, status } = state();
  if (!article || !connection) {
    return;
  }
  const token = ++playToken;
  const retry = () => void playFrom(index);
  const unplayed = status === 'loading' ? loadingFromUnplayed : !started;
  loadingFromUnplayed = unplayed;
  cancelStep();
  takeAudioFocus(holder);
  set({ status: 'loading', sentence: index, started: true });
  const target = element();
  try {
    const ready = await ensureAddress(article.id, token, target, connection.queryClient);
    if (!ready) {
      return;
    }
  } catch (error) {
    if (stillLoading(article.id, token)) {
      failed(error, retry, unplayed);
    }
    return;
  }
  if (stillLoading(article.id, token)) {
    target.playbackRate = speed;
    target.currentTime = article.timings[index].startMs / 1000;
    await startAudio(article.id, token, target, retry, unplayed);
  }
}

function onEnded() {
  stopFrames();
  if (state().queue !== null) {
    void advance();
  } else {
    set({ status: 'idle', started: false, sentence: 0 });
    releaseAudioFocus(holder);
  }
}

/** The audio failed while playing: an expired address is fetched again, anything else stops. */
function onMediaError() {
  const { status, sentence } = state();
  if (status !== 'playing') {
    return;
  }
  if (address && address.expiresAt - ADDRESS_MARGIN_MS <= Date.now()) {
    address = null;
    void playFrom(sentence);
    return;
  }
  failed(new Error('The audio failed to play.'), () => void playFrom(sentence));
}

/** The system paused the audio, as for a call or a headset button. */
function onOutsidePause() {
  if (state().status === 'playing') {
    stopFrames();
    set({ status: 'paused' });
  }
}

/** Pauses the article, keeping its place. */
export function pause(): void {
  if (isPlaying(state().status)) {
    set({ status: 'paused' });
    halt();
  }
}

/**
 * The top play button and the player's play button: pauses while playing, resumes when blocked,
 * and otherwise plays continuously from the paused sentence or the beginning.
 */
export function toggle(): void {
  const { status, started, sentence } = state();
  if (isPlaying(status)) {
    pause();
    return;
  }
  if (status === 'blocked') {
    resume();
    return;
  }
  preparePlayback();
  void playFrom(started ? sentence : 0);
}

/** A sentence's own button: pauses the active playing sentence, or plays continuously from it. */
export function playSentence(index: number): void {
  const { status, sentence } = state();
  if (isPlaying(status) && sentence === index) {
    pause();
    return;
  }
  preparePlayback();
  void playFrom(index);
}

/**
 * The progress slider and sentence stepping: moves to a sentence, keeping playback going when
 * active or highlighting and positioning on the sentence without auto-playing when stopped.
 */
export function seek(index: number): void {
  const { article, status } = state();
  if (!article || article.timings.length === 0 || !Number.isFinite(index)) {
    return;
  }
  const target = Math.max(0, Math.min(article.timings.length - 1, Math.trunc(index)));
  if (status === 'loading') {
    void playFrom(target);
    return;
  }
  if (status === 'playing') {
    set({ sentence: target, started: true });
  } else {
    set({ sentence: target, started: true, status: 'paused' });
  }
  if (audio && address?.articleId === article.id) {
    audio.currentTime = article.timings[target].startMs / 1000;
  }
}

function canAdvanceFrom(articleId: string, allowAdvance: boolean): boolean {
  const { queue, queueIndex } = state();
  return (
    allowAdvance && queue !== null && pendingStep === undefined && queue[queueIndex] === articleId
  );
}

/** Steps by one sentence following seek rules, or advances the queue past the last sentence. */
export function stepSentence(delta: -1 | 1, options?: { allowAdvance?: boolean }): boolean {
  const { article, sentence } = state();
  if (!article || article.timings.length === 0) {
    return false;
  }
  const next = sentence + delta;
  if (next < 0) {
    return false;
  }
  if (next >= article.timings.length) {
    if (canAdvanceFrom(article.id, options?.allowAdvance ?? true)) {
      void advance();
      return true;
    }
    return false;
  }
  seek(next);
  return true;
}

export function setSpeed(speed: number): void {
  set({ speed });
  if (audio) {
    audio.playbackRate = speed;
  }
}

/** Steps playback speed down or up one notch within `SPEEDS`, clamped at both bounds. */
export function stepSpeed(delta: -1 | 1): number {
  const current = state().speed;
  const index = (SPEEDS as readonly number[]).indexOf(current);
  const base = index === -1 ? (SPEEDS as readonly number[]).indexOf(1) : index;
  const next = SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, base + delta))];
  if (next !== current) {
    setSpeed(next);
  }
  return next;
}

/** Tap to continue, and the lock screen's play: plays on from the current sentence. */
export function resume(): void {
  preparePlayback();
  void playFrom(state().sentence);
}

/** True while an article plays or a continuous play is under way. */
export function isActive(): boolean {
  const { status, queue } = state();
  return isPlaying(status) || status === 'blocked' || queue !== null;
}

/** Stops playback and clears the queue, as opening an article from the list does. */
export function stop(): void {
  halt();
  cancelStep();
  set({
    status: 'idle',
    sentence: 0,
    started: false,
    queue: null,
    queueIndex: 0,
    autoplay: null,
  });
  releaseAudioFocus(holder);
}

/** Stops everything and forgets the article and its audio, as logging out does. */
export function reset(): void {
  stop();
  address = null;
  audio?.removeAttribute('src');
  audio?.load();
  set(stoppedPlayer);
}

function toPlayerArticle(article: ReaderArticle) {
  return {
    id: article.id,
    title: article.title,
    feedKey: article.feedKey,
    timings: article.sentences.map(({ startMs, endMs }) => ({ startMs, endMs })),
  };
}

/**
 * Loads the article the reader shows. Another article stops; the queue stays only when this
 * article is its current one. An article the queue is waiting for starts from its first sentence.
 */
export function open(article: ReaderArticle): void {
  const current = state();
  if (current.article?.id !== article.id) {
    const queued = current.queue !== null && current.queue[current.queueIndex] === article.id;
    halt();
    address = null;
    set({
      article: toPlayerArticle(article),
      status: 'idle',
      sentence: 0,
      started: false,
      queue: queued ? current.queue : null,
      queueIndex: queued ? current.queueIndex : 0,
    });
  }
  if (state().autoplay === article.id) {
    set({ autoplay: null });
    void playFrom(0);
  }
}

function openQueued(id: string) {
  set({ autoplay: id });
  connection?.navigator.openArticle(id);
}

/**
 * Starts a continuous play of the list's articles from `startId`: Play all passes the first ID,
 * an article's play button its own.
 */
export function startQueue(ids: readonly string[], startId: string): void {
  const queue = queueFrom(ids, startId);
  halt();
  cancelStep();
  set({ queue, queueIndex: 0, status: 'idle', started: false, sentence: 0 });
  if (state().article?.id === queue[0]) {
    set({ article: null });
  }
  openQueued(queue[0]);
}

function stepQueue(): string | null {
  const { queue, queueIndex } = state();
  if (!queue || queueIndex + 1 >= queue.length) {
    return null;
  }
  set({ queueIndex: queueIndex + 1 });
  return queue[queueIndex + 1];
}

function endQueue(message: string) {
  halt();
  cancelStep();
  set({ status: 'idle', started: false, sentence: 0, queue: null, queueIndex: 0, autoplay: null });
  releaseAudioFocus(holder);
  connection?.navigator.showList(null);
  showToast(message);
}

async function playInBackground(id: string, queryClient: QueryClient): Promise<void> {
  try {
    const article = await fetchArticle(queryClient, id);
    set({ autoplay: id });
    open(article);
  } catch (error) {
    if (hasErrorCode(error, 'NOT_FOUND')) {
      forgetArticle(queryClient, id);
      await advance();
    } else {
      failed(error, () => void playInBackground(id, queryClient));
    }
  }
}

/** Moves to the next article of the queue, or ends the continuous play after the last one. */
export async function advance(): Promise<void> {
  const next = stepQueue();
  if (!next) {
    endQueue(PLAYBACK_FINISHED);
    return;
  }
  if (!connection) {
    return;
  }
  if (connection.navigator.isForeground()) {
    halt();
    set({ status: 'idle' });
    connection.navigator.showList(next);
    later(() => openQueued(next));
  } else {
    await playInBackground(next, connection.queryClient);
  }
}

/**
 * The reader found that its article no longer exists: back to the list with a notice, and when
 * the queue was waiting for it, on to the one after it.
 */
export function articleGone(id: string): void {
  const { queue, queueIndex } = state();
  const queued = queue !== null && queue[queueIndex] === id;
  if (connection) {
    forgetArticle(connection.queryClient, id);
  }
  if (!queued) {
    connection?.navigator.showList(null);
    showToast(ARTICLE_GONE);
    return;
  }
  set({ autoplay: null });
  const next = stepQueue();
  if (!next) {
    endQueue(ARTICLE_GONE);
    return;
  }
  halt();
  connection?.navigator.showList(next);
  showToast(ARTICLE_GONE);
  later(() => openQueued(next));
}

/** The lock screen and notification controls: title, source, play, pause and next with a queue. */
function updateMediaSession() {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
    return;
  }
  const session = navigator.mediaSession;
  const { article, status, queue } = state();
  if (!article) {
    session.metadata = null;
    return;
  }
  if (typeof MediaMetadata !== 'undefined') {
    session.metadata = new MediaMetadata({
      title: article.title,
      artist: feedName(article.feedKey),
      album: 'vexto',
    });
  }
  session.playbackState = status === 'playing' ? 'playing' : 'paused';
  session.setActionHandler('play', resume);
  session.setActionHandler('pause', pause);
  session.setActionHandler('nexttrack', queue ? () => void advance() : null);
}

if (typeof window !== 'undefined') {
  usePlayerStore.subscribe((now, before) => {
    if (
      now.article !== before.article ||
      now.status !== before.status ||
      now.queue !== before.queue
    ) {
      updateMediaSession();
    }
  });
}
