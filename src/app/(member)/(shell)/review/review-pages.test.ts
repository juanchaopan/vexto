// Unit tests for Speak, Spell and Translate review pages' S3 preconnect resource hints
// (.docs/design/rules.md, 朗读和存储上限).
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../features/review/index.ts', () => ({
  ReviewScreen: ({ mode }: { mode: string }) =>
    createElement('div', { 'data-testid': `review-screen-${mode}` }, mode),
}));

import SpeakReviewPage from './speak/page.tsx';
import SpellReviewPage from './spell/page.tsx';
import TranslateReviewPage from './translate/page.tsx';

function renderDocument(Page: () => ReturnType<typeof SpeakReviewPage>) {
  return renderToStaticMarkup(
    createElement(
      'html',
      null,
      createElement('head'),
      createElement('body', null, createElement(Page)),
    ),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('review page S3 preconnect hints', () => {
  it('emits <link rel="preconnect"> with only the S3 origin on Speak and Spell pages', () => {
    vi.stubEnv(
      'S3_ENDPOINT',
      'https://access-user:secret-pass@storage.example.test:8443/vexto-audio/prefix?x=1#frag',
    );

    const speakHtml = renderDocument(SpeakReviewPage);
    const spellHtml = renderDocument(SpellReviewPage);

    expect(speakHtml).toContain(
      '<head><link rel="preconnect" href="https://storage.example.test:8443"/></head>',
    );
    expect(spellHtml).toContain(
      '<head><link rel="preconnect" href="https://storage.example.test:8443"/></head>',
    );
    expect(speakHtml).not.toContain('access-user');
    expect(speakHtml).not.toContain('secret-pass');
    expect(speakHtml).not.toContain('vexto-audio');
  });

  it('omits <link rel="preconnect"> on Speak and Spell pages when S3_ENDPOINT is unset or invalid', () => {
    for (const value of ['', 'not-a-url', 'javascript:alert(1)', 'ftp://storage.example.test']) {
      vi.stubEnv('S3_ENDPOINT', value);

      expect(renderDocument(SpeakReviewPage)).not.toContain('rel="preconnect"');
      expect(renderDocument(SpellReviewPage)).not.toContain('rel="preconnect"');
    }

    delete process.env.S3_ENDPOINT;
    expect(renderDocument(SpeakReviewPage)).not.toContain('rel="preconnect"');
    expect(renderDocument(SpellReviewPage)).not.toContain('rel="preconnect"');
  });

  it('never emits <link rel="preconnect"> on the Translate review page', () => {
    vi.stubEnv('S3_ENDPOINT', 'https://storage.example.test');

    const translateHtml = renderDocument(TranslateReviewPage);

    expect(translateHtml).not.toContain('rel="preconnect"');
    expect(translateHtml).toContain('data-testid="review-screen-translate"');
  });
});
