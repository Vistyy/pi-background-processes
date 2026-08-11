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

export interface WaitInput {
  readonly taskIds?: readonly string[];
  readonly timeoutSeconds?: number;
  readonly signal?: AbortSignal;
}

export interface WaitResult {
  readonly tasks: readonly TaskView[];
  readonly outputs: readonly { readonly taskId: string; readonly output: OutputSnapshot }[];
  readonly timedOut: boolean;
}

export interface CompletionNotice {
  readonly id: string;
  readonly name: string;
  readonly status: TaskStatus;
  readonly error?: string;
  readonly logsAvailable: boolean;
}

export type CompletionSink = (notice: CompletionNotice) => void;

export interface BackgroundTaskRegistryOptions {
  readonly operations: BashOperations;
  readonly isParentIdle?: () => boolean;
  readonly deliverCompletion?: CompletionSink;
  readonly onTasksChanged?: () => void;
}

type TerminationReason = "user" | "shutdown" | "timeout";
type CompletionState = "none" | "pending" | "sent" | "claimed";

interface TaskRecord {
  readonly id: string;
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
  waitClaims: number;
  completionState: CompletionState;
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

export class BackgroundTaskRegistry {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly pendingCompletions = new Map<string, CompletionNotice>();
  private readonly cleanup = new Set<Promise<void>>();
  private readonly operations: BashOperations;
  private readonly isParentIdle: () => boolean;
  private readonly deliverCompletion: CompletionSink;
  private readonly onTasksChanged?: () => void;
  private nextId = 1;
  private shuttingDown = false;

  constructor(options: BackgroundTaskRegistryOptions) {
    this.operations = options.operations;
    this.isParentIdle = options.isParentIdle ?? (() => true);
    this.deliverCompletion = options.deliverCompletion ?? (() => undefined);
    this.onTasksChanged = options.onTasksChanged;
  }

  run(input: RunTaskInput): TaskView {
    if (this.shuttingDown) throw new Error("Background task manager is shutting down.");
    validateTimeout(input.timeoutSeconds);
    if (!input.name.trim()) throw new Error("Task name must not be empty.");
    if (!input.command.trim()) throw new Error("Command must not be empty.");
    if (this.activeTasks().length >= MAX_ACTIVE_TASKS) {
      throw new Error(`At most ${MAX_ACTIVE_TASKS} background tasks may run at once.`);
    }

    const id = `bg-${String(this.nextId).padStart(3, "0")}`;
    this.nextId += 1;
    let resolveCompletion!: (task: TaskRecord) => void;
    const completion = new Promise<TaskRecord>((resolve) => {
      resolveCompletion = resolve;
    });
    const task: TaskRecord = {
      id,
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
      waitClaims: 0,
      completionState: "none",
    };
    this.tasks.set(id, task);
    void this.execute(task);
    this.notifyTasksChanged();
    return this.view(task);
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
    for (const notice of this.pendingCompletions.values()) this.deliver(notice);
    this.prune();
  }

  async kill(taskId: string, signal?: AbortSignal): Promise<TaskView> {
    const task = this.requireTask(taskId);
    if (isTerminal(task.status)) {
      this.claimCompletion(task);
      return this.view(task);
    }

    task.waitClaims += 1;
    let claimed = false;
    try {
      this.requestTermination(task, "user");
      const completed = await this.waitForKill(task, signal);
      this.claimCompletion(completed);
      claimed = true;
      return this.view(completed);
    } finally {
      task.waitClaims = Math.max(0, task.waitClaims - 1);
      if (!claimed) {
        if (isTerminal(task.status)) this.notifyIfEligible(task);
        else void task.completion.then((completed) => this.notifyIfEligible(completed));
      }
      this.prune();
    }
  }

  async wait(input: WaitInput): Promise<WaitResult> {
    validateTimeout(input.timeoutSeconds);
    const requestedIds = [...new Set(input.taskIds?.filter(Boolean) ?? [])];
    const selected = requestedIds.length > 0
      ? requestedIds.map((id) => this.requireTask(id))
      : this.activeTasks();

    if (selected.length === 0) return { tasks: [], outputs: [], timedOut: false };

    const priorStates = new Map(selected.map((task) => [task.id, task.completionState]));
    for (const task of selected) {
      task.waitClaims += 1;
      if (task.completionState === "pending") {
        this.pendingCompletions.delete(task.id);
        task.completionState = "none";
      }
    }
    const pending = selected.filter((task) => !isTerminal(task.status));

    let timedOut = false;
    let cancelled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;
    try {
      if (pending.length > 0) {
        const completions = Promise.all(pending.map((task) => task.completion)).then(() => "completed" as const);
        const outcomes: Array<Promise<"completed" | "timed_out" | "aborted">> = [completions];
        if (input.timeoutSeconds !== undefined) {
          outcomes.push(new Promise((resolve) => {
            timeoutHandle = setTimeout(() => resolve("timed_out"), input.timeoutSeconds! * 1_000);
          }));
        }
        if (input.signal) {
          outcomes.push(new Promise((resolve) => {
            abortHandler = () => resolve("aborted");
            if (input.signal!.aborted) abortHandler();
            else input.signal!.addEventListener("abort", abortHandler, { once: true });
          }));
        }
        const outcome = await Promise.race(outcomes);
        if (outcome === "aborted") {
          cancelled = true;
          throw new Error("Background wait was cancelled. Tasks continue running.");
        }
        timedOut = outcome === "timed_out";
      }

      for (const task of selected) {
        if (isTerminal(task.status)) this.claimCompletion(task);
      }
      return {
        tasks: selected.map((task) => this.view(task)),
        outputs: selected.map((task) => ({
          taskId: task.id,
          output: task.output.snapshot({ persistIfTruncated: true }),
        })),
        timedOut,
      };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (input.signal && abortHandler) input.signal.removeEventListener("abort", abortHandler);
      for (const task of selected) task.waitClaims = Math.max(0, task.waitClaims - 1);
      if (cancelled) {
        for (const task of selected) {
          const prior = priorStates.get(task.id)!;
          if (prior === "pending") {
            if (task.completionState !== "claimed" && task.completionState !== "sent") {
              this.queueCompletion(task, true);
            }
          } else if (prior === "claimed" || prior === "sent") task.completionState = prior;
          else this.notifyIfEligible(task);
        }
      }
      this.prune();
    }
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
    this.tasks.clear();
    this.notifyTasksChanged();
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
      const message = error instanceof Error ? error.message : String(error);
      nextStatus = "failed";
      nextError = message;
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
      this.notifyIfEligible(task);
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

  private claimCompletion(task: TaskRecord): void {
    this.pendingCompletions.delete(task.id);
    if (task.completionState !== "sent") task.completionState = "claimed";
  }

  private notifyIfEligible(task: TaskRecord): void {
    if (
      this.shuttingDown
      || !isTerminal(task.status)
      || task.waitClaims > 0
      || task.completionState === "sent"
      || task.completionState === "claimed"
    ) return;
    if (!this.isParentIdle()) {
      this.queueCompletion(task, true);
      return;
    }
    this.deliver(this.notice(task, true));
  }

  private queueCompletion(task: TaskRecord, logsAvailable: boolean): void {
    task.completionState = "pending";
    this.pendingCompletions.set(task.id, this.notice(task, logsAvailable));
  }

  private notice(task: TaskRecord, logsAvailable: boolean): CompletionNotice {
    return {
      id: task.id,
      name: task.name,
      status: task.status,
      ...(task.error === undefined ? {} : { error: task.error }),
      logsAvailable,
    };
  }

  private deliver(notice: CompletionNotice): void {
    try {
      this.deliverCompletion(notice);
      this.pendingCompletions.delete(notice.id);
      const task = this.tasks.get(notice.id);
      if (task) task.completionState = "sent";
    } catch {
      this.pendingCompletions.set(notice.id, notice);
      const task = this.tasks.get(notice.id);
      if (task) task.completionState = "pending";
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
      .filter((task) => isTerminal(task.status) && task.waitClaims === 0)
      .sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0));
    const excess = Math.max(0, terminal.length - MAX_RETAINED_TASKS);
    for (const task of terminal.slice(0, excess)) {
      this.tasks.delete(task.id);
      const pending = this.pendingCompletions.get(task.id);
      if (pending) this.pendingCompletions.set(task.id, { ...pending, logsAvailable: false });
      this.scheduleCleanup(task.output.dispose());
    }
  }

  private scheduleCleanup(operation: Promise<void>): void {
    const cleanup = operation.catch(() => undefined);
    this.cleanup.add(cleanup);
    void cleanup.then(() => this.cleanup.delete(cleanup));
  }
}
