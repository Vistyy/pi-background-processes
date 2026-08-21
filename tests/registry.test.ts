import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  BackgroundTaskRegistry,
  MAX_ACTIVE_TASKS,
  type CompletionNotice,
} from "../src/registry.js";

interface PendingExecution {
  readonly onData: (data: Buffer) => void;
  readonly signal?: AbortSignal;
  readonly resolve: (result: { exitCode: number | null }) => void;
  readonly reject: (error: Error) => void;
  abortHandler?: () => void;
}

class FakeOperations implements BashOperations {
  readonly pending: PendingExecution[] = [];

  exec = vi.fn(async (
    _command: string,
    _cwd: string,
    options: Parameters<BashOperations["exec"]>[2],
  ): Promise<{ exitCode: number | null }> => new Promise((resolve, reject) => {
    const execution: PendingExecution = { onData: options.onData, signal: options.signal, resolve, reject };
    execution.abortHandler = () => reject(new Error("backend stopped"));
    if (options.signal?.aborted) execution.abortHandler();
    else options.signal?.addEventListener("abort", execution.abortHandler, { once: true });
    this.pending.push(execution);
  }));

  complete(index: number, exitCode = 0, output = ""): void {
    const execution = this.pending[index]!;
    if (output) execution.onData(Buffer.from(output));
    if (execution.abortHandler) execution.signal?.removeEventListener("abort", execution.abortHandler);
    execution.resolve({ exitCode });
  }
}

const registries: BackgroundTaskRegistry[] = [];

afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.shutdown()));
  vi.restoreAllMocks();
});

function setup(idle = true) {
  const operations = new FakeOperations();
  const notifications: CompletionNotice[] = [];
  const registry = new BackgroundTaskRegistry({
    operations,
    isParentIdle: () => idle,
    deliverCompletion: (notice) => notifications.push(notice),
  });
  registries.push(registry);
  return { operations, notifications, registry };
}

async function nextTurn(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("BackgroundTaskRegistry", () => {
  test("publishes one completion for a fixed multi-task batch", async () => {
    const { operations, notifications, registry } = setup();
    const batch = registry.runBatch([
      { name: "First", command: "first", cwd: "/repo" },
      { name: "Second", command: "second", cwd: "/repo" },
    ]);

    operations.complete(0, 0, "first done\n");
    await nextTurn();
    expect(notifications).toEqual([]);

    operations.complete(1, 17, "second failed\n");
    await nextTurn();

    expect(batch.id).toBe("bg-batch-001");
    expect(batch.tasks.map((task) => task.id)).toEqual(["bg-001", "bg-002"]);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      batchId: "bg-batch-001",
      tasks: [
        { id: "bg-001", status: "completed" },
        { id: "bg-002", status: "failed", error: "Command exited with code 17." },
      ],
    });
  });

  test("a one-task dispatch is still one batch", async () => {
    const { operations, notifications, registry } = setup();
    registry.runBatch([{ name: "Only", command: "only", cwd: "/repo" }]);
    operations.complete(0);
    await nextTurn();

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.tasks).toHaveLength(1);
  });

  test("defers a complete batch while the parent is active", async () => {
    const { operations, notifications, registry } = setup(false);
    registry.runBatch([
      { name: "First", command: "first", cwd: "/repo" },
      { name: "Second", command: "second", cwd: "/repo" },
    ]);
    operations.complete(0);
    operations.complete(1);
    await nextTurn();
    expect(notifications).toEqual([]);

    registry.flushCompletions();
    expect(notifications).toHaveLength(1);
  });

  test("retries failed completion delivery on flush", async () => {
    const operations = new FakeOperations();
    const notifications: CompletionNotice[] = [];
    let fail = true;
    const registry = new BackgroundTaskRegistry({
      operations,
      deliverCompletion(notice) {
        if (fail) throw new Error("parent unavailable");
        notifications.push(notice);
      },
    });
    registries.push(registry);
    registry.runBatch([{ name: "Only", command: "only", cwd: "/repo" }]);
    operations.complete(0);
    await nextTurn();
    expect(notifications).toEqual([]);

    fail = false;
    registry.flushCompletions();
    expect(notifications).toHaveLength(1);
  });

  test("captures output for individual log inspection", async () => {
    const { operations, registry } = setup();
    const batch = registry.runBatch([{ name: "Output", command: "output", cwd: "/repo" }]);
    operations.complete(0, 0, "captured\n");
    await nextTurn();

    expect(registry.logs(batch.tasks[0]!.id).content).toBe("captured\n");
  });

  test("kill settles one member without completing an unfinished batch", async () => {
    const { operations, notifications, registry } = setup();
    const batch = registry.runBatch([
      { name: "Server", command: "serve", cwd: "/repo" },
      { name: "Worker", command: "work", cwd: "/repo" },
    ]);

    const killed = await registry.kill(batch.tasks[0]!.id);
    expect(killed.status).toBe("killed");
    expect(notifications).toEqual([]);

    operations.complete(1);
    await nextTurn();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.tasks[0]?.status).toBe("killed");
  });

  test("validates the complete batch before launching any task", () => {
    const { operations, registry } = setup();
    expect(() => registry.runBatch([
      { name: "Valid", command: "true", cwd: "/repo" },
      { name: "", command: "false", cwd: "/repo" },
    ])).toThrow("Task name must not be empty");
    expect(operations.exec).not.toHaveBeenCalled();
  });

  test("rejects a batch beyond the active task limit", () => {
    const { registry } = setup();
    registry.runBatch(Array.from({ length: MAX_ACTIVE_TASKS }, (_, index) => ({
      name: `Task ${index}`,
      command: "sleep",
      cwd: "/repo",
    })));
    expect(() => registry.runBatch([{ name: "Excess", command: "sleep", cwd: "/repo" }]))
      .toThrow(`At most ${MAX_ACTIVE_TASKS}`);
  });

  test("shutdown kills active tasks without completion notifications", async () => {
    const { notifications, registry } = setup();
    registry.runBatch([{ name: "Server", command: "serve", cwd: "/repo" }]);
    await registry.shutdown();

    expect(registry.list()).toEqual([]);
    expect(notifications).toEqual([]);
  });

  test("unknown task IDs fail clearly", () => {
    const { registry } = setup();
    expect(() => registry.get("bg-999")).toThrow("Unknown background task");
  });
});
