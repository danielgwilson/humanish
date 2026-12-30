import { describe, expect, it } from "vitest";
import {
  checkProtocol,
  loadProtocolSchema,
  type ProtocolSchema,
} from "../../../src/actors/codex/protocol-compat.js";
import {
  protocolContract,
  type ProtocolContract,
  type ProtocolSentField,
} from "../../../src/actors/codex/protocol-contract.js";
import { CODEX_SCHEMA_FIXTURE } from "../../helpers/codex-schema.js";

type Node = Record<string, unknown>;
type Definitions = Record<string, Node>;

const baseContract = protocolContract({ reasoningEffort: "low", platform: "linux" });

async function schemaWith(edit: (definitions: Definitions) => void): Promise<ProtocolSchema> {
  const fixture = await loadProtocolSchema(CODEX_SCHEMA_FIXTURE);
  const definitions = structuredClone(Object.fromEntries(fixture.definitions)) as Definitions;
  edit(definitions);
  return {
    definitions: new Map(Object.entries(definitions)),
    requestParams: new Map(fixture.requestParams),
    notificationParams: fixture.notificationParams,
  };
}

function withInitializeParams(params: readonly ProtocolSentField[]): ProtocolContract {
  return {
    ...baseContract,
    requests: baseContract.requests.map((request) =>
      request.method === "initialize" ? { ...request, params } : request,
    ),
  };
}

describe("app-server protocol check: witness edge cases", () => {
  it("completes tuples cleanly past the 64-witness cap without crashing", async () => {
    const flags = ["f1", "f2", "f3", "f4", "f5", "f6", "f7"] as const;
    const contract = withInitializeParams([
      { path: "", sends: ["object"], fields: [...flags, "id"] },
      ...flags.map((flag): ProtocolSentField => ({ path: flag, sends: ["boolean"] })),
      { path: "id", sends: ["string"] },
    ]);
    const schema = await schemaWith((d) => {
      d.InitializeParams = {
        type: "object",
        required: [...flags, "id"],
        properties: {
          ...Object.fromEntries(flags.map((flag) => [flag, { type: "boolean" }])),
          id: { type: "string" },
        },
        additionalProperties: false,
      };
    });
    expect(checkProtocol(schema, contract)).toEqual({ incompatibilities: [], additions: [] });
  });

  it("checks null witnesses for nullable containers and refuses overlapping oneOf branches", async () => {
    const contract = withInitializeParams([
      { path: "", sends: ["object"], fields: ["items"] },
      { path: "items", sends: ["array", "null"] },
      { path: "items[]", sends: ["string"] },
    ]);
    const schema = await schemaWith((d) => {
      d.InitializeParams = {
        type: "object",
        required: ["items"],
        properties: {
          items: {
            oneOf: [{ type: ["array", "null"], items: { type: "string" } }, { type: "null" }],
          },
        },
      };
    });
    expect(checkProtocol(schema, contract).incompatibilities).toEqual([
      "initialize request matches multiple oneOf branches",
    ]);
  });

  it("refuses an impossible finite string oneOf even alongside an unrelated object branch", async () => {
    const contract = withInitializeParams([
      { path: "", sends: ["object"], fields: ["mode"] },
      { path: "mode", sends: ["string"] },
    ]);
    const schema = await schemaWith((d) => {
      d.InitializeParams = {
        type: "object",
        required: ["mode"],
        properties: {
          mode: {
            oneOf: [
              { enum: ["auto", "manual"] },
              { const: "auto" },
              { const: "manual" },
              { type: "object" },
            ],
          },
        },
      };
    });
    expect(checkProtocol(schema, contract).incompatibilities).toEqual([
      "initialize request matches multiple oneOf branches",
    ]);
  });

  it("preserves pairwise coverage on leading fields even when trailing fields exceed the 64-witness cap", async () => {
    const arrays = ["a1", "a2", "a3", "a4", "a5", "a6"] as const;
    const contract = withInitializeParams([
      { path: "", sends: ["object"], fields: ["a", "b", ...arrays] },
      { path: "a", sends: ["boolean"] },
      { path: "b", sends: ["boolean"] },
      ...arrays.flatMap((name): ProtocolSentField[] => [
        { path: name, sends: ["array", "null"] },
        { path: `${name}[]`, sends: ["string"] },
      ]),
    ]);
    const baseProps = {
      a: { type: "boolean" },
      b: { type: "boolean" },
      ...Object.fromEntries(
        arrays.map((name) => [name, { type: ["array", "null"], items: { type: "string" } }]),
      ),
    };
    const schema = await schemaWith((d) => {
      d.InitializeParams = {
        type: "object",
        required: ["a", "b", ...arrays],
        properties: baseProps,
        oneOf: [
          { properties: { a: { const: true } } },
          { properties: { b: { const: false } } },
          { properties: { a: { const: false }, b: { const: true } } },
        ],
      };
    });
    expect(checkProtocol(schema, contract).incompatibilities).toEqual([
      "initialize request matches multiple oneOf branches",
    ]);
  });
});

describe("app-server protocol check: witness splits, ordering and recursion", () => {
  it("accepts mixed-type expectations split across disjoint root branches", async () => {
    const contract = withInitializeParams([
      { path: "", sends: ["object"], fields: ["mode"] },
      { path: "mode", sends: ["string", "null"], expects: ["auto", null] },
    ]);
    const schema = await schemaWith((d) => {
      d.InitializeParams = {
        oneOf: [
          {
            type: "object",
            required: ["mode"],
            properties: { mode: { const: "auto", type: "string" } },
          },
          {
            type: "object",
            required: ["mode"],
            properties: { mode: { const: null, type: "null" } },
          },
        ],
      };
    });
    expect(checkProtocol(schema, contract)).toEqual({ incompatibilities: [], additions: [] });
  });

  it("prunes contradictory allOf object intersections regardless of member order", async () => {
    const contract = withInitializeParams([
      { path: "", sends: ["object"], fields: ["meta"] },
      { path: "meta", sends: ["object"] },
    ]);
    const a: Node = {
      type: "object",
      additionalProperties: false,
      properties: { id: { type: "string" } },
    };
    const b: Node = { properties: { tag: { type: "string" } } };
    const c: Node = { properties: { tag: { type: "string" } }, required: ["tag"] };
    const abc = await schemaWith((d) => {
      d.InitializeParams = {
        type: "object",
        required: ["meta"],
        properties: { meta: { allOf: [a, b, c] } },
      };
    });
    const acb = await schemaWith((d) => {
      d.InitializeParams = {
        type: "object",
        required: ["meta"],
        properties: { meta: { allOf: [a, c, b] } },
      };
    });
    expect(checkProtocol(abc, contract).incompatibilities).toEqual([
      "initialize request meta is no longer accepted",
    ]);
    expect(checkProtocol(acb, contract).incompatibilities).toEqual([
      "initialize request meta is no longer accepted",
    ]);
  });

  it("accepts finite payloads against recursive schema definitions", async () => {
    const contract = withInitializeParams([
      { path: "", sends: ["object"], fields: ["data"] },
      { path: "data", sends: ["object"], fields: ["name"] },
      { path: "data.name", sends: ["string"] },
    ]);
    const schema = await schemaWith((d) => {
      d.JsonValue = {
        anyOf: [
          { type: "string" },
          {
            type: "object",
            additionalProperties: { $ref: "#/definitions/JsonValue" },
          },
        ],
      };
      d.InitializeParams = {
        type: "object",
        required: ["data"],
        properties: { data: { $ref: "#/definitions/JsonValue" } },
      };
    });
    expect(checkProtocol(schema, contract)).toEqual({ incompatibilities: [], additions: [] });
  });
});
