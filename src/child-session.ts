import type { AgentSession, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";

// Pi 1.10 exposes only the registry facade on context. A new runtime would
// lose providers registered by extensions in the parent session.
export function parentRuntimeOptions(ctx: ExtensionContext): { modelRuntime?: ModelRuntime } {
  const { runtime } = ctx.modelRegistry as unknown as { runtime?: ModelRuntime };
  return runtime === undefined ? {} : { modelRuntime: runtime };
}

/** A hung startup or shutdown handler must not strand the terminal on quit. */
export async function boundedChildTeardown(work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>(resolve => { timer = setTimeout(resolve, 3_000).unref(); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// AgentSession.dispose() invalidates the extension runner without sending the
// shutdown event. A partially completed session_start may already own timers.
export async function shutdownChildSession(session: AgentSession): Promise<void> {
  try {
    const runner = session.extensionRunner;
    if (runner?.hasHandlers("session_shutdown")) {
      await boundedChildTeardown(runner.emit({ type: "session_shutdown", reason: "quit" }));
    }
  } catch { /* a failed handler must not prevent disposal */ }
  try { session.dispose(); } catch { /* best effort */ }
}
