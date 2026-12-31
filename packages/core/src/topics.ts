// Exclude the CLI's boilerplate and conversational filler from topic evidence.
const ignored = new Set(
  (
    "a an and are as at be by do did for from had has if in is it me my no of on or our that the this to up we was will with would your " +
    "can you should help how what about new existing first second one suggest give follow run agent session sessions paseo file files only changes current project using task read report please now fix check friends gettomo issue continue investigate debug debugging work again review update implement test tests"
  ).split(" "),
);
export const tokens = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
      (t) => t.length >= 2 && !ignored.has(t),
    ),
  );
