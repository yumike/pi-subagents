import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

interface ModelRef {
  provider: string;
  id: string;
}

export interface ModelRegistryRef {
  getAll(): ModelRef[];
  getAvailable?(): ModelRef[];
}

function readField(path: string): string[] | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    if (Array.isArray(raw?.enabledModels)) return raw.enabledModels.filter((entry: unknown) => typeof entry === "string");
  } catch {
    // Missing or unreadable settings do not override the fallback.
  }
  return undefined;
}

/** Project arrays replace global arrays, including an explicit empty list. */
export function readEnabledModels(cwd: string): string[] | undefined {
  return readField(join(cwd, ".pi", "settings.json")) ?? readField(join(getAgentDir(), "settings.json"));
}

/** Match literal provider/id keys only. No matches means scope enforcement is off. */
export function resolveEnabledModels(
  patterns: string[] | undefined,
  registry: ModelRegistryRef,
): Set<string> | undefined {
  if (!patterns?.length) return undefined;

  // Auth can change without replacing the registry or touching settings.
  const available = registry.getAvailable?.() ?? registry.getAll();
  const keys = new Set(available.map(modelKey));
  const allowed = new Set<string>();
  for (const pattern of patterns) {
    const key = pattern.trim().toLowerCase();
    if (keys.has(key)) allowed.add(key);
  }
  return allowed.size ? allowed : undefined;
}

export function isModelInScope(model: ModelRef, allowed: Set<string>): boolean {
  return allowed.has(modelKey(model));
}

function modelKey(model: ModelRef): string {
  return `${model.provider}/${model.id}`.toLowerCase();
}
