import type { PluginServerContext } from "@getpaseo/plugin/server";
import { panelRpc } from "./shared/contracts";
import { runPanel } from "./server/runner";

export default function contribute(server: PluginServerContext) {
  server.handle(panelRpc, async ({ workspaceId, action }, { paseo }) => {
    try {
      const workspace = await paseo.workspaces.ref(workspaceId).refresh();
      const host = (await paseo.hosts.list()).self;
      if (!workspace?.workspaceDirectory || !host?.serverId) throw new Error();
      return await runPanel(workspace.workspaceDirectory, host.serverId, action);
    } catch {
      // Subprocess errors include arguments, paths and stderr. Keep them off the wire.
      throw new Error(
        "Unable to confirm GetTomo work. Check your local CLI and session before retrying.",
      );
    }
  });
  return () => {};
}
