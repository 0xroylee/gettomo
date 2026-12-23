import { chatCommands, Friends, FriendsError } from "@gettomo/core";
import type { Execute } from "@gettomo/daemon";

export const readSetupTeam = async (execute: Execute) => {
  await execute(chatCommands);
  const friends = (await execute(Friends.listFriends)).map((entry) => {
    if (entry._tag === "Unreadable")
      throw new FriendsError({
        code: "blocked",
        message: "Unreadable Friend " + entry.name + ": " + entry.problem,
      });
    return entry.friend;
  });
  const groups = (await execute(Friends.listGroups)).map((entry) => {
    if (entry._tag === "Unreadable")
      throw new FriendsError({
        code: "blocked",
        message: "Unreadable group " + entry.name + ": " + entry.problem,
      });
    return entry.group;
  });
  return { friends, groups };
};
