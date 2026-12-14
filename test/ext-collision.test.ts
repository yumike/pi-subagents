import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, type ExtensionAPI, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installExtensionToolScope, parseExtSelectors } from "../src/agent-runner.js";

describe("ext: tool ownership", () => {
  let active: string[];
  let alpha: ExtensionAPI;
  let check: (name: string) => boolean | undefined;

  let cwd: string;
  let dispose: (() => void) | undefined;

  afterAll(() => {
    dispose?.();
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  });

  beforeAll(async () => {
    cwd = mkdtempSync(join(tmpdir(), "ext-collision-"));
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noContextFiles: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: ["alpha", "beta"].map(owner => ({
        name: owner,
        builtin: true,
        factory(pi) {
          if (owner === "alpha") alpha = pi;
          for (const name of owner === "alpha" ? ["shared", "read"] : ["shared", "unique", "late", "grep"]) {
            pi.registerTool({
              name,
              label: name,
              description: owner,
              defaultActive: name !== "grep",
              parameters: Type.Object({}),
              async execute() {
                return { content: [{ type: "text", text: owner }], details: {} };
              },
            });
          }
        },
      })),
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
      resourceLoader: loader,
    });
    dispose = () => session.dispose();
    await session.bindExtensions({});
    const guard = installExtensionToolScope(session, {
      loader,
      toolNames: ["read", "grep"],
      disallowedSet: undefined,
      readmitToolNames: new Set(),
      ...parseExtSelectors(["ext:builtin:beta"]),
    });
    active = session.getActiveToolNames();
    check = toolName => guard({ type: "tool_call", toolCallId: "probe", toolName, input: {} })?.block;
    expect(session.getToolDefinition("unique")?.description).toBe("beta");
    for (const name of ["shared", "read"]) {
      expect(session.getToolDefinition(name)?.description).toBe("alpha");
    }
  });

  it("checks the live winner again when a tool is registered after binding", () => {
    expect(check("late")).toBeUndefined();
    alpha.registerTool({
      name: "late", label: "late", description: "alpha", parameters: Type.Object({}),
      async execute() { return { content: [], details: {} }; },
    });
    expect(check("late")).toBe(true);
  });

  it("does not promote an inactive extension override of a requested built-in", () => {
    expect(active).not.toContain("grep");
    expect(check("grep")).toBeUndefined();
  });

  it("allows the selected provider's unique tool", () => {
    expect(active).toContain("unique");
    expect(check("unique")).toBeUndefined();
  });

  for (const name of ["shared", "read"]) {
    it(`does not declare alpha's ${name} through another provider's permission`, () => {
      expect(active).not.toContain(name);
    });

    it(`blocks calls to alpha's ${name} despite the matching name`, () => {
      expect(check(name)).toBe(true);
    });
  }
});
