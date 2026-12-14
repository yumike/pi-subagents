import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultMaxTurns, getGraceTurns, getRememberAgents, setDefaultMaxTurns, setGraceTurns, setRememberAgents } from "../src/agent-runner.js";
import { getAvailableTypes, getFallbackSubagent, registerAgents, setDefaultsDisabled, setFallbackSubagent } from "../src/agent-types.js";
import * as discovery from "../src/custom-agents.js";
import subagentsExtension from "../src/index.js";
import { isScopeModelsEnabled, setScopeModelsEnabled } from "../src/model-scope.js";
import { getMaxSubagentDepth, setMaxSubagentDepth } from "../src/nested-tools.js";
import { getOutputTranscriptDefault, setOutputTranscriptDefault } from "../src/output-file.js";
import { loadSettings } from "../src/settings.js";
import { makePi } from "./helpers/boot-extension.js";

describe("read-only global settings", () => {
  let globalDir: string;
  let projectDir: string;
  let originalCwd: string;
  let originalAgentDirEnv: string | undefined;

  const globalFile = () => join(globalDir, "subagents.json");
  const projectFile = () => join(projectDir, ".pi", "subagents.json");

  beforeEach(() => {
    globalDir = mkdtempSync(join(tmpdir(), "pi-settings-global-"));
    projectDir = mkdtempSync(join(tmpdir(), "pi-settings-project-"));
    originalCwd = process.cwd();
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = globalDir;
    process.chdir(projectDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
    rmSync(globalDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writeGlobal(obj: unknown) {
    writeFileSync(globalFile(), JSON.stringify(obj));
  }

  function writeProject(obj: unknown) {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectFile(), JSON.stringify(obj));
  }

  it("preserves defaults when global settings are absent, ignoring project settings", () => {
    writeProject({ maxConcurrent: 1, defaultMaxTurns: 50 });
    expect(loadSettings()).toEqual({});
    expect(existsSync(globalFile())).toBe(false);
    expect(JSON.parse(readFileSync(projectFile(), "utf-8"))).toEqual({
      maxConcurrent: 1, defaultMaxTurns: 50,
    });
  });

  it("loads only global settings without merging or modifying the project file", () => {
    writeGlobal({ maxConcurrent: 16, graceTurns: 10 });
    writeProject({ maxConcurrent: 1, defaultMaxTurns: 50 });
    const before = readFileSync(projectFile(), "utf-8");
    expect(loadSettings()).toEqual({ maxConcurrent: 16, graceTurns: 10 });
    expect(readFileSync(projectFile(), "utf-8")).toBe(before);
    expect(JSON.parse(readFileSync(globalFile(), "utf-8"))).toEqual({ maxConcurrent: 16, graceTurns: 10 });
  });

  it("ignores malformed project settings without a warning or deleting the file", () => {
    writeGlobal({ viewerMarkdown: "all" });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectFile(), "not json {{{");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(loadSettings()).toEqual({ viewerMarkdown: "all" });
    expect(warn).not.toHaveBeenCalled();
    expect(readFileSync(projectFile(), "utf-8")).toBe("not json {{{");
  });

  it("warns for malformed global settings and preserves the file", () => {
    writeFileSync(globalFile(), "not valid json {{{");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(loadSettings()).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(`Ignoring malformed settings at ${globalFile()}`);
    expect(readFileSync(globalFile(), "utf-8")).toBe("not valid json {{{");
  });

  it("does not warn or create files when settings are absent", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(loadSettings()).toEqual({});
    expect(warn).not.toHaveBeenCalled();
    expect(existsSync(globalFile())).toBe(false);
    expect(existsSync(join(projectDir, ".pi"))).toBe(false);
  });

  it.each([
    "backgroundByDefault", "schedulingEnabled", "scopeModels", "strictAgentFiles",
    "disableDefaultAgents", "fleetView", "rememberAgents", "outputTranscript",
    "reportUsage", "showCost",
  ])("loads %s booleans and drops other types", (key) => {
    for (const value of [true, false]) {
      writeGlobal({ [key]: value });
      expect(loadSettings()).toEqual({ [key]: value });
    }
    for (const value of ["on", 0, null]) {
      writeGlobal({ [key]: value });
      expect(loadSettings()).toEqual({});
    }
  });

  it.each(["off", "assistant", "all"])("loads viewerMarkdown %s", (viewerMarkdown) => {
    writeGlobal({ viewerMarkdown });
    expect(loadSettings()).toEqual({ viewerMarkdown });
  });

  it.each(["model", "direct", "off"])("loads agentMentions %s", (agentMentions) => {
    writeGlobal({ agentMentions });
    expect(loadSettings()).toEqual({ agentMentions });
  });

  it("retains legacy mention booleans and drops unknown modes and fields", () => {
    writeGlobal({ agentMentions: true });
    expect(loadSettings()).toEqual({ agentMentions: "model" });
    writeGlobal({ agentMentions: false });
    expect(loadSettings()).toEqual({ agentMentions: "off" });
    writeGlobal({ agentMentions: "on", viewerMarkdown: "markdown", widgetMode: "all", showModel: true, futureField: 1 });
    expect(loadSettings()).toEqual({});
  });

  describe("sanitizer", () => {
    it("drops maxConcurrent < 1", () => {
      writeGlobal({ maxConcurrent: 0, graceTurns: 5 });
      expect(loadSettings()).toEqual({ graceTurns: 5 });
    });

    it("drops negative maxConcurrent", () => {
      writeGlobal({ maxConcurrent: -3 });
      expect(loadSettings()).toEqual({});
    });

    it("drops non-integer maxConcurrent (floats, NaN, strings)", () => {
      writeGlobal({ maxConcurrent: 3.5 });
      expect(loadSettings().maxConcurrent).toBeUndefined();
      writeGlobal({ maxConcurrent: "four" });
      expect(loadSettings().maxConcurrent).toBeUndefined();
      writeGlobal({ maxConcurrent: null });
      expect(loadSettings().maxConcurrent).toBeUndefined();
    });

    // Unlike maxConcurrent above, 0 is the DEFAULT here and means unlimited —
    // dropping it would make the default unrepresentable in the file.
    it("keeps maxConcurrentForeground: 0 (explicit unlimited)", () => {
      writeGlobal({ maxConcurrentForeground: 0 });
      expect(loadSettings()).toEqual({ maxConcurrentForeground: 0 });
    });

    it("drops out-of-range or non-integer maxConcurrentForeground", () => {
      for (const bad of [-1, 1025, 1.5, "four", null]) {
        writeGlobal({ maxConcurrentForeground: bad });
        expect(loadSettings().maxConcurrentForeground).toBeUndefined();
      }
    });

    it("accepts defaultMaxTurns: 0 (explicit unlimited)", () => {
      writeGlobal({ defaultMaxTurns: 0 });
      expect(loadSettings()).toEqual({ defaultMaxTurns: 0 });
    });

    it("drops negative defaultMaxTurns", () => {
      writeGlobal({ defaultMaxTurns: -1 });
      expect(loadSettings()).toEqual({});
    });

    it("drops graceTurns < 1", () => {
      writeGlobal({ graceTurns: 0 });
      expect(loadSettings()).toEqual({});
    });

    it("keeps maxSubagentDepth 0 (nesting off) but drops negative, fractional, and over-ceiling values", () => {
      writeGlobal({ maxSubagentDepth: 0 });
      expect(loadSettings()).toEqual({ maxSubagentDepth: 0 });
      writeGlobal({ maxSubagentDepth: -1 });
      expect(loadSettings()).toEqual({});
      writeGlobal({ maxSubagentDepth: 1.5 });
      expect(loadSettings()).toEqual({});
      writeGlobal({ maxSubagentDepth: 17 });
      expect(loadSettings()).toEqual({});
    });

    it("accepts `none` and `false` as the disabled fallback, nothing else", () => {
      // Only the boolean needs an alias: it would otherwise be dropped, leaving
      // the PERMISSIVE default while the author believed strict was on. Every
      // string stays an agent name, so a mistaken "off" fails loudly at dispatch
      // instead of meaning one thing here and another in the resolver.
      for (const spelling of ["none", "NONE", " none ", false]) {
        writeGlobal({ fallbackSubagent: spelling });
        expect(loadSettings().fallbackSubagent?.toLowerCase()).toBe("none");
      }
      writeGlobal({ fallbackSubagent: "off" });
      expect(loadSettings()).toEqual({ fallbackSubagent: "off" });
    });

    it("drops values that aren't a string or `false`, without coercing them", () => {
      // String(["none"]) is "none" — coercing would silently enable strict mode.
      for (const junk of [["none"], null, 42, true, {}]) {
        writeGlobal({ fallbackSubagent: junk });
        expect(loadSettings()).toEqual({});
      }
    });

    it("keeps a named fallback agent and drops non-strings", () => {
      writeGlobal({ fallbackSubagent: "  my-router  " });
      expect(loadSettings()).toEqual({ fallbackSubagent: "my-router" });
      writeGlobal({ fallbackSubagent: 42 });
      expect(loadSettings()).toEqual({});
      writeGlobal({ fallbackSubagent: "   " });
      expect(loadSettings()).toEqual({});
    });

    it("drops invalid defaultJoinMode values", () => {
      writeGlobal({ defaultJoinMode: "invalid" });
      expect(loadSettings()).toEqual({});
      writeGlobal({ defaultJoinMode: 42 });
      expect(loadSettings()).toEqual({});
      writeGlobal({ defaultJoinMode: "" });
      expect(loadSettings()).toEqual({});
    });

    it("accepts all three valid join modes", () => {
      for (const mode of ["async", "group", "smart"] as const) {
        writeGlobal({ defaultJoinMode: mode });
        expect(loadSettings()).toEqual({ defaultJoinMode: mode });
      }
    });

    it("accepts scopeModels boolean (true and false)", () => {
      writeGlobal({ scopeModels: true });
      expect(loadSettings()).toEqual({ scopeModels: true });
      writeGlobal({ scopeModels: false });
      expect(loadSettings()).toEqual({ scopeModels: false });
    });

    it("accepts strictAgentFiles boolean (true and false)", () => {
      writeGlobal({ strictAgentFiles: true });
      expect(loadSettings()).toEqual({ strictAgentFiles: true });
      writeGlobal({ strictAgentFiles: false });
      expect(loadSettings()).toEqual({ strictAgentFiles: false });
    });

    it("drops non-boolean strictAgentFiles", () => {
      writeGlobal({ strictAgentFiles: "yes" });
      expect(loadSettings().strictAgentFiles).toBeUndefined();
      writeGlobal({ strictAgentFiles: 1 });
      expect(loadSettings().strictAgentFiles).toBeUndefined();
    });

    it("drops non-boolean scopeModels", () => {
      writeGlobal({ scopeModels: "yes" });
      expect(loadSettings().scopeModels).toBeUndefined();
      writeGlobal({ scopeModels: 1 });
      expect(loadSettings().scopeModels).toBeUndefined();
      writeGlobal({ scopeModels: null });
      expect(loadSettings().scopeModels).toBeUndefined();
    });

    it("accepts disableDefaultAgents boolean (true and false)", () => {
      writeGlobal({ disableDefaultAgents: true });
      expect(loadSettings()).toEqual({ disableDefaultAgents: true });
      writeGlobal({ disableDefaultAgents: false });
      expect(loadSettings()).toEqual({ disableDefaultAgents: false });
    });

    it("drops non-boolean disableDefaultAgents", () => {
      writeGlobal({ disableDefaultAgents: "yes" });
      expect(loadSettings().disableDefaultAgents).toBeUndefined();
      writeGlobal({ disableDefaultAgents: 1 });
      expect(loadSettings().disableDefaultAgents).toBeUndefined();
      writeGlobal({ disableDefaultAgents: null });
      expect(loadSettings().disableDefaultAgents).toBeUndefined();
    });

    it.each(["full", "compact", "custom", "tiny", true, null])("ignores obsolete toolDescriptionMode %j like an unknown key", (mode) => {
      writeGlobal({ toolDescriptionMode: mode, futureField: 1, graceTurns: 5 });
      const before = readFileSync(globalFile(), "utf-8");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(loadSettings()).toEqual({ graceTurns: 5 });
      expect(warn).not.toHaveBeenCalled();
      expect(readFileSync(globalFile(), "utf-8")).toBe(before);
    });

    it("returns {} when the JSON root is not an object (array, string, null)", () => {
      writeFileSync(globalFile(), '["not", "an", "object"]');
      expect(loadSettings()).toEqual({});
      writeFileSync(globalFile(), '"just a string"');
      expect(loadSettings()).toEqual({});
      writeFileSync(globalFile(), "null");
      expect(loadSettings()).toEqual({});
    });

    it("keeps valid fields while dropping invalid siblings", () => {
      writeGlobal({
        maxConcurrent: 4, // ok
        defaultMaxTurns: -5, // dropped
        graceTurns: 3, // ok
        defaultJoinMode: "nope", // dropped
      });
      expect(loadSettings()).toEqual({ maxConcurrent: 4, graceTurns: 3 });
    });

    it("accepts values at the ceiling (maxConcurrent=1024, defaultMaxTurns=10000, graceTurns=1000)", () => {
      writeGlobal({ maxConcurrent: 1024, defaultMaxTurns: 10_000, graceTurns: 1_000 });
      expect(loadSettings()).toEqual({
        maxConcurrent: 1024,
        defaultMaxTurns: 10_000,
        graceTurns: 1_000,
      });
    });

    it("drops values above the ceiling", () => {
      writeGlobal({ maxConcurrent: 1025 });
      expect(loadSettings().maxConcurrent).toBeUndefined();
      writeGlobal({ defaultMaxTurns: 10_001 });
      expect(loadSettings().defaultMaxTurns).toBeUndefined();
      writeGlobal({ graceTurns: 1_001 });
      expect(loadSettings().graceTurns).toBeUndefined();
    });

    it("drops absurdly large values (e.g. 1e6)", () => {
      writeGlobal({ maxConcurrent: 1_000_000, defaultMaxTurns: 1_000_000, graceTurns: 1_000_000 });
      expect(loadSettings()).toEqual({});
    });
  });

  it("uses one sanitized snapshot for discovery, registration and settings_loaded", async () => {
    const settings = {
      disableDefaultAgents: true, strictAgentFiles: true, fallbackSubagent: "none",
      defaultMaxTurns: 0, graceTurns: 7, maxSubagentDepth: 0, scopeModels: true,
      schedulingEnabled: false, rememberAgents: false, outputTranscript: false,
    };
    writeGlobal({ ...settings, showCost: "invalid" });
    writeProject({ disableDefaultAgents: false, graceTurns: 1 });
    const load = vi.spyOn(discovery, "loadCustomAgents");
    const { pi, tools, lifecycle } = makePi();
    setDefaultMaxTurns(4);
    try {
      subagentsExtension(pi);
      expect(load).toHaveBeenCalledExactlyOnceWith(process.cwd(), true);
      expect(getAvailableTypes()).toEqual([]);
      expect(getFallbackSubagent()).toBe("none");
      expect(getDefaultMaxTurns()).toBeUndefined();
      expect(getGraceTurns()).toBe(7);
      expect(getMaxSubagentDepth()).toBe(0);
      expect(isScopeModelsEnabled()).toBe(true);
      expect(getRememberAgents()).toBe(false);
      expect(getOutputTranscriptDefault()).toBe(false);
      expect(tools.get("Agent").parameters.properties).not.toHaveProperty("schedule");
      expect(pi.events.emit).toHaveBeenCalledExactlyOnceWith("subagents:settings_loaded", { settings });
    } finally {
      await lifecycle.get("session_shutdown")?.();
      setDefaultsDisabled(false);
      registerAgents(new Map());
      setFallbackSubagent(undefined);
      setDefaultMaxTurns(undefined);
      setGraceTurns(5);
      setMaxSubagentDepth(2);
      setScopeModelsEnabled(false);
      setRememberAgents(true);
      setOutputTranscriptDefault(true);
    }
  });

  it.each(["missing", "malformed"])("emits empty settings once for a %s global file", async kind => {
    if (kind === "malformed") writeFileSync(globalFile(), "{");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { pi, lifecycle } = makePi();
    try {
      subagentsExtension(pi);
      expect(pi.events.emit).toHaveBeenCalledExactlyOnceWith("subagents:settings_loaded", { settings: {} });
      expect(warn).toHaveBeenCalledTimes(kind === "malformed" ? 1 : 0);
    } finally {
      await lifecycle.get("session_shutdown")?.();
    }
  });
});
