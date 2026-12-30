// Low-level JSON Schema loading, intersection, union expansion and path walking for the Codex
// app-server protocol check (protocol-compat.ts).
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { ProtocolPrimitive, ProtocolValue } from "./protocol-contract.js";

export type Schema = boolean | Record<string, unknown>;
export type Kind = ProtocolPrimitive | "any";

/** The definitions of one generated schema, and the params definition of each method. */
export interface ProtocolSchema {
  readonly definitions: ReadonlyMap<string, Schema>;
  readonly requestParams: ReadonlyMap<string, string>;
  readonly notificationParams: ReadonlyMap<string, string>;
}

/** One container a path steps through, and the alternatives found there. */
export interface Container {
  readonly prefix: string;
  readonly nodes: Schema[];
  readonly kind: "object" | "array";
}

const MAX_SCHEMA_FILE_BYTES = 16 * 1024 * 1024;
export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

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

export function kindOf(value: unknown): Kind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value as Kind;
}

/** The fixed values an alternative allows, or undefined when it does not fix them. */
export const fixedValues = (node: Record<string, unknown>): unknown[] | undefined =>
  node.const !== undefined ? [node.const] : Array.isArray(node.enum) ? node.enum : undefined;

/** The JSON types an alternative allows; `any` when it constrains none. */
export function typesOf(node: Schema): Set<Kind> {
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

export const accepts = (types: Set<Kind>, type: ProtocolPrimitive): boolean =>
  types.has(type) || types.has("any") || (type === "integer" && types.has("number"));

/** Whether an alternative allows a value humanish compares against or sends. */
export function allows(node: Schema, value: ProtocolValue): boolean {
  if (typeof node === "boolean") return node;
  if (!accepts(typesOf(node), kindOf(value) as ProtocolPrimitive)) return false;
  const fixed = fixedValues(node);
  return fixed === undefined || fixed.includes(value);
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
 * A side with `additionalProperties: false` forbids properties declared only on the other side,
 * and an object-only contradiction drops only `object` when scalar types remain valid.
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
  if (out.type !== undefined) {
    const declared = typesOf({ type: out.type });
    if ("const" in out && !accepts(declared, kindOf(out.const) as ProtocolPrimitive)) return false;
    if ("enum" in out)
      out.enum = list(out.enum).filter((item) =>
        accepts(declared, kindOf(item) as ProtocolPrimitive),
      );
    const fixed = fixedValues(out);
    if (fixed !== undefined) {
      const fixedKinds = fixed.map(kindOf);
      const kept = [...declared].filter((type) =>
        fixedKinds.some((kind) => accepts(new Set([type]), kind as ProtocolPrimitive)),
      );
      if (kept.length === 0) return false;
      out.type = kept.length === 1 ? kept[0] : kept;
    }
  }
  const empty = (key: string) => Array.isArray(out[key]) && list(out[key]).length === 0;
  if (empty("type") || empty("enum")) return false;
  const props = out.properties !== undefined ? record(out.properties) : undefined;
  const objectImpossible = list(out.required).some((req) => {
    if (typeof req !== "string") return false;
    if (props !== undefined && Object.hasOwn(props, req)) return props[req] === false;
    return out.additionalProperties === false;
  });
  if (objectImpossible) {
    const allowed = typesOf(out);
    const remaining: Kind[] = allowed.has("any")
      ? ["string", "number", "boolean", "array", "null"]
      : [...allowed].filter((type) => type !== "object");
    if (remaining.length === 0) return false;
    out.type = remaining.length === 1 ? remaining[0] : remaining;
    delete out.properties;
    delete out.required;
    delete out.additionalProperties;
  }
  return out;
}

/**
 * A field's schema as the alternatives it may take: `$ref`s followed, `allOf` intersected, and
 * `anyOf` and `oneOf` expanded (intersected with each other when both appear on one schema), so
 * that each alternative is one plain schema. `false` (no value) is dropped; `true` (any value)
 * stays.
 */
export function alternatives(
  schema: ProtocolSchema,
  node: Schema,
  seen = new Set<string>(),
): Schema[] {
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

export function property(schema: ProtocolSchema, node: Schema, name: string): Schema[] {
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
export function walkNodes(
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
export function walk(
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

/** Raw (unexpanded) schema nodes at `fieldPath`, preserving `oneOf` on the target field itself. */
export function rawNodesAt(
  schema: ProtocolSchema,
  start: readonly Schema[],
  fieldPath: string,
): Schema[] {
  let nodes: Schema[] = [...start];
  for (const segment of fieldPath === "" ? [] : fieldPath.split(".")) {
    const branch = /^\{([A-Za-z_]+)=([A-Za-z0-9_/-]+)\}$/.exec(segment);
    if (branch) {
      nodes = nodes
        .flatMap((node) => alternatives(schema, node))
        .filter((node) => selects(schema, node, branch[1]!, branch[2]!));
      continue;
    }
    const array = segment.endsWith("[]");
    const name = array ? segment.slice(0, -2) : segment;
    nodes = nodes
      .flatMap((node) => alternatives(schema, node))
      .flatMap((alt) => {
        if (typeof alt !== "object") return [];
        const props = record(alt.properties);
        if (Object.hasOwn(props, name)) return [props[name] as Schema];
        const extra = alt.additionalProperties;
        return extra === true || typeof extra === "object" ? [extra as Schema] : [];
      });
    if (array)
      nodes = nodes
        .flatMap((node) => alternatives(schema, node))
        .flatMap((alt) =>
          typeof alt === "object" && alt.items !== undefined ? [alt.items as Schema] : [],
        );
  }
  return nodes;
}
