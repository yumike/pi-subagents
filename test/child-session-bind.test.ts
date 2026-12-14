import type * as PiSDK from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";

const createAgentSession = vi.hoisted(() => vi.fn());

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
  ...await importOriginal<typeof PiSDK>(),
  createAgentSession,
  DefaultResourceLoader: class {
    async reload() {}
  },
  SessionManager: { create: vi.fn(), inMemory: vi.fn() },
  SettingsManager: { create: () => ({}) },
}));

vi.mock("../src/env.js", () => ({
  detectEnv: async () => ({ isGitRepo: false, platform: "linux" }),
}));

const ctx = {
  cwd: process.cwd(),
  modelRegistry: {},
  getSystemPrompt: () => "",
  isProjectTrusted: () => true,
} as PiSDK.ExtensionContext;

function child() {
  const session = {
    setSessionName: vi.fn(),
    bindExtensions: vi.fn(async () => {}),
    extensionRunner: {
      hasHandlers: (event: string) => event === "session_shutdown",
      emit: vi.fn(async () => {}),
    },
    messages: [],
    subscribe: () => () => {},
    abort: vi.fn(async () => {}),
    prompt: vi.fn(),
    dispose: vi.fn(),
  };
  createAgentSession.mockResolvedValue({ session });
  const onSessionCreated = vi.fn();
  return {
    session,
    onSessionCreated,
    run: (signal?: AbortSignal) => runAgent(ctx, "general-purpose", "test", {
      pi: {} as PiSDK.ExtensionAPI,
      isolated: true,
      signal,
      onSessionCreated,
    }),
    expectUnpublishedAndClosed() {
      expect.soft(session.prompt).not.toHaveBeenCalled();
      expect.soft(onSessionCreated).not.toHaveBeenCalled();
      expect.soft(session.extensionRunner.emit).toHaveBeenCalledExactlyOnceWith({
        type: "session_shutdown",
        reason: "quit",
      });
      expect.soft(session.dispose).toHaveBeenCalledOnce();
      expect(session.extensionRunner.emit).toHaveBeenCalledBefore(session.dispose);
    },
  };
}

describe("child teardown before handoff", () => {
  it("closes a partially initialized session when bindExtensions fails", async () => {
    const { session, run, expectUnpublishedAndClosed } = child();
    const failure = new Error("extension startup failed");
    session.bindExtensions.mockRejectedValueOnce(failure);

    await expect(run()).rejects.toBe(failure);

    expectUnpublishedAndClosed();
  });

  it("waits for interrupted binding and the child's shutdown handler before returning from dispose", async () => {
    const { session, onSessionCreated, expectUnpublishedAndClosed } = child();
    const binding = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const shutdown = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    session.bindExtensions.mockImplementationOnce(() => {
      started.resolve();
      return binding.promise;
    });
    session.extensionRunner.emit.mockImplementationOnce(() => {
      closing.resolve();
      return shutdown.promise;
    });
    const manager = new AgentManager();
    const id = manager.spawn({} as PiSDK.ExtensionAPI, ctx, "general-purpose", "test", {
      description: "bind", isolated: true, onSessionCreated,
    });
    const record = manager.getRecord(id)!;
    await started.promise;
    const finished = vi.fn();
    const disposed = manager.dispose().then(finished);
    binding.resolve();
    try {
      await Promise.race([closing.promise, disposed]);
      expect(finished).not.toHaveBeenCalled();
      expect(session.dispose).not.toHaveBeenCalled();
    } finally {
      shutdown.resolve();
      await disposed;
    }
    expect(record.status).toBe("stopped");
    expect(record.session).toBeUndefined();
    expectUnpublishedAndClosed();
  });

  it("drains the queue after cancellation during bind even if completion reporting throws", async () => {
    const { session } = child();
    const entered = Promise.withResolvers<void>();
    const binding = Promise.withResolvers<void>();
    session.bindExtensions.mockImplementationOnce(() => {
      entered.resolve();
      return binding.promise;
    });
    const manager = new AgentManager(record => {
      if (record.status === "stopped") throw new Error("Cannot persist completion");
    }, 1);
    const spawn = () => manager.spawn({} as PiSDK.ExtensionAPI, ctx, "general-purpose", "test", {
      description: "bind", isolated: true, isBackground: true,
    });
    const first = spawn();
    await entered.promise;
    const secondSession = child().session;
    const second = spawn();
    expect(manager.getRecord(second)?.status).toBe("queued");
    manager.abort(first);
    binding.resolve();

    await expect(manager.getRecord(first)?.promise).resolves.toBe("");
    expect(manager.getRecord(second)?.status).not.toBe("queued");
    await manager.getRecord(second)?.promise;
    expect(secondSession.prompt).toHaveBeenCalledOnce();
    await manager.dispose();
  });

  it.each(["creation", "binding"])("closes the child when shutdown interrupts %s", async (phase) => {
    const { session, run, expectUnpublishedAndClosed } = child();
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    if (phase === "creation") {
      createAgentSession.mockImplementationOnce(async () => {
        entered.resolve();
        await pending.promise;
        return { session };
      });
    } else {
      session.bindExtensions.mockImplementationOnce(() => {
        entered.resolve();
        return pending.promise;
      });
    }

    const execution = run(controller.signal);
    await Promise.race([
      entered.promise,
      execution.then(() => { throw new Error(`Child never reached ${phase}`); }),
    ]);
    controller.abort();
    pending.resolve();
    await Promise.allSettled([execution]);

    expectUnpublishedAndClosed();
  });
});
