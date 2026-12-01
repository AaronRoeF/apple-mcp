import { homedir } from 'os';
import { statSync } from 'fs';

/**
 * The home directory all Apple data paths are resolved against.
 * APPLE_MCP_HOME overrides it so the test suite can point the server at
 * fixture databases instead of the real ones.
 */
export function homeDir(): string {
  return process.env.APPLE_MCP_HOME || homedir();
}

export type PathState = 'present' | 'missing' | 'denied';

/**
 * Whether a path exists, is absent, or cannot be examined.
 * existsSync() answers false for a permission failure too, which would turn
 * "macOS is blocking access" into "not installed" — so look at the error.
 */
export function pathState(path: string): PathState {
  try {
    statSync(path);
    return 'present';
  } catch (error: unknown) {
    const code = (error as { code?: string }).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'denied';
  }
}

export const FULL_DISK_ACCESS_HINT =
  'macOS may be blocking access. Grant Full Disk Access to the app that launches this server ' +
  '(your terminal, Claude Desktop, etc.) in System Settings > Privacy & Security > Full Disk Access, then restart it.';

/** Expand a leading "~" to the home directory. */
export function expandHome(path: string): string {
  return path.startsWith('~') ? homeDir() + path.slice(1) : path;
}
