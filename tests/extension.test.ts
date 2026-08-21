import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BashOperations, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import { registerBackgroundProcesses } from "../src/index.js";

interface PendingExecution {
  readonly onData: (data: Buffer) => void;
  readonly signal?: AbortSignal;
  readonly resolve: (result: { exitCode: number | null }) => void;
  readonly reject: (error: Error) => void;
}

class FakeOperations implements BashOperations {
  readonly pending: PendingExecution[] = [];

  async exec(
    _command: string,
    _cwd: string,
    options: Parameters<BashOperations["exec"]>[2],
  ): Promise<{ exitCode: number | null }> {
    return new Promise((resolve, reject) => {
      const pending = { onData: options.onData, signal: options.signal, resolve, reject };
      if (options.signal?.aborted) reject(new Error("aborted"));
      else options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      this.pending.push(pending);
    });
  }

  complete(index: number, output = "done\n", exitCode = 0): void {
    const pending = this.pending[index]!;
    pending.onData(Buffer.from(output));
    pending.resolve({ exitCode });
  }
}

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

function setup() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const sentMessages: Array<{ message: any; options: any }> = [];
  const api = {
    registerTool: vi.fn((tool: any) => tools.set(tool.name, tool)),
    registerCommand: vi.fn((name: string, command: any) => commands.set(name, command)),
    on: vi.fn((event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler)),
    sendMessage: vi.fn((message: any, options: any) => sentMessages.push({ message, options })),
  } as unknown as ExtensionAPI;
  const operations = new FakeOperations();
  registerBackgroundProcesses(api, operations);
  return { commands, handlers, operations, sentMessages, tools };
}

function context(cwd: string, idle = true) {
  const ui = { notify: vi.fn(), setWidget: vi.fn() };
  return {
    ctx: {
      cwd,
      isIdle: () => idle,
      model: { provider: "openai-codex", id: "gpt-test" },
      thinkingLevel: "high",
      sessionManager: {
        getSessionId: () => "session-1",
        getSessionFile: () => "/tmp/session.jsonl",
      },
      ui,
    },
    ui,
  };
}

async function execute(tool: any, params: unknown, ctx: unknown, signal?: AbortSignal) {
  return tool.execute("call-1", params, signal, undefined, ctx);
}

async function nextTurn(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("background process extension", () => {
  test("registers the batch lifecycle without a wait tool", () => {
    const { commands, handlers, tools } = setup();

    expect([...tools.keys()]).toEqual(["bg_run", "bg_status", "bg_logs", "bg_kill"]);
    expect([...commands.keys()]).toEqual(["ps"]);
    expect([...handlers.keys()]).toEqual(["agent_settled", "session_shutdown"]);
    expect(tools.get("bg_run").parameters.properties.tasks.minItems).toBe(1);
    expect(tools.get("bg_run").description).toContain("one completion follow-up");
  });

  test("launches one fixed batch and sends one follow-up", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-bg-extension-"));
    temporaryDirectories.push(root);
    const { operations, sentMessages, tools } = setup();
    const { ctx } = context(root);

    const launched = await execute(tools.get("bg_run"), { tasks: [
      { name: "First", command: "first" },
      { name: "Second", command: "second" },
    ] }, ctx);
    expect(launched.content[0].text).toBe('Started bg-batch-001: bg-001 "First", bg-002 "Second".');

    operations.complete(0);
    await nextTurn();
    expect(sentMessages).toEqual([]);
    operations.complete(1, "failed\n", 2);
    await nextTurn();

    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({
      message: {
        content: [
          "Background batch bg-batch-001 settled.",
          'bg-001 "First": completed',
          'bg-002 "Second": failed - Command exited with code 2.',
          "Use bg_logs with a task ID for captured output.",
        ].join("\n"),
        details: {
          batchId: "bg-batch-001",
          tasks: [{ id: "bg-001", status: "completed" }, { id: "bg-002", status: "failed" }],
        },
      },
      options: { deliverAs: "followUp", triggerTurn: true },
    });
  });

  test("defers the one batch follow-up until the parent settles", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-bg-extension-"));
    temporaryDirectories.push(root);
    const { handlers, operations, sentMessages, tools } = setup();
    const { ctx } = context(root, false);

    await execute(tools.get("bg_run"), { tasks: [{ name: "Submit", command: "submit" }] }, ctx);
    operations.complete(0);
    await nextTurn();
    expect(sentMessages).toEqual([]);

    await handlers.get("agent_settled")?.({}, ctx);
    expect(sentMessages).toHaveLength(1);
  });

  test("shows one status line while tasks run and clears it after the batch", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-bg-extension-"));
    temporaryDirectories.push(root);
    const { operations, tools } = setup();
    const { ctx, ui } = context(root);

    await execute(tools.get("bg_run"), { tasks: [{ name: "Tests", command: "test" }] }, ctx);
    expect(ui.setWidget).toHaveBeenLastCalledWith(
      "pi-background-processes",
      ["Processes: Tests"],
      { placement: "aboveEditor" },
    );
    operations.complete(0);
    await nextTurn();
    expect(ui.setWidget).toHaveBeenLastCalledWith("pi-background-processes", undefined);
  });

  test("logs, status, kill, and /ps retain their direct operations", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-bg-extension-"));
    temporaryDirectories.push(root);
    const { commands, operations, tools } = setup();
    const { ctx, ui } = context(root);

    await execute(tools.get("bg_run"), { tasks: [{ name: "Output", command: "output" }] }, ctx);
    operations.complete(0, "captured\n");
    await nextTurn();
    const logs = await execute(tools.get("bg_logs"), { taskId: "bg-001" }, ctx);
    expect(logs.content[0].text).toContain("captured");

    await execute(tools.get("bg_run"), { tasks: [{ name: "Server", command: "serve" }] }, ctx);
    const status = await execute(tools.get("bg_status"), {}, ctx);
    const killed = await execute(tools.get("bg_kill"), { taskId: "bg-002" }, ctx);
    await commands.get("ps").handler("", ctx);

    expect(status.content[0].text).toContain("bg-002 running");
    expect(killed.content[0].text).toContain("bg-002 killed");
    expect(ui.notify).toHaveBeenCalled();
  });

  test("does not create bookkeeping files in the working directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-bg-project-"));
    temporaryDirectories.push(root);
    const { operations, tools } = setup();
    const { ctx } = context(root);
    await execute(tools.get("bg_run"), { tasks: [{ name: "Submit", command: "submit" }] }, ctx);
    operations.complete(0);
    await nextTurn();
    expect(await readdir(root)).toEqual([]);
  });

  test("session shutdown cancels active work without a follow-up", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-bg-extension-"));
    temporaryDirectories.push(root);
    const { handlers, operations, sentMessages, tools } = setup();
    const { ctx } = context(root);
    await execute(tools.get("bg_run"), { tasks: [{ name: "Server", command: "serve" }] }, ctx);
    await handlers.get("session_shutdown")?.({}, ctx);

    expect(operations.pending[0]?.signal?.aborted).toBe(true);
    expect(sentMessages).toEqual([]);
  });
});
