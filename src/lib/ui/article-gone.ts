// Coordinates article-level 404 handling across features without coupling them: PlayerHost
// registers reading's handler (which removes the article from React Query caches, shows the
// notice, returns to Articles, and advances an active continuous playback queue), and other
// features such as sentence grammar report a missing article through here.
export type ArticleGoneHandler = (articleId: string) => void;

let handler: ArticleGoneHandler | null = null;

/** Registers the active article-gone handler; returns a cleanup that unregisters only this one. */
export function provideArticleGone(next: ArticleGoneHandler): () => void {
  handler = next;
  return () => {
    if (handler === next) {
      handler = null;
    }
  };
}

/**
 * Reports that `articleId` returned 404. Returns true when a mounted handler took over, or false
 * when none is registered.
 */
export function reportArticleGone(articleId: string): boolean {
  if (!handler) {
    return false;
  }
  handler(articleId);
  return true;
}
