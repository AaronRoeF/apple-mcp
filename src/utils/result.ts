/** Shape returned by every tool handler (an MCP CallToolResult). */
export interface ToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

/** A problem with the caller's input. Reported as-is, without an "Error:" prefix. */
export class UserError extends Error {}

export function ok(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

export function err(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * Run a tool handler, turning anything it throws into an error result.
 * `log` receives unexpected failures (never input mistakes).
 */
export function guard(log: (...args: unknown[]) => void, fn: () => ToolResult | null): ToolResult | null {
  try {
    return fn();
  } catch (error: unknown) {
    if (error instanceof UserError) return err(error.message);
    const message = error instanceof Error ? error.message : String(error);
    log('Error:', message);
    return err(`Error: ${message}`);
  }
}
