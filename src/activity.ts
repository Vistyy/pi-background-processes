import type { TaskView } from "./registry.js";

export const HERDR_ACTIVITY_EVENT = "herdr:activity";
export const HERDR_ACTIVITY_SNAPSHOT_REQUEST_EVENT = "herdr:activity_snapshot_request";
export const HERDR_ACTIVITY_SNAPSHOT_EVENT = "herdr:activity_snapshot";
export const HERDR_ACTIVITY_SOURCE = "pi-background-processes";
export const MAX_HERDR_ACTIVITY_FIELD_LENGTH = 80;

export interface HerdrActivityUpdate {
  readonly source: typeof HERDR_ACTIVITY_SOURCE;
  readonly workKey: string;
  readonly active: boolean;
  readonly message?: string;
  readonly seq: number;
}

export interface HerdrActivitySnapshotActivity {
  readonly workKey: string;
  readonly message?: string;
}

export interface HerdrActivitySnapshot {
  readonly source: typeof HERDR_ACTIVITY_SOURCE;
  readonly activities: readonly HerdrActivitySnapshotActivity[];
  readonly seq: number;
}

export interface HerdrActivityEvents {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): (() => void) | void;
}

interface HerdrActivityPublisher {
  publish(tasks: readonly TaskView[]): void;
  clear(): void;
  snapshot(tasks: readonly TaskView[]): void;
}

type SequenceState = { value: number };
const sequenceStateKey = Symbol.for("pi-background-processes.herdr-activity-seq.v1");

function sequenceState(): SequenceState {
  const globalWithState = globalThis as typeof globalThis & { [key: symbol]: SequenceState | undefined };
  return globalWithState[sequenceStateKey] ??= { value: Date.now() * 1_000 };
}

function nextSequence(): number {
  const state = sequenceState();
  state.value = Math.max(state.value + 1, Date.now() * 1_000);
  return state.value;
}

function bounded(value: string): string {
  return value.length <= MAX_HERDR_ACTIVITY_FIELD_LENGTH
    ? value
    : `${value.slice(0, MAX_HERDR_ACTIVITY_FIELD_LENGTH - 3)}...`;
}

function workKey(task: TaskView): string {
  const prefix = `${HERDR_ACTIVITY_SOURCE}:`;
  return bounded(task.id.startsWith(prefix) ? task.id.slice(prefix.length) : task.id);
}

function active(task: TaskView): boolean {
  return task.status === "starting" || task.status === "running";
}

function message(task: TaskView): string {
  return bounded(task.name);
}

function isSnapshotRequestForThisSource(data: unknown): boolean {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return true;
  const source = (data as { source?: unknown }).source;
  return source === undefined || source === HERDR_ACTIVITY_SOURCE;
}

/**
 * Publishes per-process changes and authoritative snapshots through the generic
 * Herdr event seam. Sequence state is shared across module instances so reloads
 * cannot create a lower sequence for this source.
 */
export function createHerdrActivityPublisher(events: HerdrActivityEvents): HerdrActivityPublisher {
  const published = new Map<string, string>();
  let currentTasks: readonly TaskView[] = [];

  const emitUpdate = (taskKey: string, isActive: boolean, taskMessage?: string): void => {
    const update: HerdrActivityUpdate = {
      source: HERDR_ACTIVITY_SOURCE,
      workKey: taskKey,
      active: isActive,
      ...(taskMessage === undefined ? {} : { message: taskMessage }),
      seq: nextSequence(),
    };
    events.emit(HERDR_ACTIVITY_EVENT, update);
  };

  const emitSnapshot = (tasks: readonly TaskView[]): void => {
    const activities = tasks
      .filter(active)
      .map((task) => ({ workKey: workKey(task), message: message(task) }))
      .sort((left, right) => left.workKey.localeCompare(right.workKey));
    const snapshot: HerdrActivitySnapshot = {
      source: HERDR_ACTIVITY_SOURCE,
      activities,
      seq: nextSequence(),
    };
    events.emit(HERDR_ACTIVITY_SNAPSHOT_EVENT, snapshot);
  };

  const publisher: HerdrActivityPublisher = {
    publish(tasks) {
      currentTasks = [...tasks];
      const next = new Map<string, string>();
      for (const task of tasks) {
        const key = workKey(task);
        if (!active(task)) continue;
        const taskMessage = message(task);
        next.set(key, taskMessage);
        if (published.get(key) !== taskMessage) emitUpdate(key, true, taskMessage);
      }
      for (const key of published.keys()) {
        if (!next.has(key)) emitUpdate(key, false);
      }
      published.clear();
      for (const [key, taskMessage] of next) published.set(key, taskMessage);
    },
    clear() {
      for (const key of published.keys()) emitUpdate(key, false);
      published.clear();
      currentTasks = [];
      emitSnapshot([]);
    },
    snapshot(tasks) {
      currentTasks = [...tasks];
      emitSnapshot(currentTasks);
    },
  };

  events.on(HERDR_ACTIVITY_SNAPSHOT_REQUEST_EVENT, (data) => {
    if (isSnapshotRequestForThisSource(data)) emitSnapshot(currentTasks);
  });

  return publisher;
}
