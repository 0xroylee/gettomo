export class FakeSocket extends EventTarget {
  readonly sent: unknown[] = [];
  readonly closes: (number | undefined)[] = [];
  private readonly onSend: ((frame: Record<string, unknown>) => void) | undefined;

  constructor(onSend?: (frame: Record<string, unknown>) => void) {
    super();
    this.onSend = onSend;
  }
  send(data: string) {
    const frame = JSON.parse(data);
    this.sent.push(frame);
    this.onSend?.(frame);
  }
  close(code?: number) {
    this.closes.push(code);
  }
  frame(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
  peerClose(code: number) {
    this.dispatchEvent(new CloseEvent("close", { code, reason: "private close reason" }));
  }
}
