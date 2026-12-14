import type { Usage } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as runner from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import * as settings from "../src/settings.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof runner>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

const usage: Usage = {
  input: 100, output: 50, cacheWrite: 10, cacheRead: 900, totalTokens: 1060,
  cost: { input: 0.001, output: 0.005, cacheWrite: 0.0003, cacheRead: 0.006, total: 0.0123 },
};
const source = { provider: "anthropic", model: "response-model", usage };
const entry = { kind: "subagent", ...source, note: "reviewer" };
const eventUsage = { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 } };

function spend(options: runner.RunOptions, message: runner.AssistantUsageSource = source) {
  const { input, output, cacheWrite, cacheRead, cost } = message.usage;
  options.onAssistantUsage?.({ input, output, cacheWrite, cacheRead, cost: cost.total }, message);
}

describe("reporting subagent usage to the parent session", () => {
  let hermetic: Hermetic;
  let shutdown: () => Promise<void>;

  function boot(overrides: Record<string, boolean> = {}) {
    hermetic = hermeticDir({
      settings: { schedulingEnabled: false, outputTranscript: false, ...overrides },
      agentFiles: { reviewer: "---\ndescription: Review code\n---\nReview the changes." },
    });
    const { pi, tools, lifecycle } = makePi();
    const api: ExtensionAPI = pi;
    subagentsExtension(api);
    const context = ctx();
    shutdown = () => lifecycle.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, context);
    const events = (name: string) => vi.mocked(api.events.emit).mock.calls
      .filter(([event]) => event === name).map(([, payload]) => payload);
    const spawn = (id: string | undefined) => tools.get("Agent").execute(id, {
      prompt: "go", description: "spend", subagent_type: "reviewer", run_in_background: false,
    }, undefined, undefined, context);
    return { append: vi.mocked(api.appendUsage), events, spawn };
  }

  function runWith(messages: (options: runner.RunOptions) => void) {
    vi.mocked(runner.runAgent).mockImplementation(async (_context, _type, _prompt, options) => {
      await Promise.resolve();
      const session = { dispose: vi.fn(), messages: [] } as AgentSession;
      options.onSessionCreated?.(session);
      messages(options);
      return { responseText: "done", session, aborted: false, steered: false };
    });
  }

  beforeEach(() => {
    runWith(spend);
  });

  afterEach(async () => {
    try {
      await flush();
      await shutdown();
    } finally {
      vi.restoreAllMocks();
      vi.mocked(runner.runAgent).mockReset();
      registerAgents(new Map());
      hermetic.restore();
    }
  });

  it.each(["tc-1", undefined])("appends the original response usage once, even without a tool id (%s)", async id => {
    const { append, events, spawn } = boot({ reportUsage: true });
    const result = await spawn(id);
    expect(result.usage).toBeUndefined();
    expect(append.mock.calls).toStrictEqual([[entry]]);
    expect(events("subagents:completed")).toEqual([expect.objectContaining({
      usage: eventUsage, tokens: { input: 100, output: 50, total: 160 },
    })]);
  });

  it.each([{}, { reportUsage: false, showCost: false }])("keeps public usage when reporting is disabled (%j)", async config => {
    const { append, events, spawn } = boot(config);
    const result = await spawn("tc-1");
    expect(result.content[0].text).toContain("Agent completed");
    expect(result.usage).toBeUndefined();
    expect(append).not.toHaveBeenCalled();
    expect(events("subagents:usage")).toEqual([expect.objectContaining({ usage: eventUsage })]);
    expect(events("subagents:completed")).toEqual([expect.objectContaining({ usage: eventUsage })]);
  });

  it("attributes each message to its own model even within one run", async () => {
    const { append, spawn } = boot({ reportUsage: true });
    runWith(options => {
      spend(options);
      spend(options, { ...source, provider: "other", model: "fallback" });
    });
    await spawn("tc-1");
    expect(append.mock.calls.map(([r]) => [r.provider, r.model])).toEqual([
      ["anthropic", "response-model"],
      ["other", "fallback"],
    ]);
  });

  it("checks the reporting setting for each message without backfilling disabled spend", async () => {
    const loaded = vi.spyOn(settings, "applyAndEmitLoaded");
    const { append, events, spawn } = boot({ reportUsage: false });
    const [appliers] = loaded.mock.calls[0];
    runWith(options => {
      spend(options);
      settings.applySettings({ reportUsage: true }, appliers);
      spend(options);
      settings.applySettings({ reportUsage: false }, appliers);
      spend(options);
    });
    await spawn("tc-1");
    expect(append.mock.calls).toStrictEqual([[entry]]);
    expect(events("subagents:usage")).toHaveLength(3);
    expect(events("subagents:completed")).toMatchObject([{ usage: { totalTokens: 3180 } }]);
  });

  it("warns once on a failed append without retrying, dropping events or failing the agent", async () => {
    const { append, events, spawn } = boot({ reportUsage: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = new Error("session write failed");
    append.mockImplementationOnce(() => { throw error; });
    const result = await spawn("tc-1");
    expect(result.content[0].text).toContain("Agent completed");
    expect(result.usage).toBeUndefined();
    expect(append.mock.calls).toStrictEqual([[entry]]);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("[pi-subagents] Failed to record subagent usage:", error);
    expect(events("subagents:usage")).toEqual([expect.objectContaining({ usage: eventUsage })]);
    expect(events("subagents:completed")).toEqual([expect.objectContaining({ usage: eventUsage })]);
  });

  it("omits usage and display tokens when no assistant message was produced", async () => {
    const { append, events, spawn } = boot({ reportUsage: true });
    runWith(() => {});
    await spawn("tc-1");
    expect(append).not.toHaveBeenCalled();
    expect(events("subagents:usage")).toEqual([]);
    const completed = events("subagents:completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ usage: undefined, tokens: undefined });
  });
});
