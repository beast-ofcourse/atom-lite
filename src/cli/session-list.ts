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

// Flags that take the following argument as their value. A listing flag that
// appears as such a value must not start a listing.
const VALUE_FLAGS = new Set([
  "-e",
  "--extension",
  "--provider",
  "--model",
  "--mode",
  "--append-system-prompt",
  "--tools",
  "--thinking",
  "--session",
  "--theme",
]);

export function detectSessionListRequest(
  args: string[],
): SessionListRequest | undefined {
  let list = false;
  let query: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    if (argument === "--search-sessions") {
      query = args[++i] ?? "";
      continue;
    }
    if (VALUE_FLAGS.has(argument)) {
      i++;
      continue;
    }
    if (argument === "--serve" && /^\d+$/.test(args[i + 1] ?? "")) {
      i++;
      continue;
    }
    if (argument === "--list-sessions") list = true;
  }
  return list || query !== undefined ? { list, query } : undefined;
}

export function runSessionListRequest(request: SessionListRequest): void {
  const store = new JsonlSessionStore();
  if (request.list) {
    process.stdout.write(`${formatSessionList(store.list())}\n`);
  }
  if (request.query !== undefined) {
    const query = request.query.trim();
    if (!query) {
      process.stderr.write("atom-lite: --search-sessions requires a query\n");
      process.exitCode = 1;
      return;
    }
    const matches = searchSessions(store.list(), query);
    process.stdout.write(`${formatSessionSearch(matches)}\n`);
  }
}
