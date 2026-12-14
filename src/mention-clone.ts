/**
 * mention-clone.ts — start a mentioned agent through a clone of this
 * conversation, without putting anything in the chat.
 *
 * Claude Code routes `@agent-<type>` through the main model: the mention
 * becomes a `<system-reminder>` appended to the prompt and the model makes the
 * tool call (see `agentMentionReminder`). That buys the spawned agent a prompt
 * written with conversation context, and costs a visible turn — the model's
 * reasoning and its tool block land in the transcript, for a decision the user
 * already made when they typed the handle.
 *
 * So the turn happens somewhere else. The conversation is cloned into a
 * throwaway in-memory session — same messages, same system prompt, same model —
 * and that copy takes the turn off-screen. A literal clone: the session's own
 * entries, projected by Pi's own context APIs, not
 * `inherit_context`'s text rendering of them.
 *
 * Cloned from memory rather than from the session file, which cannot be relied
 * on before the conversation has been persisted.
 * Pi projects the copied branch, including compaction summaries and edits.
 *
 * The parent's live thinking level takes precedence over copied history.
 * When unavailable, Pi resolves it from seeded history or settings.
 *
 * The spawn belongs to the real session rather than the clone:
 *
 *   - the clone is handed the *registered* `Agent` tool, whose handler closes
 *     over the main activation, so it spawns top-level: widget, fleet row,
 *     handle, completion notification, all as if the main model had called it;
 *   - that tool is re-bound to the main `ExtensionContext`, because the handler
 *     reads `cwd`, `model` and `sessionManager.getSessionId()` off it to place
 *     the transcript and the `rootSessionId`. The clone's own context would
 *     file both under the throwaway fork;
 *   - it is called with no tool-call id. The clone's turn produces one, but the
 *     real session never issued it, and a `<tool-use-id>` pointing at nothing
 *     is exactly the bug the mention-resume path had to fix;
 *   - and it is forced into the background. A foreground agent returns its
 *     answer as the tool result and is marked `resultConsumed` so no completion
 *     notification is sent — correct when the caller is the real conversation,
 *     silent loss when the caller is a fork about to be discarded. Background
 *     delivery is the only route from a mention back to the main model.
 *
 * The clone gets one tool and one job. It cannot read, write or run anything —
 * an invisible turn with the full toolset could do invisible work.
 */

import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionContext,
  type ExtensionToolContext,
  getAgentDir,
  type SessionEntry,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { runInChildSessionContext } from "./child-context.js";
import { parentRuntimeOptions, shutdownChildSession } from "./child-session.js";
import { agentMentionReminder } from "./mention.js";
import type { SubagentType } from "./types.js";

export interface MentionToolContext extends ExtensionToolContext {
  /** Acknowledge admission before transcript or UI updates can fail. */
  onMentionAccepted?: () => void;
}

export interface MentionCloneOptions {
  /** The MAIN session's context — what the spawn is attributed to, and the
   * source of both the conversation and the live system prompt. */
  ctx: ExtensionContext;
  /** Agent type the handle resolved to. */
  type: SubagentType;
  /** What the user typed after the handle. */
  message: string;
  /** The registered `Agent` tool, reused so the spawn is an ordinary one. */
  agentTool: ToolDefinition;
}

export interface MentionCloneResult {
  /** True once Agent accepted work, not merely when the model attempted a call. */
  spawned: boolean;
  /** Why not, when it didn't. Absent on success. */
  error?: string;
}

/**
 * Fork the conversation, let the copy make the tool call, throw the copy away.
 * Never rejects: a clone that cannot run is reported so the caller can fall
 * back to starting the agent directly.
 */
export async function runMentionClone(opts: MentionCloneOptions): Promise<MentionCloneResult> {
  const { ctx, type, message, agentTool } = opts;

  let attempted = false;
  let spawned = false;
  const cloneAgentTool: ToolDefinition = {
    ...agentTool,
    execute: (_cloneToolCallId, params, signal, onUpdate, cloneCtx) => {
      // Reserve the only attempt synchronously: Pi may dispatch parallel calls.
      if (attempted) {
        return Promise.resolve({
          content: [{ type: "text" as const, text: "Already started an agent for this mention. Stop here." }],
          details: undefined,
          isError: true,
        });
      }
      attempted = true;
      const toolCtx: MentionToolContext = {
        ...ctx,
        tools: cloneCtx.tools,
        executeTool: cloneCtx.executeTool,
        onMentionAccepted: () => { spawned = true; },
      };
      return agentTool.execute(
        undefined as never,
        { ...(params as Record<string, unknown>), run_in_background: true } as typeof params,
        signal,
        onUpdate,
        toolCtx,
      );
    },
  };

  let session: AgentSession | undefined;
  try {
    // Copy only the active path, without the parent's session header.
    // Match persistence semantics, including custom metadata with toJSON methods.
    const branch = JSON.parse(JSON.stringify(ctx.sessionManager.getBranch())) as SessionEntry[];
    const sessionManager = SessionManager.inMemory(ctx.cwd, undefined, branch);
    const resourceLoader = new DefaultResourceLoader({
      cwd: ctx.cwd,
      agentDir: getAgentDir(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      // Replace the whole prompt for this turn: the parent's live instructions
      // already include its context files and extension contributions.
      extensionFactories: [pi => {
        pi.on("before_agent_start", () => ({ systemPrompt: ctx.getSystemPrompt() }));
      }],
    });
    await resourceLoader.reload();
    const created = await runInChildSessionContext(() =>
      createAgentSession({
        cwd: ctx.cwd,
        resourceLoader,
        sessionManager,
        model: ctx.model,
        ...(ctx.thinkingLevel && { thinkingLevel: ctx.thinkingLevel }),
        ...parentRuntimeOptions(ctx),
        // noTools: "all" would also exclude the custom Agent tool.
        tools: [cloneAgentTool.name],
        customTools: [cloneAgentTool],
      }),
    );
    session = created.session;

    // Bind the local prompt hook before the clone's first turn.
    await session.bindExtensions({});

    // User text first, reminder after — the order Claude Code's attachment
    // renderer produces, where the reminder trails the message it is about.
    await session.prompt(`${message}\n\n${agentMentionReminder(type)}`);
  } catch (err) {
    return { spawned, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (session) await shutdownChildSession(session);
  }

  return spawned
    ? { spawned: true }
    : { spawned: false, error: "the conversation clone did not start it" };
}
