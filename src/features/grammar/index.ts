// Sentence grammar analysis: pure validation and span resolution, AI task, server handlers and
// the shared cache table. Web only: the Cloud Run entries never import this feature.
export {
  findSpanOccurrence,
  GRAMMAR_MAX_CHUNKS,
  GRAMMAR_MAX_MAIN_VERBS,
  GRAMMAR_MAX_NOTE_LENGTH,
  GRAMMAR_MAX_TRANSLATION_LENGTH,
  GRAMMAR_MAX_TREE_DEPTH,
  GRAMMAR_MAX_TREE_NODES,
  GRAMMAR_MIN_CHUNKS,
  GRAMMAR_MIN_MAIN_VERBS,
  GRAMMAR_ROLES,
  isGrammarRole,
  resolveChunks,
  resolveGrammarAnalysis,
  resolveGrammarTree,
  resolveMainVerbs,
  validateStoredGrammar,
  type GrammarRange,
  type GrammarRole,
  type GrammarTreeNode,
  type RawGrammarOutput,
  type RawSpanRef,
  type RawTreeNode,
  type SentenceGrammar,
} from './domain/grammar.ts';
export {
  refreshSentenceGrammarResult,
  sentenceGrammarResult,
  type GrammarDependencies,
  type RefreshSentenceGrammarTarget,
} from './server/grammar-api.ts';
export {
  grammarRefreshPath,
  grammarSentencePath,
  refreshGrammarRequest,
  type GrammarRefreshTarget,
  type GrammarSentenceTarget,
  type RefreshGrammarRequest,
} from './server/grammar-request.ts';
export { sentenceGrammar } from './server/schema.ts';
export { type SentenceGrammarPayload } from './server/grammar-store.ts';
export { sentenceGrammarTask, type SentenceGrammarTaskRequest } from './server/grammar-task.ts';
export { GrammarHost } from './ui/grammar-host.tsx';
