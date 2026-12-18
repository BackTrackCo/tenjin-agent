import { requestHeaderProblem } from '../lib/http';
import { toMoney } from '../lib/money';
import { inputProblems } from '../lib/request-schema';
import { isAccountSpec, type AccountSpec, type ToolSpec } from './decision';

/**
 * A REQUEST SPEC, READ AND RUN. `request({id})` shows the agent a spec as text:
 * what the service does and costs, each input with its description and allowed
 * values, the fields EverVerb sets, one example and what comes back. `request({id,
 * input})` merges the pinned fields over the agent's input, checks the result
 * against the spec's schema, and builds the HTTP request the spec describes.
 * Nothing here talks to the network: the caller pays through `runPay`.
 */

type Json = Record<string, unknown>;

const record = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** A schema's type as one short phrase: `string`, `array of string`, `object {a, b}`. */
function typeOf(schema: Json): string {
  const type = Array.isArray(schema.type) ? schema.type.join(' | ') : schema.type;
  if (type === 'array') {
    const items = record(schema.items);
    return Object.keys(items).length ? `array of ${typeOf(items)}` : 'array';
  }
  if (type === 'object' || (type === undefined && schema.properties !== undefined)) {
    const names = Object.keys(record(schema.properties));
    return names.length ? `object {${clip(names.join(', '), 120)}}` : 'object';
  }
  if (typeof type === 'string') return type;
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) return 'one of several shapes';
  return 'any';
}

/** One input as a line: its name, type, whether required, its description and
 *  the values or bounds it allows. */
function fieldLine(name: string, schema: Json, required: boolean, depth = 0): string {
  const parts = [`${name} (${typeOf(schema)}${required ? ', required' : ''})`];
  if (typeof schema.description === 'string') parts.push(clip(schema.description.trim(), 300));
  if (Array.isArray(schema.enum))
    parts.push(
      `one of ${schema.enum
        .slice(0, 25)
        .map((v) => JSON.stringify(v))
        .join(', ')}${schema.enum.length > 25 ? ', …' : ''}`,
    );
  const items = record(schema.items);
  if (Array.isArray(items.enum))
    parts.push(
      `each one of ${items.enum
        .slice(0, 25)
        .map((v) => JSON.stringify(v))
        .join(', ')}`,
    );
  if (schema.default !== undefined) parts.push(`default ${JSON.stringify(schema.default)}`);
  if (typeof schema.format === 'string') parts.push(`format ${schema.format}`);
  for (const [key, label] of [
    ['minimum', 'min'],
    ['maximum', 'max'],
    ['minLength', 'min length'],
    ['maxLength', 'max length'],
    ['maxItems', 'max items'],
  ] as const)
    if (typeof schema[key] === 'number') parts.push(`${label} ${String(schema[key])}`);
  return `${'  '.repeat(depth)}- ${parts.join('; ')}`;
}

/** How far below an input its required sub-fields are spelled out, and how
 *  many sub-field lines one spec may add in all: Google Maps' location circle
 *  is three levels down, and a schema that nests without end stays short. */
const NESTED_DEPTH = 3;
const NESTED_LINES = 20;

/**
 * An input's line, then each required field of the object it holds (or of
 * each item, for an array of objects), as its own line under the path a
 * problem names it by (`agent_context.agent_type`, `attachments[].filename`).
 * A required object is then filled from the spec, not learned one problem at
 * a time. Optional sub-fields stay names in the type; the example shows some.
 */
function fieldLines(
  name: string,
  schema: Json,
  required: boolean,
  budget: { left: number },
  depth = 0,
): string[] {
  const lines = [fieldLine(name, schema, required, depth)];
  if (depth >= NESTED_DEPTH) return lines;
  const items = record(schema.items);
  const nested: [string, Json] | undefined =
    schema.properties !== undefined
      ? [name, schema]
      : items.properties !== undefined
        ? [`${name}[]`, items]
        : undefined;
  if (nested === undefined) return lines;
  const [at, object] = nested;
  if (!Array.isArray(object.required)) return lines;
  const properties = record(object.properties);
  for (const sub of object.required) {
    if (typeof sub !== 'string') continue;
    if (budget.left <= 0) {
      if (budget.left === 0)
        lines.push(`${'  '.repeat(depth + 1)}- … more required fields, not listed here`);
      budget.left = -1;
      break;
    }
    budget.left -= 1;
    lines.push(...fieldLines(`${at}.${sub}`, record(properties[sub]), true, budget, depth + 1));
  }
  return lines;
}

/** What one call costs, as the spec says it. */
function priceLine(spec: ToolSpec): string {
  const price = `$${toMoney(spec.priceAtomic).usd}`;
  return spec.priceVaries
    ? `${price} per call at the listed input; the price varies with the input (up to $${toMoney(spec.maxAmountAtomic).usd}) and the live price is checked before paying`
    : `${price} per call`;
}

/**
 * Who pays for a call on the user's own account, and where it runs: their
 * plan, never the EverVerb balance, and no address is shown, since the call
 * goes to the server they connected. `account` is the account's name.
 */
function accountLines(account: string): string[] {
  return [
    `Price: billed to your ${account} account's own plan, not the EverVerb balance, and not counted in its limits.`,
    `Runs on: your ${account} account.`,
  ];
}

/** The spec as the agent reads it, ending with the call that runs it. An
 *  account service's says the account pays, named by `account`. */
export function specText(id: string, spec: ToolSpec | AccountSpec, account?: string): string {
  const properties = record(spec.input.properties);
  const required = new Set(Array.isArray(spec.input.required) ? spec.input.required : []);
  const open = Object.keys(properties).filter((name) => !(name in spec.pinned));
  const ordered = [
    ...open.filter((name) => required.has(name)),
    ...open.filter((name) => !required.has(name)),
  ];
  const budget = { left: NESTED_LINES };
  const lines = [
    `${spec.provider}: ${spec.description}`,
    ...(isAccountSpec(spec)
      ? accountLines(account ?? spec.provider)
      : [
          `Price: ${priceLine(spec)}, paid by this machine's wallet straight to the provider.`,
          `Request: ${spec.request.method} ${spec.request.url}`,
        ]),
    ordered.length
      ? `Inputs:\n${ordered.flatMap((name) => fieldLines(name, record(properties[name]), required.has(name), budget)).join('\n')}`
      : 'Inputs: none.',
  ];
  if (Object.keys(spec.pinned).length)
    lines.push(
      `Set by EverVerb on every call (leave these out): ${Object.entries(spec.pinned)
        .map(([name, value]) => `${name} = ${JSON.stringify(value)}`)
        .join('; ')}`,
    );
  if (spec.example !== undefined) lines.push(`Example input: ${JSON.stringify(spec.example)}`);
  if (spec.returns !== undefined) lines.push(`Returns: ${spec.returns}`);
  if (spec.returnsExample !== undefined)
    lines.push(`Example of what comes back (shortened): ${JSON.stringify(spec.returnsExample)}`);
  lines.push(
    `To run it, call request({id: ${JSON.stringify(id)}, input: {...}}) with the inputs above. ${isAccountSpec(spec) ? 'Nothing has run yet.' : 'Nothing has been paid.'}`,
  );
  return lines.join('\n');
}

/**
 * A TASK'S INPUTS AS LINES, the way a spec lists its own: each field with its
 * type, whether it is required, its description and the values it allows.
 * Empty for a task that takes none.
 */
export function inputLines(schema: Json): string[] {
  const properties = record(schema.properties);
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const names = Object.keys(properties);
  const ordered = [
    ...names.filter((name) => required.has(name)),
    ...names.filter((name) => !required.has(name)),
  ];
  const budget = { left: NESTED_LINES };
  return ordered.flatMap((name) =>
    fieldLines(name, record(properties[name]), required.has(name), budget),
  );
}

/** The agent's input with the pinned fields over it: a pin always wins. */
export function mergedInput(spec: Pick<ToolSpec, 'pinned'>, input: Json): Json {
  return { ...input, ...spec.pinned };
}

/**
 * Every problem with the merged input, against the spec's own schema; [] when
 * it fits; undefined when this build cannot compile the schema, so nothing
 * here can say the input fits and the call must not be paid. A field the spec
 * does not name is a problem too, whatever the schema says about extras: the
 * agent has no description for it, so it is a guess, and a paid guess at that.
 */
export function specInputProblems(
  spec: Pick<ToolSpec, 'input' | 'pinned'>,
  merged: Json,
): string[] | undefined {
  const problems = inputProblems(spec.input, merged);
  if (problems === undefined) return undefined;
  const properties = spec.input.properties;
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties))
    return problems;
  for (const name of Object.keys(merged)) {
    if (Object.hasOwn(properties, name) || Object.hasOwn(spec.pinned, name)) continue;
    const problem = `the input has no field ${JSON.stringify(name)}`;
    if (!problems.includes(problem)) problems.push(problem);
  }
  return problems;
}

export interface SpecRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  /** The spec's fixed headers, kept apart from `headers` so a decision's own
   *  two-name contract still holds; the paid leg sets them under `headers`. */
  specHeaders?: Record<string, string>;
  body?: string;
}

const PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

const scalar = (value: unknown): value is string | number | boolean =>
  (typeof value === 'string' && value.length > 0) ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  typeof value === 'boolean';

/** A value one path segment can hold: `encodeURIComponent` leaves `.` and `..`
 *  as they are, and either would move the call to another path on the origin. */
const segment = (value: unknown): boolean => scalar(value) && value !== '.' && value !== '..';

/**
 * The HTTP request the spec describes, filled from the merged input, or why it
 * cannot be built. A path placeholder takes its field's value as one encoded
 * segment; a query field is sent as text; the rest is the JSON body. The
 * request never leaves the spec's own origin.
 */
export function buildSpecRequest(spec: ToolSpec, merged: Json): SpecRequest | { problem: string } {
  const fixed = spec.request.headers ?? {};
  const refused = Object.entries(fixed).find(([name, value]) => requestHeaderProblem(name, value));
  if (refused !== undefined)
    return {
      problem: `the spec sets the header ${JSON.stringify(refused[0])}, which this build will not send`,
    };
  const specHeaders = Object.keys(fixed).length ? { specHeaders: fixed } : {};
  const where = (name: string) => spec.request.fields[name] ?? spec.request.location;
  const inPath = [...spec.request.url.matchAll(PLACEHOLDER_RE)].map((match) => match[1]!);
  const missing = inPath.filter((name) => !segment(merged[name]));
  if (missing.length)
    return {
      problem: `${missing.join(', ')} ${missing.length > 1 ? 'go' : 'goes'} in the URL path, so each must be a non-empty string or number other than "." or ".."`,
    };
  let base: URL;
  let url: URL;
  try {
    base = new URL(spec.request.url);
    url = new URL(
      spec.request.url.replace(PLACEHOLDER_RE, (_, name: string) =>
        encodeURIComponent(String(merged[name])),
      ),
    );
  } catch {
    return { problem: 'the spec names a URL this build cannot parse' };
  }
  if (url.origin !== base.origin || url.protocol !== 'https:')
    return { problem: 'the filled URL left the service it names' };
  const body: Json = {};
  const nested: string[] = [];
  for (const [name, value] of Object.entries(merged)) {
    if (inPath.includes(name)) continue;
    const location = where(name);
    if (location === 'path') continue;
    if (location === 'body') {
      body[name] = value;
      continue;
    }
    if (value === null || typeof value === 'object') nested.push(name);
    else url.searchParams.set(name, String(value));
  }
  if (nested.length)
    return {
      problem: `${nested.join(', ')} ${nested.length > 1 ? 'go' : 'goes'} in the query string, so each must be a string, number or boolean`,
    };
  if (spec.request.method === 'GET') {
    if (Object.keys(body).length)
      return {
        problem: `a GET carries no body, so ${Object.keys(body).join(', ')} cannot be sent`,
      };
    return {
      url: url.toString(),
      method: 'GET',
      headers: { accept: 'application/json' },
      ...specHeaders,
    };
  }
  return {
    url: url.toString(),
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    ...specHeaders,
    body: JSON.stringify(body),
  };
}
