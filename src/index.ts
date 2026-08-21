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
} from "./presentation.js";
import {
  runSchema,
  statusSchema,
  taskIdSchema,
} from "./tool-parameters.js";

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
  let registry!: BackgroundTaskRegistry;
  const updateStatusWidget = () => {
    if (!ui) return;
    const line = activeTaskLine(registry.list());
    if (line) ui.setWidget(statusWidgetKey, [line], { placement: "aboveEditor" });
    else ui.setWidget(statusWidgetKey, undefined);
  };

  const deliverCompletion = (notice: CompletionNotice) => {
    const summaries = notice.tasks.map((task) => [
      `${task.id} ${task.status} ${JSON.stringify(task.name)}`,
      task.error ? `Result: ${task.error}` : undefined,
      task.logsAvailable
        ? `Use bg_logs with taskId ${task.id} to inspect its captured output.`
        : "Its retained task record and captured output have expired.",
    ].filter(Boolean).join("\n"));
    pi.sendMessage(
      {
        customType: completionMessageType,
        content: [`Background batch ${notice.batchId} settled.`, ...summaries].join("\n\n"),
        display: true,
        details: notice,
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  };
  registry = new BackgroundTaskRegistry({
    operations,
    isParentIdle: () => context?.isIdle() ?? true,
    deliverCompletion,
    onTasksChanged: updateStatusWidget,
  });

  pi.registerTool({
    name: "bg_run",
    label: "Background Run",
    description:
      `Start a fixed batch of one or more documented long-running Bash commands in the current working directory and return immediately. ` +
      `The batch sends one completion follow-up after every task settles. Tasks outlive the current turn but not the Pi session. ` +
      `At most ${MAX_ACTIVE_TASKS} tasks run concurrently, and the most recent ${MAX_RETAINED_TASKS} terminal tasks remain inspectable. ` +
      `Output follows Pi Bash limits of ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)} and uses an OS temporary file when truncated.`,
    promptSnippet: "Start one fixed batch of long-running commands and receive one completion follow-up",
    promptGuidelines: [
      "Give each bg_run task a short name that identifies its purpose; a long description is not required.",
      "Put commands whose results belong to one synthesis in the same bg_run call, including a batch of one task.",
      "Use bg_run instead of bash only when applicable command documentation identifies the command as long-running, or when the command must outlive the current turn.",
      "Use bash for ordinary commands, including slow commands whose result is the next dependency.",
      "After bg_run, continue useful independent work or finish the parent turn. Do not sleep or poll bg_status or bg_logs.",
      "Background tasks started by bg_run outlive turns, not Pi sessions, and do not support interactive input.",
    ],
    parameters: runSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      context = ctx;
      ui = ctx.ui;
      const batch = registry.runBatch(params.tasks.map((task) => ({
        ...task,
        cwd: ctx.cwd,
        env: sessionEnvironment(ctx),
      })));
      return textResult(
        `Started ${batch.id}: ${batch.tasks.map((task) => `${task.id} ${JSON.stringify(task.name)}`).join(", ")}. ` +
        "Continue independent work or finish the parent turn; the batch sends one follow-up after every task settles.",
        { batch },
      );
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

  pi.on("agent_settled", () => registry.flushCompletions());

  pi.on("session_shutdown", async () => {
    await registry.shutdown();
  });
}

export default function backgroundProcesses(pi: ExtensionAPI): void {
  registerBackgroundProcesses(pi, createLocalBashOperations());
}
