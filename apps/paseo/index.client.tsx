import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FriendsPanel } from "./client/panel";

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "friends",
    title: "GetTomo",
    icon: "Users",
    Component: FriendsPanel,
  });
  client.addCommandCenterItem({
    id: "open-friends",
    title: "Open GetTomo",
    icon: "Users",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "friends" });
    },
  });
  return () => {};
}
