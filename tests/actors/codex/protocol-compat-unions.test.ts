import { describe, expect, it } from "vitest";
import {
  checkProtocol,
  loadProtocolSchema,
  type ProtocolSchema,
} from "../../../src/actors/codex/protocol-compat.js";
import { protocolContract } from "../../../src/actors/codex/protocol-contract.js";
import { CODEX_SCHEMA_FIXTURE } from "../../helpers/codex-schema.js";

type Node = Record<string, unknown>;
type Definitions = Record<string, Node>;
type Change = (definitions: Definitions, requestParams: Map<string, string>) => void;

const contract = protocolContract({ reasoningEffort: "low", platform: "linux" });

async function changed(change: Change): Promise<ProtocolSchema> {
  const fixture = await loadProtocolSchema(CODEX_SCHEMA_FIXTURE);
  const definitions = structuredClone(Object.fromEntries(fixture.definitions)) as Definitions;
  const requestParams = new Map(fixture.requestParams);
  change(definitions, requestParams);
  return {
    definitions: new Map(Object.entries(definitions)),
    requestParams,
    notificationParams: fixture.notificationParams,
  };
}

const check = async (change: Change) => checkProtocol(await changed(change), contract);
const properties = (node: Node) => node.properties as Definitions;
const branch = (definitions: Definitions, definition: string, type: string): Node =>
  (definitions[definition]!.oneOf as Node[]).find(
    (node) => (properties(node).type!.enum as string[])[0] === type,
  )!;

describe("app-server protocol check: union replies", () => {
  it("accepts the captured Codex 0.180.0 union reply when one branch matches the fields humanish sends", async () => {
    const result = await check((d) => {
      d.DynamicToolCallContentItems = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        anyOf: [
          { $ref: "#/definitions/DynamicToolCallContentItems" },
          {
            type: "object",
            properties: { structuredContent: true, success: { type: "boolean" } },
            required: ["structuredContent", "success"],
          },
          {
            type: "object",
            properties: {
              errorMessage: { type: "string" },
              success: { const: false, type: "boolean" },
            },
            required: ["errorMessage", "success"],
          },
        ],
        oneOf: [
          { required: ["contentItems"] },
          { required: ["structuredContent"] },
          { required: ["errorMessage"] },
        ],
      };
    });
    expect(result).toEqual({ incompatibilities: [], additions: [] });
  });

  it("accepts a standalone oneOf union and nested anyOf/oneOf unions", async () => {
    const standalone = await check((d) => {
      d.DynamicToolCallContentItems = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        oneOf: [
          { $ref: "#/definitions/DynamicToolCallContentItems" },
          {
            type: "object",
            properties: { structuredContent: true, success: { type: "boolean" } },
            required: ["structuredContent", "success"],
          },
        ],
      };
    });
    expect(standalone).toEqual({ incompatibilities: [], additions: [] });

    const nested = await check((d) => {
      d.DynamicToolCallContentItems = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        anyOf: [
          {
            oneOf: [
              { $ref: "#/definitions/DynamicToolCallContentItems" },
              {
                type: "object",
                properties: { structuredContent: true, success: { type: "boolean" } },
                required: ["structuredContent", "success"],
              },
            ],
          },
          {
            type: "object",
            properties: {
              errorMessage: { type: "string" },
              success: { const: false, type: "boolean" },
            },
            required: ["errorMessage", "success"],
          },
        ],
      };
    });
    expect(nested).toEqual({ incompatibilities: [], additions: [] });
  });

  it("still refuses a union reply when the matching branch adds a required unsent field", async () => {
    const result = await check((d) => {
      const contentItems = structuredClone(d.DynamicToolCallResponse!);
      (contentItems.required as string[]).push("protocolVersion");
      properties(contentItems).protocolVersion = { type: "integer" };
      d.DynamicToolCallContentItems = contentItems;
      d.DynamicToolCallResponse = {
        anyOf: [
          { $ref: "#/definitions/DynamicToolCallContentItems" },
          {
            type: "object",
            properties: { structuredContent: true, success: { type: "boolean" } },
            required: ["structuredContent", "success"],
          },
        ],
        oneOf: [{ required: ["contentItems"] }, { required: ["structuredContent"] }],
      };
    });
    expect(result.incompatibilities).toEqual([
      "item/tool/call reply now requires protocolVersion, which humanish does not send",
    ]);
    expect(result.additions).toEqual([]);
  });
});

describe("app-server protocol check: branch scoping and split fields", () => {
  it("refuses when an incompatible sibling branch cannot satisfy sent property types", async () => {
    const result = await check((d) => {
      const contentItems = structuredClone(d.DynamicToolCallResponse!);
      (contentItems.required as string[]).push("protocolVersion");
      properties(contentItems).protocolVersion = { type: "integer" };
      d.DynamicToolCallContentItems = contentItems;
      d.DynamicToolCallResponse = {
        anyOf: [
          { $ref: "#/definitions/DynamicToolCallContentItems" },
          { type: "object", additionalProperties: { type: "string" } },
        ],
      };
    });
    expect(result.incompatibilities).toEqual([
      "item/tool/call reply now requires protocolVersion, which humanish does not send",
    ]);
    expect(result.additions).toEqual([]);
  });

  it("refuses when a matching root branch adds a nested required field even if an unmatchable sibling keeps the old item shape", async () => {
    const result = await check((d) => {
      const strictItem = structuredClone(d.DynamicToolCallOutputContentItem!);
      const inputText = branch({ strictItem }, "strictItem", "inputText");
      (inputText.required as string[]).push("id");
      properties(inputText).id = { type: "string" };
      const branchA = structuredClone(d.DynamicToolCallResponse!);
      properties(branchA).contentItems = { type: "array", items: strictItem };
      const branchB = structuredClone(d.DynamicToolCallResponse!);
      (branchB.required as string[]).push("structuredContent");
      (branchB.properties as Record<string, unknown>).structuredContent = true;
      d.DynamicToolCallResponse = { anyOf: [branchA, branchB] };
    });
    expect(result.incompatibilities).toEqual([
      "item/tool/call reply contentItems[].{type=inputText} now requires id, which humanish does not send",
    ]);
    expect(result.additions).toEqual([]);
  });

  it("refuses when sent fields are split across separate branches and no single branch accepts all of them", async () => {
    const result = await check((d) => {
      const contentItems = structuredClone(d.DynamicToolCallResponse!);
      delete properties(contentItems).success;
      contentItems.required = ["contentItems", "protocolVersion"];
      properties(contentItems).protocolVersion = { type: "integer" };
      contentItems.additionalProperties = false;
      d.DynamicToolCallResponse = {
        anyOf: [
          contentItems,
          {
            type: "object",
            properties: { success: { type: "boolean" } },
            required: ["success"],
            additionalProperties: false,
          },
        ],
      };
    });
    expect(result.incompatibilities).toEqual([
      "item/tool/call reply has no single schema branch accepting all fields humanish sends",
    ]);
    expect(result.additions).toEqual([]);
  });
});

describe("app-server protocol check: oneOf exclusivity", () => {
  it("refuses root, property, nested and anyOf-wrapped oneOf conflicts", async () => {
    const rootConflict = await check((d) => {
      d.DynamicToolCallContentItems = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        anyOf: [{ $ref: "#/definitions/DynamicToolCallContentItems" }],
        oneOf: [{ required: ["contentItems"] }, { required: ["success"] }],
      };
    });
    expect(rootConflict.incompatibilities).toEqual([
      "item/tool/call reply matches multiple oneOf branches",
    ]);

    const propConflict = await check((d) => {
      properties(d.DynamicToolCallResponse!).success = {
        oneOf: [{ type: "boolean" }, { type: "boolean" }],
      };
    });
    expect(propConflict.incompatibilities).toEqual([
      "item/tool/call reply matches multiple oneOf branches",
    ]);

    const arrayItemConflict = await check((d) => {
      const inputText = structuredClone(branch(d, "DynamicToolCallOutputContentItem", "inputText"));
      (d.DynamicToolCallOutputContentItem!.oneOf as unknown[]).push(inputText);
    });
    expect(arrayItemConflict.incompatibilities).toEqual([
      "item/tool/call reply matches multiple oneOf branches",
    ]);

    const partialArrayOneOfConflict = await check((d) => {
      d.DynamicToolCallContentItems = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        anyOf: [{ $ref: "#/definitions/DynamicToolCallContentItems" }],
        oneOf: [{ required: ["success"] }, { properties: { contentItems: { type: "array" } } }],
      };
    });
    expect(partialArrayOneOfConflict.incompatibilities).toEqual([
      "item/tool/call reply matches multiple oneOf branches",
    ]);

    const exhaustiveBoolContract = {
      ...contract,
      messages: contract.messages.map((message) =>
        message.method === "item/tool/call" && message.reply
          ? {
              ...message,
              reply: {
                ...message.reply,
                sends: message.reply.sends.map((rule) =>
                  rule.path === "success" ? { path: rule.path, sends: rule.sends } : rule,
                ),
              },
            }
          : message,
      ),
    };
    const exhaustiveBoolConflict = checkProtocol(
      await changed((d) => {
        properties(d.DynamicToolCallResponse!).success = {
          oneOf: [{ type: "boolean" }, { enum: [true, false] }],
        };
      }),
      exhaustiveBoolContract,
    );
    expect(exhaustiveBoolConflict.incompatibilities).toEqual([
      "item/tool/call reply matches multiple oneOf branches",
    ]);

    const nestedMultiExpectsContract = {
      ...contract,
      requests: contract.requests.map((request) =>
        request.method === "initialize"
          ? {
              ...request,
              params: request.params.map((rule) =>
                rule.path === "clientInfo.name" ? { ...rule, expects: ["A", "B"] } : rule,
              ),
            }
          : request,
      ),
    };
    const nestedMultiExpectsConflict = checkProtocol(
      await changed((d) => {
        const makeBranch = (name: string) => {
          const copy = structuredClone(d.InitializeParams!);
          properties(copy).clientInfo = {
            type: "object",
            properties: { name: { const: name, type: "string" }, version: { type: "string" } },
            required: ["name", "version"],
          };
          return copy;
        };
        d.InitializeParams = { oneOf: [makeBranch("A"), makeBranch("A"), makeBranch("B")] };
      }),
      nestedMultiExpectsContract,
    );
    expect(nestedMultiExpectsConflict.incompatibilities).toEqual([
      "initialize request matches multiple oneOf branches",
    ]);

    const nestedFail = await check((d) => {
      const valid = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = { oneOf: [{ oneOf: [valid, valid] }] };
    });
    expect(nestedFail.incompatibilities).toEqual([
      "item/tool/call reply matches multiple oneOf branches",
    ]);

    const anyOfAllConflict = await check((d) => {
      const valid = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        anyOf: [{ oneOf: [valid, valid] }, { oneOf: [valid, valid] }],
      };
    });
    expect(anyOfAllConflict.incompatibilities).toEqual([
      "item/tool/call reply matches multiple oneOf branches",
    ]);
  });
});

describe("app-server protocol check: oneOf non-conflicts", () => {
  it("avoids false oneOf refusals on nested invalid siblings and disjoint const branches", async () => {
    const nestedPass = await check((d) => {
      const valid = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = { oneOf: [valid, { oneOf: [valid, valid] }] };
    });
    expect(nestedPass).toEqual({ incompatibilities: [], additions: [] });

    const constSplit = await check((d) => {
      const yes = structuredClone(d.DynamicToolCallResponse!);
      properties(yes).success = { const: true, type: "boolean" };
      const no = structuredClone(d.DynamicToolCallResponse!);
      properties(no).success = { const: false, type: "boolean" };
      d.DynamicToolCallResponse = { oneOf: [yes, no] };
    });
    expect(constSplit).toEqual({ incompatibilities: [], additions: [] });

    const typeOnlyConstSplit = await check((d) => {
      const a = structuredClone(d.InitializeParams!);
      const b = structuredClone(d.InitializeParams!);
      properties(a).clientInfo = {
        type: "object",
        properties: { name: { const: "humanish", type: "string" }, version: { type: "string" } },
        required: ["name", "version"],
      };
      properties(b).clientInfo = {
        type: "object",
        properties: { name: { const: "other", type: "string" }, version: { type: "string" } },
        required: ["name", "version"],
      };
      d.InitializeParams = { oneOf: [a, b] };
    });
    expect(typeOnlyConstSplit).toEqual({ incompatibilities: [], additions: [] });

    const splitContract = {
      ...contract,
      messages: contract.messages.map((message) =>
        message.method === "item/tool/call" && message.reply
          ? {
              ...message,
              reply: {
                ...message.reply,
                sends: message.reply.sends.map((rule) =>
                  rule.path === "success" ? { ...rule, expects: [true, false] } : rule,
                ),
              },
            }
          : message,
      ),
    };
    expect(
      checkProtocol(
        await changed((d) => {
          const yes = structuredClone(d.DynamicToolCallResponse!);
          properties(yes).success = { const: true, type: "boolean" };
          const no = structuredClone(d.DynamicToolCallResponse!);
          properties(no).success = { const: false, type: "boolean" };
          d.DynamicToolCallResponse = { oneOf: [yes, no] };
        }),
        splitContract,
      ),
    ).toEqual({ incompatibilities: [], additions: [] });

    // Opaque object and array splits (sent as type-only object/array without fields/items rules)
    // must not trigger false oneOf conflicts.
    const opaqueSplit = await check((d) => {
      const a = structuredClone(d.ThreadStartParams!);
      properties(a).config = {
        type: "object",
        properties: { kind: { const: "a", type: "string" } },
        required: ["kind"],
      };
      const b = structuredClone(d.ThreadStartParams!);
      properties(b).config = {
        type: "object",
        properties: { kind: { const: "b", type: "string" } },
        required: ["kind"],
      };
      d.ThreadStartParams = { oneOf: [a, b] };
      properties(d.TurnStartParams!).environments = {
        oneOf: [
          { type: "array", items: { type: "string" } },
          { type: "array", items: { type: "integer" } },
        ],
      };
    });
    expect(opaqueSplit).toEqual({ incompatibilities: [], additions: [] });

    // Multi-type sends split across root oneOf branches (e.g. string | null).
    const multiTypeContract = {
      ...contract,
      requests: contract.requests.map((request) =>
        request.method === "initialize"
          ? {
              ...request,
              params: request.params.map((rule) =>
                rule.path === "clientInfo.name"
                  ? { path: rule.path, sends: ["string", "null"] as const }
                  : rule,
              ),
            }
          : request,
      ),
    };
    const multiTypePass = checkProtocol(
      await changed((d) => {
        const strBranch = structuredClone(d.InitializeParams!);
        properties(strBranch).clientInfo = {
          type: "object",
          properties: { name: { type: "string" }, version: { type: "string" } },
          required: ["name", "version"],
        };
        const nullBranch = structuredClone(d.InitializeParams!);
        properties(nullBranch).clientInfo = {
          type: "object",
          properties: { name: { type: "null" }, version: { type: "string" } },
          required: ["name", "version"],
        };
        d.InitializeParams = { oneOf: [strBranch, nullBranch] };
      }),
      multiTypeContract,
    );
    expect(multiTypePass).toEqual({ incompatibilities: [], additions: [] });
  });
});

describe("app-server protocol check: deep branch splits", () => {
  it("refuses deep multi-level branch splits where no single nested branch accepts the payload", async () => {
    const deepContract = {
      ...contract,
      requests: contract.requests.map((request) =>
        request.method === "initialize"
          ? {
              ...request,
              params: [
                { path: "", sends: ["object"] as const, fields: ["child"] },
                { path: "child", sends: ["object"] as const, fields: ["kind", "data"] },
                { path: "child.kind", sends: ["string"] as const, expects: ["A"] },
                { path: "child.data", sends: ["object"] as const, fields: ["x"] },
                { path: "child.data.x", sends: ["string"] as const },
              ],
            }
          : request,
      ),
    };
    const deepSchema = await changed((d) => {
      d.InitializeParams = {
        type: "object",
        required: ["child"],
        properties: {
          child: {
            anyOf: [
              {
                type: "object",
                required: ["kind", "data"],
                properties: {
                  kind: { const: "A", type: "string" },
                  data: {
                    type: "object",
                    required: ["x", "id"],
                    properties: { x: { type: "string" }, id: { type: "string" } },
                  },
                },
              },
              {
                type: "object",
                required: ["kind", "data"],
                properties: {
                  kind: { const: "B", type: "string" },
                  data: {
                    type: "object",
                    required: ["x"],
                    properties: { x: { type: "string" } },
                  },
                },
              },
            ],
          },
        },
      };
    });
    expect(checkProtocol(deepSchema, deepContract).incompatibilities).toEqual([
      "initialize request has no single schema branch accepting all fields humanish sends",
    ]);
  });
});

describe("app-server protocol check: combinator intersections and diagnostics", () => {
  it("intersects sibling anyOf and oneOf and enforces additionalProperties, constants and scalar survival", async () => {
    const siblingRequired = await check((d) => {
      d.DynamicToolCallContentItems = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        anyOf: [
          { $ref: "#/definitions/DynamicToolCallContentItems" },
          {
            type: "object",
            properties: { structuredContent: true, success: { type: "boolean" } },
            required: ["structuredContent", "success"],
          },
        ],
        oneOf: [{ required: ["structuredContent"] }],
      };
    });
    expect(siblingRequired.incompatibilities).toEqual([
      "item/tool/call reply now requires structuredContent, which humanish does not send",
    ]);

    const closedSibling = await check((d) => {
      d.DynamicToolCallContentItems = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        anyOf: [{ $ref: "#/definitions/DynamicToolCallContentItems" }],
        oneOf: [{ type: "object", additionalProperties: false }],
      };
    });
    expect(closedSibling.incompatibilities).toEqual([
      "item/tool/call reply is no longer accepted",
      "item/tool/call reply success is no longer accepted",
      "item/tool/call reply contentItems is no longer accepted",
      "item/tool/call reply contentItems[].type is no longer accepted",
      "item/tool/call reply contentItems[].{type=inputText} is no longer accepted",
      "item/tool/call reply contentItems[].{type=inputText}.text is no longer accepted",
    ]);

    const typedAdditional = await check((d) => {
      d.DynamicToolCallContentItems = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        anyOf: [{ $ref: "#/definitions/DynamicToolCallContentItems" }],
        oneOf: [{ type: "object", additionalProperties: { type: "string" } }],
      };
    });
    expect(typedAdditional.incompatibilities).toEqual([
      "item/tool/call reply success is no longer accepted",
      "item/tool/call reply contentItems is no longer accepted",
      "item/tool/call reply contentItems[].type is no longer accepted",
      "item/tool/call reply contentItems[].{type=inputText} is no longer accepted",
      "item/tool/call reply contentItems[].{type=inputText}.text is no longer accepted",
    ]);

    const contradictoryConst = await check((d) => {
      d.DynamicToolCallContentItems = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        anyOf: [{ $ref: "#/definitions/DynamicToolCallContentItems" }],
        oneOf: [{ const: null }, { const: false }],
      };
    });
    expect(contradictoryConst.incompatibilities).toEqual([
      "item/tool/call reply is no longer accepted",
      "item/tool/call reply success is no longer accepted",
      "item/tool/call reply contentItems is no longer accepted",
      "item/tool/call reply contentItems[].type is no longer accepted",
      "item/tool/call reply contentItems[].{type=inputText} is no longer accepted",
      "item/tool/call reply contentItems[].{type=inputText}.text is no longer accepted",
    ]);

    const scalarSurvives = await check((d) => {
      properties(d.DynamicToolCallResponse!).success = {
        type: ["boolean", "object"],
        allOf: [{ required: ["x"] }, { additionalProperties: false }],
      };
    });
    expect(scalarSurvives).toEqual({ incompatibilities: [], additions: [] });

    // Order independence when an untyped object contradiction precedes a union type declaration,
    // and standalone normalization of contradictory type + const with allOf: [true].
    const reversedOrder = await check((d) => {
      properties(d.DynamicToolCallResponse!).success = {
        allOf: [{ properties: { x: false }, required: ["x"] }, { type: ["object", "boolean"] }],
      };
    });
    expect(reversedOrder).toEqual({ incompatibilities: [], additions: [] });

    const impossibleConstWithTrueAllOf = await check((d) => {
      properties(d.DynamicToolCallResponse!).success = {
        type: "boolean",
        const: 1,
        allOf: [true],
      };
    });
    expect(impossibleConstWithTrueAllOf.incompatibilities).toEqual([
      "item/tool/call reply success is no longer accepted",
    ]);
  });
});

describe("app-server protocol check: union diagnostics and fallback cases", () => {
  it("formats tied alternative required fields and handles closed empty branches, shared refs, uncovered fields and non-object replies", async () => {
    const tied = await check((d) => {
      const a = structuredClone(d.DynamicToolCallResponse!);
      (a.required as string[]).push("protocolVersion");
      properties(a).protocolVersion = { type: "integer" };
      const b = structuredClone(d.DynamicToolCallResponse!);
      (b.required as string[]).push("requestId");
      properties(b).requestId = { type: "string" };
      d.DynamicToolCallResponse = { anyOf: [a, b] };
    });
    expect(tied.incompatibilities).toEqual([
      "item/tool/call reply now requires one of (protocolVersion) or (requestId), which humanish does not send",
    ]);

    const closedResult = await check((d) => {
      const contentItems = structuredClone(d.DynamicToolCallResponse!);
      (contentItems.required as string[]).push("protocolVersion");
      properties(contentItems).protocolVersion = { type: "integer" };
      d.DynamicToolCallContentItems = contentItems;
      d.DynamicToolCallResponse = {
        anyOf: [
          { $ref: "#/definitions/DynamicToolCallContentItems" },
          { type: "object", additionalProperties: false },
        ],
      };
    });
    expect(closedResult.incompatibilities).toEqual([
      "item/tool/call reply now requires protocolVersion, which humanish does not send",
    ]);

    const sharedRefResult = await check((d) => {
      d.DynamicToolCallContentItems = structuredClone(d.DynamicToolCallResponse!);
      d.DynamicToolCallResponse = {
        anyOf: [
          { $ref: "#/definitions/DynamicToolCallContentItems" },
          { $ref: "#/definitions/DynamicToolCallContentItems" },
        ],
      };
    });
    expect(sharedRefResult).toEqual({ incompatibilities: [], additions: [] });

    const nonObjectResult = await check((d) => {
      d.DynamicToolCallResponse = { type: "string" };
    });
    expect(nonObjectResult.incompatibilities).toEqual([
      "item/tool/call reply no longer accepts object",
      "item/tool/call reply success is no longer accepted",
      "item/tool/call reply contentItems is no longer accepted",
      "item/tool/call reply contentItems[].type is no longer accepted",
      "item/tool/call reply contentItems[].{type=inputText} is no longer accepted",
      "item/tool/call reply contentItems[].{type=inputText}.text is no longer accepted",
    ]);

    const uncoveredContract = {
      ...contract,
      messages: contract.messages.map((message) =>
        message.method === "item/tool/call" && message.reply
          ? {
              ...message,
              reply: {
                ...message.reply,
                sends: message.reply.sends.map((rule) =>
                  rule.path === ""
                    ? { ...rule, fields: ["success", "contentItems", "extraField"] }
                    : rule,
                ),
              },
            }
          : message,
      ),
    };
    expect(checkProtocol(await changed(() => {}), uncoveredContract).incompatibilities).toEqual([
      "item/tool/call reply extraField is no longer accepted",
    ]);
  });
});
