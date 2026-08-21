import { Type } from "typebox";

const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1_000;

const runTaskSchema = Type.Object({
  name: Type.String({
    description: "Short human-readable task label shown in the status line, /ps, and completion message. This is not a long description.",
    minLength: 1,
    maxLength: 80,
  }),
  command: Type.String({ description: "Long-running Bash command to execute.", minLength: 1 }),
  timeoutSeconds: Type.Optional(Type.Number({
    description: "Maximum execution time in seconds. If exceeded, the task is terminated with status timed_out. Omit for no limit.",
    minimum: 0.001,
    maximum: MAX_TIMEOUT_SECONDS,
  })),
});

export const runSchema = Type.Object({
  tasks: Type.Array(runTaskSchema, {
    description: "Fixed task batch. The batch produces one completion follow-up after every task settles.",
    minItems: 1,
    maxItems: 8,
  }),
});

export const statusSchema = Type.Object({
  taskId: Type.Optional(Type.String({ description: "Task ID. Omit to list all retained tasks.", minLength: 1 })),
});

export const taskIdSchema = Type.Object({
  taskId: Type.String({ description: "Background task ID returned by bg_run.", minLength: 1 }),
});
