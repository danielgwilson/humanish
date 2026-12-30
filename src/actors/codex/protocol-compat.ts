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
  resolveField,
  typesOf,
  walk,
  walkNodes,
  type Kind,
  type ProtocolSchema,
  type Schema,
} from "./protocol-schema.js";
import { witnessIncompatibility } from "./protocol-witness.js";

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
 * Expand multi-value `expects` or multi-type `sends` on non-array scalar rules into separate
 * payload scenarios so a union split across distinct scalar values or types still matches.
 */
function sentScenarios(descendants: readonly DescendantRule[]): DescendantRule[][] {
  let scenarios: DescendantRule[][] = [[]];
  for (const entry of descendants) {
    const expects = entry.rule.expects;
    if (!entry.relPath.includes("[]") && expects !== undefined && expects.length > 1) {
      scenarios = scenarios.flatMap((prefix) =>
        expects.map((value) => [
          ...prefix,
          {
            ...entry,
            rule: {
              ...entry.rule,
              sends: [kindOf(value) as ProtocolPrimitive],
              expects: [value],
            },
          },
        ]),
      );
    } else if (
      !entry.relPath.includes("[]") &&
      (expects === undefined || expects.length === 0) &&
      entry.rule.sends.length > 1
    ) {
      scenarios = scenarios.flatMap((prefix) =>
        entry.rule.sends.map((type) => [
          ...prefix,
          { ...entry, rule: { ...entry.rule, sends: [type] } },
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
): boolean {
  if (nodes.length === 0) return false;
  for (const type of rule.sends)
    if (!nodes.some((node) => accepts(typesOf(node), type))) return false;
  for (const value of rule.expects ?? [])
    if (!nodes.some((node) => allows(node, value))) return false;
  if (rule.fields !== undefined) {
    const objectNodes = nodes.filter((node) => accepts(typesOf(node), "object"));
    if (
      !objectNodes.some((node) =>
        rule.fields!.every((field) => acceptsFieldName(schema, node, field)),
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
): boolean {
  if (!fields.every((field) => acceptsFieldName(schema, node, field))) return false;
  return scenario.every(({ relPath, rule }) =>
    nodesAcceptRuleShape(schema, walkNodes(schema, [node], relPath).nodes, rule),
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
  rule: ProtocolSentField,
  allRules: readonly ProtocolSentField[],
  found: Findings,
): { validBranches: Schema[]; matchingBranches: Schema[] } {
  const fields = rule.fields!;
  const descendants = descendantsOf(rule.path, allRules);
  const scenarios = sentScenarios(descendants);
  const matchingPerScenario = scenarios.map((scenario) =>
    objectNodes.filter((node) => branchAcceptsScenario(schema, node, fields, scenario)),
  );
  if (matchingPerScenario.some((branches) => branches.length === 0)) {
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
      return { validBranches: [], matchingBranches: [] };
    }
    const unsentSets = objectNodes.map((node) => unsentFields(node, fields));
    if (unsentSets.every((missing) => missing.length > 0)) reportUnsent(where, unsentSets, found);
    return { validBranches: [], matchingBranches: [] };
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
    return { validBranches: [], matchingBranches: [...new Set(matchingPerScenario.flat())] };
  }
  return {
    validBranches: [...new Set(validPerScenario.flat())],
    matchingBranches: [...new Set(matchingPerScenario.flat())],
  };
}

/** A sent field: some alternative still accepts each type and value humanish sends there. */
function checkSingleSent(
  schema: ProtocolSchema,
  owner: string,
  nodes: Schema[],
  rule: ProtocolSentField,
  allRules: readonly ProtocolSentField[],
  found: Findings,
): { validBranches: Schema[]; matchingBranches: Schema[] } {
  const where = rule.path === "" ? owner : `${owner} ${rule.path}`;
  if (nodes.length === 0) {
    found.incompatibilities.add(`${where} is no longer accepted`);
    return { validBranches: [], matchingBranches: [] };
  }
  for (const type of rule.sends)
    if (!nodes.some((node) => accepts(typesOf(node), type)))
      found.incompatibilities.add(`${where} no longer accepts ${type}`);
  for (const value of rule.expects ?? [])
    if (!nodes.some((node) => allows(node, value)))
      found.incompatibilities.add(`${where} no longer accepts ${show(value)}`);
  if (rule.fields !== undefined) {
    const objectNodes = nodes.filter((node) => accepts(typesOf(node), "object"));
    if (objectNodes.length === 0) return { validBranches: [], matchingBranches: [] };
    return checkSentObject(schema, where, objectNodes, rule, allRules, found);
  }
  return { validBranches: [], matchingBranches: [] };
}

/** Validate a request or reply's sent fields, then verify whole-payload witnesses on the raw schema. */
function checkSends(
  schema: ProtocolSchema,
  owner: string,
  definition: string,
  rules: readonly ProtocolSentField[],
  found: Findings,
): void {
  const before = found.incompatibilities.size;
  const rootSchema = schema.definitions.get(definition);
  const rootNodes = rootSchema === undefined ? [] : alternatives(schema, rootSchema);
  const rootRule = rules.find((rule) => rule.path === "");
  let scopedNodes = rootNodes;

  if (rootRule !== undefined) {
    const res = checkSingleSent(schema, owner, rootNodes, rootRule, rules, found);
    if (res.validBranches.length > 0) scopedNodes = res.validBranches;
    else if (res.matchingBranches.length > 0) scopedNodes = res.matchingBranches;
  }

  for (const rule of rules) {
    if (rule.path === "") continue;
    const nodes = walkNodes(schema, scopedNodes, rule.path).nodes;
    checkSingleSent(schema, owner, nodes, rule, rules, found);
  }

  if (found.incompatibilities.size === before) {
    const witnessIssue = witnessIncompatibility(schema, owner, definition, rules);
    if (witnessIssue !== undefined) found.incompatibilities.add(witnessIssue);
  }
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
