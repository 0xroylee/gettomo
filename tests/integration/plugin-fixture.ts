import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export function demoPlugin(parent: string) {
  const dir = join(parent, "plugin");
  mkdirSync(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "@gettomo/plugin-team-manager",
      version: "0.1.0",
      gettomoPlugin: { api: 1, command: "today" },
    }),
  );
  writeFileSync(
    join(dir, "worker.js"),
    `
 self.onmessage=({data:m})=>{
 if(m.api!==1||process.env.SLACK_BOT_TOKEN||process.env.TELEGRAM_BOT_TOKEN||process.env.DISCORD_BOT_TOKEN||JSON.stringify(m).includes("xoxb-fake"))throw Error("invalid host");
 if(m.kind==="ping")postMessage({api:1,kind:"pong"});
 if(m.kind==="init")postMessage({api:1,kind:"ready"});
 if(m.kind==="coverage")postMessage({api:1,kind:"post",network:"slack",id:m.id,text:"Covered "+JSON.stringify(m.requests),context:"report"});
 if(m.kind==="message"){
 if(m.text.startsWith("coverage "))return postMessage({api:1,kind:"coverage",id:m.id,network:m.network,...JSON.parse(m.text.slice(9))});
 if(m.text==="crash")throw Error("failure");
 postMessage({api:1,kind:"post",network:m.network,id:m.id,text:"Demo "+m.text,context:"report"});
 }
 }`,
  );
  return dir;
}
