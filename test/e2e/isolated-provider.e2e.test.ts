import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { fauxModelBackend } from "../helpers/faux-model-backend.js";
import { agentCall, agentToolResults, routeBySession, runPrintMode } from "../helpers/print-mode-runner.js";

it("an isolated agent can answer through a provider registered only on the parent runtime", async () => {
  const run = await runPrintMode({
    live: false,
    prompt: "Delegate a check.",
    respond: routeBySession({
      parentInitial: agentCall({ prompt: "Check.", description: "Provider check", isolated: true, run_in_background: false }),
      subagent: "parent-provider-reached",
    }),
  });
  try {
    expect(agentToolResults(run.parentSession)).toEqual([expect.stringContaining("parent-provider-reached")]);
  } finally {
    await run.dispose();
  }
}, 30_000);

it("the parent registry exposes the runtime forwarded to isolated agents", async () => {
  const { modelRuntime } = await fauxModelBackend();
  const registry = new ModelRegistry(modelRuntime);
  // The runner relies on this private field to inherit extension-registered providers.
  expect(Reflect.get(registry, "runtime")).toBe(modelRuntime);
});
