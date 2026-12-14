import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as backend from "../helpers/pi-ai.js";
import { agentCall, routeBySession, runPrintMode } from "../helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 30_000 });

describe("subagent usage in a real Pi session", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { background: false, reportUsage: true },
    { background: true, reportUsage: true },
    { background: false, reportUsage: false },
  ])("background=$background, reportUsage=$reportUsage", async ({ background, reportUsage }) => {
    // Faux overwrites scripted usage with a zero-cost estimate. Price the provider response
    // before either Pi session sees it, leaving the actual token counts intact.
    const streamSimple = backend.streamSimple;
    vi.spyOn(backend, "streamSimple").mockImplementation((model, context, options) => {
      const stream = streamSimple(model, context, options);
      const push = stream.push.bind(stream);
      stream.push = (event) => {
        if (event.type === "done") {
          const { usage } = event.message;
          usage.cost.output = usage.output / 1000;
          usage.cost.total = usage.cost.output;
        }
        push(event);
      };
      return stream;
    });

    const run = await runPrintMode({
      live: false,
      prompt: "Delegate a greeting.",
      subagentsSettings: { reportUsage, rememberAgents: true },
      respond: routeBySession({
        parentInitial: agentCall({ prompt: "Say hello.", description: "Greeting", run_in_background: background }),
        subagent: "Hello!",
        parentFinal: "Done.",
      }),
    });
    try {
      const session = run.parentSession;
      const results = session.messages.filter((m) => m.role === "toolResult");
      expect(results).toMatchObject([{ toolName: "Agent", isError: false }]);
      expect(results[0].usage).toBeUndefined();

      // Faux estimates usage from the actual prompts, so read the independent child transcript.
      const { agentId } = results[0].details as { agentId: string };
      const record = run.manager?.getRecord(agentId) as { sessionFile?: string } | undefined;
      if (!record?.sessionFile) throw new Error("Missing child session file");
      const children = SessionManager.open(record.sessionFile)
        .buildSessionContext().messages.filter((m) => m.role === "assistant");
      expect(children).toHaveLength(1);
      const { provider, model, usage } = children[0];
      expect(usage.totalTokens).toBeGreaterThan(0);
      expect(usage.cost.total).toBeGreaterThan(0);
      const entries = session.sessionManager.getEntries();
      const reports = entries.filter((entry) => entry.type === "usage");
      expect(reports).toMatchObject(reportUsage ? [{ kind: "subagent", provider, model, usage }] : []);
      if (background) {
        const launch = entries.findIndex((e) => e.type === "message" && e.message.role === "toolResult");
        expect(launch).toBeGreaterThanOrEqual(0);
        expect(entries.indexOf(reports[0])).toBeGreaterThan(launch);
      }

      const parents = session.messages.filter((m) => m.role === "assistant");
      const billed = reportUsage ? [...parents, ...children] : parents;
      const stats = session.getSessionStats();
      for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        expect(stats.tokens[key]).toBe(billed.reduce((sum, m) => sum + m.usage[key], 0));
      }
      expect(stats.tokens.total).toBe(billed.reduce((sum, m) => sum + m.usage.totalTokens, 0));
      expect(stats.cost).toBeCloseTo(billed.reduce((sum, m) => sum + m.usage.cost.total, 0), 10);
      const contextTokens = parents[parents.length - 1].usage.totalTokens;
      expect(stats.contextUsage?.tokens).toBe(contextTokens);

      session.sessionManager.appendCompaction("Greeting complete.", null, contextTokens);
      expect(session.getSessionStats()).toMatchObject({ tokens: stats.tokens, cost: stats.cost });
    } finally {
      await run.dispose();
    }
  });
});
