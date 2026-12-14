import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

it("the parent registry exposes the runtime forwarded to isolated agents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iso-prov-"));
  try {
    const runtime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: join(dir, "models.json"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const registry = new ModelRegistry(runtime);
    // The runner relies on this private field to inherit extension-registered providers.
    expect(Reflect.get(registry, "runtime")).toBe(runtime);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
