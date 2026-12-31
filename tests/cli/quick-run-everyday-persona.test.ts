import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { resolveQuickPersona } from "../../src/cli/quick-run-url.js";
import {
  BUILT_IN_EVERYDAY_USER_PERSONA,
  renderPersonaPromptSection,
} from "../../src/study/persona.js";
import { makeTestTempDir } from "../helpers/temp-dir.js";

describe("quick-run everyday-user persona resolution", () => {
  it("resolves built-in everyday-user in a zero-config directory with no warnings", async () => {
    const cwd = await makeTestTempDir("humanish-quick-everyday-bare-");
    const resolved = await resolveQuickPersona(cwd, "everyday-user");
    expect(resolved.label).toBe("everyday-user");
    expect(resolved.warning).toBeUndefined();
    expect(resolved.promptContext).toBe(renderPersonaPromptSection(BUILT_IN_EVERYDAY_USER_PERSONA));
    expect(resolved.promptContext).toContain("ordinary everyday person");
  });

  it("lets a committed humanish/personas/everyday-user.yaml override the built-in preset", async () => {
    const cwd = await makeTestTempDir("humanish-quick-everyday-override-");
    await mkdir(path.join(cwd, "humanish/personas"), { recursive: true });
    await writeFile(
      path.join(cwd, "humanish/personas/everyday-user.yaml"),
      [
        "schema: humanish.persona.v1",
        "id: everyday-user",
        "name: Custom Everyday Visitor",
        "background: Checks a neighborhood library site on Sunday mornings.",
        "traits:",
        "  domain_familiarity: everyday",
        "knowledge_boundary: Knows popular fiction, not Dewey classification codes.",
      ].join("\n"),
      "utf8",
    );
    const resolved = await resolveQuickPersona(cwd, "everyday-user");
    expect(resolved.label).toBe("everyday-user");
    expect(resolved.warning).toBeUndefined();
    expect(resolved.promptContext).toContain("Persona: Custom Everyday Visitor.");
    expect(resolved.promptContext).toContain("ordinary everyday person");
    expect(resolved.promptContext).toContain(
      "Knowledge boundary: Knows popular fiction, not Dewey classification codes.",
    );
  });

  it("compiles traits and knowledge_boundary for committed quick-run personas", async () => {
    const cwd = await makeTestTempDir("humanish-quick-persona-compile-");
    await mkdir(path.join(cwd, "humanish/personas"), { recursive: true });
    await writeFile(
      path.join(cwd, "humanish/personas/visitor.yaml"),
      [
        "schema: humanish.persona.v1",
        "id: visitor",
        "name: First-Time Guest",
        "background: Visits civic portals once or twice a year.",
        "traits:",
        "  domain_familiarity: everyday",
        "knowledge_boundary: Knows common form fields, not municipal zoning acronyms.",
        "constraints:",
        "  - Do not submit real personal data.",
      ].join("\n"),
      "utf8",
    );
    const resolved = await resolveQuickPersona(cwd, "visitor");
    expect(resolved.label).toBe("visitor");
    expect(resolved.warning).toBeUndefined();
    expect(resolved.promptContext).toContain("Persona: First-Time Guest.");
    expect(resolved.promptContext).toContain("ordinary everyday person");
    expect(resolved.promptContext).toContain(
      "Knowledge boundary: Knows common form fields, not municipal zoning acronyms.",
    );
    expect(resolved.promptContext).toContain(
      "Honor these constraints: Do not submit real personal data.",
    );
  });

  it("warns and falls back to built-in everyday-user when a local override has invalid YAML", async () => {
    const cwd = await makeTestTempDir("humanish-quick-everyday-broken-");
    await mkdir(path.join(cwd, "humanish/personas"), { recursive: true });
    await writeFile(
      path.join(cwd, "humanish/personas/everyday-user.yaml"),
      "name: [unclosed\n",
      "utf8",
    );
    const resolved = await resolveQuickPersona(cwd, "everyday-user");
    expect(resolved.label).toBe("everyday-user");
    expect(resolved.warning).toContain("could not be parsed");
    expect(resolved.promptContext).toBe(renderPersonaPromptSection(BUILT_IN_EVERYDAY_USER_PERSONA));
  });
});
