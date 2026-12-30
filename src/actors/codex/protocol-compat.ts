// The per-launch protocol check: the generated app-server schema against the fields humanish reads
// and sends (protocol-contract.ts). It checks only those fields. It does not guarantee the rest of
// the protocol, and it does not attest how the release behaves.
import type {
  ProtocolContract,
  ProtocolFieldRule,
  ProtocolPrimitive,
  ProtocolSentField,
  ProtocolValue,
} from "./protocol-contract.js";
import {
  accepts,
  allows,
  alternatives,
  fixedValues,
  kindOf,
  list,
  loadProtocolSchema,
  property,
  rawNodesAt,
  record,
  resolveField,
  typesOf,
  walk,
  walkNodes,
  type Kind,
  type ProtocolSchema,
  type Schema,
} from "./protocol-schema.js";

export { loadProtocolSchema, resolveField, type ProtocolSchema };

/** What the check found: changes that refuse the launch, and additions it only records. */
export interface ProtocolCheck {
  readonly incompatibilities: string[];
  readonly additions: string[];
}

const show = (value: ProtocolValue): string => (value === null ? "null" : String(value));
const typesIn = (nodes: Schema[]): Kind[] => [
  ...new Set(nodes.flatMap((node) => [...typesOf(node)])),
];

interface Findings {
  readonly incompatibilities: Set<string>;
  readonly additions: Set<string>;
}

interface DescendantRule {
  readonly relPath: string;
  readonly rule: ProtocolSentField;
}

interface MatchState {
  readonly possible: boolean;
  readonly certain: boolean;
  readonly conflict: boolean;
}

const NO_MATCH: MatchState = { possible: false, certain: false, conflict: false };
const CONFLICT: MatchState = { possible: false, certain: false, conflict: true };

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

/**
 * Concrete value variants of a sent rule set: a non-array scalar rule with multiple `expects`
 * values represents distinct payloads that may match different union branches.
 */
function sentScenarios(descendants: readonly DescendantRule[]): DescendantRule[][] {
  let scenarios: DescendantRule[][] = [[]];
  for (const entry of descendants) {
    const expects = entry.rule.expects;
    if (!entry.relPath.includes("[]") && expects !== undefined && expects.length > 1) {
      scenarios = scenarios.flatMap((prefix) =>
        expects.map((value) => [
          ...prefix,
          { ...entry, rule: { ...entry.rule, expects: [value] } },
        ]),
      );
    } else {
      scenarios = scenarios.map((prefix) => [...prefix, entry]);
    }
  }
  return scenarios;
}

function nodesAcceptRuleShape(
  schema: ProtocolSchema,
  nodes: Schema[],
  rule: ProtocolSentField,
  requireNestedRequired: boolean,
): boolean {
  if (nodes.length === 0) return false;
  for (const type of rule.sends)
    if (!nodes.some((node) => accepts(typesOf(node), type))) return false;
  for (const value of rule.expects ?? [])
    if (!nodes.some((node) => allows(node, value))) return false;
  if (rule.fields !== undefined) {
    const objectNodes = nodes.filter((node) => accepts(typesOf(node), "object"));
    if (
      !objectNodes.some(
        (node) =>
          rule.fields!.every((field) => acceptsFieldName(schema, node, field)) &&
          (!requireNestedRequired || unsentFields(node, rule.fields!).length === 0),
      )
    )
      return false;
  }
  return true;
}

function branchAcceptsScenario(
  schema: ProtocolSchema,
  node: Schema,
  fields: readonly string[],
  scenario: readonly DescendantRule[],
  requireNestedRequired: boolean,
): boolean {
  if (!fields.every((field) => acceptsFieldName(schema, node, field))) return false;
  return scenario.every(({ relPath, rule }) =>
    nodesAcceptRuleShape(
      schema,
      walkNodes(schema, [node], relPath).nodes,
      rule,
      requireNestedRequired,
    ),
  );
}

/** Combine `allOf`, `anyOf` and `oneOf` match states while enforcing recursive `oneOf` exclusivity. */
function combineRaw(
  ownState: MatchState,
  node: Record<string, unknown>,
  evalBranch: (branch: Schema) => MatchState,
): MatchState {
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

/** Whether raw schema `node` accepts a scalar type or fixed value under `oneOf` exclusivity. */
function rawValueState(
  schema: ProtocolSchema,
  node: Schema,
  target: { type: ProtocolPrimitive; value?: ProtocolValue },
  seen = new Set<string>(),
): MatchState {
  if (typeof node === "boolean") return { possible: node, certain: node, conflict: false };
  if (typeof node.$ref === "string") {
    const name = node.$ref.split("/").pop()!;
    const targetNode = schema.definitions.get(name);
    if (targetNode === undefined || seen.has(name)) return NO_MATCH;
    return rawValueState(schema, targetNode, target, new Set([...seen, name]));
  }
  const own: Record<string, unknown> = { ...node };
  delete own.allOf;
  delete own.anyOf;
  delete own.oneOf;
  const matches =
    target.value !== undefined ? allows(own, target.value) : accepts(typesOf(own), target.type);
  if (!matches) return NO_MATCH;
  const hasUnmodeled = UNMODELED_CONSTRAINTS.some((key) => key in own);
  const narrowsUnpinned = target.value === undefined && fixedValues(own) !== undefined;
  return combineRaw(
    { possible: true, certain: !hasUnmodeled && !narrowsUnpinned, conflict: false },
    node,
    (branch) => rawValueState(schema, branch, target, seen),
  );
}

/** Whether a single raw schema object matches a concrete sent payload scenario under `oneOf`. */
function rawObjectState(
  schema: ProtocolSchema,
  node: Schema,
  fields: readonly string[],
  scenario: readonly DescendantRule[],
  allRules: readonly ProtocolSentField[],
  seen = new Set<string>(),
): MatchState {
  if (typeof node === "boolean") return { possible: node, certain: node, conflict: false };
  if (typeof node.$ref === "string") {
    const name = node.$ref.split("/").pop()!;
    const target = schema.definitions.get(name);
    if (target === undefined || seen.has(name)) return NO_MATCH;
    return rawObjectState(schema, target, fields, scenario, allRules, new Set([...seen, name]));
  }
  const own: Record<string, unknown> = { ...node };
  delete own.allOf;
  delete own.anyOf;
  delete own.oneOf;
  if (!accepts(typesOf(own), "object") || unsentFields(own, fields).length > 0) return NO_MATCH;
  const props = record(own.properties);
  for (const field of fields) {
    if (Object.hasOwn(props, field)) {
      if (property(schema, own, field).length === 0) return NO_MATCH;
    } else if (own.additionalProperties === false) {
      return NO_MATCH;
    }
  }
  let certain = !UNMODELED_CONSTRAINTS.some((key) => key in own);
  for (const { relPath, rule } of scenario) {
    if (relPath.startsWith("{")) continue;
    const rootProp = relPath.split(".")[0]!.replace(/\[\]$/, "");
    if (!Object.hasOwn(props, rootProp) && own.additionalProperties === undefined) continue;
    const targets = rawNodesAt(schema, [own], relPath);
    if (targets.length === 0) return NO_MATCH;
    if (rule.fields !== undefined) {
      const childScenarios = sentScenarios(descendantsOf(rule.path, allRules));
      for (const childScenario of childScenarios) {
        const states = targets.map((t) =>
          rawObjectState(schema, t, rule.fields!, childScenario, allRules, seen),
        );
        if (!states.some((state) => state.possible))
          return states.some((state) => state.conflict) ? CONFLICT : NO_MATCH;
        certain = certain && states.some((state) => state.certain);
      }
      continue;
    }
    const checks: Array<{ type: ProtocolPrimitive; value?: ProtocolValue }> =
      rule.expects !== undefined && rule.expects.length > 0
        ? rule.expects.map((value) => ({ type: kindOf(value) as ProtocolPrimitive, value }))
        : rule.sends.map((type) => ({ type }));
    for (const check of checks) {
      const states = targets.map((t) => rawValueState(schema, t, check, seen));
      if (!states.some((state) => state.possible))
        return states.some((state) => state.conflict) ? CONFLICT : NO_MATCH;
      certain = certain && states.some((state) => state.certain);
    }
  }
  return combineRaw({ possible: true, certain, conflict: false }, node, (branch) =>
    rawObjectState(schema, branch, fields, scenario, allRules, seen),
  );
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

function checkSentObject(
  schema: ProtocolSchema,
  where: string,
  objectNodes: Schema[],
  rawTargets: Schema[],
  rule: ProtocolSentField,
  allRules: readonly ProtocolSentField[],
  found: Findings,
): { validBranches: Schema[]; matchingBranches: Schema[]; fullyValid: boolean } {
  const fields = rule.fields!;
  const descendants = descendantsOf(rule.path, allRules);
  const scenarios = sentScenarios(descendants);
  const matchingPerScenario = scenarios.map((scenario) =>
    objectNodes.filter((node) => branchAcceptsScenario(schema, node, fields, scenario, false)),
  );
  const emptyScenario = matchingPerScenario.some((branches) => branches.length === 0);
  if (emptyScenario) {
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
      nodesAcceptRuleShape(schema, walkNodes(schema, objectNodes, relPath).nodes, child, false),
    );
    if (allFieldsAcceptedSomewhere && descendantsPassGlobally) {
      found.incompatibilities.add(
        `${where} has no single schema branch accepting all fields humanish sends`,
      );
      return { validBranches: [], matchingBranches: [], fullyValid: false };
    }
    const unsentSets = objectNodes.map((node) => unsentFields(node, fields));
    if (unsentSets.every((missing) => missing.length > 0)) reportUnsent(where, unsentSets, found);
    return { validBranches: [], matchingBranches: [], fullyValid: false };
  }
  const validPerScenario = matchingPerScenario.map((branches) =>
    branches.filter((node) => unsentFields(node, fields).length === 0),
  );
  if (validPerScenario.some((branches) => branches.length === 0)) {
    const failing = matchingPerScenario.find((_, index) => validPerScenario[index]!.length === 0)!;
    reportUnsent(
      where,
      failing.map((node) => unsentFields(node, fields)),
      found,
    );
    return {
      validBranches: [],
      matchingBranches: [...new Set(matchingPerScenario.flat())],
      fullyValid: false,
    };
  }
  const rawBlocked = scenarios.some((scenario) => {
    if (rawTargets.length === 0) return false;
    const states = rawTargets.map((target) =>
      rawObjectState(schema, target, fields, scenario, allRules),
    );
    return !states.some((state) => state.possible) && states.some((state) => state.conflict);
  });
  if (rawBlocked) {
    found.incompatibilities.add(`${where} matches multiple oneOf branches`);
  }
  const fullyValid = scenarios.every((scenario, index) =>
    validPerScenario[index]!.some((node) =>
      branchAcceptsScenario(schema, node, fields, scenario, true),
    ),
  );
  return {
    validBranches: [...new Set(validPerScenario.flat())],
    matchingBranches: [...new Set(matchingPerScenario.flat())],
    fullyValid,
  };
}

/** Validate a request or reply's sent fields together, scoping nested rules to valid root branches. */
function checkSends(
  schema: ProtocolSchema,
  owner: string,
  definition: string,
  rules: readonly ProtocolSentField[],
  found: Findings,
): void {
  const rootSchema = schema.definitions.get(definition);
  const rootNodes = rootSchema === undefined ? [] : alternatives(schema, rootSchema);
  const rootRule = rules.find((rule) => rule.path === "");
  let scopedNodes = rootNodes;
  let rootNeedsSingleFullBranch = false;

  if (rootRule !== undefined) {
    const res = checkSingleSent(
      schema,
      owner,
      rootNodes,
      rootSchema === undefined ? [] : [rootSchema],
      rootRule,
      rules,
      found,
    );
    if (res.validBranches.length > 0) {
      scopedNodes = res.validBranches;
      rootNeedsSingleFullBranch = !res.fullyValid;
    } else if (res.matchingBranches.length > 0) {
      scopedNodes = res.matchingBranches;
    }
  }

  const beforeChildren = found.incompatibilities.size;
  for (const rule of rules) {
    if (rule.path === "") continue;
    const nodes = walkNodes(schema, scopedNodes, rule.path).nodes;
    const rawTargets = rawNodesAt(schema, scopedNodes, rule.path);
    checkSingleSent(schema, owner, nodes, rawTargets, rule, rules, found);
  }
  if (rootNeedsSingleFullBranch && found.incompatibilities.size === beforeChildren) {
    found.incompatibilities.add(
      `${owner} has no single schema branch accepting all fields humanish sends`,
    );
  }
}

/** A sent field: some alternative still accepts each type and value humanish sends there. */
function checkSingleSent(
  schema: ProtocolSchema,
  owner: string,
  nodes: Schema[],
  rawTargets: Schema[],
  rule: ProtocolSentField,
  allRules: readonly ProtocolSentField[],
  found: Findings,
): { validBranches: Schema[]; matchingBranches: Schema[]; fullyValid: boolean } {
  const where = rule.path === "" ? owner : `${owner} ${rule.path}`;
  if (nodes.length === 0) {
    found.incompatibilities.add(`${where} is no longer accepted`);
    return { validBranches: [], matchingBranches: [], fullyValid: false };
  }
  let scalarOk = true;
  for (const type of rule.sends)
    if (!nodes.some((node) => accepts(typesOf(node), type))) {
      found.incompatibilities.add(`${where} no longer accepts ${type}`);
      scalarOk = false;
    }
  for (const value of rule.expects ?? [])
    if (!nodes.some((node) => allows(node, value))) {
      found.incompatibilities.add(`${where} no longer accepts ${show(value)}`);
      scalarOk = false;
    }
  if (rule.fields !== undefined) {
    const objectNodes = nodes.filter((node) => accepts(typesOf(node), "object"));
    if (objectNodes.length === 0)
      return { validBranches: [], matchingBranches: [], fullyValid: false };
    return checkSentObject(schema, where, objectNodes, rawTargets, rule, allRules, found);
  }
  if (scalarOk && rawTargets.length > 0) {
    const checks: Array<{ type: ProtocolPrimitive; value?: ProtocolValue }> =
      rule.expects !== undefined && rule.expects.length > 0
        ? rule.expects.map((value) => ({ type: kindOf(value) as ProtocolPrimitive, value }))
        : rule.sends.map((type) => ({ type }));
    const blocked = checks.some((check) => {
      const states = rawTargets.map((target) => rawValueState(schema, target, check));
      return !states.some((state) => state.possible) && states.some((state) => state.conflict);
    });
    if (blocked) found.incompatibilities.add(`${where} matches multiple oneOf branches`);
  }
  return { validBranches: [], matchingBranches: [], fullyValid: true };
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
    checkSends(schema, `${request.method} request`, params, request.params, found);
    const response = request.response;
    if (response && present(response.definition, `${request.method}'s response`))
      checkReads(schema, `${request.method} response`, response.definition, response.reads, found);
  }
  for (const message of contract.messages) {
    if (present(message.definition, `${message.method}'s`))
      checkReads(schema, message.method, message.definition, message.reads, found);
    const reply = message.reply;
    if (reply && present(reply.definition, `${message.method}'s reply`))
      checkSends(schema, `${message.method} reply`, reply.definition, reply.sends, found);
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
