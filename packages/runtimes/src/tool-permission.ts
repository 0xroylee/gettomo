import type { ToolPermission, TurnRef } from "@uragentfriends/core";

export interface ToolRequest {
  readonly kind: string;
  readonly name: string;
  readonly id: string;
  readonly actions?: readonly unknown[] | undefined;
  readonly input?: unknown;
}

// Providers that require form answers, persistent grants, or custom action
// semantics stay in Paseo. The opaque fingerprint changes with any argument.
export function toolPermission(turn: TurnRef, request: ToolRequest): ToolPermission | null {
  if (request.kind !== "tool" || !request.id || !/^[-A-Za-z0-9_:.]{1,96}$/.test(request.name))
    return null;
  if (request.actions?.length) return null;
  const fingerprint = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([turn, request]))
    .digest("hex");
  return { id: request.id, name: request.name, fingerprint };
}
