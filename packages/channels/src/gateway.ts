import type { Pairing } from "./state.ts";

// Only DM and guild message events. Discord supplies content in DMs and
// mentions without granting the privileged message-content intent.
export function gateway(
  p: Pairing,
  signal: AbortSignal,
  ready: (on: boolean) => void,
  receive: (msg: Record<string, unknown>) => void,
  failed: () => void,
  interaction?: (data: Record<string, unknown>) => void,
) {
  const endpoint = "wss://gateway.discord.gg";
  let resumeAt = endpoint;
  let session: string | undefined,
    seq: number | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let active: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispatch = (type: string, data: Record<string, unknown>) => {
    if (type === "MESSAGE_CREATE") receive(data);
    if (type === "INTERACTION_CREATE" && (data?.["type"] === 2 || data?.["type"] === 3))
      interaction?.(data);
  };
  function connect() {
    if (signal.aborted) return;
    const ws = (active = new WebSocket((session ? resumeAt : endpoint) + "/?v=10&encoding=json"));
    let interval = 0,
      waiting = false,
      authenticated = false,
      resuming = false;
    let replaySeq: number | null = null;
    const replay: {
      type: "MESSAGE_CREATE" | "INTERACTION_CREATE";
      data: Record<string, unknown>;
    }[] = [];
    const send = (op: number, d: unknown) => ws.send(JSON.stringify({ op, d }));
    function heartbeat() {
      if (waiting) return ws.close(4000);
      waiting = true;
      send(1, seq);
      timer = setTimeout(heartbeat, interval);
    }
    timer = setTimeout(() => ws.close(4000), 15000);
    ws.addEventListener("message", (event) => {
      if (signal.aborted || active !== ws) return;
      try {
        const { op, t, d, s } = JSON.parse(String(event.data));
        if (op === 10) {
          if (interval || !Number.isFinite(d.heartbeat_interval) || d.heartbeat_interval < 100)
            throw new Error();
          clearTimeout(timer);
          interval = d.heartbeat_interval;
          timer = setTimeout(heartbeat, Math.random() * interval);
          if (session && seq !== null) {
            resuming = true;
            replaySeq = seq;
            send(6, { token: p.botToken, session_id: session, seq });
          } else
            send(2, {
              token: p.botToken,
              intents: 512 | 4096,
              properties: { os: process.platform, browser: "gettomo", device: "gettomo" },
            });
        } else if (op === 11) waiting = false;
        else if (op === 1) send(1, seq);
        else if (op === 7 || op === 9) {
          if (op === 9 && !d) {
            session = undefined;
            seq = null;
          }
          ws.close(4000);
        } else if (op === 0 && interval) {
          if (t === "READY") {
            if (d.user.id !== p.bot || typeof d.session_id !== "string" || !d.session_id)
              throw new Error();
            if (typeof d.resume_gateway_url === "string") {
              const url = new URL(d.resume_gateway_url);
              if (
                url.protocol !== "wss:" ||
                !/^(gateway|gateway-[a-z0-9-]+)\.discord\.gg$/.test(url.hostname) ||
                url.port
              )
                throw new Error();
              resumeAt = url.origin;
            }
            session = d.session_id;
            // READY starts a new session. Unconfirmed replay belongs to the old one.
            replay.length = 0;
            resuming = false;
            seq = null;
            authenticated = true;
            ready(true);
          } else if (t === "RESUMED" && resuming && session) {
            if (!Number.isSafeInteger(s) || (replaySeq !== null && s < replaySeq)) {
              ws.close(4000);
              return;
            }
            for (const entry of replay) dispatch(entry.type, entry.data);
            replay.length = 0;
            resuming = false;
            authenticated = true;
            ready(true);
          } else if (resuming) {
            if (Number.isSafeInteger(s) && (replaySeq === null || s > replaySeq)) {
              if (t === "MESSAGE_CREATE" || t === "INTERACTION_CREATE")
                replay.push({ type: t, data: d });
              replaySeq = s;
            }
          } else if (authenticated) dispatch(t, d);
          // A closed or rejected resume discards its socket-local buffer and
          // leaves the last authenticated cursor available for the next retry.
          if (authenticated && Number.isSafeInteger(s) && (seq === null || s > seq)) seq = s;
        }
      } catch {
        failed();
        ws.close(4000);
      }
    });
    ws.addEventListener("close", (event) => {
      if (active !== ws) return;
      clearTimeout(timer);
      ready(false);
      if (signal.aborted) return;
      if ([4004, 4010, 4011, 4012, 4013, 4014].includes(event.code)) {
        failed();
        return;
      }
      if ([4007, 4009].includes(event.code)) {
        session = undefined;
        seq = null;
      }
      retry = setTimeout(connect, session ? 2000 : 5500);
    });
    ws.addEventListener("error", () => ws.close(4000));
  }
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      clearTimeout(retry);
      active?.close();
    },
    { once: true },
  );
  connect();
}
