import { homedir } from 'os';

/**
 * The home directory all Apple data paths are resolved against.
 * APPLE_MCP_HOME overrides it so the test suite can point the server at
 * fixture databases instead of the real ones.
 */
export function homeDir(): string {
  return process.env.APPLE_MCP_HOME || homedir();
}

/** Expand a leading "~" to the home directory. */
export function expandHome(path: string): string {
  return path.startsWith('~') ? homeDir() + path.slice(1) : path;
}
