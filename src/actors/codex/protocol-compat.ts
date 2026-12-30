// The per-launch protocol check: the generated app-server schema against the fields humanish reads
// and sends (protocol-contract.ts). It checks only those fields. It does not guarantee the rest of
// the protocol, and it does not attest how the release behaves.
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  ProtocolContract,
  ProtocolFieldRule,
  ProtocolPrimitive,
  ProtocolSentField,
  ProtocolValue,
} from "./protocol-contract.js";

type Schema = boolean | Record<string, unknown>;
type Kind = ProtocolPrimitive | "any";

/** The definitions of one generated schema, and the params definition of each method. */
export interface ProtocolSchema {
  readonly definitions: ReadonlyMap<string, Schema>;
  readonly requestParams: ReadonlyMap<string, string>;
  readonly notificationParams: ReadonlyMap<string, string>;
}

/** What the check found: changes that refuse the launch, and additions it only records. */
export interface ProtocolCheck {
  readonly incompatibilities: string[];
  readonly additions: string[];
}

const MAX_SCHEMA_FILE_BYTES = 16 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A regular file of at most 16 MiB, checked before it is opened: no pipe, device or link. */
async function readJson(file: string): Promise<Record<string, unknown>> {
  const info = await lstat(file);
  if (!info.isFile() || info.size > MAX_SCHEMA_FILE_BYTES)
    throw new Error(`${file} is not a schema file`);
  return record(JSON.parse(await readFile(file, "utf8")));
}

/** Each method of a ClientRequest or ServerNotification union, with its params definition. */
function methodParams(union: Record<string, unknown>): Map<string, string> {
  const result = new Map<string, string>();
  for (const branch of list(union.oneOf)) {
    const properties = record(record(branch).properties);
    const method = list(record(properties.method).enum)[0];
    const ref = record(properties.params).$ref;
    if (typeof method === "string" && typeof ref === "string")
      result.set(method, ref.split("/").pop()!);
  }
  return result;
}

/**
 * Reads the files `codex app-server generate-json-schema --experimental` writes: the v2 and full
 * bundles for definitions, and the ClientRequest and ServerNotification unions for params.
 */
export async function loadProtocolSchema(directory: string): Promise<ProtocolSchema> {
  const definitions = new Map<string, Schema>();
  for (const name of [
    "codex_app_server_protocol.v2.schemas.json",
    "codex_app_server_protocol.schemas.json",
  ]) {
    const bundle = await readJson(path.join(directory, name));
    for (const [key, value] of Object.entries(record(bundle.definitions)))
      if (!definitions.has(key)) definitions.set(key, value as Schema);
  }
  const requests = await readJson(path.join(directory, "ClientRequest.json"));
  const notifications = await readJson(path.join(directory, "ServerNotification.json"));
  return {
    definitions,
    requestParams: methodParams(requests),
    notificationParams: methodParams(notifications),
  };
}

/** Types both declarations allow; an integer is a number. */
function sharedTypes(a: unknown, b: unknown): string[] {
  const left = Array.isArray(a) ? a : [a],
    right = Array.isArray(b) ? b : [b];
  const shared = new Set<string>();
  for (const type of left)
    if (right.includes(type)) shared.add(String(type));
    else if (type === "integer" && right.includes("number")) shared.add("integer");
    else if (type === "number" && right.includes("integer")) shared.add("integer");
  return [...shared];
}

/** Apply `other`'s additionalProperties constraint to a property declared only on one side. */
function restrictByAdditional(prop: unknown, otherAdditional: unknown): unknown {
  if (otherAdditional === false) return false;
  if (typeof otherAdditional === "object" && otherAdditional !== null)
    return { allOf: [prop, otherAdditional] };
  return prop;
}

/**
 * Two schemas a value must both satisfy, as one: types and fixed values intersect, required fields
 * add up, and a property, items or additionalProperties both constrain becomes their `allOf`.
 * A side with `additionalProperties: false` forbids properties declared only on the other side.
 * False when nothing satisfies both.
 */
function intersect(a: Schema, b: Schema): Schema {
  if (a === false || b === false) return false;
  if (a === true) return b;
  if (b === true) return a;
  const out: Record<string, unknown> = { ...a };
  for (const [key, value] of Object.entries(b)) {
    if (key === "properties") continue;
    if (!(key in out)) out[key] = value;
    else if (key === "required")
      out.required = [...new Set([...list(out.required), ...list(value)])];
    else if (key === "type") out.type = sharedTypes(out.type, value);
    else if (key === "enum") out.enum = list(out.enum).filter((item) => list(value).includes(item));
    else if (key === "const") {
      if (out.const !== value) out.enum = [];
    } else if (key === "additionalProperties") {
      if (out.additionalProperties === false || value === false) out.additionalProperties = false;
      else if (out.additionalProperties === true) out.additionalProperties = value;
      else if (value !== true)
        out.additionalProperties = { allOf: [out.additionalProperties, value] };
    } else if (key === "items") out[key] = { allOf: [out[key], value] };
    else out[key] = value;
  }
  const aProps = a.properties !== undefined ? record(a.properties) : undefined;
  const bProps = b.properties !== undefined ? record(b.properties) : undefined;
  if (aProps !== undefined || bProps !== undefined) {
    const merged: Record<string, unknown> = {};
    for (const name of new Set([...Object.keys(aProps ?? {}), ...Object.keys(bProps ?? {})])) {
      const inA = aProps !== undefined && Object.hasOwn(aProps, name);
      const inB = bProps !== undefined && Object.hasOwn(bProps, name);
      if (inA && inB) merged[name] = { allOf: [aProps[name], bProps[name]] };
      else if (inA) merged[name] = restrictByAdditional(aProps[name], b.additionalProperties);
      else merged[name] = restrictByAdditional(bProps![name], a.additionalProperties);
    }
    out.properties = merged;
  }
  if ("const" in out && "enum" in out) {
    out.enum = list(out.enum).filter((item) => item === out.const);
    delete out.const;
  }
  const props = out.properties !== undefined ? record(out.properties) : undefined;
  for (const req of list(out.required)) {
    if (typeof req !== "string") continue;
    if (props !== undefined && Object.hasOwn(props, req)) {
      if (props[req] === false) return false;
    } else if (out.additionalProperties === false) {
      return false;
    }
  }
  const empty = (key: string) => Array.isArray(out[key]) && list(out[key]).length === 0;
  return empty("type") || empty("enum") ? false : out;
}

/**
 * A field's schema as the alternatives it may take: `$ref`s followed, `allOf` intersected, and
 * `anyOf` and `oneOf` expanded (intersected with each other when both appear on one schema), so
 * that each alternative is one plain schema. `false` (no value) is dropped; `true` (any value)
 * stays.
 */
function alternatives(schema: ProtocolSchema, node: Schema, seen = new Set<string>()): Schema[] {
  if (typeof node === "boolean") return node ? [true] : [];
  if (typeof node.$ref === "string") {
    // The full bundle nests v2 definitions (`#/definitions/v2/Name`); the v2 bundle has each by name.
    const name = node.$ref.split("/").pop()!;
    const target = schema.definitions.get(name);
    if (target === undefined || seen.has(name)) return [];
    return alternatives(schema, target, new Set([...seen, name]));
  }
  const own: Record<string, unknown> = { ...node };
  delete own.anyOf;
  delete own.oneOf;
  delete own.allOf;
  let result: Schema[] = [own];
  for (const member of list(node.allOf)) {
    const parts = alternatives(schema, member as Schema, seen);
    result = result
      .flatMap((base) => parts.map((part) => intersect(base, part)))
      .filter((part) => part !== false);
  }
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const branches = list(node[keyword]);
    if (branches.length > 0)
      result = result
        .flatMap((base) =>
          branches.flatMap((branch) =>
            alternatives(schema, branch as Schema, seen).map((part) => intersect(base, part)),
          ),
        )
        .filter((part) => part !== false);
  }
  return result.filter((part) => part !== false);
}

function kindOf(value: unknown): Kind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value as Kind;
}

/** The fixed values an alternative allows, or undefined when it does not fix them. */
const fixedValues = (node: Record<string, unknown>): unknown[] | undefined =>
  node.const !== undefined ? [node.const] : Array.isArray(node.enum) ? node.enum : undefined;

/** The JSON types an alternative allows; `any` when it constrains none. */
function typesOf(node: Schema): Set<Kind> {
  if (typeof node === "boolean") return new Set(node ? ["any"] : []);
  const declared = node.type;
  if (typeof declared === "string") return new Set([declared as Kind]);
  if (Array.isArray(declared)) return new Set(declared as Kind[]);
  const fixed = fixedValues(node);
  if (fixed !== undefined) return new Set(fixed.map(kindOf));
  if (node.properties !== undefined) return new Set(["object"]);
  if (node.items !== undefined) return new Set(["array"]);
  return new Set(["any"]);
}

const accepts = (types: Set<Kind>, type: ProtocolPrimitive): boolean =>
  types.has(type) || types.has("any") || (type === "integer" && types.has("number"));

/** Whether an alternative allows a value humanish compares against or sends. */
function allows(node: Schema, value: ProtocolValue): boolean {
  if (typeof node === "boolean") return node;
  if (!accepts(typesOf(node), kindOf(value) as ProtocolPrimitive)) return false;
  const fixed = fixedValues(node);
  return fixed === undefined || fixed.includes(value);
}

/** One container a path steps through, and the alternatives found there. */
interface Container {
  readonly prefix: string;
  readonly nodes: Schema[];
  readonly kind: "object" | "array";
}

function property(schema: ProtocolSchema, node: Schema, name: string): Schema[] {
  if (typeof node !== "object") return [];
  const properties = record(node.properties);
  if (Object.hasOwn(properties, name)) return alternatives(schema, properties[name] as Schema);
  const extra = node.additionalProperties;
  return extra === true || typeof extra === "object" ? alternatives(schema, extra as Schema) : [];
}

/** Whether a union branch's discriminator `field` is fixed to `value`. */
function selects(schema: ProtocolSchema, node: Schema, field: string, value: string): boolean {
  return property(schema, node, field).some(
    (part) => typeof part === "object" && (fixedValues(part) ?? []).includes(value),
  );
}

/**
 * The alternatives at `fieldPath` starting from `start`, and each container on the way. A step is
 * `name`, `name[]` (its array items) or `{field=value}` (the union branches with that value).
 */
function walkNodes(
  schema: ProtocolSchema,
  start: Schema[],
  fieldPath: string,
): { nodes: Schema[]; containers: Container[] } {
  let nodes = start;
  const containers: Container[] = [];
  const done: string[] = [];
  for (const segment of fieldPath === "" ? [] : fieldPath.split(".")) {
    if (done.length > 0) containers.push({ prefix: done.join("."), nodes, kind: "object" });
    const branch = /^\{([A-Za-z_]+)=([A-Za-z0-9_/-]+)\}$/.exec(segment);
    if (branch) nodes = nodes.filter((node) => selects(schema, node, branch[1]!, branch[2]!));
    else {
      const array = segment.endsWith("[]");
      const name = array ? segment.slice(0, -2) : segment;
      nodes = nodes.flatMap((node) => property(schema, node, name));
      if (array) {
        containers.push({ prefix: [...done, name].join("."), nodes, kind: "array" });
        nodes = nodes.flatMap((node) =>
          typeof node === "object" && node.items !== undefined
            ? alternatives(schema, node.items as Schema)
            : [],
        );
      }
    }
    done.push(segment);
  }
  return { nodes, containers };
}

/** The alternatives at `fieldPath` under a definition, and each container on the way. */
function walk(
  schema: ProtocolSchema,
  definition: string,
  fieldPath: string,
): { nodes: Schema[]; containers: Container[] } {
  const root = schema.definitions.get(definition);
  return walkNodes(schema, root === undefined ? [] : alternatives(schema, root), fieldPath);
}

/** A field's alternatives at `path` under a definition, or none when the field is gone. */
export function resolveField(
  schema: ProtocolSchema,
  definition: string,
  fieldPath: string,
): Schema[] {
  return walk(schema, definition, fieldPath).nodes;
}

const show = (value: ProtocolValue): string => (value === null ? "null" : String(value));
const typesIn = (nodes: Schema[]): Kind[] => [
  ...new Set(nodes.flatMap((node) => [...typesOf(node)])),
];

interface Findings {
  readonly incompatibilities: Set<string>;
  readonly additions: Set<string>;
}

/** String values offered at a field, or undefined when an alternative allows any string. */
function offeredStrings(nodes: Schema[]): string[] | undefined {
  const values: string[] = [];
  for (const node of nodes.filter((entry) => accepts(typesOf(entry), "string"))) {
    const fixed = typeof node === "object" ? fixedValues(node) : undefined;
    if (fixed === undefined) return undefined;
    values.push(...fixed.filter((value): value is string => typeof value === "string"));
  }
  return [...new Set(values)];
}

/**
 * A read field: every type the release allows there, and in each container on the way, is one
 * humanish handles; each compared value is still allowed; values beyond `known` are recorded.
 * `listed` holds the paths with their own rule, whose types decide for that container.
 */
function checkRead(
  schema: ProtocolSchema,
  owner: string,
  definition: string,
  rule: ProtocolFieldRule,
  listed: ReadonlySet<string>,
  found: Findings,
): void {
  const { nodes, containers } = walk(schema, definition, rule.path);
  if (nodes.length === 0) {
    if (!rule.optional)
      found.incompatibilities.add(`${owner} ${rule.path} is no longer in the schema`);
    return;
  }
  for (const container of containers.filter((entry) => !listed.has(entry.prefix))) {
    const foreign = typesIn(container.nodes).filter((type) => type !== container.kind);
    if (foreign.length > 0)
      found.incompatibilities.add(
        `${owner} ${container.prefix} now allows ${foreign.join(", ")}; humanish reads ${container.kind}`,
      );
  }
  if (rule.types !== undefined) {
    const accepted = new Set<Kind>(rule.types);
    if (accepted.has("number")) accepted.add("integer");
    const foreign = typesIn(nodes).filter((type) => !accepted.has(type));
    if (foreign.length > 0)
      found.incompatibilities.add(
        `${owner} ${rule.path} now allows ${foreign.join(", ")}; humanish reads ${rule.types.join(" or ")}`,
      );
  }
  const missing = (rule.expects ?? []).filter(
    (value) => !nodes.some((node) => allows(node, value)),
  );
  if (missing.length > 0)
    found.incompatibilities.add(
      `${owner} ${rule.path} no longer allows ${missing.map(show).join(", ")}`,
    );
  const offered = rule.known === undefined ? undefined : offeredStrings(nodes);
  if (offered === undefined) return;
  const known = new Set<unknown>([...rule.known!, ...(rule.expects ?? [])]);
  const added = offered.filter((value) => !known.has(value));
  if (added.length > 0)
    found.additions.add(`${owner} ${rule.path} now also allows ${added.join(", ")}`);
}

interface DescendantRule {
  readonly relPath: string;
  readonly rule: ProtocolSentField;
}

const UNMODELED_CONSTRAINTS = [
  "not",
  "if",
  "then",
  "else",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "format",
  "dependentRequired",
  "dependencies",
  "patternProperties",
  "propertyNames",
  "multipleOf",
  "uniqueItems",
  "contains",
] as const;

function descendantsOf(parentPath: string, rules: readonly ProtocolSentField[]): DescendantRule[] {
  const prefix = parentPath === "" ? "" : `${parentPath}.`;
  return rules
    .filter((candidate) => candidate.path !== parentPath && candidate.path.startsWith(prefix))
    .map((candidate) => ({ relPath: candidate.path.slice(prefix.length), rule: candidate }));
}

function unsentFields(node: Schema, fields: readonly string[]): string[] {
  return typeof node === "object"
    ? list(node.required).filter(
        (field): field is string => typeof field === "string" && !fields.includes(field),
      )
    : [];
}

function acceptsFieldName(schema: ProtocolSchema, node: Schema, field: string): boolean {
  if (typeof node !== "object") return node;
  if (node.properties === undefined && node.additionalProperties === undefined) return true;
  return property(schema, node, field).length > 0;
}

function nodesAcceptRuleShape(
  schema: ProtocolSchema,
  nodes: Schema[],
  rule: ProtocolSentField,
): boolean {
  if (nodes.length === 0) return false;
  for (const type of rule.sends)
    if (!nodes.some((node) => accepts(typesOf(node), type))) return false;
  for (const value of rule.expects ?? [])
    if (!nodes.some((node) => allows(node, value))) return false;
  if (rule.fields !== undefined) {
    const objectNodes = nodes.filter((node) => accepts(typesOf(node), "object"));
    if (!objectNodes.some((node) => rule.fields!.every((f) => acceptsFieldName(schema, node, f))))
      return false;
  }
  return true;
}

function branchAcceptsSentObject(
  schema: ProtocolSchema,
  node: Schema,
  fields: readonly string[],
  descendants: readonly DescendantRule[],
): boolean {
  if (!fields.every((field) => acceptsFieldName(schema, node, field))) return false;
  return descendants.every(({ relPath, rule }) =>
    nodesAcceptRuleShape(schema, walkNodes(schema, [node], relPath).nodes, rule),
  );
}

/** Whether a single `oneOf` branch is provably satisfied by the sent object shape. */
function payloadSatisfiesOneOfBranch(
  schema: ProtocolSchema,
  branch: Schema,
  fields: readonly string[],
  descendants: readonly DescendantRule[],
  seen: Set<string>,
): boolean {
  return alternatives(schema, branch, seen).some((alt) => {
    if (typeof alt === "boolean") return alt;
    if (UNMODELED_CONSTRAINTS.some((key) => key in alt)) return false;
    if (!accepts(typesOf(alt), "object")) return false;
    if (unsentFields(alt, fields).length > 0) return false;
    const props = record(alt.properties);
    for (const field of fields) {
      if (Object.hasOwn(props, field)) {
        if (property(schema, alt, field).length === 0) return false;
      } else if (alt.additionalProperties === false) {
        return false;
      }
    }
    return descendants.every(({ relPath, rule }) => {
      const rootField = relPath.split(".")[0]!.replace(/\[\]$/, "");
      if (!Object.hasOwn(props, rootField) && alt.additionalProperties === undefined) return true;
      const reached = walkNodes(schema, [alt], relPath).nodes;
      if (reached.some((n) => typeof n === "object" && UNMODELED_CONSTRAINTS.some((k) => k in n)))
        return false;
      return nodesAcceptRuleShape(schema, reached, rule);
    });
  });
}

/** True when a sent object provably matches more than one branch of an enclosing `oneOf`. */
function hasOneOfConflict(
  schema: ProtocolSchema,
  node: Schema,
  fields: readonly string[],
  descendants: readonly DescendantRule[],
  seen = new Set<string>(),
): boolean {
  if (typeof node !== "object") return false;
  if (typeof node.$ref === "string") {
    const name = node.$ref.split("/").pop()!;
    const target = schema.definitions.get(name);
    if (target === undefined || seen.has(name)) return false;
    return hasOneOfConflict(schema, target, fields, descendants, new Set([...seen, name]));
  }
  for (const member of list(node.allOf))
    if (hasOneOfConflict(schema, member as Schema, fields, descendants, seen)) return true;
  const oneOfBranches = list(node.oneOf);
  if (oneOfBranches.length > 1) {
    const matched = oneOfBranches.filter((branch) =>
      payloadSatisfiesOneOfBranch(schema, branch as Schema, fields, descendants, seen),
    );
    if (matched.length > 1) return true;
    if (
      matched.length === 1 &&
      hasOneOfConflict(schema, matched[0] as Schema, fields, descendants, seen)
    )
      return true;
  }
  const anyOfBranches = list(node.anyOf);
  if (anyOfBranches.length > 0) {
    const valid = anyOfBranches.filter((branch) =>
      alternatives(schema, branch as Schema, seen).some(
        (alt) =>
          accepts(typesOf(alt), "object") &&
          branchAcceptsSentObject(schema, alt, fields, descendants) &&
          unsentFields(alt, fields).length === 0,
      ),
    );
    if (
      valid.length > 0 &&
      valid.every((branch) => hasOneOfConflict(schema, branch as Schema, fields, descendants, seen))
    )
      return true;
  }
  return false;
}

function reportUnsent(where: string, sets: readonly string[][], found: Findings): void {
  const minLength = Math.min(...sets.map((missing) => missing.length));
  if (minLength === 0 || !Number.isFinite(minLength)) return;
  const shortest = sets.filter((missing) => missing.length === minLength);
  const unique = [...new Map(shortest.map((missing) => [missing.join(", "), missing])).values()];
  const detail =
    unique.length === 1
      ? unique[0]!.join(", ")
      : `one of (${unique.map((missing) => missing.join(", ")).join(") or (")})`;
  found.incompatibilities.add(`${where} now requires ${detail}, which humanish does not send`);
}

/** A sent field: some alternative still accepts each type and value humanish sends there. */
function checkSent(
  schema: ProtocolSchema,
  owner: string,
  definition: string,
  rule: ProtocolSentField,
  allRules: readonly ProtocolSentField[],
  found: Findings,
): void {
  const nodes = resolveField(schema, definition, rule.path);
  const where = rule.path === "" ? owner : `${owner} ${rule.path}`;
  if (nodes.length === 0) {
    found.incompatibilities.add(`${where} is no longer accepted`);
    return;
  }
  for (const type of rule.sends)
    if (!nodes.some((node) => accepts(typesOf(node), type)))
      found.incompatibilities.add(`${where} no longer accepts ${type}`);
  for (const value of rule.expects ?? [])
    if (!nodes.some((node) => allows(node, value)))
      found.incompatibilities.add(`${where} no longer accepts ${show(value)}`);
  const fields = rule.fields;
  if (fields === undefined) return;
  const objectNodes = nodes.filter((node) => accepts(typesOf(node), "object"));
  if (objectNodes.length === 0) return;
  const descendants = descendantsOf(rule.path, allRules);
  const matching = objectNodes.filter((node) =>
    branchAcceptsSentObject(schema, node, fields, descendants),
  );
  if (matching.length === 0) {
    const uncoveredMissing = fields.filter((field) => {
      const covered = descendants.some(
        ({ relPath }) =>
          relPath === field || relPath.startsWith(`${field}.`) || relPath.startsWith(`${field}[`),
      );
      return !covered && !objectNodes.some((node) => acceptsFieldName(schema, node, field));
    });
    for (const field of uncoveredMissing)
      found.incompatibilities.add(`${where} ${field} is no longer accepted`);
    const allFieldsAcceptedSomewhere = fields.every((field) =>
      objectNodes.some((node) => acceptsFieldName(schema, node, field)),
    );
    const descendantsPassGlobally = descendants.every(({ relPath, rule: child }) =>
      nodesAcceptRuleShape(schema, walkNodes(schema, objectNodes, relPath).nodes, child),
    );
    if (allFieldsAcceptedSomewhere && descendantsPassGlobally) {
      found.incompatibilities.add(
        `${where} has no single schema branch accepting all fields humanish sends`,
      );
      return;
    }
    const unsentSets = objectNodes.map((node) => unsentFields(node, fields));
    if (unsentSets.every((missing) => missing.length > 0)) reportUnsent(where, unsentSets, found);
    return;
  }
  if (matching.some((node) => unsentFields(node, fields).length === 0)) {
    const root = rule.path === "" ? schema.definitions.get(definition) : undefined;
    if (root !== undefined && hasOneOfConflict(schema, root, fields, descendants))
      found.incompatibilities.add(`${where} matches multiple oneOf branches`);
    return;
  }
  reportUnsent(
    where,
    matching.map((node) => unsentFields(node, fields)),
    found,
  );
}

function checkReads(
  schema: ProtocolSchema,
  owner: string,
  definition: string,
  rules: readonly ProtocolFieldRule[],
  found: Findings,
): void {
  const listed = new Set(rules.map((rule) => rule.path));
  for (const rule of rules) checkRead(schema, owner, definition, rule, listed, found);
}

/** Checks a generated schema against the contract; any incompatibility refuses the launch. */
export function checkProtocol(schema: ProtocolSchema, contract: ProtocolContract): ProtocolCheck {
  const found: Findings = { incompatibilities: new Set(), additions: new Set() };
  const present = (name: string, what: string): boolean => {
    if (schema.definitions.has(name)) return true;
    found.incompatibilities.add(`${what} ${name} is no longer in the schema`);
    return false;
  };
  for (const request of contract.requests) {
    const params = schema.requestParams.get(request.method);
    if (params === undefined) {
      found.incompatibilities.add(`${request.method} is no longer a client request`);
      continue;
    }
    for (const rule of request.params)
      checkSent(schema, `${request.method} request`, params, rule, request.params, found);
    const response = request.response;
    if (response && present(response.definition, `${request.method}'s response`))
      checkReads(schema, `${request.method} response`, response.definition, response.reads, found);
  }
  for (const message of contract.messages) {
    if (present(message.definition, `${message.method}'s`))
      checkReads(schema, message.method, message.definition, message.reads, found);
    const reply = message.reply;
    if (reply && present(reply.definition, `${message.method}'s reply`))
      for (const rule of reply.sends)
        checkSent(schema, `${message.method} reply`, reply.definition, rule, reply.sends, found);
  }
  // The carriers in every notification, including the consumed ones outside ServerNotification.
  const notifications = new Map(schema.notificationParams);
  for (const message of contract.messages)
    if (message.reply === undefined && !notifications.has(message.method))
      notifications.set(message.method, message.definition);
  for (const [method, params] of notifications)
    checkReads(schema, method, params, contract.itemCarriers, found);
  return { incompatibilities: [...found.incompatibilities], additions: [...found.additions] };
}

const listed = (items: readonly string[]): string =>
  items.length <= 5
    ? items.join("; ")
    : `${items.slice(0, 5).join("; ")}; and ${items.length - 5} more`;

/** The refusal detail for an incompatible release. */
export function protocolIncompatibilityMessage(
  cliVersion: string | undefined,
  incompatibilities: readonly string[],
): string {
  const release = `Codex CLI${cliVersion === undefined ? "" : ` ${cliVersion}`}`;
  return incompatibilities.length === 0
    ? `${release} changed the app-server protocol humanish uses.`
    : `${release} changed the app-server protocol humanish uses: ${listed(incompatibilities)}.`;
}

/** The run warning for schema values beyond the baseline, or undefined when there were none. */
export function protocolAdditionsWarning(
  cliVersion: string | undefined,
  additions: readonly string[] | undefined,
): string | undefined {
  if (additions === undefined || additions.length === 0) return undefined;
  return `Codex CLI${cliVersion === undefined ? "" : ` ${cliVersion}`}'s app-server schema has values humanish has not seen: ${listed(additions)}. humanish recorded them and continued.`;
}
