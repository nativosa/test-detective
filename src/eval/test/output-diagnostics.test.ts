import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import {
  OUTPUT_DIAGNOSTIC_LIMITS,
  parseFailure,
  redact,
  renderOutputDiagnostics,
  scanJsonPrefix,
  structuredOutputDiagnostics,
  StructuredOutputCapture,
} from '../output-diagnostics.ts';
import type { OutputDiagnostics } from '../output-diagnostics.ts';

// Structured-output diagnostics (R5 Increment 2), synthetic only: no saved run, no SDK, no model.
// Claude Code 2.1.302 replaces an input it can't parse with {__unparsedToolInput: {raw: first 2048
// characters, len}}; the opt-in capture sees the raw input_json_delta stream. These tests cannot show
// that a real session emits complete StructuredOutput deltas; only a live session can.

const WS = 'C:\\td-eval\\work\\ws-abc123\\project';
const OK = 'Structured output provided successfully';

/** A report-shaped JSON text; `pad` lengthens the evidence notes so the text passes 2,048 characters. */
function reportText(pad = 0, notes: string[] = []): string {
  const evidence = Array.from({ length: 6 }, (_, i) => ({ kind: 'trace', status: 'inspected', ref: 'get_trace_summary', note: notes[i] ?? `Retry 0, trace status ok. ${'detail '.repeat(pad)}` }));
  return JSON.stringify({
    status: 'investigated',
    message: 'One failure investigated.',
    investigations: [
      {
        testId: 'spec-1@abc123def456',
        classification: 'Application defect',
        failureSummary: 'The backend answered 500.',
        sourceMismatch: false,
        evidence,
        analysis: [{ point: 'The 500 came from the backend.', evidenceRefs: ['get_trace_summary'] }],
        confidence: { level: 'High', justification: 'Direct evidence.' },
        proposedFix: 'Fix the endpoint.',
        verificationSteps: ['npx playwright test'],
      },
    ],
  });
}

let clock = Date.parse('2026-12-16T17:16:00.000Z');
const ts = (seconds = 1) => new Date((clock += seconds * 1000)).toISOString();
const unparsed = (raw: string) => ({ __unparsedToolInput: { raw: raw.slice(0, 2048), len: raw.length } });
const so = (id: string, input: unknown, msgId = `msg_${id}`, seconds = 18) => ({ type: 'assistant', parent_tool_use_id: null, timestamp: ts(seconds), message: { id: msgId, content: [{ type: 'tool_use', id, name: 'StructuredOutput', input }] } });
const result = (id: string, text: string, isError = false) => ({ type: 'user', parent_tool_use_id: null, timestamp: ts(0), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: text }] } });
const jsonError = (raw: string) =>
  `<tool_use_error>InputValidationError: StructuredOutput was called with input that could not be parsed as JSON.\nYou sent (first ${Math.min(200, raw.length)} of ${raw.length} bytes): ${raw.slice(0, 200)}\nCommon causes: unescaped backslashes in file paths (use / or \\\\), unescaped control characters, or truncated output. Retry with valid JSON.</tool_use_error>`;
const success = (structured: unknown) => ({ type: 'result', subtype: 'success', is_error: false, structured_output: structured });
const exhausted = () => ({ type: 'result', subtype: 'error_max_structured_output_retries', is_error: true, errors: ['x'] });
const start = () => ({ type: 'system', subtype: 'init', timestamp: ts(0) });
const toolResultBefore = () => ({ type: 'user', parent_tool_use_id: null, timestamp: ts(0), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'source' }] } });

/** The stream events of one API message whose block 1 is a StructuredOutput tool use with `text` as input. */
function streamOf(msgId: string, toolUseId: string, text: string, o: { chunk?: number; stop?: string; outputTokens?: number; parent?: string | null; name?: string } = {}) {
  const ev = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: o.parent ?? null, uuid: 'u', session_id: 's', event });
  const chunk = o.chunk ?? 97;
  const deltas = [];
  for (let i = 0; i < text.length; i += chunk) deltas.push(ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: text.slice(i, i + chunk) } }));
  return [
    ev({ type: 'message_start', message: { id: msgId, usage: { output_tokens: 1 } } }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private reasoning sk-ant-thinking' } }),
    ev({ type: 'content_block_stop', index: 0 }),
    ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: toolUseId, name: o.name ?? 'StructuredOutput', input: {} } }),
    ...deltas,
    ev({ type: 'content_block_stop', index: 1 }),
    ev({ type: 'message_delta', delta: { stop_reason: o.stop ?? 'tool_use' }, usage: { output_tokens: o.outputTokens ?? 1234 } }),
    ev({ type: 'message_stop' }),
  ];
}

function capture(...events: unknown[][]) {
  const c = new StructuredOutputCapture();
  for (const e of events.flat()) c.add(e);
  return c;
}

const diagnose = (messages: unknown[], c: StructuredOutputCapture | null = null) => structuredOutputDiagnostics(messages, { capture: c, roots: [WS] });
const serialized = (d: OutputDiagnostics) => JSON.stringify(d);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('structured-output attempts from the transcript', () => {
  test('1. a valid single attempt: accepted, nothing truncated, no capture requested', () => {
    const report = JSON.parse(reportText());
    const d = diagnose([start(), toolResultBefore(), so('t1', report), result('t1', OK), success(report)]);
    assert.equal(d.attempts.length, 1);
    const [a] = d.attempts;
    assert.equal(a!.outcome, 'accepted');
    assert.equal(a!.payload.form, 'parsed');
    assert.equal(a!.payload.cliReportedLength, null);
    assert.equal(a!.payload.truncatedByCli, false);
    assert.deepEqual(a!.payload.topLevelKeys, ['status', 'message', 'investigations']);
    assert.equal(a!.secondsSinceLastToolResult, 18);
    assert.deepEqual(a!.stream, { status: 'not_requested' });
    assert.deepEqual(d.summary, { attempts: 1, accepted: 1, rejected: 0, truncatedByCli: 0, finalOutcome: 'accepted' });
    assert.equal(d.capture.requested, false);
  });

  test('2. malformed JSON within the kept prefix: the scan finds the first invalid character', () => {
    const raw = '{"status": "investigated", "message": "a"b"}';
    const d = diagnose([start(), so('t1', unparsed(raw)), result('t1', jsonError(raw), true)]);
    const [a] = d.attempts;
    assert.equal(a!.outcome, 'json_parse');
    assert.equal(a!.payload.cliReportedLength, raw.length);
    assert.equal(a!.payload.availablePrefixLength, raw.length);
    assert.equal(a!.payload.truncatedByCli, false);
    assert.equal(a!.payload.prefixScan!.validPrefix, false);
    assert.equal(a!.payload.prefixScan!.firstInvalidAt, raw.indexOf('b"}'));
    assert.match(a!.cliError!, /could not be parsed as JSON \(the CLI quoted the first 44 of 44 characters; the excerpt is not kept\)/);
    assert.ok(!a!.cliError!.includes('investigated'), 'the payload excerpt in the CLI error text is not kept');
  });

  test('3. incomplete JSON cut by Claude Code: valid prefix, open path, inside a string', () => {
    const full = reportText(60);
    const raw = full.slice(0, 2600);
    const d = diagnose([start(), so('t1', unparsed(raw)), result('t1', jsonError(raw), true)]);
    const [a] = d.attempts;
    assert.equal(a!.payload.cliReportedLength, 2600);
    assert.equal(a!.payload.availablePrefixLength, 2048);
    assert.equal(a!.payload.truncatedByCli, true);
    assert.equal(a!.payload.prefixScan!.validPrefix, true);
    assert.equal(a!.payload.prefixScan!.complete, false);
    assert.match(a!.payload.prefixScan!.openPath!, /^\.investigations\[0\]\.evidence\[\d\]\.note$/);
    assert.equal(a!.payload.prefixScan!.insideString, true);
    assert.ok(a!.findings.observed.some((f) => /keeps 2048 of the 2600 characters/.test(f)), a!.findings.observed.join(' | '));
    assert.ok(a!.findings.inferred.some((f) => /552 characters the CLI did not keep/.test(f)), a!.findings.inferred.join(' | '));
    assert.equal(d.summary.truncatedByCli, 1);
  });

  test('4. an unescaped Windows path: invalid escape found, the home folder is redacted in the excerpt', () => {
    const raw = `{"status": "investigated", "message": "see C:\\Users\\nativ\\project\\spec.ts"}`;
    const d = diagnose([start(), so('t1', unparsed(raw)), result('t1', jsonError(raw), true)]);
    const [a] = d.attempts;
    assert.equal(a!.payload.prefixScan!.firstInvalidAt, raw.indexOf('Users'));
    const tail = a!.excerpts.find((e) => e.kind === 'prefix_tail');
    assert.ok(tail, JSON.stringify(a!.excerpts));
    assert.match(tail!.text, /<home>/);
    assert.ok(!serialized(d).includes('nativ'));
  });

  test('5. valid JSON that fails the schema: path and message kept, model values removed', () => {
    const bad = { status: 'investigated', message: 'x', investigations: [] };
    const text = "<tool_use_error>InputValidationError: Output does not match required schema: /investigations/0/confidence/level: must be equal to one of the allowed values ('Very sure password=hunter2' is not allowed)</tool_use_error>";
    const extra = "<tool_use_error>InputValidationError: Output does not match required schema: /investigations/0/my key with spaces: must NOT have additional properties ('my key with spaces' is not allowed)</tool_use_error>";
    const d = diagnose([start(), so('t1', bad), result('t1', text, true), so('t2', bad), result('t2', extra, true)]);
    assert.deepEqual(d.attempts.map((a) => a.outcome), ['schema', 'schema']);
    assert.equal(d.attempts[0]!.cliError, 'Output does not match required schema: /investigations/0/confidence/level: must be equal to one of the allowed values');
    assert.equal(d.attempts[1]!.cliError, 'Output does not match required schema: /investigations/0/<key>: must NOT have additional properties');
    assert.ok(!serialized(d).includes('hunter2') && !serialized(d).includes('Very sure'));
    assert.equal(d.attempts[0]!.payload.form, 'parsed');
  });

  test('9. two rejections, then success; and retries exhausted', () => {
    const raw = reportText(60).slice(0, 2500);
    const report = JSON.parse(reportText());
    const ok = diagnose([start(), so('t1', unparsed(raw)), result('t1', jsonError(raw), true), so('t2', unparsed(raw)), result('t2', jsonError(raw), true), so('t3', report), result('t3', OK), success(report)]);
    assert.deepEqual(ok.attempts.map((a) => [a.attempt, a.outcome]), [[1, 'json_parse'], [2, 'json_parse'], [3, 'accepted']]);
    assert.deepEqual(ok.summary, { attempts: 3, accepted: 1, rejected: 2, truncatedByCli: 2, finalOutcome: 'accepted' });
    const gaveUp = diagnose([start(), so('t1', unparsed(raw)), result('t1', jsonError(raw), true), exhausted()]);
    assert.equal(gaveUp.summary.finalOutcome, 'retries_exhausted');
    assert.equal(diagnose([start(), so('t1', unparsed(raw))]).attempts[0]!.outcome, 'no_result');
  });

  test('12. CLI error text variants: unknown errors keep no text; the payload excerpt is never kept', () => {
    const d = diagnose([
      start(),
      so('t1', { a: 1 }),
      result('t1', '<tool_use_error>Error: something about "PAYLOADFRAG" happened</tool_use_error>', true),
      so('t2', { a: 1 }),
      result('t2', 'some other text PAYLOADFRAG'),
      so('t3', unparsed('{"a": x')),
      result('t3', '<tool_use_error>InputValidationError: StructuredOutput was called with input that could not be parsed as JSON. PAYLOADFRAG</tool_use_error>', true),
    ]);
    assert.deepEqual(d.attempts.map((a) => a.outcome), ['other_error', 'unrecognized_result', 'json_parse']);
    assert.equal(d.attempts[0]!.cliError, 'Error (text not kept: 78 characters)');
    assert.equal(d.attempts[1]!.cliError, null);
    assert.equal(d.attempts[2]!.cliError, 'InputValidationError: StructuredOutput input could not be parsed as JSON (the excerpt is not kept)');
    assert.ok(!serialized(d).includes('PAYLOADFRAG'));
  });

  test('10. the committed real retry (Claude Code 2.1.302 transcript format) reads as one cut-off rejection and one acceptance', async () => {
    const messages = (await readFile(new URL('./fixtures/structured-output-retry.jsonl', import.meta.url), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const d = diagnose(messages);
    assert.deepEqual(d.attempts.map((a) => [a.outcome, a.payload.form]), [['json_parse', 'unparsed'], ['accepted', 'parsed']]);
    const rejected = d.attempts[0]!.payload;
    assert.equal(rejected.availablePrefixLength, 2048);
    assert.ok(rejected.cliReportedLength! > 2048 && rejected.truncatedByCli);
    assert.equal(rejected.prefixScan!.validPrefix, true, 'the kept prefix is valid JSON so far');
    assert.equal(d.summary.finalOutcome, 'no_result', 'the fixture holds no result message');
    const raw = (messages[1] as { message: { content: { input: { __unparsedToolInput: { raw: string } } }[] } }).message.content[0]!.input.__unparsedToolInput.raw;
    assert.ok(!serialized(d).includes(raw.slice(0, 200)), 'the payload is not copied into the diagnostics');
  });

  test('subagent StructuredOutput calls are not attempts of the session', () => {
    const sub = { ...so('t1', { a: 1 }), parent_tool_use_id: 'agent-1' };
    assert.equal(diagnose([start(), sub]).attempts.length, 0);
  });

  test('attempts beyond the limit are counted, not described', () => {
    const messages: unknown[] = [start()];
    for (let i = 0; i < OUTPUT_DIAGNOSTIC_LIMITS.maxAttempts + 3; i++) messages.push(so(`t${i}`, unparsed('{"a": x')), result(`t${i}`, jsonError('{"a": x'), true));
    const d = diagnose(messages);
    assert.equal(d.attempts.length, OUTPUT_DIAGNOSTIC_LIMITS.maxAttempts);
    assert.equal(d.droppedAttempts, 3);
    assert.equal(d.summary.attempts, OUTPUT_DIAGNOSTIC_LIMITS.maxAttempts + 3);
  });
});

describe('the JSON prefix scan', () => {
  test('valid prefixes, complete values, and the first invalid character', () => {
    assert.deepEqual(pick(scanJsonPrefix('{"a": [1, {"b": "x')), { validPrefix: true, complete: false, openPath: '.a[1].b', insideString: true, firstInvalidAt: null });
    assert.deepEqual(pick(scanJsonPrefix('{"a": [1, 2]} ')), { validPrefix: true, complete: true, openPath: '', insideString: false, firstInvalidAt: null });
    assert.equal(scanJsonPrefix('{"a": 01}').firstInvalidAt, 7);
    assert.equal(scanJsonPrefix('{"a": tru3}').firstInvalidAt, 9);
    assert.equal(scanJsonPrefix('[1,]').firstInvalidAt, 3);
    assert.equal(scanJsonPrefix('{"a": 1} x').firstInvalidAt, 9);
    assert.equal(scanJsonPrefix('{"a": "\\u12g4"}').firstInvalidAt, 11);
    assert.equal(scanJsonPrefix('{"a": 1.').validPrefix, true, 'an unfinished number is still a prefix');
    assert.equal(scanJsonPrefix('{"a": 1.}').firstInvalidAt, 8);
  });

  test('model-generated keys are sanitized in paths; encoded values are listed', () => {
    const scan = scanJsonPrefix(`{"weird key; rm -rf /": {"${'k'.repeat(50)}": {"analysis": "[{\\"point\\": \\"x`);
    assert.equal(scan.openPath, '.<key>.<key>.analysis');
    assert.deepEqual(scan.encodedValues, ['.<key>.<key>.analysis']);
  });

  test('nesting beyond the depth limit stops the scan without claiming validity', () => {
    const scan = scanJsonPrefix('['.repeat(OUTPUT_DIAGNOSTIC_LIMITS.maxDepth + 5));
    assert.equal(scan.validPrefix, null);
    assert.equal(scan.depthLimited, true);
  });

  function pick(s: ReturnType<typeof scanJsonPrefix>) {
    return { validPrefix: s.validPrefix, complete: s.complete, openPath: s.openPath, insideString: s.insideString, firstInvalidAt: s.firstInvalidAt };
  }
});

describe('parser failures', () => {
  test('only a category and the position V8 states; its message (which may quote input) is never kept', () => {
    assert.deepEqual(parseFailure('{"a": "b'), { category: 'unterminated_string', position: 8, line: 1, column: 9 });
    assert.deepEqual(parseFailure('{"a":'), { category: 'unexpected_end', position: null, line: null, column: null }, 'no position stated: unknown, not invented');
    assert.deepEqual(parseFailure('[1,]'), { category: 'unexpected_token', position: null, line: null, column: null });
    assert.equal(parseFailure('{"a": "C:\\Users\\x"}')!.category, 'bad_escape');
    assert.equal(parseFailure('{"a": "x\ny"}')!.category, 'bad_control_character');
    assert.equal(parseFailure('{"a" 1}')!.category, 'expected_token');
    assert.equal(parseFailure('{"a": 1}'), null);
  });
});

describe('redaction', () => {
  test('secrets, JSON-quoted keys, encoded pairs, home folders and the workspace', () => {
    const text = [
      'key sk-ant-api03-AbCdEf_123',
      'Authorization: Bearer abc.def.ghi',
      '"password": "hunter2"',
      '"api_key":12345',
      'password=hunter2b',
      '\\"token\\": \\"s3cr3t\\"',
      `blob ${'Qx9'.repeat(20)}`,
      'C:\\Users\\alice\\x and C:\\\\Users\\\\alice\\\\y and /home/alice/z and C:\\\\\\\\Users\\\\\\\\alice\\\\\\\\w',
      `${WS}\\spec.ts and ${WS.replaceAll('\\', '\\\\')}\\\\spec.ts and ${WS.replaceAll('\\', '\\\\\\\\')} and ${WS.replaceAll('\\', '/')}`,
    ].join(' | ');
    const out = redact(text, [WS]).text;
    for (const secret of ['sk-ant-api03', 'abc.def.ghi', 'hunter2', '12345', 's3cr3t', 'Qx9Qx9', 'alice', 'ws-abc123']) assert.ok(!out.includes(secret), `${secret} survived: ${out}`);
    assert.match(out, /"password": "\[redacted\]"/);
    assert.match(out, /\\"token\\": \\"\[redacted\]\\"/);
    assert.match(out, /<workspace>\\spec\.ts/);
    assert.match(out, /<home>\\x/);
  });

  test('a value cut off at the end of a truncated text is still redacted', () => {
    assert.equal(redact('{"note": "x", "password": "hunt', []).text, '{"note": "x", "password": "[redacted]');
  });

  test('positions map from the original text into the redacted text', () => {
    const text = `aaa sk-ant-XYZXYZXYZ bbb`;
    const r = redact(text, []);
    assert.equal(r.text, 'aaa [redacted] bbb');
    assert.equal(r.text[r.map(text.indexOf('bbb'))], 'b');
    assert.equal(r.map(text.indexOf('XYZ')), r.text.indexOf('[redacted]'), 'a position inside a secret maps to the start of its replacement');
  });
});

describe('sensitive content and excerpts', () => {
  test('8. none of the secrets appears anywhere in the serialized diagnostics', () => {
    const secrets = { ant: 'sk-ant-api03-SECRETSECRET', bearer: 'abc.def.ghi', pw: 'hunter2', enc: 's3cr3t', b64: 'Zm9v'.repeat(12), home: 'alice', ws: 'ws-abc123' };
    const note = `Bearer ${secrets.bearer}, "password": "${secrets.pw}", \\"token\\": \\"${secrets.enc}\\", ${secrets.b64} C:\\\\Users\\\\${secrets.home}\\\\x ${WS.replaceAll('\\', '\\\\')} ${secrets.ant}`;
    const raw = `{"status": "investigated", "message": "${note}" BROKEN`;
    const text = `{"status": "investigated", "message": "${note}" BROKEN}`;
    const c = capture(streamOf('m1', 't1', text));
    const d = diagnose([start(), so('t1', unparsed(raw), 'm1'), result('t1', jsonError(raw), true)], c);
    const out = serialized(d);
    for (const [name, secret] of Object.entries(secrets)) assert.ok(!out.includes(secret), `${name} survived`);
    assert.ok(!/is not valid JSON|Unexpected|Expected/.test(out.replace(/expected_token|unexpected_(end|token)/g, '')), 'no V8 message text');
    assert.ok(!out.includes('private reasoning'), 'thinking deltas are never kept');
    assert.ok(d.attempts[0]!.excerpts.some((e) => e.kind === 'stream_vicinity'), JSON.stringify(d.attempts[0]!.excerpts));
  });

  test('an excerpt that still looks sensitive after redaction is omitted, not shown', () => {
    const raw = `{"status": "investigated", "message": "the credential for the admin is in the vault"`;
    const d = diagnose([start(), so('t1', unparsed(raw)), result('t1', jsonError(raw), true)]);
    assert.deepEqual(d.attempts[0]!.excerpts, []);
    assert.deepEqual(d.attempts[0]!.omittedExcerpts, [{ kind: 'prefix_tail', reason: 'unsafe' }]);
    // One redaction in the excerpt does not clear a second, unredacted sensitive word.
    const mixed = `{"status": "investigated", "message": "password=x1 was rotated; the cookie jar is in the profile"`;
    const d2 = diagnose([start(), so('t2', unparsed(mixed)), result('t2', jsonError(mixed), true)]);
    assert.deepEqual(d2.attempts[0]!.omittedExcerpts, [{ kind: 'prefix_tail', reason: 'unsafe' }]);
    const fine = `{"status": "investigated", "message": "password=x1 was rotated"`;
    const d3 = diagnose([start(), so('t3', unparsed(fine)), result('t3', jsonError(fine), true)]);
    assert.match(d3.attempts[0]!.excerpts[0]!.text, /password=\[redacted\] was rotated/);
  });

  test('7. Unicode and line breaks: UTF-16 lengths, no split surrogate pair, control characters escaped', () => {
    const astral = '\u{1D4B3}';
    const head = '{"status": "investigated", "message": "';
    // Put an astral character across the excerpt boundary (prefix tail starts at 2048 - excerptChars).
    const boundary = 2048 - OUTPUT_DIAGNOSTIC_LIMITS.excerptChars;
    const filler = 'x'.repeat(boundary - head.length - 1);
    const raw = `${head}${filler}${astral}${'y'.repeat(200)}\\r\\n\u000b`;
    assert.equal(raw.indexOf(astral) + 1, boundary, 'the low surrogate sits exactly at the boundary');
    const d = diagnose([start(), so('t1', unparsed(raw)), result('t1', jsonError(raw), true)]);
    const a = d.attempts[0]!;
    assert.equal(a.payload.cliReportedLength, raw.length, 'UTF-16 code units');
    for (const e of a.excerpts) assert.doesNotMatch(e.text, LONE_SURROGATE);
    const short = `${head}${astral} line\nbreak"}`;
    const d2 = diagnose([start(), so('t2', unparsed(short)), result('t2', jsonError(short), true)]);
    assert.equal(d2.attempts[0]!.payload.prefixScan!.firstInvalidAt, short.indexOf('\n'));
    const tail = d2.attempts[0]!.excerpts[0]!.text;
    assert.ok(!/[\u0000-\u001f]/.test(tail) && tail.includes('\\u000a'), tail);
  });
});

describe('the opt-in stream capture', () => {
  test('11. deltas reassemble; length and CLI prefix agree: matched (equal lengths alone prove nothing)', () => {
    const text = reportText(60).slice(0, 2600);
    const c = capture(streamOf('m1', 't1', text));
    const d = diagnose([start(), so('t1', unparsed(text), 'm1'), result('t1', jsonError(text), true)], c);
    const s = d.attempts[0]!.stream;
    assert.equal(s.status, 'matched');
    assert.equal(s.capturedLength, 2600);
    assert.equal(s.receivedLength, 2600);
    assert.equal(s.hashScope, 'complete');
    assert.deepEqual(s.comparison, { basis: 'length_and_cli_prefix', lengthAgrees: true, prefixAgrees: true, comparedChars: 2048, parsedEqual: null });
    assert.equal(s.stopReason, 'tool_use');
    assert.equal(s.outputTokens, 1234);
    assert.deepEqual(s.parse, { category: 'unterminated_string', position: 2600, line: 1, column: 2601 });
    assert.equal(s.scan.complete, false);
    assert.ok(d.attempts[0]!.findings.observed.some((f) => /ends before the JSON value is complete/.test(f)));
    const inferred = d.attempts[0]!.findings.inferred;
    assert.ok(inferred.some((f) => /^The observed tool-input stream ended before the JSON value was complete/.test(f)), inferred.join(' | '));
    // An incomplete stream alone never attributes the cut to the model.
    assert.ok(!JSON.stringify(d.attempts[0]!.findings).includes('model'), inferred.join(' | '));
  });

  test('the same length with a different prefix is a mismatch', () => {
    const text = reportText(60).slice(0, 2600);
    const altered = `${text.slice(0, 100)}Z${text.slice(101)}`;
    const c = capture(streamOf('m1', 't1', altered));
    const s = diagnose([start(), so('t1', unparsed(text), 'm1'), result('t1', jsonError(text), true)], c).attempts[0]!.stream;
    assert.equal(s.status, 'mismatched');
    if (s.status !== 'mismatched') return;
    assert.equal(s.comparison.lengthAgrees, true);
    assert.equal(s.comparison.prefixAgrees, false);
  });

  test('a stream shorter than the CLI prefix never agrees with it; a block that never closed has a partial hash', () => {
    const text = reportText(60).slice(0, 2600);
    const short = capture(streamOf('m1', 't1', text.slice(0, 1500)));
    const s1 = diagnose([start(), so('t1', unparsed(text), 'm1'), result('t1', jsonError(text), true)], short).attempts[0]!.stream;
    assert.equal(s1.status, 'mismatched');
    if (s1.status !== 'mismatched') return;
    assert.deepEqual([s1.comparison.lengthAgrees, s1.comparison.prefixAgrees], [false, false]);
    const open = capture(streamOf('m1', 't1', text).filter((e) => (e.event as { type: string }).type !== 'content_block_stop'));
    const a = diagnose([start(), so('t1', unparsed(text), 'm1'), result('t1', jsonError(text), true)], open).attempts[0]!;
    assert.equal(a.stream.status, 'matched');
    if (a.stream.status !== 'matched') return;
    assert.deepEqual([a.stream.blockClosed, a.stream.hashScope], [false, 'partial']);
    assert.ok(a.findings.observed.some((f) => /never closed this block/.test(f)));
  });

  test('a longer stream than the CLI parsed: mismatched, and the loss is attributed to the CLI only as an inference', () => {
    const full = reportText(60);
    const cut = full.slice(0, 2400);
    const c = capture(streamOf('m1', 't1', full));
    const a = diagnose([start(), so('t1', unparsed(cut), 'm1'), result('t1', jsonError(cut), true)], c).attempts[0]!;
    assert.equal(a.stream.status, 'mismatched');
    assert.ok(a.findings.inferred.some((f) => /inside Claude Code/.test(f)), a.findings.inferred.join(' | '));
    assert.ok(!a.findings.observed.some((f) => /inside Claude Code/.test(f)));
  });

  test('consecutive attempts keep their own blocks, even with the same block index', () => {
    const first = reportText(60).slice(0, 2300);
    const second = reportText();
    const c = capture(streamOf('m1', 't1', first, { outputTokens: 700 }), streamOf('m2', 't2', second, { outputTokens: 900 }));
    const d = diagnose([start(), so('t1', unparsed(first), 'm1'), result('t1', jsonError(first), true), so('t2', JSON.parse(second), 'm2'), result('t2', OK), success(JSON.parse(second))], c);
    const [a1, a2] = d.attempts.map((a) => a.stream);
    assert.equal(a1!.status, 'matched');
    assert.equal(a2!.status, 'matched');
    if (a1!.status !== 'matched' || a2!.status !== 'matched') return;
    assert.deepEqual([a1!.capturedLength, a1!.outputTokens, a1!.messageId], [2300, 700, 'm1']);
    assert.deepEqual([a2!.capturedLength, a2!.outputTokens, a2!.messageId], [second.length, 900, 'm2']);
    assert.deepEqual(a2!.comparison, { basis: 'parsed_input', lengthAgrees: null, prefixAgrees: null, comparedChars: null, parsedEqual: true });
  });

  test('6. a large stream overflows the capture: partial hash, bounded excerpts and file', () => {
    const big = `{"status": "investigated", "message": "${'m'.repeat(300 * 1024)}`;
    const c = capture(streamOf('m1', 't1', big, { chunk: 4096 }));
    const d = diagnose([start(), so('t1', unparsed(big), 'm1'), result('t1', jsonError(big), true)], c);
    const s = d.attempts[0]!.stream;
    assert.equal(s.status, 'overflowed');
    if (s.status !== 'overflowed') return;
    assert.equal(s.capturedLength, OUTPUT_DIAGNOSTIC_LIMITS.captureChars);
    assert.equal(s.receivedLength, big.length);
    assert.equal(s.overflowChars, big.length - OUTPUT_DIAGNOSTIC_LIMITS.captureChars);
    assert.equal(s.hashScope, 'partial');
    assert.equal(s.parse, 'not_attempted');
    assert.equal(s.comparison.prefixAgrees, true);
    for (const e of d.attempts[0]!.excerpts) assert.ok(e.text.length <= OUTPUT_DIAGNOSTIC_LIMITS.excerptChars * 6 + 2, `${e.kind}: ${e.text.length}`);
    assert.ok(serialized(d).length < 16_000, `${serialized(d).length} bytes`);
  });

  test('memory is bounded for the whole session: at most maxBlocks blocks of captureChars each', () => {
    const { maxBlocks, captureChars } = OUTPUT_DIAGNOSTIC_LIMITS;
    const big = `{"m": "${'m'.repeat(captureChars + 1000)}`;
    const c = capture(...Array.from({ length: maxBlocks + 2 }, (_, i) => streamOf(`m${i}`, `t${i}`, big, { chunk: 8192 })));
    const blocks = c.blocks();
    assert.equal(blocks.length, maxBlocks);
    assert.equal(c.stats.droppedBlocks, 2);
    for (const b of blocks) assert.deepEqual([b.text.length, b.receivedLength, b.overflowChars], [captureChars, big.length, big.length - captureChars]);
    // One-character deltas are joined as they arrive and reassemble exactly.
    const text = reportText(10);
    const tiny = capture(streamOf('m1', 't1', text, { chunk: 1 })).blocks()[0]!;
    assert.deepEqual([tiny.text, tiny.deltaCount], [text, text.length]);
  });

  test('capture requested but no block for the attempt: unavailable, with the reason', () => {
    const raw = '{"a": x';
    const d = diagnose([start(), so('t1', unparsed(raw)), result('t1', jsonError(raw), true)], capture([]));
    assert.deepEqual(d.attempts[0]!.stream, { status: 'unavailable', reason: 'no_stream_block' });
    assert.equal(d.capture.requested, true);
  });

  test('subagent events, other tools and other block types are dropped as they arrive', () => {
    const c = capture(streamOf('m0', 'sub', '{"x": 1}', { parent: 'agent-1' }), streamOf('m1', 'read-1', '{"file_path": "a"}', { name: 'Read' }), streamOf('m2', 't1', '{"a": 1}'));
    assert.equal(c.blocks().length, 1);
    assert.equal(c.blocks()[0]!.toolUseId, 't1');
    assert.ok(c.stats.ignoredSubagentEvents > 0);
    assert.equal(c.failure, null);
  });

  test('a tool-use ID seen twice in the stream is never attributed', () => {
    const c = capture(streamOf('m1', 't1', '{"a": 1}'), streamOf('m2', 't1', '{"a": 2}'));
    const d = diagnose([start(), so('t1', { a: 1 }, 'm1'), result('t1', OK)], c);
    assert.deepEqual(d.attempts[0]!.stream, { status: 'unavailable', reason: 'conflicting_stream_blocks' });
  });

  test('malformed events never throw; an event that throws stops the capture and says so', () => {
    const c = new StructuredOutputCapture();
    for (const e of [null, 1, 'x', { type: 'stream_event' }, { type: 'stream_event', event: null }, { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 9, delta: { type: 'input_json_delta', partial_json: 'x' } } }]) c.add(e);
    assert.equal(c.failure, null);
    assert.equal(c.stats.orphanDeltas, 1);
    c.add({ type: 'stream_event', parent_tool_use_id: null, get event() { throw new Error('boom'); } });
    assert.equal(c.failure, 'the capture stopped after an unexpected stream event');
    c.add(streamOf('m1', 't1', '{"a": 1}')[0]);
    const d = diagnose([start(), so('t1', { a: 1 }), result('t1', OK)], c);
    assert.deepEqual(d.attempts[0]!.stream, { status: 'unavailable', reason: 'capture_failed' });
    assert.equal(d.capture.failure, 'the capture stopped after an unexpected stream event');
  });
});

describe('rendering', () => {
  test('the Markdown table shows facts, never payload text beyond the redacted excerpts', () => {
    const raw = reportText(60).slice(0, 2500);
    const d = diagnose([start(), so('t1', unparsed(raw)), result('t1', jsonError(raw), true)]);
    const md = renderOutputDiagnostics('S07-01', d);
    assert.match(md, /\| 1 \| json_parse \| 2500 \| 2048 \| yes \| valid prefix, open at `\.investigations\[0\]\.evidence\[\d\]\.note` \(in a string\) \|/);
    assert.ok(!md.includes('One failure investigated'));
  });
});
