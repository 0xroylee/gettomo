import type { RenderedActivityCard, DmState } from "./activity-control.ts";
import { chatPairing } from "./chat-access.ts";
import { claimControlStamp, type ControlQueue } from "./control.ts";
import type { Store, Pairing, Network } from "./state.ts";

export interface PluginDestination {
  network: Network;
  pairing: string;
  coverage?: (host: string, agent: string, task: number, requests: string[]) => Promise<string[]>;
  send: (
    card: RenderedActivityCard,
    valid: () => boolean,
    replace?: string,
  ) => Promise<string | undefined | null>;
  publishHome?: (card: RenderedActivityCard, valid: () => boolean) => Promise<string | undefined>;
  valid: () => boolean;
}
export interface PluginBridge {
  home?: (to: PluginDestination, view?: string, token?: string) => void;
  attach: (to: PluginDestination) => () => void;
  accept: (
    to: PluginDestination,
    text: string,
    root: string | undefined,
  ) => ((id: string) => void) | undefined;
}
// A routing table belongs to a live primary connection. Only the adapter knows the DM address.
const routes = new WeakMap<
  Store,
  (p: Pairing, channel: string, stamp: string, text: string, root?: string) => boolean
>();
const homes = new WeakMap<Store, (p: Pairing, view?: string, token?: string) => void>();
export function routePluginHome(s: Store, p: Pairing, view?: string, token?: string) {
  homes.get(s)?.(p, view, token);
}
export function connectPlugins(
  host: PluginBridge | undefined,
  s: Store,
  p: Pairing,
  live: () => boolean,
  enqueue: ControlQueue,
  verify: (channel: string) => Promise<DmState>,
  warn: (channel: string, message: string) => Promise<unknown>,
  resolve: () => Promise<string | undefined>,
  post: (
    channel: string,
    card: RenderedActivityCard,
    valid: () => boolean,
    replace?: string,
  ) => Promise<string | undefined>,
  publishHome?: PluginDestination["publishHome"],
  coverage?: PluginDestination["coverage"],
) {
  if (!host || p.friend !== undefined) return;
  const authorized = () => live() && !!chatPairing(s, p);
  const to: PluginDestination = {
    network: s.network,
    pairing: p.id,
    valid: authorized,
    ...(coverage ? { coverage } : {}),
    ...(publishHome ? { publishHome } : {}),
    send: async (card, valid, replace) => {
      if (!authorized() || !valid()) return null;
      const channel = await resolve().catch(() => undefined);
      const allowed = () => authorized() && valid();
      if (channel && allowed()) return post(channel, card, allowed, replace);
      return null;
    },
  };
  const detach = host.attach(to);
  const route = (pair: Pairing, channel: string, stamp: string, text: string, root?: string) => {
    if (pair.id !== p.id || !authorized() || !channel.startsWith("D")) return false;
    const accept = host.accept(to, text, root);
    if (!accept) return false;
    void enqueue(async () => {
      if (!authorized()) return;
      const dm = await verify(channel).catch(() => "error" as const);
      if (!authorized()) return;
      if (dm === "error")
        await warn(channel, "Could not verify the bot connection. Check the connection and retry.");
      if (dm === "match" && claimControlStamp(s, p, channel, stamp)) accept(stamp);
    }).catch(() => {
      if (live()) console.error("Plugin DM verification failed. Check the connection and retry.");
    });
    return true;
  };
  const home = (pair: Pairing, view?: string, token?: string) => {
    if (pair.id === p.id && authorized()) host.home?.(to, view, token);
  };
  if (publishHome) homes.set(s, home);
  routes.set(s, route);
  return () => {
    detach();
    if (homes.get(s) === home) homes.delete(s);
    if (routes.get(s) === route) routes.delete(s);
  };
}
export function routePlugin(
  s: Store,
  p: Pairing,
  channel: string,
  stamp: string,
  text: string,
  root?: string,
) {
  return p.friend === undefined && routes.get(s)?.(p, channel, stamp, text, root);
}
