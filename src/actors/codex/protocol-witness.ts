// Whole-payload witness validation against raw JSON Schema for sent requests and replies.
// Complements per-field diagnostics in protocol-compat.ts by catching arbitrary-depth branch
// splits and root, property, array-item or nested `oneOf` conflicts directly on the raw schema.
import type { ProtocolPrimitive, ProtocolSentField, ProtocolValue } from "./protocol-contract.js";
import {
  accepts,
  alternatives,
  fixedValues,
  kindOf,
  list,
  record,
  typesOf,
  type Kind,
  type ProtocolSchema,
  type Schema,
} from "./protocol-schema.js";

type Witness =
  | { readonly kind: "concrete"; readonly value: ProtocolValue }
  | { readonly kind: "any"; readonly type: Kind }
  | { readonly kind: "object"; readonly props: ReadonlyMap<string, Witness> }
  | { readonly kind: "array"; readonly items: readonly Witness[] };

interface EvalState {
  readonly possible: boolean;
  readonly certain: boolean;
  readonly conflict: boolean;
}

const NO_MATCH: EvalState = { possible: false, certain: false, conflict: false };
const CONFLICT: EvalState = { possible: false, certain: false, conflict: true };
const MAX_WITNESSES = 64;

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

function witnessType(witness: Witness): Kind {
  if (witness.kind === "concrete") return kindOf(witness.value);
  if (witness.kind === "any") return witness.type;
  return witness.kind;
}

function combineEvaluations(
  ownState: EvalState,
  node: Record<string, unknown>,
  evalBranch: (branch: Schema) => EvalState,
): EvalState {
  if (!ownState.possible) return ownState;
  let certain = ownState.certain;
  for (const member of list(node.allOf)) {
    const state = evalBranch(member as Schema);
    if (!state.possible) return state;
    certain = certain && state.certain;
  }
  const anyOf = list(node.anyOf);
  if (anyOf.length > 0) {
    const states = anyOf.map((branch) => evalBranch(branch as Schema));
    if (!states.some((state) => state.possible))
      return states.some((state) => state.conflict) ? CONFLICT : NO_MATCH;
    certain = certain && states.some((state) => state.certain);
  }
  const oneOf = list(node.oneOf);
  if (oneOf.length > 0) {
    const states = oneOf.map((branch) => evalBranch(branch as Schema));
    const possibleCount = states.filter((state) => state.possible).length;
    const certainCount = states.filter((state) => state.certain).length;
    if (certainCount > 1) return CONFLICT;
    if (possibleCount === 0) return states.some((state) => state.conflict) ? CONFLICT : NO_MATCH;
    certain = certain && possibleCount === 1 && certainCount === 1;
  }
  return { possible: true, certain, conflict: false };
}

/** Check one plain schema object (without combinators) against one symbolic witness value. */
function evalOwnSchema(
  schema: ProtocolSchema,
  own: Record<string, unknown>,
  witness: Witness,
  seen: Set<string>,
): EvalState {
  const hasUnmodeled = UNMODELED_CONSTRAINTS.some((key) => key in own);
  if (witness.kind === "any" && witness.type === "any") {
    const feasible = alternatives(schema, own, seen).length > 0;
    return feasible ? { possible: true, certain: false, conflict: false } : NO_MATCH;
  }
  const wType = witnessType(witness) as ProtocolPrimitive;
  if (own.type !== undefined && !accepts(typesOf({ type: own.type }), wType)) return NO_MATCH;
  const fixed = fixedValues(own);
  if (witness.kind === "concrete") {
    if (fixed !== undefined && !fixed.includes(witness.value)) return NO_MATCH;
    return { possible: true, certain: !hasUnmodeled, conflict: false };
  }
  if (witness.kind === "any") {
    if (fixed !== undefined) {
      const ok = fixed.some((item) => accepts(new Set([wType]), kindOf(item) as ProtocolPrimitive));
      return ok ? { possible: true, certain: false, conflict: false } : NO_MATCH;
    }
    if (wType === "object") {
      const alts = alternatives(schema, own, seen);
      if (!alts.some((alt) => accepts(typesOf(alt), "object"))) return NO_MATCH;
      const narrows =
        own.properties !== undefined ||
        own.required !== undefined ||
        (own.additionalProperties !== undefined && own.additionalProperties !== true);
      return { possible: true, certain: !hasUnmodeled && !narrows, conflict: false };
    }
    if (wType === "array") {
      const narrows = own.items !== undefined;
      return { possible: true, certain: !hasUnmodeled && !narrows, conflict: false };
    }
    return { possible: true, certain: !hasUnmodeled, conflict: false };
  }
  if (fixed !== undefined) return NO_MATCH;
  if (witness.kind === "array") {
    if (own.items === undefined) return { possible: true, certain: !hasUnmodeled, conflict: false };
    let certain = !hasUnmodeled;
    for (const item of witness.items) {
      const state = evalSchema(schema, own.items as Schema, item, new Set());
      if (!state.possible) return state;
      certain = certain && state.certain;
    }
    return { possible: true, certain, conflict: false };
  }
  // WitnessObject: evaluate required, properties and additionalProperties on this schema directly.
  for (const req of list(own.required))
    if (typeof req === "string" && !witness.props.has(req)) return NO_MATCH;
  let certain = !hasUnmodeled;
  const props = record(own.properties);
  for (const [name, value] of witness.props) {
    if (Object.hasOwn(props, name)) {
      const state = evalSchema(schema, props[name] as Schema, value, new Set());
      if (!state.possible) return state;
      certain = certain && state.certain;
    } else if (own.additionalProperties === false) {
      return NO_MATCH;
    } else if (typeof own.additionalProperties === "object" && own.additionalProperties !== null) {
      const state = evalSchema(schema, own.additionalProperties as Schema, value, new Set());
      if (!state.possible) return state;
      certain = certain && state.certain;
    }
  }
  return { possible: true, certain, conflict: false };
}

/** Evaluate raw schema `node` directly against a symbolic witness, respecting JSON Schema combinators. */
function evalSchema(
  schema: ProtocolSchema,
  node: Schema,
  witness: Witness,
  seen = new Set<string>(),
): EvalState {
  if (typeof node === "boolean") return { possible: node, certain: node, conflict: false };
  if (typeof node.$ref === "string") {
    const name = node.$ref.split("/").pop()!;
    const target = schema.definitions.get(name);
    if (target === undefined || seen.has(name)) return NO_MATCH;
    return evalSchema(schema, target, witness, new Set([...seen, name]));
  }
  const own: Record<string, unknown> = { ...node };
  delete own.allOf;
  delete own.anyOf;
  delete own.oneOf;
  const ownState = evalOwnSchema(schema, own, witness, seen);
  const combined = combineEvaluations(ownState, node, (branch) =>
    evalSchema(schema, branch, witness, seen),
  );
  // If an unpinned scalar witness only matches finite const/enum branches of a oneOf, verify at
  // least one concrete value in their union satisfies the oneOf uniquely.
  if (
    combined.possible &&
    witness.kind === "any" &&
    witness.type !== "any" &&
    list(node.oneOf).length > 1
  ) {
    const branches = list(node.oneOf);
    const wType = witness.type as ProtocolPrimitive;
    const finiteLists = branches
      .map((branch) =>
        alternatives(schema, branch as Schema, seen).filter((alt) => accepts(typesOf(alt), wType)),
      )
      .filter((alts) => alts.length > 0)
      .map((alts) => {
        const values: ProtocolValue[] = [];
        for (const alt of alts) {
          if (typeof alt !== "object") return undefined;
          const fixed = fixedValues(alt);
          if (fixed === undefined) return undefined;
          for (const item of fixed)
            if (typeof item === "string" || typeof item === "boolean" || item === null)
              values.push(item);
        }
        return values;
      });
    if (finiteLists.length > 0 && finiteLists.every((values) => values !== undefined)) {
      const candidates = [...new Set(finiteLists.flat())].filter((item) =>
        accepts(new Set([wType]), kindOf(item) as ProtocolPrimitive),
      );
      if (
        candidates.length > 0 &&
        !candidates.some(
          (value) => evalSchema(schema, node, { kind: "concrete", value }, seen).possible,
        )
      )
        return CONFLICT;
    }
  }
  return combined;
}

function scalarWitnesses(rule: ProtocolSentField): Witness[] {
  if (rule.expects !== undefined && rule.expects.length > 0)
    return rule.expects.map((value) => ({ kind: "concrete", value }));
  const out: Witness[] = [];
  for (const type of rule.sends) {
    if (type === "boolean") {
      out.push({ kind: "concrete", value: true }, { kind: "concrete", value: false });
    } else if (type === "null") {
      out.push({ kind: "concrete", value: null });
    } else {
      out.push({ kind: "any", type });
    }
  }
  return out;
}

function cartesian<T>(lists: readonly (readonly T[])[]): T[][] {
  let acc: T[][] = [[]];
  let truncated = false;
  for (const choices of lists) {
    const next: T[][] = [];
    for (const prefix of acc) {
      for (const choice of choices) {
        next.push([...prefix, choice]);
        if (next.length >= MAX_WITNESSES) {
          truncated = true;
          break;
        }
      }
      if (next.length >= MAX_WITNESSES) break;
    }
    acc = next;
  }
  if (!truncated || lists.some((choices) => choices.length === 0)) return acc;
  // When the full product exceeds MAX_WITNESSES, also keep every single-field and pairwise
  // variation with defaults on the remaining axes so early fields never lose coverage.
  const defaults: T[] = lists.map((choices) => choices[0] as T);
  const extras: T[][] = [];
  for (let i = 0; i < lists.length; i += 1) {
    for (let j = 1; j < lists[i]!.length; j += 1) {
      const row = [...defaults];
      row[i] = lists[i]![j] as T;
      extras.push(row);
    }
  }
  const multi = lists.map((choices, idx) => (choices.length > 1 ? idx : -1)).filter((i) => i >= 0);
  for (let a = 0; a < multi.length && extras.length < MAX_WITNESSES; a += 1) {
    for (let b = a + 1; b < multi.length && extras.length < MAX_WITNESSES; b += 1) {
      const ia = multi[a]!,
        ib = multi[b]!;
      for (const va of lists[ia]!)
        for (const vb of lists[ib]!) {
          const row = [...defaults];
          row[ia] = va;
          row[ib] = vb;
          extras.push(row);
          if (extras.length >= MAX_WITNESSES) break;
        }
    }
  }
  return [...acc, ...extras];
}

/** Construct symbolic witness values for the sent payload at `prefix` from the contract rules. */
function buildWitnesses(
  prefix: string,
  rules: readonly ProtocolSentField[],
  fixedProps?: ReadonlyMap<string, ProtocolValue>,
): Witness[] {
  const self = rules.find((rule) => rule.path === prefix);
  const nonContainerVariants = (container: "array" | "object"): Witness[] => {
    if (self === undefined) return [];
    const others = self.sends.filter((type) => type !== container);
    const otherExpects = (self.expects ?? []).filter((value) => kindOf(value) !== container);
    if (others.length === 0 && otherExpects.length === 0) return [];
    return scalarWitnesses({
      path: self.path,
      sends: others,
      ...(otherExpects.length > 0 ? { expects: otherExpects } : {}),
    });
  };
  const arrayPrefix = `${prefix}[]`;
  const hasArrayChildren = rules.some(
    (rule) => rule.path === arrayPrefix || rule.path.startsWith(`${arrayPrefix}.`),
  );
  if (hasArrayChildren) {
    const branchRegex = new RegExp(
      `^${arrayPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\{([A-Za-z_]+)=([A-Za-z0-9_/-]+)\\}`,
    );
    const branches = new Map<string, [string, string]>();
    for (const rule of rules) {
      const match = branchRegex.exec(rule.path);
      if (match) branches.set(`${match[1]}=${match[2]}`, [match[1]!, match[2]!]);
    }
    const arrayWitnesses: Witness[] =
      branches.size > 0
        ? cartesian(
            [...branches.values()].map(([disc, val]) =>
              buildWitnesses(`${arrayPrefix}.{${disc}=${val}}`, rules, new Map([[disc, val]])),
            ),
          ).map((items) => ({ kind: "array", items }))
        : buildWitnesses(arrayPrefix, rules).map((item) => ({ kind: "array", items: [item] }));
    return [...arrayWitnesses, ...nonContainerVariants("array")];
  }
  if (self?.fields !== undefined) {
    const fieldNames = [...new Set([...self.fields, ...(fixedProps?.keys() ?? [])])];
    const fieldVariants = fieldNames.map((field): Witness[] => {
      if (fixedProps?.has(field)) return [{ kind: "concrete", value: fixedProps.get(field)! }];
      const childPath = prefix === "" ? field : `${prefix}.${field}`;
      const hasChild = rules.some(
        (rule) =>
          rule.path === childPath ||
          rule.path.startsWith(`${childPath}.`) ||
          rule.path.startsWith(`${childPath}[`),
      );
      return hasChild ? buildWitnesses(childPath, rules) : [{ kind: "any", type: "any" }];
    });
    const objectWitnesses: Witness[] = cartesian(fieldVariants).map((values) => ({
      kind: "object",
      props: new Map(fieldNames.map((name, index) => [name, values[index]!])),
    }));
    return [...objectWitnesses, ...nonContainerVariants("object")];
  }
  if (self !== undefined) return scalarWitnesses(self);
  return [{ kind: "any", type: "any" }];
}

/**
 * Soundness check for a sent request or reply whose per-field checks passed: validate every
 * symbolic witness directly against the raw schema to catch deep branch splits and `oneOf`
 * conflicts across root, property, array-item and nested combinators.
 */
export function witnessIncompatibility(
  schema: ProtocolSchema,
  owner: string,
  definition: string,
  rules: readonly ProtocolSentField[],
): string | undefined {
  const root = schema.definitions.get(definition);
  if (root === undefined || rules.length === 0) return undefined;
  const witnesses = buildWitnesses("", rules);
  for (const witness of witnesses) {
    const state = evalSchema(schema, root, witness);
    if (!state.possible) {
      return state.conflict
        ? `${owner} matches multiple oneOf branches`
        : `${owner} has no single schema branch accepting all fields humanish sends`;
    }
  }
  return undefined;
}
