export interface StampedValue<V> {
  stamp: unknown[];
  value: V;
}

export function stampsEqual(a: unknown[], b: unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function stampedValue<V>(
  cache: WeakMap<object, StampedValue<V>>,
  key: object,
  stamp: unknown[],
  make: () => V,
): V {
  const hit = cache.get(key);
  if (hit && stampsEqual(hit.stamp, stamp)) return hit.value;
  const value = make();
  cache.set(key, { stamp, value });
  return value;
}

// Collects every reachable reference and primitive of `value` into `out` so a
// later walk can detect in-place mutation by identity. Returns false when the
// graph cannot be fingerprinted safely (cycle, toJSON, non-plain object).
export function collectValueRefs(value: unknown, out: unknown[]): boolean {
  return collectRefs(value, out, 0);
}

export function valueStamp(values: Iterable<unknown>): unknown[] | null {
  const stamp: unknown[] = [];
  for (const value of values) {
    if (!collectValueRefs(value, stamp)) return null;
  }
  return stamp;
}

function collectRefs(value: unknown, out: unknown[], depth: number): boolean {
  if (depth > 100) return false;
  out.push(value);
  if (typeof value !== "object" || value === null) return true;
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!collectRefs(entry, out, depth + 1)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.keys(value)) {
    out.push(key);
    const entry = (value as Record<string, unknown>)[key];
    if (key === "toJSON" && typeof entry === "function") return false;
    if (!collectRefs(entry, out, depth + 1)) return false;
  }
  return true;
}

const fragments = new WeakMap<
  object,
  { keys: string[]; values: unknown[]; text: string }
>();

// Fragment identity is the wire object itself; this shallow stamp (own keys
// and direct values) only guards against direct field edits when a caller
// reuses a body. Deep validation of source messages lives in the adapters,
// which rebuild wire objects whenever a stamped source field changes.
function fragmentMatches(
  element: object,
  hit: { keys: string[]; values: unknown[] },
): boolean {
  const keys = Object.keys(element);
  if (keys.length !== hit.keys.length) return false;
  const record = element as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] !== hit.keys[i] || record[keys[i]] !== hit.values[i]) {
      return false;
    }
  }
  return true;
}

function elementFragment(element: object): string | undefined {
  const hit = fragments.get(element);
  if (hit && fragmentMatches(element, hit)) return hit.text;
  if (Array.isArray(element)) return JSON.stringify(element);
  const proto = Object.getPrototypeOf(element);
  if (proto !== Object.prototype && proto !== null) {
    return JSON.stringify(element);
  }
  const record = element as Record<string, unknown>;
  const keys = Object.keys(element);
  const values: unknown[] = new Array(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const value = record[keys[i]];
    if (keys[i] === "toJSON" && typeof value === "function") {
      return JSON.stringify(element);
    }
    values[i] = value;
  }
  const text = JSON.stringify(element);
  if (text !== undefined) fragments.set(element, { keys, values, text });
  return text;
}

function serializeArrayValue(values: unknown[]): string {
  let serialized = "[";
  for (let i = 0; i < values.length; i++) {
    const element: unknown = values[i];
    const fragment =
      typeof element === "object" && element !== null
        ? elementFragment(element)
        : JSON.stringify(element);
    if (i > 0) serialized += ",";
    serialized += fragment ?? "null";
  }
  return serialized + "]";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Assembles a plain-object body from cached per-element fragments for array
// entries (messages, contents, tools). Falls back to JSON.stringify for any
// shape whose bytes could differ, so output stays identical either way.
function serializeBodyValue(body: unknown): string {
  if (!isPlainRecord(body) || typeof body.toJSON === "function") {
    return JSON.stringify(body);
  }
  let serialized = "{";
  let first = true;
  for (const key of Object.keys(body)) {
    const value = body[key];
    const fragment = Array.isArray(value)
      ? serializeArrayValue(value)
      : JSON.stringify(value);
    if (fragment === undefined) continue;
    if (!first) serialized += ",";
    first = false;
    serialized += `${JSON.stringify(key)}:${fragment}`;
  }
  return serialized + "}";
}

export function serializeBody(
  body: unknown,
  onSerialized?: (elapsedMs: number) => void,
): string {
  if (!onSerialized) return serializeBodyValue(body);
  const startedAt = Date.now();
  const serialized = serializeBodyValue(body);
  onSerialized(Date.now() - startedAt);
  return serialized;
}
