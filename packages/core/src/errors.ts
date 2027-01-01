import { Effect, Schema } from "effect";

/**
 * Every failure the friends domain reports. The code decides the CLI exit status,
 * so callers can tell "fix your input" from "nothing was sent" from "maybe sent".
 */
export const ErrorCode = Schema.Literals([
  "usage",
  "invalid",
  "not-found",
  "blocked",
  "conflict",
  "uncertain",
  "unavailable",
  "rejected",
  "storage",
  "failed",
]);
export type ErrorCode = typeof ErrorCode.Type;

export class FriendsError extends Schema.TaggedError<FriendsError>()("FriendsError", {
  code: ErrorCode,
  message: Schema.String,
  taskId: Schema.optional(Schema.Number),
  reason: Schema.optional(
    Schema.Literals(["no_match", "ambiguous", "route_blocked", "request_mismatch", "run_mismatch"]),
  ),
}) {}

export const sdkThreadOwnershipConflict = () =>
  new FriendsError({
    code: "conflict",
    message:
      "Reopen the SDK client that started this thread and inspect it with tomo.agents.history(id) using the original SDK task ID.",
  });

export const failWith = (
  code: ErrorCode,
  message: string,
  reason?: FriendsError["reason"],
): Effect.Effect<never, FriendsError> =>
  Effect.fail(new FriendsError({ code, message, ...(reason ? { reason } : {}) }));

/** Exit statuses documented in `gettomo --help`. */
export const exitCodeFor = (code: ErrorCode): number => {
  switch (code) {
    case "usage":
    case "invalid":
      return 2;
    case "not-found":
      return 3;
    case "blocked":
      return 4;
    case "conflict":
    case "uncertain":
      return 5;
    case "unavailable":
      return 6;
    case "rejected":
    case "storage":
    case "failed":
      return 1;
  }
};
