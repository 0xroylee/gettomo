# <img src="brand/logo/icon-128.png" width="36" alt="" />GetTomo

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo">npm</a> · <a href="#快速开始">快速开始</a> · <a href="#聊天指挥部">聊天指挥部</a> · <a href="#typescript-sdk">TypeScript SDK</a> · <a href="#让-ai-自动安装与配置">AI 配置</a> · <a href="#文档">文档</a> · <a href="#里程碑">里程碑</a>
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo"><img src="https://img.shields.io/npm/v/gettomo?label=npm&labelColor=333333&color=666666" alt="npm 版本" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/bun-%E2%89%A51.4.4-666666?labelColor=333333" alt="Bun 1.4.4 或更高版本" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-666666?labelColor=333333" alt="MIT 许可证" /></a>
  <a href="https://github.com/0xroylee/gettomo/stargazers"><img src="https://img.shields.io/github/stars/0xroylee/gettomo?style=flat&labelColor=333333&color=666666&logo=github" alt="GitHub 星标" /></a>
  <a href="https://github.com/0xroylee/gettomo/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/0xroylee/gettomo/ci.yml?branch=develop&label=CI&labelColor=333333&color=666666" alt="develop 分支的构建状态" /></a>
</p>

**给本地编程智能体一个共同目标，让团队负责人汇总结果。**

问问 GetTomo：“明明登录成功了，怎么又跳回登录页了？” 负责人可以让一个 AI 编程助手查跳转逻辑，另一个看测试有没有覆盖这种情况。你只要看一条回复，不用在几个窗口之间来回复制。

这些助手在你的电脑上运行。你可以在终端、Slack 或 Discord（实验性功能）里提问。

[观看 44 秒演示](https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/brand/demo/GetTomo.mp4) · [团队如何协作（英文）](docs/concepts.md) · [使用案例（英文）](docs/case-studies.md)

## <a name="quick-start"></a><a name="install"></a><a name="安装"></a><a name="terminal"></a><a name="终端命令行"></a><a name="或在终端手动安装"></a>快速开始

[Node.js](https://nodejs.org/) 自带 `npx`，GetTomo 本身需要 [Bun](https://bun.sh) 1.4.4 或更高版本。先在终端查一下版本。

```bash
npx --version
bun --version
```

打开你平时用来运行编程助手的应用。GetTomo 把它叫作“运行环境”，选一个就够了。

- 用 [Paseo](https://paseo.sh) 的话，沿用已经登录的账号就行。
- 用 [Alma](docs/alma.md) 的话，先启动 Alma 并添加当前项目目录。队友会话只支持只读模式。
- 用 [Herdr 或 Rex](docs/terminal-runtimes.md#choose-a-host) 的话，先确认能在终端里使用 Codex 或 Claude Code。

### 1. 配置团队

选一个你信任的项目，打开 `package.json`，看看 `scripts` 下面有没有 `test`。待会儿要用它核对答案。在这个文件所在的目录里运行下面的命令，无需全局安装。

```bash
npx gettomo@latest setup
```

按提示选平时用的模型，设置会保存在本机。首次配置时，GetTomo 会创建一个叫 `@engineering` 的团队，由 Alex 负责，Max 是工程师。如果你已经有团队，记得把下面的名字换成自己的。

### <a name="2-问一个可以核对答案的问题"></a>2. 找出测试命令

发给 `@engineering` 的问题会先交给 Alex。这次请 Alex 让 Max 看看你刚才打开的文件。

模型服务商会收到你的问题和助手发过去的代码。每次回复都可能占用额度或产生费用。即使你写了“只读”，助手能改哪些文件仍然取决于[应用的权限设置](docs/configuration.md#what-is-not-protected)。

```bash
npx gettomo@latest ask @engineering "让 max 看看 package.json，告诉我怎么跑测试。只读，不要改文件。"
```

### 3. 核对结果

如果文件里写的是 `"test": "bun test"`，你可能会看到这样的回复。

```console
Task #1 → alex (@engineering leader): completed
  Task #2 → max: completed

Final report from alex (#3, completed)
    测试命令是 bun test。
```

把 Alex 的回答和 `test` 里的命令对照一下。想知道 Max 接到了哪个任务，可以查看任务列表。你的任务编号可能和示例不同。

```bash
npx gettomo@latest tasks
```

### 常见问题

| 遇到的问题 | 解决方法 |
| --- | --- |
| 找不到 `npx` 或 `bun` | 缺 `npx` 就安装 Node.js，缺 `bun` 就安装 Bun，然后重新打开终端。 |
| 向导找不到运行环境，或自动选了其他环境 | 启动运行环境，运行 `npx gettomo@latest setup --runtime rex`，将 `rex` 换成实际名称。用 `npx gettomo@latest --help` 查看支持的运行环境。 |
| 提示“No ready models” | 设置已经保存，但团队还没建好。登录后运行 `npx gettomo@latest models`，看到可用的模型后再跑一次 `setup`。 |
| 找不到 `@engineering` | 用 `npx gettomo@latest group list` 查看团队，用 `npx gettomo@latest list` 查看成员。用列出的名字，或重新运行配置向导。[为什么命令里写的是 `group`？](docs/concepts.md#why-does-the-cli-say-group) |
| 任务暂停或还没收到最终报告 | 在运行环境中查看是否有待处理的权限请求。运行 `npx gettomo@latest resume 1`，把 `1` 换成 `tasks` 里负责人的任务编号。 |

[CLI 快速开始](docs/quick-start.md) · [让 AI 帮你配置](#ai-setup) · <a name="install-a-local-release" href="docs/release.md">本地构建</a> · [升级指南](docs/release.md#upgrade-and-roll-back)

### CLI 和 SDK 怎么选？

| 你想做什么 | 使用方式 | 发版审查示例 |
| --- | --- | --- |
| 直接给团队分派任务 | [CLI](#terminal) 或[内置聊天桥接](#chat-headquarters) | 在终端或 Slack 里请团队检查发版风险 |
| 在自己的应用中调用团队 | [TypeScript SDK](#typescript-sdk) | 在发版脚本中自动发起同一项审查 |

SDK 调用本地 CLI，可以直接使用已保存的团队和成员。

## <a name="chat-headquarters"></a>聊天指挥部

[![GetTomo：在同一个会话串里和编程成员协作。点击观看 44 秒演示。](brand/applications/gettomo-readme.png)](https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/brand/demo/GetTomo.mp4)

[44 秒演示 · 100 多个会话，一个指挥部](brand/demo/README.md) · [Slack](docs/slack.md) · [Discord](docs/bots.md#discord)（实验性功能）

<a name="slack"></a><a name="discord"></a>如果使用 Discord，请在配对前运行 `export GETTOMO_EXPERIMENTAL=discord`，并在启动桥接服务时保留此环境变量。运行 `npx gettomo@latest slack setup` 或 `npx gettomo@latest discord setup`，按向导提示配对。在项目目录运行 `npx gettomo@latest bridge start` 启动[本地聊天桥接](docs/coordinator.md)。

**选择谁能看见回复。** 从终端连接频道后，频道里的人默认只能看到进度。在 Slack 和 Discord 频道里发送 `@GetTomo bind` 会向该频道所有人分享回复。希望只显示进度时，请发送 `@GetTomo bind status`。

<a name="coordinate-a-group"></a><a name="find-and-continue-a-session"></a>在私信中发送 `@engineering: 这次发版有什么风险？`，或单独问 Max `max: 哪些测试还没覆盖？`。用 [`/tomo inbox`](docs/sessions.md#what-needs-you) 查看新回复和等你批准的请求。[在聊天中继续终端会话](docs/sessions.md)

<a name="keep-watch-after-closing-the-terminal"></a><a name="queue-a-group-run"></a><a name="queue-work-explicitly"></a>聊天桥接也会推进[排队的团队任务](docs/groups.md#queue-a-group-run)。在另一个项目目录运行 `npx gettomo@latest bridge start` 即可切换聊天所用的项目。`npx gettomo@latest daemon` 仍可作为别名使用。

### 任务交接与成员技能

用 `gettomo task 12 --handoff` [导出任务摘要](docs/configuration.md#carry-context-to-a-new-session)，核对后交给新会话。运行 `gettomo skill install diff-review` 即可安装内置审查流程，无需克隆仓库。随后在[成员配置](docs/teammate-skills.md)中授权，并在单次任务中用 `--skill diff-review` 选择它。

### 可选插件

CLI 0.7.0 需要 [Team Manager 0.2.0](plugins/team-manager/README.md#build-from-a-checkout) 或 [Vercel Factory 0.3.x](plugins/vercel-factory/README.md#install-with-gettomo) 才能使用相应插件。若 npm 上还没有兼容版本，请按指南从源码构建。

安装后，按对应指南为已配对的机器人启用插件。插件默认关闭。

- [Team Manager](plugins/team-manager/README.md) 每天香港时间 09:00 私信发送工作计划。用 `/tomo today` 查看优先事项并启动选定的工作。
- [GitHub Review](plugins/github-review/README.md) 经你同意后在 Slack 显示公开 PR 和 GitHub Actions 各步骤的结果。向机器人私信发送 `/tomo prs owner/repo`。

```sh
npx gettomo@latest plugin install github-review
```

## TypeScript SDK

在刚才的项目中安装 SDK 和 CLI，即可用代码让同一个团队审查发版风险。即使用 Node.js 20 或更高版本运行应用，也要确保 `PATH` 中有 Bun 1.4.4 或更高版本。

```sh
bun add @gettomo/sdk@0.3.2 gettomo@0.7.0
```

将以下代码保存为 `review.mjs`，运行 `bun review.mjs` 或 `node review.mjs`。

```ts
import GetTomo from "@gettomo/sdk";

const tomo = new GetTomo();
const team = await tomo.teams.retrieve("engineering");
const run = await team.run("请让 max 检查项目，汇总发版风险。只读，不要修改文件。");
console.log(run.result ?? [`Run #${run.id} (${run.status})`, run.error].filter(Boolean).join(" · "));
```

脚本会在审查完成后打印最终报告。否则，它会显示运行编号、状态和可能的错误信息。如果需要授权，请先在运行环境中处理权限请求，再用显示的运行编号调用 `await tomo.runs.resume(id)`。

[用 TypeScript 创建团队](docs/sdk.md#run-a-review) · [继续团队任务](docs/sdk.md#resume-a-team-run) · [从 SDK 0.2 迁移](docs/sdk.md#migrate-from-sdk-02)

## <a name="ai-setup"></a>让 AI 自动安装与配置

也可以让编程助手引导你完成配置。在项目中打开 Claude Code、Codex、Cursor、Windsurf 或 Paseo，粘贴以下提示词。

```text
请阅读 https://raw.githubusercontent.com/0xroylee/gettomo/v0.7.0/docs/agent-setup.md 并按步骤为当前项目配置 GetTomo。所有 CLI 命令都用 npx gettomo@latest 运行，跳过全局安装。
```

## <a name="how-it-works-and-data-boundaries"></a>工作方式与数据边界

![在 Slack 或 Discord 指挥部向 @engineering 分派任务。负责人 Alex 让 Max 和 Luna 分别在本地会话中处理任务，再将结果汇总回指挥部。](brand/applications/gettomo-diagram.zh-CN.png)

图中展示的是扩充后的团队。Alex 让 Max 追踪登录跳转逻辑，让 Luna 检查登录界面，再汇总两人的发现。初始团队 `@engineering` 只有 Alex 和 Max。[团队指南](docs/groups.md) 演示了如何另外创建包含 Luna 和 QA 的 `@delivery` 团队。

<a name="share-project-notes"></a><a name="how-it-works"></a><a name="other-execution-hosts"></a>**任务在哪里运行？** 默认运行环境 [Paseo](https://paseo.sh) 使用自身的权限设置。[Herdr 和 Rex](docs/terminal-runtimes.md) 默认启动只读会话。需要修改文件时，在 CLI 中使用 `--edit` 即可在独立 Git 工作树中操作。GetTomo 不提供额外的文件系统沙箱。

**哪些数据会被共享？** 角色和记忆保存在本机，相关内容会随提示词发送给模型。成员之间可以共享[项目备注](docs/configuration.md#share-project-notes)和任务结果。模型服务商会收到提示词和上下文，聊天平台会收到通过它发送的消息，`npx gettomo@latest deliver` 会连接 GitHub。GetTomo 不设云端中继。

**别把 GetTomo 的数据目录分享出去。** 里面的数据库可能以明文保存机器人令牌和回复。在 Unix 系统上，GetTomo 创建这些文件时只允许你的账号读写（`0600`）。[权限与隐私](docs/configuration.md#what-is-not-protected)

## <a name="docs"></a>文档

[TypeScript SDK 指南](docs/sdk.md) · [SDK 快速上手与方法说明](packages/sdk/README.md) · [从 SDK 0.2 迁移](docs/sdk.md#migrate-from-sdk-02)

[全部指南](docs/README.md) · [术语表](GLOSSARY.md) · [快速开始](docs/quick-start.md) · [AI 自动配置](docs/agent-setup.md) · <a name="find-the-right-friend" href="docs/sessions.md#find-the-right-friend">成员与会话推荐</a> · [会话复用](docs/sessions.md) · [团队协作](docs/groups.md) · [本地聊天桥接](docs/coordinator.md) · [运行环境定时任务](docs/coordinator.md#queue-work-explicitly) · [MCP 工具](docs/mcp.md)（实验性功能） · [配置与本地数据](docs/configuration.md) · <a name="what-is-not-protected" href="docs/configuration.md#what-is-not-protected">权限与隐私</a> · [Slack](docs/slack.md) · [Discord](docs/bots.md#discord)（实验性功能） · [GitHub 交付](docs/terminal-runtimes.md#deliver-edits-as-a-pull-request) · [更新日志](CHANGELOG.md)

## <a name="milestones"></a>里程碑

在 [GitHub 里程碑](https://github.com/0xroylee/gettomo/milestones)跟踪开发进度，在 [CHANGELOG.md](CHANGELOG.md) 查看各版本完整变更记录。

- [x] [**v0.7.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.7.0)。用[监控](docs/monitors.md)盯 GitHub 运行、PR 检查、部署和自定义脚本，结果发到 Slack 或 [webhook](docs/monitors.md#send-results-to-a-webhook)；支持[清理记忆](docs/configuration.md#clean-up-teammate-memory)和[找回之前的话题](docs/sessions.md#recover-an-earlier-topic)。Orca 和 Telegram 已移除，MCP 和 Discord 默认关闭。
  - 用 `gettomo memory compact max` 预览待删除的条目。只有加上 `--approve <预览码>` 才会修改记忆。
  - GetTomo [按各部分的字符上限选取相关内容](docs/configuration.md#limit-the-context-in-a-new-session)，并根据本地任务记录重建会话摘要。[#51](https://github.com/0xroylee/gettomo/issues/51)
- [x] [**v0.6.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.6.0)。限制团队报告长度、导出任务摘要，并按需安装和使用[成员技能](docs/teammate-skills.md)。
- [x] [**v0.5.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.5.0) — [SDK 0.3.0](docs/sdk.md) 与 CLI 共用本地团队。通过 `team.run(goal)` 交给团队一个目标，随后可以查看、继续或取消任务。[SDK 不兼容变更与迁移指南](docs/sdk.md#migrate-from-sdk-02)
- [x] [**v0.4.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.4.0) — [SDK 0.2 的 Space 和工作流](https://github.com/0xroylee/gettomo/blob/v0.4.0/docs/sdk.md)、[MCP 工具](docs/mcp.md)（实验性功能）和 Slack 每日简报。
- [x] [**v0.3.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.3.0) — 本地运行环境、独立工作树编辑、团队队列和聊天桥接。
- [ ] [**v1.0.0**](https://github.com/0xroylee/gettomo/milestone/5)。稳定 SDK、无界面入口与运行环境契约，并提供带版本号的 SQLite 迁移保障。[#54](https://github.com/0xroylee/gettomo/issues/54)

## <a name="thanks"></a>致谢

感谢各位[贡献者](https://github.com/0xroylee/gettomo/graphs/contributors)以及在自身项目中测试 GetTomo 的开发者。[反馈问题 →](https://github.com/0xroylee/gettomo/issues/new/choose)

## <a name="agent-instructions"></a>智能体须知

修改代码前请阅读 [AGENTS.md](AGENTS.md)，提交议题或 PR 前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## <a name="development"></a>开发

```bash
git clone https://github.com/0xroylee/gettomo.git
cd gettomo
bun install --frozen-lockfile
bun run build

bun run test           # 单元测试
bun run check          # 快速本地检查
bun run check:release  # 完整子进程 e2e 测试套件
```

[开发指南](docs/development.md) · [架构](docs/architecture.md) · [测试](docs/testing.md) · [品牌素材](brand/README.md)

## <a name="license"></a>许可证

采用 [MIT](LICENSE) 许可证。[brand/fonts](brand/fonts/) 目录下的随附字体继续保留各自的 SIL Open Font License 1.1 声明。
