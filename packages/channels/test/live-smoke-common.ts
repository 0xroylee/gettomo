import { record, type Data } from "../src/bot-api.ts";

export class SmokeError extends Error {}
export const smokeMarker = () => "GetTomo smoke " + crypto.randomUUID();
export const isEnabled = (value: unknown) => value === "1";
export type SmokeEnv = Readonly<Record<string, string | undefined>>;
export type SmokeFetch = (url: string, init: BunFetchRequestInit) => Promise<Response>;

export function redactSecrets(text: string, secrets: readonly string[]) {
  const values = secrets.filter(Boolean).toSorted((a, b) => b.length - a.length);
  return values.length
    ? text.replace(
        new RegExp(values.map((value) => RegExp.escape(value)).join("|"), "g"),
        "[REDACTED]",
      )
    : text;
}

interface Timing {
  sequence: number;
  step: string;
  method: string;
  target: string;
  durationMs: number;
  status?: number;
  requestId?: string;
  note?: string;
}

export class TimingRecorder {
  private readonly entries: Timing[] = [];

  private readonly secrets: readonly string[];

  constructor(secrets: readonly string[]) {
    this.secrets = secrets;
  }

  async time<T>(
    step: string,
    method: string,
    target: string,
    work: (entry: Timing) => Promise<T>,
  ): Promise<T> {
    const entry: Timing = {
      sequence: this.entries.length + 1,
      step,
      method,
      target,
      durationMs: 0,
    };
    const start = performance.now();
    try {
      return await work(entry);
    } catch (error) {
      entry.note = "failed";
      throw error;
    } finally {
      entry.durationMs = Math.round(performance.now() - start);
      const sanitize = (value: string) =>
        redactSecrets(value, this.secrets).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
      entry.step = sanitize(entry.step);
      entry.method = sanitize(entry.method);
      entry.target = sanitize(entry.target);
      if (entry.note) entry.note = sanitize(entry.note);
      if (entry.requestId) entry.requestId = sanitize(entry.requestId);
      this.entries.push(entry);
    }
  }

  formatFailureTrace() {
    return [
      "Timing trace",
      ...this.entries.map(
        ({ sequence, step, method, target, durationMs, status, requestId, note }) =>
          [sequence, step, method, target, durationMs + "ms", status, requestId, note]
            .filter((value) => value !== undefined)
            .join(" "),
      ),
    ].join("\n");
  }
}

export const hardenedFetchOptions = (): BunFetchRequestInit => ({
  redirect: "error",
  proxy: false,
  tls: { rejectUnauthorized: true },
  verbose: false,
  keepalive: false,
  signal: AbortSignal.timeout(10000),
});

const fail = (step: string, reason: string): never => {
  throw new SmokeError(step + " failed. " + reason);
};
export function smokeSession(service: string, secrets: readonly string[], fetchApi: SmokeFetch) {
  const marker = smokeMarker();
  const timing = new TimingRecorder(secrets);
  let writeAttempted = false;
  async function request(
    step: string,
    method: string,
    url: string,
    options: {
      authorization?: string;
      body?: Data;
      write?: boolean;
    } = {},
  ): Promise<Data> {
    if (options.write) writeAttempted = true;
    return timing.time(step, method, url, async (entry) => {
      const response = await fetchApi(url, {
        ...hardenedFetchOptions(),
        method,
        headers: {
          ...(options.authorization ? { Authorization: options.authorization } : {}),
          ...(options.body ? { "Content-Type": "application/json" } : {}),
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      }).catch(() =>
        fail(step, "No " + service + " API response. Check HTTPS connectivity and timeouts."),
      );
      entry.status = response.status;
      const requestId =
        response.headers.get("x-slack-req-id") ?? response.headers.get("x-request-id");
      if (requestId && /^[\w-]{1,80}$/.test(requestId)) entry.requestId = requestId;
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const advice: Record<number, string> = {
          401: "Check the bot or app token.",
          403: "Check bot and destination permissions.",
          404: "Check IDs and bot access.",
          429: "Wait before running again.",
        };
        fail(
          step,
          service +
            " returned HTTP " +
            response.status +
            ". " +
            (advice[response.status] ?? "Check API status."),
        );
      }
      if (response.status === 204) return {};
      return record(
        await response.json().catch(() => fail(step, service + " returned unreadable evidence.")),
      );
    });
  }
  const finish = async (work: () => Promise<void>) => {
    try {
      await work();
      return marker;
    } catch (error) {
      const message =
        error instanceof SmokeError ? error.message : "Unexpected " + service + " smoke failure.";
      const inspect = writeAttempted
        ? "\nInspect the destination for " + marker + " before running again."
        : "";
      throw new SmokeError(
        redactSecrets(message + inspect, secrets) + "\n" + timing.formatFailureTrace(),
      );
    }
  };
  return { marker, timing, fail, request, finish };
}

export interface LiveWebSocket extends EventTarget {
  send(data: string): void;
  close(code?: number): void;
}
export type OpenWebSocket = (url: string) => LiveWebSocket;
export const openLiveWebSocket: OpenWebSocket = (url) =>
  new WebSocket(url, { tls: { rejectUnauthorized: true } });

export function socketFrames(open: OpenWebSocket, url: string, signal: AbortSignal) {
  let socket: LiveWebSocket;
  try {
    socket = open(url);
  } catch {
    throw new SmokeError("WebSocket connection failed. Check connectivity.");
  }
  const frames: string[] = [];
  let failure: SmokeError | undefined;
  let wake: (() => void) | undefined;
  function stop(message: string) {
    failure ??= new SmokeError(message);
    wake?.();
  }
  const handlers = {
    message: (event: Event) => {
      const { data } = event as MessageEvent;
      if (typeof data !== "string" || frames.length >= 100) stop("Unexpected WebSocket frame.");
      else frames.push(data);
      wake?.();
    },
    close: (event: Event) => {
      const { code } = event as CloseEvent;
      const advice =
        code === 4004
          ? " Check the bot token."
          : code === 4013 || code === 4014
            ? " Check Gateway intents in the developer portal."
            : " Check connectivity and Gateway configuration.";
      stop("WebSocket closed (" + (Number.isSafeInteger(code) ? code : "unknown") + ")." + advice);
    },
    error: () => stop("WebSocket connection failed. Check connectivity."),
  };
  const timeout = () => stop("WebSocket timed out.");
  for (const [name, handler] of Object.entries(handlers)) socket.addEventListener(name, handler);
  signal.addEventListener("abort", timeout, { once: true });
  if (signal.aborted) timeout();
  return {
    async next(): Promise<Data> {
      for (;;) {
        if (failure) throw failure;
        if (frames.length) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      try {
        return record(JSON.parse(frames.shift()!));
      } catch {
        throw new SmokeError("WebSocket returned an invalid JSON frame.");
      }
    },
    send(frame: Data) {
      if (failure) throw failure;
      try {
        socket.send(JSON.stringify(frame));
      } catch {
        throw new SmokeError("WebSocket send failed. Check connectivity.");
      }
    },
    close(code?: number) {
      for (const [name, handler] of Object.entries(handlers))
        socket.removeEventListener(name, handler);
      signal.removeEventListener("abort", timeout);
      try {
        socket.close(code);
      } catch {
        /* The peer may already have closed. */
      }
    },
  };
}
