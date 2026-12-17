import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

// Structured-output diagnostics (R5 Increment 2). Pure: no I/O.
//
// Describes each StructuredOutput attempt of a session from its SDK messages and, when
// `eval live --output-diagnostics` asked for partial messages, from the raw input_json_delta stream.
// Claude Code 2.1.302 replaces a tool input it can't parse with
// {__unparsedToolInput: {raw: <first 2048 characters>, len}} before the SDK sees it, so a transcript
// never holds more of a rejected payload than that.
//
// Nothing here keeps a payload: only lengths, a hash, structural key paths, positions, categories and
// at most a few short excerpts, cut from text that was redacted first. Redaction is best effort (fixed
// patterns), not a guarantee; an excerpt that still looks sensitive is omitted.
//
// Units: every length, position and limit is in UTF-16 code units (JavaScript string length). The
// CLI's own error text calls its count "bytes"; it is `input.length`, the same unit.

const TOOL = 'StructuredOutput';
const UNPARSED_KEY = '__unparsedToolInput';
const ACCEPTED_TEXT = 'Structured output provided successfully';

export const OUTPUT_DIAGNOSTIC_LIMITS = {
  /** StructuredOutput attempts described per evaluation; later ones are only counted. */
  maxAttempts: 10,
  /** input_json_delta text kept per StructuredOutput block; the rest is counted (overflowChars). */
  captureChars: 262_144,
  /** StructuredOutput blocks the capture keeps per session; later ones are only counted. */
  maxBlocks: 10,
  /** Length of one excerpt, cut from redacted text, before control characters are escaped. */
  excerptChars: 120,
  /** Characters on each side of an error position in a vicinity excerpt. */
  vicinityChars: 60,
  /** A sanitized CLI error text. */
  errorTextChars: 300,
  /** A structural path; longer paths end in "…". */
  pathChars: 160,
  /** A key longer than this, or with other characters than [A-Za-z0-9_$-], is shown as <key>. */
  keyChars: 40,
  /** Nesting the prefix scan follows; deeper input stops it (validity then unknown). */
  maxDepth: 64,
  /** Encoded string values listed per scan. */
  maxEncodedValues: 10,
} as const;

export const UNITS = 'UTF-16 code units (JavaScript string length); the CLI error text calls them bytes';

// ---------------------------------------------------------------------------
// Types

export type PrefixScan = {
  /** Every character continues a valid JSON prefix. null: the scan stopped at maxDepth, validity unknown. */
  validPrefix: boolean | null;
  /** The first character that can't continue a valid JSON prefix (this scan's position, not the parser's). */
  firstInvalidAt: number | null;
  /** A complete JSON value was read, followed only by whitespace. */
  complete: boolean;
  /** Open containers where the valid part ends, as sanitized keys and indices ('' at the top level). */
  openPath: string | null;
  /** The valid part ends inside a string. */
  insideString: boolean;
  /** Paths of string values that begin with encoded JSON (a nested value sent as a string). */
  encodedValues: string[];
  depthLimited: boolean;
};

export type ParseErrorCategory = 'unterminated_string' | 'unexpected_end' | 'bad_control_character' | 'bad_escape' | 'expected_token' | 'unexpected_token' | 'other';
/** JSON.parse's failure without its message (V8 quotes input in some messages). Position null: not stated. */
export type ParseFailure = { category: ParseErrorCategory; position: number | null; line: number | null; column: number | null };

export type Outcome = 'accepted' | 'json_parse' | 'schema' | 'other_error' | 'unrecognized_result' | 'no_result';
export type ExcerptKind = 'prefix_tail' | 'stream_vicinity' | 'stream_tail';
/** `from`/`to`: the excerpt's span in the original (unredacted) text. */
export type Excerpt = { kind: ExcerptKind; from: number; to: number; text: string };

export type Comparison = {
  /** length_and_cli_prefix: a rejected input (only the CLI's prefix and length exist). parsed_input: an accepted input. */
  basis: 'length_and_cli_prefix' | 'parsed_input';
  lengthAgrees: boolean | null;
  prefixAgrees: boolean | null;
  /** Characters compared with the CLI's prefix; the rest of the stream is not compared with anything. */
  comparedChars: number | null;
  parsedEqual: boolean | null;
};

export type StreamFacts =
  | { status: 'not_requested' }
  | { status: 'unavailable'; reason: 'capture_failed' | 'no_stream_block' | 'conflicting_stream_blocks' | 'block_limit' }
  | {
      /** matched: the comparison agrees. mismatched: it doesn't. overflowed: the capture hit captureChars. */
      status: 'matched' | 'mismatched' | 'overflowed';
      messageId: string | null;
      /** Characters kept (at most captureChars). */
      capturedLength: number;
      /** Characters received in all deltas of the block. */
      receivedLength: number;
      overflowChars: number;
      deltaCount: number;
      /** SHA-256 of the kept text; `partial` (a hash of a prefix only) when the capture overflowed or the block never ended. */
      sha256: string;
      hashScope: 'complete' | 'partial';
      /** The stream sent content_block_stop for the block; false means the input may be incomplete. */
      blockClosed: boolean;
      comparison: Comparison;
      /** null: the captured text parses. not_attempted: the capture is partial. */
      parse: ParseFailure | null | 'not_attempted';
      scan: PrefixScan;
      stopReason: string | null;
      outputTokens: number | null;
      firstDeltaAt: string | null;
      lastDeltaAt: string | null;
    };

export type Attempt = {
  attempt: number;
  toolUseId: string;
  messageId: string | null;
  at: string | null;
  secondsSinceLastToolResult: number | null;
  outcome: Outcome;
  /** The CLI's error, sanitized: never the payload excerpt it quotes, never free text of unknown errors. */
  cliError: string | null;
  payload: {
    form: 'parsed' | 'unparsed';
    /** The CLI's `len` for an input it couldn't parse (its "bytes"). */
    cliReportedLength: number | null;
    /** Characters of that input the transcript has (Claude Code keeps 2,048). */
    availablePrefixLength: number | null;
    /** JSON.stringify of a parsed input: re-serialized, not the original wire text. */
    reserializedLength: number | null;
    truncatedByCli: boolean;
    prefixScan: PrefixScan | null;
    topLevelKeys: string[];
    encodedValues: string[];
  };
  stream: StreamFacts;
  excerpts: Excerpt[];
  omittedExcerpts: { kind: ExcerptKind; reason: 'unsafe' | 'empty' }[];
  /** observed: read directly from the messages or the stream. inferred: a conclusion drawn from them. */
  findings: { observed: string[]; inferred: string[] };
};

export type OutputDiagnostics = {
  formatVersion: 1;
  units: string;
  limits: typeof OUTPUT_DIAGNOSTIC_LIMITS;
  capture: { requested: boolean; failure: string | null; blocks: number; droppedBlocks: number; ignoredSubagentEvents: number; orphanDeltas: number };
  summary: { attempts: number; accepted: number; rejected: number; truncatedByCli: number; finalOutcome: 'accepted' | 'retries_exhausted' | 'other_result' | 'no_result' };
  attempts: Attempt[];
  droppedAttempts: number;
};

// ---------------------------------------------------------------------------
// JSON prefix scan

type Frame = { kind: 'object'; key: string | null; expect: 'key_or_end' | 'key' | 'colon' | 'value' | 'comma_or_end' } | { kind: 'array'; index: number; expect: 'value_or_end' | 'value' | 'comma_or_end' };

const NUMBER_PREFIX = /^-$|^-?(0|[1-9]\d*)(\.\d*|\.\d+[eE][+-]?\d*|[eE][+-]?\d*)?$/;
const NUMBER_FULL = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const ENCODED_START = /^(\[\s*\{|\{\s*\\"|\[\s*\\")/;

/** Sanitizes a model-generated key for display: plain identifiers only, anything else is <key>. */
function safeKey(key: string, escaped: boolean): string {
  return !escaped && key.length <= OUTPUT_DIAGNOSTIC_LIMITS.keyChars && /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(key) ? key : '<key>';
}

function boundPath(p: string): string {
  return p.length > OUTPUT_DIAGNOSTIC_LIMITS.pathChars ? `${p.slice(0, OUTPUT_DIAGNOSTIC_LIMITS.pathChars)}…` : p;
}

/**
 * Reads `text` as the beginning of one JSON value, character by character, and reports how far it
 * stays valid and which containers are open where it ends. Bounded by maxDepth; never throws.
 */
export function scanJsonPrefix(text: string, limits = OUTPUT_DIAGNOSTIC_LIMITS): PrefixScan {
  const stack: Frame[] = [];
  let done = false;
  let mode: 'ws' | 'string' | 'number' | 'literal' = 'ws';
  let str = { isKey: false, buf: '', escaped: false, esc: false, hex: 0 };
  let num = '';
  let lit = { word: '', at: 0 };
  const encoded: string[] = [];
  const result = (firstInvalidAt: number | null, depthLimited = false): PrefixScan => ({
    validPrefix: depthLimited ? null : firstInvalidAt === null,
    firstInvalidAt,
    complete: firstInvalidAt === null && !depthLimited && done && mode === 'ws',
    openPath: boundPath(pathOf()),
    insideString: mode === 'string',
    encodedValues: encoded,
    depthLimited,
  });
  const pathOf = () =>
    stack
      .map((f) => {
        if (f.kind === 'object') return f.key !== null && (f.expect === 'colon' || f.expect === 'value') ? `.${f.key}` : '';
        return f.expect === 'comma_or_end' ? '' : `[${f.index}]`;
      })
      .join('');
  const valueDone = () => {
    const top = stack.at(-1);
    if (!top) done = true;
    else top.expect = 'comma_or_end';
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (mode === 'string') {
      if (str.hex > 0) {
        if (!/[0-9a-fA-F]/.test(c)) return result(i);
        str.hex--;
        continue;
      }
      if (str.esc) {
        str.esc = false;
        if (c === 'u') str.hex = 4;
        else if (!'"\\/bfnrt'.includes(c)) return result(i);
        str.escaped = true;
        continue;
      }
      if (c === '\\') {
        str.esc = true;
        continue;
      }
      if (c === '"') {
        mode = 'ws';
        const top = stack.at(-1);
        if (str.isKey && top?.kind === 'object') {
          top.key = safeKey(str.buf, str.escaped);
          top.expect = 'colon';
        } else valueDone();
        continue;
      }
      if (c.charCodeAt(0) < 0x20) return result(i);
      if (str.isKey && str.buf.length <= limits.keyChars) str.buf += c;
      continue;
    }
    if (mode === 'number') {
      if (/[0-9eE+\-.]/.test(c)) {
        num += c;
        if (!NUMBER_PREFIX.test(num)) return result(i);
        continue;
      }
      if (!NUMBER_FULL.test(num)) return result(i);
      mode = 'ws';
      valueDone();
    }
    if (mode === 'literal') {
      if (c !== lit.word[lit.at]) return result(i);
      if (++lit.at === lit.word.length) {
        mode = 'ws';
        valueDone();
      }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') continue;
    const top = stack.at(-1);
    const expect = top ? top.expect : done ? 'done' : 'value';
    if (expect === 'done') return result(i);
    if (expect === 'value' || expect === 'value_or_end') {
      if (expect === 'value_or_end' && c === ']') {
        stack.pop();
        valueDone();
        continue;
      }
      if (c === '{' || c === '[') {
        if (stack.length >= limits.maxDepth) return result(null, true);
        stack.push(c === '{' ? { kind: 'object', key: null, expect: 'key_or_end' } : { kind: 'array', index: 0, expect: 'value_or_end' });
      } else if (c === '"') {
        mode = 'string';
        str = { isKey: false, buf: '', escaped: false, esc: false, hex: 0 };
        if (ENCODED_START.test(text.slice(i + 1, i + 5)) && encoded.length < limits.maxEncodedValues) encoded.push(boundPath(pathOf()));
      } else if (c === '-' || (c >= '0' && c <= '9')) {
        mode = 'number';
        num = c;
      } else if (c === 't' || c === 'f' || c === 'n') {
        mode = 'literal';
        lit = { word: c === 't' ? 'true' : c === 'f' ? 'false' : 'null', at: 1 };
      } else return result(i);
      continue;
    }
    if (top?.kind === 'object') {
      if ((expect === 'key_or_end' || expect === 'comma_or_end') && c === '}') {
        stack.pop();
        valueDone();
      } else if ((expect === 'key_or_end' || expect === 'key') && c === '"') {
        mode = 'string';
        str = { isKey: true, buf: '', escaped: false, esc: false, hex: 0 };
      } else if (expect === 'colon' && c === ':') top.expect = 'value';
      else if (expect === 'comma_or_end' && c === ',') top.expect = 'key';
      else return result(i);
      continue;
    }
    if (top?.kind === 'array' && expect === 'comma_or_end') {
      if (c === ']') {
        stack.pop();
        valueDone();
      } else if (c === ',') {
        top.index++;
        top.expect = 'value';
      } else return result(i);
      continue;
    }
    return result(i);
  }
  if (mode === 'number' && NUMBER_FULL.test(num) && stack.length === 0) {
    mode = 'ws';
    done = true;
  }
  return result(null);
}

// ---------------------------------------------------------------------------
// Parser failures

const PARSE_CATEGORIES: [RegExp, ParseErrorCategory][] = [
  [/Unterminated string/i, 'unterminated_string'],
  [/Unexpected end of JSON input/i, 'unexpected_end'],
  [/Bad control character/i, 'bad_control_character'],
  [/Bad (escaped character|Unicode escape)/i, 'bad_escape'],
  [/^Expected/i, 'expected_token'],
  [/Unexpected (token|non-whitespace|number|string)/i, 'unexpected_token'],
];

/** null when `text` parses. Keeps the category and V8's stated position only; never the message. */
export function parseFailure(text: string): ParseFailure | null {
  try {
    JSON.parse(text);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const category = PARSE_CATEGORIES.find(([re]) => re.test(message))?.[1] ?? 'other';
    const position = /\bat position (\d+)/.exec(message);
    const lineColumn = /\(line (\d+) column (\d+)\)/.exec(message);
    return { category, position: position ? Number(position[1]) : null, line: lineColumn ? Number(lineColumn[1]) : null, column: lineColumn ? Number(lineColumn[2]) : null };
  }
}

// ---------------------------------------------------------------------------
// Redaction

const SECRET_KEYS = String.raw`password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|credentials?|access[_-]?token|refresh[_-]?token|client[_-]?secret|cookie|session[_-]?id`;
const UNSAFE = /(password|passwd|secret|api[_-]?key|authorization|credential|cookie|bearer|sk-ant)/i;
const REDACTED_PAIR = new RegExp(String.raw`\b(?:${SECRET_KEYS}|bearer|basic)[\\"'\s:=]*\[redacted\]`, 'gi');

/** A path separator as it may appear in raw JSON: any run of backslashes (escaped once, twice, ...) or a slash. */
const SEP = String.raw`(?:\\+|/)`;

function redactionPattern(roots: string[]): RegExp {
  const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Each root matched segment by segment, whatever its separators' escaping.
  const spellings = [...new Set(roots.filter((r) => r.length > 3).map((r) => r.split(/[\\/]+/).filter(Boolean).map(literal).join(SEP)))].sort((a, b) => b.length - a.length);
  const parts = [
    spellings.length > 0 ? `(?<root>${spellings.join('|')})` : null,
    String.raw`(?<home>[A-Za-z]:${SEP}Users${SEP}[^\\/"'\s:*?<>|]+|/(?:home|Users)/[^/"'\s]+)`,
    // "key": "value", \"key\": \"value\" (inside an encoded string), "key": 123, and a value cut off at the end.
    String.raw`(?<jkey>\\?"(?:${SECRET_KEYS})\\?"\s*:\s*)(?<jval>"(?:[^"\\]|\\.)*(?:"|$)|\\"[^"]*?(?:\\"|$)|[^,}\]\s"\\]+)`,
    String.raw`(?<kvkey>\b(?:${SECRET_KEYS})\s*[:=]\s*)(?<kvval>(?:Bearer|Basic)\s+[^\s,;"'}\]]+|"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;"'}\]]+)`,
    String.raw`(?<ant>sk-ant-[A-Za-z0-9_-]*)`,
    String.raw`(?<bearer>\bBearer\s+)[A-Za-z0-9._~+/=-]+`,
    String.raw`(?<run>[A-Za-z0-9+/=_-]{40,})`,
  ].filter((p): p is string => p !== null);
  return new RegExp(parts.join('|'), 'gi');
}

/**
 * Redacts `text` in one pass and returns a map from positions in `text` to positions in the result
 * (a position inside a replaced span maps to the start of its replacement).
 */
export function redact(text: string, roots: string[]): { text: string; map: (position: number) => number } {
  const spans: { start: number; end: number; newStart: number; newEnd: number }[] = [];
  let shift = 0;
  const out = text.replace(redactionPattern(roots), (...args: unknown[]) => {
    const match = args[0] as string;
    const groups = args.at(-1) as Record<string, string | undefined>;
    const offset = args.at(-3) as number;
    let replacement: string;
    if (groups.root) replacement = '<workspace>';
    else if (groups.home) replacement = '<home>';
    else if (groups.jkey !== undefined) {
      const value = groups.jval ?? '';
      const closed = (q: string) => value.length > q.length && value.endsWith(q);
      replacement = groups.jkey + (value.startsWith('\\"') ? `\\"[redacted]${closed('\\"') ? '\\"' : ''}` : value.startsWith('"') ? `"[redacted]${closed('"') ? '"' : ''}` : '[redacted]');
    } else if (groups.kvkey !== undefined) replacement = `${groups.kvkey}[redacted]`;
    else if (groups.bearer) replacement = 'Bearer [redacted]';
    else replacement = '[redacted]';
    spans.push({ start: offset, end: offset + match.length, newStart: offset + shift, newEnd: offset + shift + replacement.length });
    shift += replacement.length - match.length;
    return replacement;
  });
  const map = (position: number) => {
    let delta = 0;
    for (const s of spans) {
      if (position < s.start) break;
      if (position < s.end) return s.newStart;
      delta = s.newEnd - s.end;
    }
    return position + delta;
  };
  return { text: out, map };
}

/** C0 and C1 controls, line and paragraph separators, bidi embeddings and isolates (built from code points). */
const INVISIBLE = new RegExp(`[${[[0x00, 0x1f], [0x7f, 0x9f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069]].map(([a, b]) => `\\u${a!.toString(16).padStart(4, '0')}-\\u${b!.toString(16).padStart(4, '0')}`).join('')}]`, 'g');

/** Control, line-separator and bidi characters as visible \uXXXX text. */
function escapeControls(s: string): string {
  return s.replace(INVISIBLE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * One excerpt of `text` around [from, to) in original coordinates: the text is redacted first, the
 * span cut from the result without splitting a surrogate pair, and dropped when it still looks unsafe.
 */
function excerptOf(kind: ExcerptKind, text: string, from: number, to: number, roots: string[], sink: Pick<Attempt, 'excerpts' | 'omittedExcerpts'>): void {
  const r = redact(text, roots);
  let start = r.map(Math.max(0, from));
  let end = Math.min(r.text.length, Math.max(start, r.map(Math.min(text.length, to))));
  if (to >= text.length) end = r.text.length;
  if (start > 0 && /[\uDC00-\uDFFF]/.test(r.text[start] ?? '')) start++;
  if (end < r.text.length && /[\uD800-\uDBFF]/.test(r.text[end - 1] ?? '')) end--;
  let cut = r.text.slice(start, end);
  // A token cut off at the end of the input can't be recognized as a secret; don't show its tail.
  if (end === r.text.length) cut = cut.replace(/[A-Za-z0-9+/=_-]{12,}$/, '[redacted]');
  if (cut.trim() === '') return void sink.omittedExcerpts.push({ kind, reason: 'empty' });
  // Whatever a redaction already covered (a key and its marker) is fine; any other sensitive word is not.
  const residue = cut.replace(REDACTED_PAIR, '').replaceAll('[redacted]', '');
  if (UNSAFE.test(residue)) return void sink.omittedExcerpts.push({ kind, reason: 'unsafe' });
  sink.excerpts.push({ kind, from: Math.max(0, from), to: Math.min(text.length, to), text: `${start > 0 ? '…' : ''}${escapeControls(cut)}${end < r.text.length ? '…' : ''}` });
}

// ---------------------------------------------------------------------------
// The opt-in stream capture

type CapturedMessage = { id: string | null; stopReason: string | null; outputTokens: number | null; blocks: Map<number, Block> };
// Kept text is `chunks` (joined segments) then `pending` (recent deltas): every PENDING_JOIN deltas are
// joined into one segment, so tiny deltas never cost one array entry each.
const PENDING_JOIN = 256;
type Block = { toolUseId: string; message: CapturedMessage; chunks: string[]; pending: string[]; kept: number; received: number; deltas: number; firstAt: number | null; lastAt: number | null; closed: boolean; conflict: boolean };
export type CapturedBlock = { toolUseId: string; messageId: string | null; text: string; receivedLength: number; overflowChars: number; deltaCount: number; closed: boolean; stopReason: string | null; outputTokens: number | null; firstDeltaAt: string | null; lastDeltaAt: string | null; conflict: boolean };

/**
 * Collects the input_json_delta text of top-level StructuredOutput tool-use blocks from `stream_event`
 * messages (`includePartialMessages`), keyed by API message and block index, and the stop reason and
 * output tokens of each API message. Everything else (thinking, text, other tools, subagents) is
 * dropped on arrival. Bounded for the whole session: at most maxBlocks blocks of captureChars each
 * (everything past that is only counted), and no per-message state outlives its block; add() never throws.
 */
export class StructuredOutputCapture {
  readonly stats = { events: 0, droppedBlocks: 0, ignoredSubagentEvents: 0, orphanDeltas: 0 };
  failure: string | null = null;
  private current: CapturedMessage | null = null;
  private readonly all: Block[] = [];
  private readonly limits: typeof OUTPUT_DIAGNOSTIC_LIMITS;
  private readonly now: () => number;

  constructor(limits = OUTPUT_DIAGNOSTIC_LIMITS, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  add(message: unknown): void {
    if (this.failure) return;
    try {
      this.take(message);
    } catch {
      this.failure = 'the capture stopped after an unexpected stream event';
    }
  }

  private take(message: unknown): void {
    if (!isRecord(message) || message.type !== 'stream_event') return;
    this.stats.events++;
    if (message.parent_tool_use_id !== null && message.parent_tool_use_id !== undefined) {
      this.stats.ignoredSubagentEvents++;
      return;
    }
    const event = message.event;
    if (!isRecord(event)) return;
    switch (event.type) {
      case 'message_start': {
        const id = isRecord(event.message) && typeof event.message.id === 'string' ? event.message.id : null;
        this.current = { id, stopReason: null, outputTokens: null, blocks: new Map() };
        return;
      }
      case 'content_block_start': {
        const block = event.content_block;
        if (!this.current || typeof event.index !== 'number' || !isRecord(block) || block.type !== 'tool_use' || block.name !== TOOL || typeof block.id !== 'string') return;
        if (this.all.length >= this.limits.maxBlocks) {
          this.stats.droppedBlocks++;
          return;
        }
        const entry: Block = { toolUseId: block.id, message: this.current, chunks: [], pending: [], kept: 0, received: 0, deltas: 0, firstAt: null, lastAt: null, closed: false, conflict: false };
        for (const other of this.all) if (other.toolUseId === entry.toolUseId) other.conflict = entry.conflict = true;
        this.all.push(entry);
        this.current.blocks.set(event.index, entry);
        return;
      }
      case 'content_block_delta': {
        const delta = event.delta;
        if (!isRecord(delta) || delta.type !== 'input_json_delta') return;
        const entry = typeof event.index === 'number' ? this.current?.blocks.get(event.index) : undefined;
        if (!entry || entry.closed || typeof delta.partial_json !== 'string') {
          this.stats.orphanDeltas++;
          return;
        }
        const text = delta.partial_json;
        const room = this.limits.captureChars - entry.kept;
        if (room > 0) {
          const part = text.length <= room ? text : text.slice(0, room);
          entry.pending.push(part);
          entry.kept += part.length;
          if (entry.pending.length >= PENDING_JOIN) entry.chunks.push(entry.pending.splice(0).join(''));
        }
        entry.received += text.length;
        entry.deltas++;
        const t = this.now();
        entry.firstAt ??= t;
        entry.lastAt = t;
        return;
      }
      case 'content_block_stop': {
        const entry = typeof event.index === 'number' ? this.current?.blocks.get(event.index) : undefined;
        if (entry) entry.closed = true;
        return;
      }
      case 'message_delta': {
        if (!this.current) return;
        const reason = isRecord(event.delta) ? event.delta.stop_reason : undefined;
        if (typeof reason === 'string') this.current.stopReason = /^[a-z_]{1,40}$/.test(reason) ? reason : 'other';
        const tokens = isRecord(event.usage) ? event.usage.output_tokens : undefined;
        if (typeof tokens === 'number' && Number.isFinite(tokens)) this.current.outputTokens = tokens;
        return;
      }
      case 'message_stop':
        this.current = null;
        return;
      default:
        return;
    }
  }

  blocks(): CapturedBlock[] {
    const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
    return this.all.map((b) => ({
      toolUseId: b.toolUseId,
      messageId: b.message.id,
      text: b.chunks.join('') + b.pending.join(''),
      receivedLength: b.received,
      overflowChars: b.received - b.kept,
      deltaCount: b.deltas,
      closed: b.closed,
      stopReason: b.message.stopReason,
      outputTokens: b.message.outputTokens,
      firstDeltaAt: iso(b.firstAt),
      lastDeltaAt: iso(b.lastAt),
      conflict: b.conflict,
    }));
  }
}

// ---------------------------------------------------------------------------
// Diagnostics

export type DiagnoseOptions = {
  /** The session's capture; null or absent when partial messages were not requested. */
  capture?: StructuredOutputCapture | null;
  /** Folders replaced by <workspace> in excerpts (e.g. the evaluation workspace root). */
  roots?: string[];
};

/** Describes every top-level StructuredOutput attempt in `messages` (SDK messages, any shape tolerated). */
export function structuredOutputDiagnostics(messages: readonly unknown[], options: DiagnoseOptions = {}): OutputDiagnostics {
  const limits = OUTPUT_DIAGNOSTIC_LIMITS;
  const roots = options.roots ?? [];
  const capture = options.capture ?? null;
  const blocks = capture ? capture.blocks() : [];
  const calls: { id: string; messageId: string | null; at: string | null; since: number | null; input: unknown; result: { isError: boolean; text: string } | null }[] = [];
  let lastToolResultAt: string | null = null;
  let final: OutputDiagnostics['summary']['finalOutcome'] = 'no_result';

  for (const message of messages) {
    if (!isRecord(message)) continue;
    const timestamp = typeof message.timestamp === 'string' ? message.timestamp : null;
    const content = isRecord(message.message) && Array.isArray(message.message.content) ? message.message.content : [];
    if (message.type === 'assistant' && (message.parent_tool_use_id ?? null) === null) {
      for (const block of content) {
        if (!isRecord(block) || block.type !== 'tool_use' || block.name !== TOOL || typeof block.id !== 'string') continue;
        const since = timestamp && lastToolResultAt ? (Date.parse(timestamp) - Date.parse(lastToolResultAt)) / 1000 : null;
        calls.push({ id: block.id, messageId: isRecord(message.message) && typeof message.message.id === 'string' ? message.message.id : null, at: timestamp, since: since !== null && Number.isFinite(since) ? since : null, input: block.input, result: null });
      }
    } else if (message.type === 'user') {
      for (const block of content) {
        if (!isRecord(block) || block.type !== 'tool_result') continue;
        const call = calls.find((c) => c.id === block.tool_use_id);
        if (call && !call.result) call.result = { isError: block.is_error === true, text: textOf(block.content) };
        if (timestamp) lastToolResultAt = timestamp;
      }
    } else if (message.type === 'result') {
      final = message.subtype === 'success' && message.structured_output !== undefined ? 'accepted' : message.subtype === 'error_max_structured_output_retries' ? 'retries_exhausted' : 'other_result';
    }
  }

  const attempts = calls.slice(0, limits.maxAttempts).map((call, i) => describe(call, i + 1, blocks, capture, roots));
  const outcomes = calls.map((c) => outcomeOf(c.result).outcome);
  return {
    formatVersion: 1,
    units: UNITS,
    limits,
    capture: {
      requested: capture !== null,
      failure: capture?.failure ?? null,
      blocks: blocks.length,
      droppedBlocks: capture?.stats.droppedBlocks ?? 0,
      ignoredSubagentEvents: capture?.stats.ignoredSubagentEvents ?? 0,
      orphanDeltas: capture?.stats.orphanDeltas ?? 0,
    },
    summary: {
      attempts: calls.length,
      accepted: outcomes.filter((o) => o === 'accepted').length,
      rejected: outcomes.filter((o) => o === 'json_parse' || o === 'schema' || o === 'other_error').length,
      truncatedByCli: calls.filter((c) => unparsedOf(c.input)?.truncated).length,
      finalOutcome: final,
    },
    attempts,
    droppedAttempts: Math.max(0, calls.length - limits.maxAttempts),
  };
}

function describe(
  call: { id: string; messageId: string | null; at: string | null; since: number | null; input: unknown; result: { isError: boolean; text: string } | null },
  n: number,
  blocks: CapturedBlock[],
  capture: StructuredOutputCapture | null,
  roots: string[],
): Attempt {
  const { outcome, cliError } = outcomeOf(call.result);
  const unparsed = unparsedOf(call.input);
  const attempt: Attempt = {
    attempt: n,
    toolUseId: safeId(call.id),
    messageId: call.messageId === null ? null : safeId(call.messageId),
    at: call.at,
    secondsSinceLastToolResult: call.since,
    outcome,
    cliError,
    payload: {
      form: unparsed ? 'unparsed' : 'parsed',
      cliReportedLength: unparsed?.len ?? null,
      availablePrefixLength: unparsed?.raw.length ?? null,
      reserializedLength: unparsed ? null : safeLength(call.input),
      truncatedByCli: unparsed?.truncated ?? false,
      prefixScan: unparsed ? scanJsonPrefix(unparsed.raw) : null,
      topLevelKeys: !unparsed && isRecord(call.input) ? Object.keys(call.input).slice(0, 20).map((k) => safeKey(k, false)) : [],
      encodedValues: unparsed ? [] : encodedValuesOf(call.input),
    },
    stream: { status: 'not_requested' },
    excerpts: [],
    omittedExcerpts: [],
    findings: { observed: [], inferred: [] },
  };
  const { observed, inferred } = attempt.findings;
  if (outcome === 'json_parse') observed.push('The CLI rejected the input as invalid JSON.');
  if (outcome === 'schema') observed.push('The CLI parsed the input, and it failed the output schema.');
  if (unparsed) {
    const scan = attempt.payload.prefixScan!;
    excerptOf('prefix_tail', unparsed.raw, unparsed.raw.length - OUTPUT_DIAGNOSTIC_LIMITS.excerptChars, unparsed.raw.length, roots, attempt);
    if (unparsed.truncated) observed.push(`The transcript keeps ${unparsed.raw.length} of the ${unparsed.len} characters the CLI received (Claude Code's own limit); the other ${unparsed.len - unparsed.raw.length} are not in the transcript.`);
    if (scan.validPrefix === true) {
      observed.push(`The kept prefix is valid JSON so far${scan.openPath ? `, open at ${scan.openPath}${scan.insideString ? ' (inside a string)' : ''}` : ''}.`);
      if (unparsed.truncated) inferred.push(`The parse failure lies in the ${unparsed.len - unparsed.raw.length} characters the CLI did not keep: either an invalid character there, or the input ended before the value was complete. The transcript can't tell which.`);
    } else if (scan.validPrefix === false) observed.push(`The kept prefix stops being valid JSON at character ${scan.firstInvalidAt}.`);
    if (scan.encodedValues.length > 0) observed.push(`String values that begin with encoded JSON: ${scan.encodedValues.join(', ')}.`);
  } else if (attempt.payload.encodedValues.length > 0) observed.push(`String values that begin with encoded JSON: ${attempt.payload.encodedValues.join(', ')}.`);
  if (capture) attempt.stream = streamFacts(call, unparsed, blocks, capture, roots, attempt);
  return attempt;
}

function streamFacts(
  call: { id: string; input: unknown },
  unparsed: { raw: string; len: number; truncated: boolean } | null,
  blocks: CapturedBlock[],
  capture: StructuredOutputCapture,
  roots: string[],
  attempt: Attempt,
): StreamFacts {
  if (capture.failure) return { status: 'unavailable', reason: 'capture_failed' };
  const mine = blocks.filter((b) => b.toolUseId === call.id);
  if (mine.length === 0) return { status: 'unavailable', reason: capture.stats.droppedBlocks > 0 ? 'block_limit' : 'no_stream_block' };
  if (mine.length > 1 || mine[0]!.conflict) return { status: 'unavailable', reason: 'conflicting_stream_blocks' };
  const b = mine[0]!;
  const overflowed = b.overflowChars > 0;
  const text = b.text;
  let comparison: Comparison;
  if (unparsed) {
    // The stream must contain the whole CLI prefix; a shorter stream can't agree with it.
    comparison = { basis: 'length_and_cli_prefix', lengthAgrees: b.receivedLength === unparsed.len, prefixAgrees: text.length >= unparsed.raw.length && text.startsWith(unparsed.raw), comparedChars: unparsed.raw.length, parsedEqual: null };
  } else {
    let parsedEqual = false;
    if (!overflowed) {
      try {
        parsedEqual = isDeepStrictEqual(JSON.parse(text), call.input);
      } catch {
        parsedEqual = false;
      }
    }
    comparison = { basis: 'parsed_input', lengthAgrees: null, prefixAgrees: null, comparedChars: null, parsedEqual: overflowed ? null : parsedEqual };
  }
  const agrees = comparison.basis === 'parsed_input' ? comparison.parsedEqual === true : comparison.lengthAgrees === true && comparison.prefixAgrees === true;
  const status = overflowed ? 'overflowed' : agrees ? 'matched' : 'mismatched';
  const parse = overflowed ? ('not_attempted' as const) : parseFailure(text);
  const scan = scanJsonPrefix(text);
  const { observed, inferred } = attempt.findings;

  observed.push(`The stream delivered ${b.receivedLength} characters in ${b.deltaCount} deltas${overflowed ? `; the capture kept the first ${text.length}` : ''}; the API message stopped with ${b.stopReason ?? 'an unknown reason'}${b.outputTokens !== null ? ` after ${b.outputTokens} output tokens` : ''}.`);
  if (!b.closed) observed.push('The stream never closed this block (no content_block_stop): the captured input may be incomplete, and its hash is partial.');
  if (status === 'matched' && comparison.basis === 'length_and_cli_prefix') observed.push(`The stream has the CLI's length and agrees with its ${comparison.comparedChars}-character prefix; the rest is not compared with anything.`);
  if (status === 'mismatched') observed.push(comparison.basis === 'parsed_input' ? 'The parsed stream differs from the input the CLI accepted.' : `The stream ${comparison.lengthAgrees ? 'has the CLI length' : `has ${b.receivedLength} characters, the CLI reported ${unparsed?.len}`}${comparison.prefixAgrees ? ' and agrees with its prefix' : ' and differs from its prefix'}.`);
  if (parse !== 'not_attempted' && parse !== null) {
    observed.push(`JSON.parse fails: ${parse.category}${parse.position !== null ? ` at character ${parse.position}` : ', position not stated'}.`);
    if (scan.validPrefix === true && !scan.complete) observed.push(`The captured input ends before the JSON value is complete${scan.openPath ? ` (open at ${scan.openPath})` : ''}.`);
  }
  if (status === 'mismatched' && unparsed && b.receivedLength > unparsed.len && comparison.prefixAgrees) inferred.push('The stream carried more than the CLI parsed: the input was cut inside Claude Code, after the API delivered it.');
  if (b.stopReason === 'max_tokens') inferred.push('The output token limit ended the attempt.');
  if (status === 'matched' && b.closed && scan.validPrefix === true && !scan.complete && b.stopReason !== 'max_tokens') inferred.push('The observed tool-input stream ended before the JSON value was complete, and the CLI received the same input: the input was not cut inside Claude Code. The capture does not show what ended the stream.');

  if (parse !== 'not_attempted' && parse !== null && parse.position !== null) {
    excerptOf('stream_vicinity', text, parse.position - OUTPUT_DIAGNOSTIC_LIMITS.vicinityChars, parse.position + OUTPUT_DIAGNOSTIC_LIMITS.vicinityChars, roots, attempt);
  } else if (scan.firstInvalidAt !== null) {
    excerptOf('stream_vicinity', text, scan.firstInvalidAt - OUTPUT_DIAGNOSTIC_LIMITS.vicinityChars, scan.firstInvalidAt + OUTPUT_DIAGNOSTIC_LIMITS.vicinityChars, roots, attempt);
  }
  excerptOf('stream_tail', text, text.length - OUTPUT_DIAGNOSTIC_LIMITS.excerptChars, text.length, roots, attempt);

  return {
    status,
    messageId: b.messageId === null ? null : safeId(b.messageId),
    capturedLength: text.length,
    receivedLength: b.receivedLength,
    overflowChars: b.overflowChars,
    deltaCount: b.deltaCount,
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    hashScope: overflowed || !b.closed ? 'partial' : 'complete',
    blockClosed: b.closed,
    comparison,
    parse,
    scan,
    stopReason: b.stopReason,
    outputTokens: b.outputTokens,
    firstDeltaAt: b.firstDeltaAt,
    lastDeltaAt: b.lastDeltaAt,
  };
}

/** The attempt's outcome and a sanitized CLI error: fixed wording, never the payload excerpt or free text. */
function outcomeOf(result: { isError: boolean; text: string } | null): { outcome: Outcome; cliError: string | null } {
  if (!result) return { outcome: 'no_result', cliError: null };
  const text = result.text;
  if (!result.isError) return text.trim() === ACCEPTED_TEXT ? { outcome: 'accepted', cliError: null } : { outcome: 'unrecognized_result', cliError: null };
  if (/could not be parsed as JSON/.test(text)) {
    const quoted = /You sent \(first (\d+) of (\d+) bytes\)/.exec(text);
    return {
      outcome: 'json_parse',
      cliError: quoted
        ? `InputValidationError: StructuredOutput input could not be parsed as JSON (the CLI quoted the first ${quoted[1]} of ${quoted[2]} characters; the excerpt is not kept)`
        : 'InputValidationError: StructuredOutput input could not be parsed as JSON (the excerpt is not kept)',
    };
  }
  const schema = /Output does not match required schema: ?([^\n<]*)/.exec(text);
  if (schema) return { outcome: 'schema', cliError: `Output does not match required schema: ${schemaDetail(schema[1] ?? '')}`.slice(0, OUTPUT_DIAGNOSTIC_LIMITS.errorTextChars) };
  const kind = /\b([A-Z][A-Za-z]{0,40}Error)\b/.exec(text)?.[1] ?? 'Error';
  return { outcome: 'other_error', cliError: `${kind} (text not kept: ${text.length} characters)` };
}

/** "<instance path>: <validator message>" with model-generated keys and quoted or parenthesized values removed. */
function schemaDetail(detail: string): string {
  const at = detail.indexOf(': ');
  const rawPath = at === -1 ? '' : detail.slice(0, at);
  const message = at === -1 ? detail : detail.slice(at + 2);
  const pathText = rawPath === 'root' ? 'root' : rawPath.split('/').map((s) => (s === '' || /^\d+$/.test(s) ? s : safeKey(s, false))).join('/');
  const cleaned = message
    .replace(/\([^)]*\)?/g, '')
    .replace(/'[^']*'?|"[^"]*"?/g, '<value>')
    .replace(/[^A-Za-z0-9 ,._<>=-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return at === -1 ? cleaned : `${pathText}: ${cleaned}`;
}

function unparsedOf(input: unknown): { raw: string; len: number; truncated: boolean } | null {
  if (!isRecord(input)) return null;
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== UNPARSED_KEY) return null;
  const wrapper = input[UNPARSED_KEY];
  if (!isRecord(wrapper) || typeof wrapper.raw !== 'string' || typeof wrapper.len !== 'number') return null;
  return { raw: wrapper.raw, len: wrapper.len, truncated: wrapper.raw.length < wrapper.len };
}

/** Paths of string values (depth ≤ 4) that begin with encoded JSON. */
function encodedValuesOf(value: unknown, at = '', depth = 0, out: string[] = []): string[] {
  if (out.length >= OUTPUT_DIAGNOSTIC_LIMITS.maxEncodedValues || depth > 4) return out;
  if (typeof value === 'string') {
    if (/^\s*(\[\s*[{"]|\{\s*")/.test(value)) out.push(boundPath(at));
  } else if (Array.isArray(value)) value.slice(0, 50).forEach((v, i) => encodedValuesOf(v, `${at}[${i}]`, depth + 1, out));
  else if (isRecord(value)) for (const [k, v] of Object.entries(value).slice(0, 50)) encodedValuesOf(v, `${at}.${safeKey(k, false)}`, depth + 1, out);
  return out;
}

function safeLength(value: unknown): number | null {
  try {
    return JSON.stringify(value)?.length ?? null;
  } catch {
    return null;
  }
}

/** Tool-use and message IDs are API identifiers; anything else is replaced. */
function safeId(id: string): string {
  return /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : '<id>';
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (isRecord(c) && typeof c.text === 'string' ? c.text : '')).join('');
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Rendering (eval diagnose)

/** A Markdown table for one evaluation: facts and redacted excerpts only. */
export function renderOutputDiagnostics(evalId: string, d: OutputDiagnostics): string {
  const out = [
    `## ${evalId}: ${d.summary.attempts} StructuredOutput attempt(s), ${d.summary.rejected} rejected, final ${d.summary.finalOutcome}; stream capture ${d.capture.requested ? (d.capture.failure ? `FAILED (${d.capture.failure})` : 'on') : 'off'}`,
    '',
    `Lengths in ${d.units}.`,
    '',
    '| # | Outcome | CLI length | Kept | Truncated by CLI | Kept prefix | Stream | s since last tool result |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const a of d.attempts) {
    const p = a.payload;
    const scan = p.prefixScan;
    const prefix = !scan
      ? `parsed (${p.reserializedLength ?? '?'} re-serialized)`
      : scan.validPrefix === true
        ? `valid prefix${scan.openPath ? `, open at \`${scan.openPath}\`` : ''}${scan.insideString ? ' (in a string)' : ''}`
        : scan.validPrefix === false
          ? `invalid at ${scan.firstInvalidAt}`
          : 'not scanned (too deep)';
    const s = a.stream;
    const stream = s.status === 'not_requested' ? '–' : s.status === 'unavailable' ? `unavailable (${s.reason})` : `${s.status}: ${s.receivedLength} chars, stop ${s.stopReason ?? '?'}, ${s.outputTokens ?? '?'} tokens, parse ${s.parse === null ? 'ok' : s.parse === 'not_attempted' ? 'not attempted' : `${s.parse.category}@${s.parse.position ?? '?'}`}`;
    out.push(`| ${a.attempt} | ${a.outcome} | ${p.cliReportedLength ?? '–'} | ${p.availablePrefixLength ?? '–'} | ${p.truncatedByCli ? 'yes' : 'no'} | ${prefix} | ${stream} | ${a.secondsSinceLastToolResult ?? '?'} |`);
  }
  if (d.droppedAttempts > 0) out.push('', `${d.droppedAttempts} more attempt(s) counted, not described.`);
  for (const a of d.attempts) {
    if (a.findings.observed.length + a.findings.inferred.length === 0) continue;
    out.push('', `**Attempt ${a.attempt}**`);
    for (const f of a.findings.observed) out.push(`- Observed: ${f}`);
    for (const f of a.findings.inferred) out.push(`- Inferred: ${f}`);
    for (const e of a.excerpts) out.push(`- Excerpt (${e.kind}, ${e.from}–${e.to}, redacted): \`${e.text.replaceAll('`', "'")}\``);
    for (const e of a.omittedExcerpts) out.push(`- Excerpt (${e.kind}) omitted: ${e.reason}`);
  }
  return out.join('\n');
}
