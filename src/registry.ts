import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { TaskOutput, type OutputSnapshot } from "./output.js";

export const MAX_ACTIVE_TASKS = 8;
export const MAX_RETAINED_TASKS = 32;
const SHUTDOWN_WAIT_MS = 2_000;
const KILL_WAIT_MS = 5_000;

export type TaskStatus =
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "killed";

export interface TaskView {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: TaskStatus;
  readonly createdAt: number;
  readonly startedAt?: number;
  readonly completedAt?: number;
  readonly timeoutSeconds?: number;
  readonly exitCode?: number | null;
  readonly error?: string;
}

export interface RunTaskInput {
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly timeoutSeconds?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RunBatchResult {
  readonly id: string;
  readonly tasks: readonly TaskView[];
}

export interface CompletionTaskNotice {
  readonly id: string;
  readonly name: string;
  readonly status: TaskStatus;
  readonly error?: string;
  readonly logsAvailable: boolean;
}

export interface CompletionNotice {
  readonly batchId: string;
  readonly tasks: readonly CompletionTaskNotice[];
}

export type CompletionSink = (notice: CompletionNotice) => void;

export interface BackgroundTaskRegistryOptions {
  readonly operations: BashOperations;
  readonly isParentIdle?: () => boolean;
  readonly deliverCompletion?: CompletionSink;
  readonly onTasksChanged?: () => void;
}

type TerminationReason = "user" | "shutdown" | "timeout";
type DeliveryState = "open" | "pending" | "sent";

interface BatchRecord {
  readonly id: string;
  readonly taskIds: string[];
  readonly results: Map<string, CompletionTaskNotice>;
  deliveryState: DeliveryState;
}

interface TaskRecord {
  readonly id: string;
  readonly batchId: string;
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly createdAt: number;
  readonly timeoutSeconds?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly controller: AbortController;
  readonly output: TaskOutput;
  readonly completion: Promise<TaskRecord>;
  readonly resolveCompletion: (task: TaskRecord) => void;
  status: TaskStatus;
  startedAt?: number;
  completedAt?: number;
  exitCode?: number | null;
  error?: string;
  terminationReason?: TerminationReason;
  finalizing: boolean;
}

function isTerminal(status: TaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "timed_out" || status === "killed";
}

function validateTimeout(timeoutSeconds: number | undefined): void {
  if (timeoutSeconds === undefined) return;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new Error("timeoutSeconds must be a positive finite number.");
  }
}

function validateTask(input: RunTaskInput): void {
  validateTimeout(input.timeoutSeconds);
  if (!input.name.trim()) throw new Error("Task name must not be empty.");
  if (!input.command.trim()) throw new Error("Command must not be empty.");
}

export class BackgroundTaskRegistry {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly batches = new Map<string, BatchRecord>();
  private readonly pendingCompletions = new Map<string, CompletionNotice>();
  private readonly cleanup = new Set<Promise<void>>();
  private readonly operations: BashOperations;
  private readonly isParentIdle: () => boolean;
  private readonly deliverCompletion: CompletionSink;
  private readonly onTasksChanged?: () => void;
  private nextTaskId = 1;
  private nextBatchId = 1;
  private shuttingDown = false;

  constructor(options: BackgroundTaskRegistryOptions) {
    this.operations = options.operations;
    this.isParentIdle = options.isParentIdle ?? (() => true);
    this.deliverCompletion = options.deliverCompletion ?? (() => undefined);
    this.onTasksChanged = options.onTasksChanged;
  }

  runBatch(inputs: readonly RunTaskInput[]): RunBatchResult {
    if (this.shuttingDown) throw new Error("Background task manager is shutting down.");
    if (inputs.length === 0) throw new Error("At least one background task is required.");
    for (const input of inputs) validateTask(input);
    if (this.activeTasks().length + inputs.length > MAX_ACTIVE_TASKS) {
      throw new Error(`At most ${MAX_ACTIVE_TASKS} background tasks may run at once.`);
    }

    const batch: BatchRecord = {
      id: `bg-batch-${String(this.nextBatchId).padStart(3, "0")}`,
      taskIds: [],
      results: new Map(),
      deliveryState: "open",
    };
    this.nextBatchId += 1;
    this.batches.set(batch.id, batch);

    const records = inputs.map((input) => this.createTask(input, batch.id));
    batch.taskIds.push(...records.map((task) => task.id));
    for (const task of records) void this.execute(task);
    this.notifyTasksChanged();
    return { id: batch.id, tasks: records.map((task) => this.view(task)) };
  }

  list(): readonly TaskView[] {
    return [...this.tasks.values()]
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((task) => this.view(task));
  }

  get(taskId: string): TaskView {
    return this.view(this.requireTask(taskId));
  }

  logs(taskId: string): OutputSnapshot {
    return this.requireTask(taskId).output.snapshot({ persistIfTruncated: true });
  }

  flushCompletions(): void {
    if (this.shuttingDown) return;
    for (const notice of [...this.pendingCompletions.values()]) this.deliver(notice);
    this.prune();
  }

  async kill(taskId: string, signal?: AbortSignal): Promise<TaskView> {
    const task = this.requireTask(taskId);
    if (isTerminal(task.status)) return this.view(task);

    this.requestTermination(task, "user");
    const completed = await this.waitForKill(task, signal);
    this.prune();
    return this.view(completed);
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    const active = this.activeTasks();
    for (const task of active) this.requestTermination(task, "shutdown");

    await Promise.race([
      Promise.allSettled(active.map((task) => task.completion)),
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS)),
    ]);
    await Promise.allSettled([...this.tasks.values()].map((task) => task.output.dispose()));
    await Promise.allSettled([...this.cleanup]);
    this.pendingCompletions.clear();
    this.batches.clear();
    this.tasks.clear();
    this.notifyTasksChanged();
  }

  private createTask(input: RunTaskInput, batchId: string): TaskRecord {
    const id = `bg-${String(this.nextTaskId).padStart(3, "0")}`;
    this.nextTaskId += 1;
    let resolveCompletion!: (task: TaskRecord) => void;
    const completion = new Promise<TaskRecord>((resolve) => {
      resolveCompletion = resolve;
    });
    const task: TaskRecord = {
      id,
      batchId,
      name: input.name.trim(),
      command: input.command,
      cwd: input.cwd,
      createdAt: Date.now(),
      ...(input.timeoutSeconds === undefined ? {} : { timeoutSeconds: input.timeoutSeconds }),
      ...(input.env === undefined ? {} : { env: input.env }),
      controller: new AbortController(),
      output: new TaskOutput(),
      completion,
      resolveCompletion,
      status: "starting",
      finalizing: false,
    };
    this.tasks.set(id, task);
    return task;
  }

  private async execute(task: TaskRecord): Promise<void> {
    task.status = "running";
    task.startedAt = Date.now();
    const timeoutHandle = task.timeoutSeconds === undefined
      ? undefined
      : setTimeout(() => this.requestTermination(task, "timeout"), task.timeoutSeconds * 1_000);
    let nextStatus: TaskStatus;
    let nextError: string | undefined;
    try {
      const result = await this.operations.exec(task.command, task.cwd, {
        onData: (data) => task.output.append(data),
        signal: task.controller.signal,
        ...(task.env === undefined ? {} : { env: task.env }),
      });
      task.exitCode = result.exitCode;
      if (result.exitCode === 0) {
        nextStatus = "completed";
      } else {
        nextStatus = "failed";
        nextError = result.exitCode === null
          ? "Command ended without an exit code."
          : `Command exited with code ${result.exitCode}.`;
      }
    } catch (error) {
      nextStatus = "failed";
      nextError = error instanceof Error ? error.message : String(error);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      task.finalizing = true;
      task.output.finish();
      await task.output.close();
      if (task.terminationReason === "timeout") {
        nextStatus = "timed_out";
        nextError = `Command timed out after ${task.timeoutSeconds} seconds.`;
      } else if (task.terminationReason) {
        nextStatus = "killed";
        nextError = task.terminationReason === "shutdown"
          ? "Killed during Pi session shutdown or reload."
          : "Killed by bg_kill.";
      }
      task.status = nextStatus!;
      task.error = nextError;
      task.completedAt = Date.now();
      this.notifyTasksChanged();
      task.resolveCompletion(task);
      this.notifyBatchIfComplete(task);
      this.prune();
    }
  }

  private waitForKill(task: TaskRecord, signal?: AbortSignal): Promise<TaskRecord> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (operation: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        operation();
      };
      const abort = () => finish(() => reject(new Error("Background kill was cancelled. The task remains inspectable.")));
      const timer = setTimeout(() => finish(() => reject(new Error(
        `Background task ${task.id} did not settle within ${KILL_WAIT_MS / 1_000} seconds after cancellation. It remains inspectable.`,
      ))), KILL_WAIT_MS);

      if (signal?.aborted) abort();
      else {
        signal?.addEventListener("abort", abort, { once: true });
        void task.completion.then((completed) => finish(() => resolve(completed)));
      }
    });
  }

  private requestTermination(task: TaskRecord, reason: TerminationReason): void {
    if (task.finalizing || task.terminationReason) return;
    task.terminationReason = reason;
    task.controller.abort();
  }

  private notifyBatchIfComplete(task: TaskRecord): void {
    const batch = this.batches.get(task.batchId);
    if (!batch || batch.deliveryState === "sent" || this.shuttingDown) return;
    batch.results.set(task.id, {
      id: task.id,
      name: task.name,
      status: task.status,
      ...(task.error === undefined ? {} : { error: task.error }),
      logsAvailable: true,
    });
    if (batch.results.size !== batch.taskIds.length) return;
    const notice = this.notice(batch);
    if (!this.isParentIdle()) {
      batch.deliveryState = "pending";
      this.pendingCompletions.set(batch.id, notice);
      return;
    }
    this.deliver(notice);
  }

  private notice(batch: BatchRecord): CompletionNotice {
    return {
      batchId: batch.id,
      tasks: batch.taskIds.map((id) => batch.results.get(id)!),
    };
  }

  private deliver(notice: CompletionNotice): void {
    try {
      this.deliverCompletion(notice);
      this.pendingCompletions.delete(notice.batchId);
      const batch = this.batches.get(notice.batchId);
      if (batch) batch.deliveryState = "sent";
    } catch {
      this.pendingCompletions.set(notice.batchId, notice);
      const batch = this.batches.get(notice.batchId);
      if (batch) batch.deliveryState = "pending";
    }
  }

  private activeTasks(): TaskRecord[] {
    return [...this.tasks.values()].filter((task) => !isTerminal(task.status));
  }

  private notifyTasksChanged(): void {
    try {
      this.onTasksChanged?.();
    } catch {
      // Task lifecycle does not depend on presentation updates.
    }
  }

  private requireTask(taskId: string): TaskRecord {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Unknown background task: ${taskId}`);
    return task;
  }

  private view(task: TaskRecord): TaskView {
    return {
      id: task.id,
      name: task.name,
      command: task.command,
      cwd: task.cwd,
      status: task.status,
      createdAt: task.createdAt,
      ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
      ...(task.completedAt === undefined ? {} : { completedAt: task.completedAt }),
      ...(task.timeoutSeconds === undefined ? {} : { timeoutSeconds: task.timeoutSeconds }),
      ...(task.exitCode === undefined ? {} : { exitCode: task.exitCode }),
      ...(task.error === undefined ? {} : { error: task.error }),
    };
  }

  private prune(): void {
    const terminal = [...this.tasks.values()]
      .filter((task) => isTerminal(task.status))
      .sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0));
    const excess = Math.max(0, terminal.length - MAX_RETAINED_TASKS);
    for (const task of terminal.slice(0, excess)) {
      this.tasks.delete(task.id);
      const batch = this.batches.get(task.batchId);
      const member = batch?.results.get(task.id);
      if (batch && member) batch.results.set(task.id, { ...member, logsAvailable: false });
      const pending = batch && this.pendingCompletions.get(batch.id);
      if (pending) this.pendingCompletions.set(batch.id, this.notice(batch));
      this.scheduleCleanup(task.output.dispose());
    }
    for (const [id, batch] of this.batches) {
      if (batch.deliveryState === "sent" && batch.taskIds.every((taskId) => !this.tasks.has(taskId))) {
        this.batches.delete(id);
      }
    }
  }

  private scheduleCleanup(operation: Promise<void>): void {
    const cleanup = operation.catch(() => undefined);
    this.cleanup.add(cleanup);
    void cleanup.then(() => this.cleanup.delete(cleanup));
  }
}
