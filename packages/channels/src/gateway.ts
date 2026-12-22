import type { Pairing } from "./state.ts";

// Only DM and guild message events. Discord supplies content in DMs and
// mentions without granting the privileged message-content intent.
export function gateway(
  p: Pairing,
  signal: AbortSignal,
  ready: (on: boolean) => void,
  receive: (msg: Record<string, unknown>) => void,
  failed: () => void,
) {
  const endpoint = "wss://gateway.discord.gg";
  let resumeAt = endpoint;
  let session: string | undefined,
    seq: number | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let active: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function connect() {
    if (signal.aborted) return;
    const ws = (active = new WebSocket((session ? resumeAt : endpoint) + "/?v=10&encoding=json"));
    let interval = 0,
      waiting = false;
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
          if (session && seq !== null) send(6, { token: p.botToken, session_id: session, seq });
          else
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
        } else if (op === 0) {
          if (t === "READY") {
            if (d.user.id !== p.bot || !d.session_id) throw new Error();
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
            ready(true);
          } else if (t === "RESUMED") ready(true);
          else if (t === "MESSAGE_CREATE" && session) receive(d);
          if (Number.isSafeInteger(s)) seq = s;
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
