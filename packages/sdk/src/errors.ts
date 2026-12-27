export const TOMO_ERROR_CODES = [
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
] as const;

export type TomoErrorCode = (typeof TOMO_ERROR_CODES)[number];

export const isTomoErrorCode = (value: unknown): value is TomoErrorCode =>
  typeof value === "string" && (TOMO_ERROR_CODES as ReadonlyArray<string>).includes(value);

export const tomoExitCodeFor = (code: TomoErrorCode): number => {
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

export class TomoError extends Error {
  readonly code: TomoErrorCode;
  readonly exitCode: number;
  /** Replay the original request with this key when its response was lost. */
  readonly idempotencyKey?: string;
  readonly rpcCode?: number | undefined;

  constructor(
    code: TomoErrorCode,
    message: string,
    rpcCode?: number | undefined,
    idempotencyKey?: string,
  ) {
    super(message);
    this.name = "TomoError";
    this.code = code;
    this.exitCode = tomoExitCodeFor(code);
    if (idempotencyKey !== undefined) this.idempotencyKey = idempotencyKey;
    if (rpcCode !== undefined) {
      this.rpcCode = rpcCode;
    }
  }
}
