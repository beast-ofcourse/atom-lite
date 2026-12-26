import { JsonlSessionStore } from "../sessions/store.js";
import {
  formatSessionList,
  formatSessionSearch,
  searchSessions,
} from "../sessions/search.js";

export interface SessionListRequest {
  list: boolean;
  query?: string;
}

/**
 * Matches args that contain nothing but listing flags and their values. This
 * is the only form the entry point may answer without the full CLI, so flag
 * validation, help and subcommand dispatch keep their documented order for
 * every other invocation.
 */
export function detectSessionListRequest(
  args: string[],
): SessionListRequest | undefined {
  let list = false;
  let query: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    if (argument === "--list-sessions") {
      list = true;
      continue;
    }
    if (argument === "--search-sessions") {
      const value = args[i + 1];
      if (value === undefined) {
        query = "";
        continue;
      }
      if (value.startsWith("-")) return undefined;
      query = value;
      i++;
      continue;
    }
    return undefined;
  }
  return list || query !== undefined ? { list, query } : undefined;
}

export function runSessionListRequest(request: SessionListRequest): void {
  const store = new JsonlSessionStore();
  const searching = request.query !== undefined;
  const entries =
    request.list || searching
      ? store.list(undefined, { searchText: searching })
      : [];
  if (request.list) {
    process.stdout.write(`${formatSessionList(entries)}\n`);
  }
  if (request.query !== undefined) {
    const query = request.query.trim();
    if (!query) {
      process.stderr.write("atom-lite: --search-sessions requires a query\n");
      process.exitCode = 1;
      return;
    }
    const matches = searchSessions(entries, query);
    process.stdout.write(`${formatSessionSearch(matches)}\n`);
  }
}
