import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { readFileSync } from 'fs';
import { notesTools, handleNotesTool } from './notes.js';
import { remindersTools, handleRemindersTool } from './reminders.js';
import { safariTools, handleSafariTool } from './safari.js';
import { calendarTools, handleCalendarTool } from './calendar.js';
import { contactsTools, handleContactsTool } from './contacts.js';
import type { ToolResult } from './utils/result.js';

const log = (...args: unknown[]) => console.error('[apple-mcp]', ...args);

// --- Module registry ---
// Each module exports a tools array and a handler function.
// To add a new module, import it and add its tools/handler here.

interface ToolModule {
  label: string;
  tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
  handle: (name: string, args: Record<string, unknown>) => ToolResult | null;
}

const modules: ToolModule[] = [
  { label: 'Notes', tools: notesTools, handle: handleNotesTool },
  { label: 'Reminders', tools: remindersTools, handle: handleRemindersTool },
  { label: 'Safari', tools: safariTools, handle: handleSafariTool },
  { label: 'Calendar', tools: calendarTools, handle: handleCalendarTool },
  { label: 'Contacts', tools: contactsTools, handle: handleContactsTool },
];

/** The version in package.json, so the server never reports a stale one. */
function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// --- MCP Server ---

const server = new Server(
  { name: 'apple-mcp', version: packageVersion() },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: modules.flatMap(m => m.tools),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const safeArgs = (args ?? {}) as Record<string, unknown>;

  for (const mod of modules) {
    const result = mod.handle(name, safeArgs);
    if (result !== null) {
      return result;
    }
  }

  return {
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    isError: true,
  };
});

// --- Start ---

async function main() {
  log('Starting server...');
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const total = modules.reduce((sum, m) => sum + m.tools.length, 0);
  log(`Server ready — ${total} tools registered (${modules.map(m => `${m.tools.length} ${m.label}`).join(' + ')})`);
}

main().catch((error) => {
  log('Fatal:', error instanceof Error ? error.message : error);
  process.exit(1);
});
