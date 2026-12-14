import type { AgentSession } from "@earendil-works/pi-coding-agent";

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
