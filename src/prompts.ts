/**
 * prompts.ts — System prompt builder for agents.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { type ExtensionContext, getAgentDir, type NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import type { AgentConfig, EnvInfo } from "./types.js";

// Pi declares the child's tools separately and builds runtime sections from its own loadout.
const runtimeSections = new Set(["tools", "skills", "model", "cwd", "session_model", "codemode", "mcp_servers", "delegation"]);

export async function applyDelegationPolicy(
  options: Pick<NormalizedBuildSystemPromptOptions, "selectedTools" | "hiddenTools" | "sections">,
  nested: boolean,
): Promise<void> {
  if (!options.selectedTools.includes("Agent") || options.hiddenTools.includes("Agent")) {
    delete options.sections.delegation;
    return;
  }

  const path = join(getAgentDir(), "subagent-models.md");
  let modelGuidance = "";
  try {
    modelGuidance = (await readFile(path, "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[pi-subagents] Cannot read ${path}: ${error}`);
    }
  }

  const workflow = nested
    ? "Delegate only to allowed types. Collect background results with get_subagent_result before finishing."
    : "For broad exploration or research, delegate a focused search to general-purpose or a suitable specialist. Use direct tools for known targets. Background completion is announced; keep working instead of polling or sleeping.";

  options.sections.delegation = `Use Agent for matching specialties, independent parallel tasks or context-heavy work. Don't duplicate delegated work. Verify edits before reporting them.
${workflow}
Consider your current model. Delegate when another model's strengths justify the handoff; keep trivial work inline.`;
  if (modelGuidance) options.sections.delegation += `\n\n${modelGuidance}`;
}

export function getParentInstructions(ctx: Pick<ExtensionContext, "getSystemPrompt" | "sessionManager">): string {
  const prompt = ctx.getSystemPrompt();
  const projection = ctx.sessionManager?.buildSessionProjection?.();
  if (!projection) return prompt;

  const current = getCurrentSystemMessage(projection.messages);
  if (!current?.sections) return prompt;

  let entries = Object.entries(current.sections);
  if (getSystemMessageText(current) !== prompt) {
    // After reload, replay appends new sections even when Pi renders them earlier.
    // Positions only suggest an order; never filter unless the whole prompt matches.
    entries = entries
      .map(entry => ({ entry, offset: prompt.indexOf(entry[1] ?? "") }))
      .sort((a, b) => a.offset - b.offset)
      .map(({ entry }) => entry);
    if (getSystemMessageText({ ...current, sections: Object.fromEntries(entries) }) !== prompt) return prompt;
  }

  const sections = Object.fromEntries(entries.filter(([key]) => !runtimeSections.has(key)));
  return getSystemMessageText({ ...current, sections });
}

/** Extra sections to inject into the system prompt (memory, skills, etc.). */
export interface PromptExtras {
  /** Persistent memory content to inject (first 200 lines of MEMORY.md + instructions). */
  memoryBlock?: string;
  /** Preloaded skill contents to inject. */
  skillBlocks?: { name: string; content: string }[];
  /**
   * Parent directory the worktree copy was created from. Set only for
   * `isolation: "worktree"` spawns — triggers the block that tells the agent
   * to stay in the copy.
   */
  worktreeBase?: string;
}

/**
 * Build the system prompt for an agent from its config.
 *
 * - "replace" mode: env header + config.systemPrompt (full control, no parent identity)
 * - "append" mode: parent instructions + sub-agent context + env header + config.systemPrompt
 *
 * Both modes include an `<active_agent name="${config.name}"/>` tag so downstream
 * extensions (e.g. permission/policy systems) can resolve per-agent policy
 * inside the child session by parsing the system prompt. In replace mode the tag
 * is prepended; in append mode it follows the stable instructions shared by siblings.
 *
 * @param parentSystemPrompt  Inherited instructions for append mode.
 * @param extras  Optional extra sections to inject (memory, preloaded skills).
 */
export function buildAgentPrompt(
  config: AgentConfig,
  cwd: string,
  env: EnvInfo,
  parentSystemPrompt?: string,
  extras?: PromptExtras,
): string {
  const activeAgentTag = `<active_agent name="${config.name}"/>\n\n`;

  const envBlock = `# Environment
Working directory: ${cwd}
${env.isGitRepo ? `Git repository: yes\nBranch: ${env.branch}` : "Not a git repository"}
Platform: ${env.platform}`;

  // A worktree agent is told its cwd twice: by the env block above (the copy)
  // and by whatever names the main checkout — the inherited parent prompt in
  // append mode, or the task prompt in either mode. It follows the latter and
  // works in the shared tree (#187), so resolve the contradiction explicitly.
  const worktreeBlock = extras?.worktreeBase
    ? `\n\n<worktree_isolation>
Your working directory is an isolated git worktree copy of ${extras.worktreeBase}.
Work only inside it — never in ${extras.worktreeBase}, even if other instructions name that path as your working directory.
</worktree_isolation>`
    : "";

  // Build optional extras suffix
  const extraSections: string[] = [];
  if (extras?.memoryBlock) {
    extraSections.push(extras.memoryBlock);
  }
  if (extras?.skillBlocks?.length) {
    for (const skill of extras.skillBlocks) {
      extraSections.push(`\n# Preloaded Skill: ${skill.name}\n${skill.content}`);
    }
  }
  const extrasSuffix = extraSections.length > 0 ? "\n\n" + extraSections.join("\n") : "";

  if (config.promptMode === "append") {
    const identity = parentSystemPrompt || genericBase;

    const bridge = `<sub_agent_context>
You are operating as a sub-agent invoked to handle a specific task.
- Use the read tool instead of cat/head/tail
- Use the edit tool instead of sed/awk
- Use the write tool instead of echo/heredoc
- Use the find tool instead of bash find/ls for file search
- Use the grep tool instead of bash grep/rg for content search
- Make independent tool calls in parallel
- Use absolute file paths
- Do not use emojis
- Be concise but complete
</sub_agent_context>`;

    const customSection = config.systemPrompt?.trim()
      ? `\n\n<agent_instructions>\n${config.systemPrompt}\n</agent_instructions>`
      : "";

    return identity + "\n\n" + bridge + "\n\n" + activeAgentTag + envBlock + worktreeBlock + customSection + extrasSuffix;
  }

  // "replace" mode — env header + the config's full system prompt
  const replaceHeader = `You are a pi coding agent sub-agent.
You have been invoked to handle a specific task autonomously.

${envBlock}`;

  return activeAgentTag + replaceHeader + worktreeBlock + "\n\n" + config.systemPrompt + extrasSuffix;
}

/** Fallback base prompt when parent system prompt is unavailable in append mode. */
const genericBase = `# Role
You are a general-purpose coding agent for complex, multi-step tasks.
You have full access to read, write, edit files, and execute commands.
Do what has been asked; nothing more, nothing less.`;
