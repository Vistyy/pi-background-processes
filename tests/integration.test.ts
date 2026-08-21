import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { BackgroundTaskRegistry, type CompletionNotice } from "../src/registry.js";

const temporaryDirectories: string[] = [];
const registries: BackgroundTaskRegistry[] = [];

afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.shutdown()));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function setup() {
  let resolve!: (notice: CompletionNotice) => void;
  const completion = new Promise<CompletionNotice>((done) => { resolve = done; });
  const registry = new BackgroundTaskRegistry({
    operations: createLocalBashOperations(),
    deliverCompletion: resolve,
  });
  registries.push(registry);
  return { completion, registry };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

describe.runIf(process.platform !== "win32")("local Bash integration", () => {
  test("runs a batch without blocking launch and captures output", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-bg-integration-"));
    temporaryDirectories.push(root);
    const { completion, registry } = setup();

    const startedAt = Date.now();
    const batch = registry.runBatch([{
      name: "Delayed output",
      command: "printf 'start\\n'; sleep 0.1; printf 'done\\n'",
      cwd: root,
    }]);
    expect(Date.now() - startedAt).toBeLessThan(100);

    const notice = await completion;
    const task = registry.get(batch.tasks[0]!.id);
    expect(task).toMatchObject({ status: "completed", exitCode: 0 });
    expect(registry.logs(task.id).content).toBe("start\ndone\n");
    expect(notice.tasks).toMatchObject([{ id: task.id, status: "completed" }]);
  });

  test("applies the background command timeout", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-bg-integration-"));
    temporaryDirectories.push(root);
    const { completion, registry } = setup();
    const batch = registry.runBatch([{ name: "Timeout", command: "sleep 5", cwd: root, timeoutSeconds: 0.05 }]);

    await completion;
    const task = registry.get(batch.tasks[0]!.id);
    expect(task.status).toBe("timed_out");
    expect(task.error).toContain("timed out after 0.05 seconds");
  });

  test("kill removes ordinary descendants in the task process group", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-bg-integration-"));
    temporaryDirectories.push(root);
    const marker = join(root, "escaped-marker");
    const { registry } = setup();
    const batch = registry.runBatch([{
      name: "Tree",
      command: `(sleep 0.3; printf orphan > ${shellQuote(marker)}) & wait`,
      cwd: root,
    }]);
    await delay(50);

    const killed = await registry.kill(batch.tasks[0]!.id);
    await delay(400);

    expect(killed.status).toBe("killed");
    await expect(access(marker)).rejects.toThrow();
  });
});
