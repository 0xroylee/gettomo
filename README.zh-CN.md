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

GetTomo 帮你协调在本机运行的 AI 编程智能体。比如发版前，一名成员可以排查登录故障，另一名成员同时检查测试覆盖情况。团队负责人分配任务、汇总结果，你在一个会话里就能看到结论，省去在多个会话之间复制粘贴的步骤。

从终端就能开始，Slack、Discord 和 Telegram 都是可选的。[观看 44 秒演示](https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/brand/demo/GetTomo.mp4) · [团队如何协作（英文）](docs/concepts.md)

## <a name="quick-start"></a><a name="install"></a><a name="安装"></a><a name="terminal"></a><a name="终端命令行"></a><a name="或在终端手动安装"></a>快速开始

- [Node.js](https://nodejs.org/) 自带 `npx`，用它可以直接运行 GetTomo，无需全局安装。命令行工具本身需要 [Bun](https://bun.sh) 1.4.4 或更高版本。
- 启动**一个运行环境**来托管编程会话。使用 [Paseo](https://paseo.sh) 时，先登录模型服务商。使用 [Orca、Herdr 或 Rex](docs/terminal-runtimes.md#choose-a-host) 时，先登录 Codex 或 Claude Code 等命令行编程助手。

在终端检查这两个命令是否可用。

```bash
npx --version
bun --version
```

### 1. 配置团队

选择一个你信任的项目，确认 `package.json` 的 `scripts` 下有 `test`，在项目目录中运行以下命令。

```bash
npx gettomo@latest setup
```

如果向导提示选择运行环境，就选你正在用的那个，再选择可用的模型服务商和模型。配置会保存在本机。首次配置成功后，你会看到 **`@engineering`** 团队，**Alex** 是负责人，**Max** 是工程师。如果已有成员，请把下面的名字换成自己的团队名和成员名。

### 2. 问一个可以核对答案的问题

模型服务商会收到提示词和上下文。规划、调查和汇总都可能消耗模型额度。提示词里的“只读”表达了你的要求，智能体实际能做什么取决于[运行环境的权限设置](docs/configuration.md#what-is-not-protected)。

```bash
npx gettomo@latest ask @engineering "请让 max 找出 package.json 里的测试命令，并汇总结果。只读，不要修改文件。"
```

### 3. 核对结果

找到 Max 的任务和 Alex 的最终报告。假设项目中写的是 `"test": "bun test"`，纯文本输出可能如下。

```console
Task #1 → alex (@engineering leader): completed
  Task #2 → max: completed

Final report from alex (#3, completed)
    测试命令是 bun test。
```

对照自己项目的 `package.json` 中的 `scripts.test` 核实答案。运行以下命令查看任务分工。实际任务编号可能不同，旧版也可能[使用不同的名称](docs/concepts.md#why-does-the-cli-say-group)。

```bash
npx gettomo@latest tasks
```

### 常见问题

| 遇到的问题 | 解决方法 |
| --- | --- |
| 找不到 `npx` 或 `bun` | 按上面的说明安装缺少的工具，重新打开终端，再检查版本。 |
| 向导找不到运行环境，或自动选了其他环境 | 启动运行环境，运行 `npx gettomo@latest setup --runtime orca`，将 `orca` 换成实际名称。用 `npx gettomo@latest --help` 查看支持的运行环境。 |
| 提示“No ready models” | 向导可能只保存了配置，尚未创建团队。检查登录状态，运行 `npx gettomo@latest models`，有可用模型后重新运行配置向导。 |
| 找不到 `@engineering` | 用 `npx gettomo@latest group list` 查看团队，用 `npx gettomo@latest list` 查看成员。使用列出的名字，或重新运行配置向导创建团队。 |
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

[44 秒演示 · 100 多个会话，一个指挥部](brand/demo/README.md) · [Slack](docs/slack.md) · [Discord](docs/bots.md#discord) · [Telegram](docs/bots.md#telegram)

<a name="slack"></a><a name="telegram-and-discord"></a>运行 `npx gettomo@latest slack setup`、`npx gettomo@latest discord setup` 或 `npx gettomo@latest telegram setup`，按向导提示配对。在项目目录运行 `npx gettomo@latest bridge start` 启动[本地聊天桥接](docs/coordinator.md)。

**选择谁能看见回复。** 通过 CLI 或配置向导绑定频道时，默认只显示状态。在 Slack 和 Discord 频道里发送 `@GetTomo bind` 会向该频道所有人分享回复。希望只显示进度时，请发送 `@GetTomo bind status`。Telegram 群组始终只显示状态。

<a name="coordinate-a-group"></a><a name="find-and-continue-a-session"></a>在私信中发送 `@engineering: 这次发版有什么风险？`，或单独问 Max `max: 哪些测试还没覆盖？`。用 [`/tomo inbox`](docs/sessions.md#what-needs-you) 查看待处理事项和可收取的回复。[在聊天中继续终端会话](docs/sessions.md)

<a name="keep-watch-after-closing-the-terminal"></a><a name="queue-a-group-run"></a><a name="queue-work-explicitly"></a>聊天桥接也会推进[排队的团队任务](docs/groups.md#queue-a-group-run)。在另一个项目目录运行 `npx gettomo@latest bridge start` 即可切换聊天所用的项目。`npx gettomo@latest daemon` 仍可作为别名使用。

## TypeScript SDK

在刚才的项目中安装 SDK 和 CLI，即可用代码让同一个团队审查发版风险。即使用 Node.js 20 或更高版本运行应用，也要确保 `PATH` 中有 Bun 1.4.4 或更高版本。

```sh
bun add @gettomo/sdk@0.3.0 gettomo@0.5.0
```

将以下代码保存为 `review.mjs`，运行 `bun review.mjs` 或 `node review.mjs`。

```ts
import GetTomo from "@gettomo/sdk";

const tomo = new GetTomo();
const team = await tomo.teams.retrieve("engineering");
const run = await team.run("请让 max 检查项目，汇总发版风险。只读，不要修改文件。");
console.log(run.result ?? run.error ?? `Run ${run.id} is ${run.status}`);
```

脚本会打印最终报告或错误信息。如果审查仍在进行，会显示任务编号和状态。

[用 TypeScript 创建团队](docs/sdk.md#run-a-review) · [继续团队任务](docs/sdk.md#resume-a-team-run) · [从 SDK 0.2 迁移](docs/sdk.md#migrate-from-sdk-02)

## <a name="ai-setup"></a>让 AI 自动安装与配置

也可以让编程助手引导你完成配置。在项目中打开 Claude Code、Codex、Cursor、Windsurf 或 Paseo，粘贴以下提示词。

```text
请阅读 https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/docs/agent-setup.md 并按步骤为当前项目配置 GetTomo。所有 CLI 命令都用 npx gettomo@latest 运行，跳过全局安装。
```

## <a name="how-it-works-and-data-boundaries"></a>工作方式与数据边界

![在 Slack、Telegram 或 Discord 指挥部向 @engineering 分派任务。负责人 Alex 让 Max 和 Luna 分别在本地会话中处理任务，再将结果汇总回指挥部。](brand/applications/gettomo-diagram.zh-CN.png)

图中展示的是扩充后的团队。Alex 让 Max 追踪登录跳转逻辑，让 Luna 检查登录界面，再汇总两人的发现。初始团队 `@engineering` 只有 Alex 和 Max。[团队指南](docs/groups.md) 演示了如何另外创建包含 Luna 和 QA 的 `@delivery` 团队。

<a name="share-project-notes"></a><a name="how-it-works"></a><a name="other-execution-hosts"></a>**任务在哪里运行？** 默认运行环境 [Paseo](https://paseo.sh) 使用自身的权限设置。[Orca、Herdr 和 Rex](docs/terminal-runtimes.md) 默认启动只读会话。需要修改文件时，在 CLI 中使用 `--edit` 即可在独立 Git 工作树中操作。GetTomo 不提供额外的文件系统沙箱。

**哪些数据会被共享？** 角色和记忆保存在本机，相关内容会随提示词发送给模型。成员之间可以共享[项目备注](docs/configuration.md#share-project-notes)和任务结果。模型服务商会收到提示词和上下文，聊天平台会收到通过它发送的消息，`npx gettomo@latest deliver` 会连接 GitHub。GetTomo 不设云端中继。

**请保护好 GetTomo 数据目录。** 本地 SQLite 文件可能包含明文机器人令牌和回复内容。GetTomo 创建的私有状态文件在 POSIX 系统上的权限为 `0600`。[权限与隐私](docs/configuration.md#what-is-not-protected)

## <a name="docs"></a>文档

[TypeScript SDK 指南](docs/sdk.md) · [SDK 快速上手与方法说明](packages/sdk/README.md) · [从 SDK 0.2 迁移](docs/sdk.md#migrate-from-sdk-02)

[全部指南](docs/README.md) · [术语表](GLOSSARY.md) · [快速开始](docs/quick-start.md) · [AI 自动配置](docs/agent-setup.md) · <a name="find-the-right-friend" href="docs/sessions.md#find-the-right-friend">成员与会话推荐</a> · [会话复用](docs/sessions.md) · [团队协作](docs/groups.md) · [本地聊天桥接](docs/coordinator.md) · [运行环境定时任务](docs/coordinator.md#queue-work-explicitly) · [MCP 工具](docs/mcp.md) · [配置与本地数据](docs/configuration.md) · <a name="what-is-not-protected" href="docs/configuration.md#what-is-not-protected">权限与隐私</a> · [Slack](docs/slack.md) · [Telegram](docs/bots.md#telegram) · [Discord](docs/bots.md#discord) · [GitHub 交付](docs/terminal-runtimes.md#deliver-edits-as-a-pull-request) · [更新日志](CHANGELOG.md)

## <a name="milestones"></a>里程碑

在 [GitHub 里程碑](https://github.com/0xroylee/gettomo/milestones)跟踪开发进度，在 [CHANGELOG.md](CHANGELOG.md) 查看各版本完整变更记录。

- [x] [**v0.5.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.5.0) — [SDK 0.3.0](docs/sdk.md) 与 CLI 共用本地团队。通过 `team.run(goal)` 交给团队一个目标，随后可以查看、继续或取消任务。[SDK 不兼容变更与迁移指南](docs/sdk.md#migrate-from-sdk-02)
- [x] [**v0.4.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.4.0) — [SDK 0.2 的 Space 和工作流](https://github.com/0xroylee/gettomo/blob/v0.4.0/docs/sdk.md)、[MCP 工具](docs/mcp.md)和 Slack 每日简报。
- [x] [**v0.3.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.3.0) — 本地运行环境、独立工作树编辑、团队队列和聊天桥接。
- [ ] [**v0.6.0**](https://github.com/0xroylee/gettomo/milestone/4)。可复用的团队技能、按需加载的成员技能，以及用于对比模型并提出角色改进建议的 `gettomo bench`。[#52](https://github.com/0xroylee/gettomo/issues/52) · [#53](https://github.com/0xroylee/gettomo/issues/53)
- [ ] [**v1.0.0**](https://github.com/0xroylee/gettomo/milestone/5)。稳定 SDK、无界面入口与运行环境契约，并提供带版本号的 SQLite 迁移保障。[#54](https://github.com/0xroylee/gettomo/issues/54)
- [ ] **后续计划。** 按 token 预算组装上下文、自动会话摘要、`MEMORY.md` 压缩，以及跨运行环境的精简交接包。[#51](https://github.com/0xroylee/gettomo/issues/51)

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
