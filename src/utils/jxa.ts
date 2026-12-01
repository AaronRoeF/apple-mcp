import { execFileSync } from 'child_process';

const DEFAULT_TIMEOUT = 30_000; // 30 seconds
const MAX_OUTPUT = 64 * 1024 * 1024; // a long note or a big reminder list can exceed Node's 1 MB default

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => unknown;

export interface JXAOptions {
  /** App the script talks to — only used to word error messages. */
  app?: string;
  /** Named `function foo() {}` declarations the script calls. */
  helpers?: AnyFn[];
  timeout?: number;
}

/**
 * Build the source handed to osascript.
 *
 * `fn` is a real, self-contained function (no closures) — its source is
 * shipped as-is. Parameters travel as one JSON literal, never spliced into
 * the script text, so quotes, newlines, and backslashes in user input cannot
 * break the script or inject code. The result comes back through an explicit
 * `return`, not the script's completion value: an `if` or loop that falls
 * through leaves that value undefined and osascript prints nothing.
 */
export function buildJXAScript<P>(fn: (params: P) => unknown, params: P, helpers: AnyFn[] = []): string {
  // JSON may contain raw U+2028/U+2029, which older JavaScript engines treat as
  // line breaks inside a string literal — escape them.
  const literal = JSON.stringify(JSON.stringify(params ?? null))
    .split(String.fromCharCode(0x2028)).join('\\u2028')
    .split(String.fromCharCode(0x2029)).join('\\u2029');
  return [
    ...helpers.map(h => h.toString()),
    `var __main = ${fn.toString()};`,
    `function run() { return JSON.stringify({ value: __main(JSON.parse(${literal})) }); }`,
  ].join('\n');
}

/**
 * Run a function inside JXA (JavaScript for Automation) and return its result.
 * The script goes to osascript on stdin — no shell, no argument-length limit.
 * All logging goes to stderr — stdout is reserved for MCP protocol.
 */
export function runJXA<P, R>(fn: (params: P) => R, params: P, options: JXAOptions = {}): R {
  const { app = 'the app', helpers = [], timeout = DEFAULT_TIMEOUT } = options;
  const script = buildJXAScript(fn, params, helpers);

  let stdout: string;
  try {
    stdout = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-'], {
      input: script,
      timeout,
      encoding: 'utf-8',
      maxBuffer: MAX_OUTPUT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error: unknown) {
    throw new Error(describeJXAError(error, app, timeout));
  }

  const text = stdout.trim();
  if (!text) throw new Error(`JXA script for ${app} produced no output.`);
  try {
    return (JSON.parse(text) as { value: R }).value;
  } catch {
    throw new Error(`JXA script for ${app} returned unparseable output: ${text.slice(0, 200)}`);
  }
}

/** Turn an osascript failure into a message the user can act on. */
export function describeJXAError(error: unknown, app: string, timeout: number): string {
  const e = error as { code?: string; signal?: string; stderr?: string | Buffer; message?: string };
  const stderr = e.stderr ? e.stderr.toString().trim() : '';

  if (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM') {
    return (
      `${app} did not respond within ${Math.round(timeout / 1000)}s. ` +
      `If macOS is showing a prompt asking to let this app control ${app}, click Allow and try again. ` +
      'An unanswered prompt blocks every call; you can also grant it under ' +
      'System Settings > Privacy & Security > Automation.'
    );
  }
  if (/-1743|not authori[sz]ed to send apple events/i.test(stderr)) {
    return (
      `Not authorized to control ${app}. Enable it for the app that launches this server under ` +
      'System Settings > Privacy & Security > Automation.'
    );
  }
  const detail = stderr.replace(/^.*execution error:\s*/s, '') || e.message || 'Unknown JXA error';
  return `JXA execution failed: ${detail}`;
}
