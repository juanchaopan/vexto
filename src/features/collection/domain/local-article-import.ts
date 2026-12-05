// Pure parser and validator for locally imported English articles (.docs/design/rules.md,
// 本机导入文章). Accepts single-article or batched JSON files and Markdown/plain-text files with
// optional scalar YAML frontmatter. Validation failures return only a fixed category code and
// never echo raw article body text.
import { normalizeParagraph } from './article-body.ts';

export type ParsedImportArticle = {
  title: string;
  paragraphs: string[];
  author: string | null;
  sourceUrl: string | null;
  collectedAt: Date | null;
};

export type ImportValidationCode =
  | 'invalid_json'
  | 'invalid_frontmatter'
  | 'unknown_field'
  | 'invalid_title'
  | 'invalid_body'
  | 'invalid_author'
  | 'invalid_source_url'
  | 'invalid_collected_at';

export type ImportParseOutcome =
  { ok: true; article: ParsedImportArticle } | { ok: false; code: ImportValidationCode };

type FieldResult<T> = { ok: true; value: T } | { ok: false; code: ImportValidationCode };

const SUPPORTED_EXTENSIONS = new Set(['.json', '.md', '.txt']);
const ALLOWED_JSON_KEYS = new Set([
  'title',
  'paragraphs',
  'body',
  'author',
  'sourceUrl',
  'collectedAt',
]);
const ALLOWED_FRONTMATTER_KEYS = new Set(['title', 'author', 'sourceUrl', 'collectedAt']);
const BLANK_LINE_SPLIT = /\r?\n[ \t]*\r?\n+/;
const FRONTMATTER_DELIMITER = /^---[ \t]*$/;
const FRONTMATTER_ENTRY = /^([A-Za-z][A-Za-z0-9_]*)[ \t]*:(.*)$/;
const H1_HEADING = /^[ \t]*#[ \t]+(.+)$/;
const URL_FORBIDDEN_CHARS = /[\s\p{Cc}]/u;
const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;

function fail(code: ImportValidationCode): { ok: false; code: ImportValidationCode } {
  return { ok: false, code };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether the filename is a supported non-hidden local import file (.json, .md, or .txt). */
export function isSupportedImportFile(fileName: string): boolean {
  const base = fileName.slice(Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\')) + 1);
  if (!base || base.startsWith('.')) {
    return false;
  }
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return false;
  }
  return SUPPORTED_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

function splitParagraphs(body: string): string[] {
  return body
    .split(BLANK_LINE_SPLIT)
    .map(normalizeParagraph)
    .filter((paragraph) => paragraph.length > 0);
}

function parseRequiredTitle(raw: unknown): FieldResult<string> {
  if (typeof raw !== 'string') {
    return fail('invalid_title');
  }
  const normalized = normalizeParagraph(raw);
  if (!normalized) {
    return fail('invalid_title');
  }
  return { ok: true, value: normalized };
}

function parseOptionalAuthor(raw: unknown): FieldResult<string | null> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return fail('invalid_author');
  }
  const normalized = normalizeParagraph(raw);
  return { ok: true, value: normalized || null };
}

function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function normalizeHttpsUrl(raw: string): string | null {
  if (URL_FORBIDDEN_CHARS.test(raw) || !URL.canParse(raw)) {
    return null;
  }
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
    return null;
  }
  return parsed.href;
}

function parseOptionalSourceUrl(raw: unknown): FieldResult<string | null> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return fail('invalid_source_url');
  }
  if (raw.trim() === '') {
    return { ok: true, value: null };
  }
  const normalized = normalizeHttpsUrl(raw);
  return normalized ? { ok: true, value: normalized } : fail('invalid_source_url');
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function parseIsoTimestamp(text: string): Date | null {
  const match = ISO_TIMESTAMP.exec(text);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  if (match[8] !== undefined && (Number(match[8]) > 23 || Number(match[9]) > 59)) {
    return null;
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseOptionalCollectedAt(raw: unknown): FieldResult<Date | null> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return fail('invalid_collected_at');
  }
  if (raw.trim() === '') {
    return { ok: true, value: null };
  }
  const parsed = parseIsoTimestamp(raw);
  if (!parsed) {
    return fail('invalid_collected_at');
  }
  return { ok: true, value: parsed };
}

function parseJsonParagraphs(raw: unknown): FieldResult<string[]> {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    return fail('invalid_body');
  }
  const paragraphs = (raw as string[])
    .map(normalizeParagraph)
    .filter((paragraph) => paragraph.length > 0);
  if (paragraphs.length === 0) {
    return fail('invalid_body');
  }
  return { ok: true, value: paragraphs };
}

function parseJsonBody(item: Record<string, unknown>): FieldResult<string[]> {
  const hasParagraphs = Object.hasOwn(item, 'paragraphs') && item.paragraphs !== undefined;
  const hasBody = Object.hasOwn(item, 'body') && item.body !== undefined;
  if (hasParagraphs && hasBody) {
    return fail('invalid_body');
  }
  if (!hasParagraphs && !hasBody) {
    return fail('invalid_body');
  }
  if (hasParagraphs) {
    return parseJsonParagraphs(item.paragraphs);
  }
  if (typeof item.body !== 'string') {
    return fail('invalid_body');
  }
  const paragraphs = splitParagraphs(item.body);
  if (paragraphs.length === 0) {
    return fail('invalid_body');
  }
  return { ok: true, value: paragraphs };
}

function buildArticle(
  title: FieldResult<string>,
  paragraphs: FieldResult<string[]>,
  fields: { author: unknown; sourceUrl: unknown; collectedAt: unknown },
): ImportParseOutcome {
  if (!title.ok) {
    return title;
  }
  if (!paragraphs.ok) {
    return paragraphs;
  }
  const author = parseOptionalAuthor(fields.author);
  if (!author.ok) {
    return author;
  }
  const sourceUrl = parseOptionalSourceUrl(fields.sourceUrl);
  if (!sourceUrl.ok) {
    return sourceUrl;
  }
  const collectedAt = parseOptionalCollectedAt(fields.collectedAt);
  if (!collectedAt.ok) {
    return collectedAt;
  }
  return {
    ok: true,
    article: {
      title: title.value,
      paragraphs: paragraphs.value,
      author: author.value,
      sourceUrl: sourceUrl.value,
      collectedAt: collectedAt.value,
    },
  };
}

function parseJsonItem(raw: unknown): ImportParseOutcome {
  if (!isPlainObject(raw)) {
    return fail('invalid_json');
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_JSON_KEYS.has(key)) {
      return fail('unknown_field');
    }
  }
  return buildArticle(parseRequiredTitle(raw.title), parseJsonBody(raw), {
    author: raw.author,
    sourceUrl: raw.sourceUrl,
    collectedAt: raw.collectedAt,
  });
}

/**
 * Parses JSON import text representing either a single article object or a non-empty array of
 * article objects. Returns one outcome per article item so batches can skip invalid items.
 */
export function parseJsonImportText(text: string): ImportParseOutcome[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch {
    return [fail('invalid_json')];
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return [fail('invalid_json')];
    }
    return parsed.map(parseJsonItem);
  }
  if (isPlainObject(parsed)) {
    return [parseJsonItem(parsed)];
  }
  return [fail('invalid_json')];
}

function unescapeDoubleQuoted(inner: string): string | null {
  let result = '';
  for (let index = 0; index < inner.length; index += 1) {
    const ch = inner[index];
    if (ch === '"') {
      return null;
    }
    if (ch === '\\') {
      const next = inner[index + 1];
      if (next === undefined) {
        return null;
      }
      result += next === 'n' ? '\n' : next === 't' ? '\t' : next;
      index += 1;
      continue;
    }
    result += ch;
  }
  return result;
}

function unescapeSingleQuoted(inner: string): string | null {
  let result = '';
  for (let index = 0; index < inner.length; index += 1) {
    if (inner[index] !== "'") {
      result += inner[index];
      continue;
    }
    if (inner[index + 1] !== "'") {
      return null;
    }
    result += "'";
    index += 1;
  }
  return result;
}

function parseQuotedScalar(
  trimmed: string,
  quote: '"' | "'",
  unescape: (inner: string) => string | null,
): FieldResult<string | null> {
  if (trimmed.length < 2 || !trimmed.endsWith(quote)) {
    return fail('invalid_frontmatter');
  }
  const unescaped = unescape(trimmed.slice(1, -1));
  return unescaped === null ? fail('invalid_frontmatter') : { ok: true, value: unescaped };
}

function parseFrontmatterScalar(rawValue: string): FieldResult<string | null> {
  const trimmed = rawValue.trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') {
    return { ok: true, value: null };
  }
  if (trimmed.startsWith('"')) {
    return parseQuotedScalar(trimmed, '"', unescapeDoubleQuoted);
  }
  if (trimmed.startsWith("'")) {
    return parseQuotedScalar(trimmed, "'", unescapeSingleQuoted);
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    return fail('invalid_frontmatter');
  }
  return { ok: true, value: trimmed };
}

type FrontmatterFields = Record<string, string | null>;

function parseFrontmatterLines(lines: readonly string[]): FieldResult<FrontmatterFields> {
  const fields: FrontmatterFields = {};
  for (const line of lines) {
    if (line.trim() === '') {
      continue;
    }
    const match = FRONTMATTER_ENTRY.exec(line);
    if (!match) {
      return fail('invalid_frontmatter');
    }
    const [, key, rawValue] = match;
    if (!ALLOWED_FRONTMATTER_KEYS.has(key)) {
      return fail('unknown_field');
    }
    if (Object.hasOwn(fields, key)) {
      return fail('invalid_frontmatter');
    }
    const parsed = parseFrontmatterScalar(rawValue);
    if (!parsed.ok) {
      return parsed;
    }
    fields[key] = parsed.value;
  }
  return { ok: true, value: fields };
}

function splitFrontmatter(
  lines: readonly string[],
): FieldResult<{ fields: FrontmatterFields; bodyLines: readonly string[] }> {
  if (lines.length === 0 || !FRONTMATTER_DELIMITER.test(lines[0])) {
    return { ok: true, value: { fields: {}, bodyLines: lines } };
  }
  const endIndex = lines.findIndex((line, index) => index > 0 && FRONTMATTER_DELIMITER.test(line));
  if (endIndex < 0) {
    return fail('invalid_frontmatter');
  }
  const parsed = parseFrontmatterLines(lines.slice(1, endIndex));
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, value: { fields: parsed.value, bodyLines: lines.slice(endIndex + 1) } };
}

function findLeadingHeading(bodyLines: readonly string[]): { index: number; title: string } | null {
  const index = bodyLines.findIndex((line) => line.trim().length > 0);
  if (index < 0) {
    return null;
  }
  const match = H1_HEADING.exec(bodyLines[index]);
  const title = match ? normalizeParagraph(match[1]) : '';
  return title ? { index, title } : null;
}

function resolveTextTitleAndBody(
  fields: FrontmatterFields,
  bodyLines: readonly string[],
  fallbackTitle: string,
): { title: FieldResult<string>; paragraphs: FieldResult<string[]> } {
  const leadingHeading = findLeadingHeading(bodyLines);
  let effectiveLines = bodyLines;
  let titleResult: FieldResult<string>;

  if (Object.hasOwn(fields, 'title')) {
    titleResult = parseRequiredTitle(fields.title);
    if (
      titleResult.ok &&
      leadingHeading &&
      leadingHeading.title.toLowerCase() === titleResult.value.toLowerCase()
    ) {
      effectiveLines = bodyLines.slice(leadingHeading.index + 1);
    }
  } else if (leadingHeading) {
    titleResult = { ok: true, value: leadingHeading.title };
    effectiveLines = bodyLines.slice(leadingHeading.index + 1);
  } else {
    titleResult = parseRequiredTitle(fallbackTitle);
  }

  const paragraphs = splitParagraphs(effectiveLines.join('\n'));
  const paragraphResult: FieldResult<string[]> =
    paragraphs.length > 0 ? { ok: true, value: paragraphs } : fail('invalid_body');
  return { title: titleResult, paragraphs: paragraphResult };
}

/**
 * Parses a Markdown or plain-text import file with optional top YAML frontmatter. Title comes
 * from frontmatter `title` (stripping a duplicate leading `# Heading` line when present), then
 * an initial `# Heading` line (excluded from the body), then `fallbackTitle` (typically the
 * filename without extension).
 */
export function parseTextImportFile(text: string, fallbackTitle: string): ImportParseOutcome {
  const split = splitFrontmatter(stripBom(text).split(/\r?\n/));
  if (!split.ok) {
    return split;
  }
  const { fields, bodyLines } = split.value;
  const { title, paragraphs } = resolveTextTitleAndBody(fields, bodyLines, fallbackTitle);
  return buildArticle(title, paragraphs, {
    author: fields.author,
    sourceUrl: fields.sourceUrl,
    collectedAt: fields.collectedAt,
  });
}
