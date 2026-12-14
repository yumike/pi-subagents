import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { shutdownChildSession } from "../src/child-session.js";
import { loadCustomAgents } from "../src/custom-agents.js";

afterEach(() => {
  registerAgents(new Map());
  vi.unstubAllEnvs();
});

it.each([
  { tools: "read, typo", expected: ["read"] },
  { tools: "read, b*", expected: ["read"] },
  { tools: "+read", expected: [] },
  { tools: "-read", expected: [] },
  { tools: "read, +grep", expected: ["read"] },
])("isolated tools: $tools ignores unknown names rather than applying SDK selectors", async ({ tools, expected }) => {
  const cwd = mkdtempSync(join(tmpdir(), "isolated-selectors-"));
  try {
    vi.stubEnv("PI_CODING_AGENT_DIR", join(cwd, "home"));
    const dir = join(cwd, ".pi", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "probe.md"), `---
isolated: true
tools: "${tools}"
disallowed_tools: bash
persist_session: false
---
Inspect only.
`);
    registerAgents(loadCustomAgents(cwd, true));
    const controller = new AbortController();
    const ctx = { cwd, modelRegistry: {}, isProjectTrusted: () => false } as ExtensionContext;
    const pi: Pick<ExtensionAPI, "exec"> = {
      exec: async () => ({ code: 1, stdout: "", stderr: "", killed: false, truncated: false }),
    };
    const { session } = await runAgent(ctx, "probe", "unused", {
      pi: pi as ExtensionAPI,
      signal: controller.signal,
      // Inspect the real SDK registry after binding, without sending a prompt.
      onSessionCreated: () => controller.abort(),
    });
    try {
      expect({
        registered: session.getAllTools().map(tool => tool.name),
        active: session.getActiveToolNames(),
      }).toEqual({ registered: expected, active: expected });
    } finally {
      await shutdownChildSession(session);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
