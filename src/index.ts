import {
  createLocalBashOperations,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  type BashOperations,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  BackgroundTaskRegistry,
  MAX_ACTIVE_TASKS,
  MAX_RETAINED_TASKS,
  type CompletionNotice,
} from "./registry.js";
import {
  activeTaskLine,
  outputText,
  taskList,
  taskSummary,
  waitText,
} from "./presentation.js";
import {
  runSchema,
  statusSchema,
  taskIdSchema,
  waitSchema,
} from "./tool-parameters.js";
import { createHerdrActivityPublisher } from "./activity.js";

export {
  HERDR_ACTIVITY_EVENT,
  HERDR_ACTIVITY_SNAPSHOT_EVENT,
  HERDR_ACTIVITY_SNAPSHOT_REQUEST_EVENT,
  HERDR_ACTIVITY_SOURCE,
  MAX_HERDR_ACTIVITY_FIELD_LENGTH,
  createHerdrActivityPublisher,
  type HerdrActivityEvents,
  type HerdrActivitySnapshot,
  type HerdrActivitySnapshotActivity,
  type HerdrActivityUpdate,
} from "./activity.js";

const completionMessageType = "pi-background-process-completion";
const statusWidgetKey = "pi-background-processes";

function sessionEnvironment(ctx: ExtensionContext): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;

  env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (sessionFile) env.PI_SESSION_FILE = sessionFile;
  if (ctx.model) {
    env.PI_PROVIDER = ctx.model.provider;
    env.PI_MODEL = ctx.model.id;
  }
  if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  return env;
}

function textResult(text: string, details: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

export function registerBackgroundProcesses(pi: ExtensionAPI, operations: BashOperations): void {
  let context: ExtensionContext | undefined;
  let ui: ExtensionContext["ui"] | undefined;
  const activityPublisher = createHerdrActivityPublisher(pi.events);
  let registry!: BackgroundTaskRegistry;
  const publishActivity = () => activityPublisher.publish(registry.list());
  const updateStatusWidget = () => {
    if (!ui) return;
    const line = activeTaskLine(registry.list());
    if (line) ui.setWidget(statusWidgetKey, [line], { placement: "aboveEditor" });
    else ui.setWidget(statusWidgetKey, undefined);
  };

  const deliverCompletion = (notice: CompletionNotice) => {
    pi.sendMessage(
      {
        customType: completionMessageType,
        content: [
          `Background task ${notice.id} reached terminal state: ${notice.status}.`,
          `Name: ${notice.name}`,
          notice.error ? `Result: ${notice.error}` : undefined,
          notice.logsAvailable
            ? `Use bg_logs with taskId ${notice.id} to inspect its captured output.`
            : "Its retained task record and captured output have expired.",
        ].filter(Boolean).join("\n"),
        display: true,
        details: { taskId: notice.id, name: notice.name, status: notice.status },
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  };
  registry = new BackgroundTaskRegistry({
    operations,
    isParentIdle: () => context?.isIdle() ?? true,
    deliverCompletion,
    onTasksChanged() {
      publishActivity();
      updateStatusWidget();
    },
  });

  pi.registerTool({
    name: "bg_run",
    label: "Background Run",
    description:
      `Start a documented long-running Bash command in the current working directory and return immediately. ` +
      `The task outlives the current turn but not the Pi session. At most ${MAX_ACTIVE_TASKS} tasks run concurrently, ` +
      `and the most recent ${MAX_RETAINED_TASKS} terminal tasks remain inspectable. Output follows Pi Bash limits of ` +
      `${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)} and uses an ` +
      `OS temporary file when truncated.`,
    promptSnippet: "Start a documented long-running command without blocking the current turn",
    promptGuidelines: [
      "Give each task a short name that identifies its purpose; a long description is not required.",
      "Use bg_run instead of bash only when applicable command documentation identifies the command as long-running, or when the command must outlive the current turn.",
      "Use bash for ordinary commands, including slow commands that should finish in the current turn.",
      "After bg_run, continue useful independent work. Use bg_wait only when no useful independent work remains; do not sleep or poll bg_status or bg_logs.",
      "Background tasks started by bg_run outlive turns, not Pi sessions, and do not support interactive input.",
    ],
    parameters: runSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      context = ctx;
      ui = ctx.ui;
      const task = registry.run({
        name: params.name,
        command: params.command,
        cwd: ctx.cwd,
        timeoutSeconds: params.timeoutSeconds,
        env: sessionEnvironment(ctx),
      });
      return textResult(
        `Started ${task.id} ${JSON.stringify(task.name)} with status ${task.status}. ` +
        "Continue independent work or use bg_wait when its result is the next dependency.",
        { task },
      );
    },
  });

  pi.registerTool({
    name: "bg_wait",
    label: "Background Wait",
    description:
      "Wait for all selected background tasks to finish. Omit taskIds or pass [] to select the tasks running when " +
      "bg_wait is called; tasks started later are excluded and notify separately. The wait claims selected completions, " +
      "so they do not also trigger an automatic completion turn. A wait timeout or cancellation does not stop the " +
      "tasks. A multi-task result gives summaries; use bg_logs for each task's captured output.",
    parameters: waitSchema,
    async execute(_toolCallId, params, signal) {
      const result = await registry.wait({
        taskIds: params.taskIds,
        timeoutSeconds: params.timeoutSeconds,
        signal,
      });
      return textResult(waitText(result), result);
    },
  });

  pi.registerTool({
    name: "bg_status",
    label: "Background Status",
    description: "Inspect one background task or list retained tasks without waiting. Do not poll this tool.",
    parameters: statusSchema,
    async execute(_toolCallId, params) {
      const tasks = params.taskId ? [registry.get(params.taskId)] : registry.list();
      return textResult(taskList(tasks), { tasks });
    },
  });

  pi.registerTool({
    name: "bg_logs",
    label: "Background Logs",
    description:
      `Read captured output for one background task. Output is limited to the last ${DEFAULT_MAX_LINES} lines ` +
      `or ${formatSize(DEFAULT_MAX_BYTES)}; truncated output includes an OS temporary-file path.`,
    parameters: taskIdSchema,
    async execute(_toolCallId, params) {
      const task = registry.get(params.taskId);
      const output = registry.logs(params.taskId);
      return textResult(outputText(task, output), { task, output });
    },
  });

  pi.registerTool({
    name: "bg_kill",
    label: "Background Kill",
    description: "Stop one running background task. This operation is idempotent for a task already in terminal state.",
    parameters: taskIdSchema,
    async execute(_toolCallId, params, signal) {
      const task = await registry.kill(params.taskId, signal);
      return textResult(taskSummary(task), { task });
    },
  });

  pi.registerCommand("ps", {
    description: "List background tasks in this Pi session.",
    handler: async (_args, ctx) => {
      ui = ctx.ui;
      updateStatusWidget();
      ctx.ui.notify(taskList(registry.list()), "info");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    ui = ctx.ui;
    // Process state is intentionally in memory. Re-publishing the empty
    // snapshot clears activity left by an extension reload or recovery.
    activityPublisher.clear();
  });

  pi.on("agent_settled", () => registry.flushCompletions());

  pi.on("session_shutdown", async () => {
    await registry.shutdown();
    activityPublisher.clear();
  });
}

export default function backgroundProcesses(pi: ExtensionAPI): void {
  registerBackgroundProcesses(pi, createLocalBashOperations());
}
