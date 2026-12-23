import { channelAccess, type Pairing, type Store } from "./state.ts";

export function chatPairing(s: Store, p: Pairing) {
  return p.friend === undefined && s.damagedPairing() ? undefined : s.paired(p);
}

/** Capture the binding revision at admission and check the same revision at delivery. */
export function chatAccess(s: Store, p: Pairing, channel: string, revision?: string) {
  if (
    !chatPairing(s, p) ||
    (channel.startsWith("D") && p.friend === undefined && s.damagedPairing())
  )
    return null;
  return channelAccess(
    s.network,
    p,
    channel,
    channel.startsWith("D") ? null : s.binding(channel),
    revision,
  );
}
