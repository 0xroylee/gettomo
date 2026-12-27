# <img src="brand/logo/icon-128.png" width="36" alt="" />GetTomo

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo">npm</a> · <a href="#快速开始">快速开始</a> · <a href="#typescript-sdk">TypeScript SDK</a> · <a href="#终端命令行">终端</a> · <a href="#让-ai-自动安装与配置">AI 配置</a> · <a href="#聊天指挥部">聊天指挥部</a> · <a href="#文档">文档</a> · <a href="#里程碑">里程碑</a>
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

**给本地编程团队一个目标，让智能体分工协作，由负责人汇总成一份报告。** 用 TypeScript 定义团队后，也能在终端或聊天中与同一批成员协作。[观看 44 秒演示](https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/brand/demo/GetTomo.mp4)

## <a name="quick-start"></a><a name="install"></a><a name="安装"></a>快速开始

从下方的 SDK、终端或 AI 配置中任选一种方式。先启动 [Paseo](https://paseo.sh) 并登录模型服务商，或[选择终端运行环境](docs/terminal-runtimes.md#choose-a-host)。请在包含 `package.json` 的可信项目中操作。调用模型会消耗服务商额度。

### TypeScript SDK

使用 [Bun](https://bun.sh) 1.4.4 或更高版本将 SDK 和 CLI 添加到项目中。即使用 Node.js 20 或更高版本运行应用，也要确保终端能直接运行 Bun。

```sh
bun add @gettomo/sdk@0.3.0 gettomo@0.5.0
```

把以下代码保存为 `review.mjs`，运行 `node review.mjs` 或 `bun review.mjs`。如果已有同名成员且角色不同，请换用新名称。

```ts
import GetTomo from "@gettomo/sdk";

const tomo = new GetTomo();
const team = await tomo.teams.create({
  name: "release",
  lead: "mira",
  agents: {
    mira: "Delegate the API and test reviews, then summarize the risks.",
    api: "Review APIs and business logic.",
    qa: "Find missing tests and edge cases.",
  },
});

const run = await team.run("Review this repository before release.");
console.log(run.result ?? run.error ?? `Run ${run.id} is ${run.status}`);
```

Mira 可以直接回答，也可以分派 API 审查和测试任务，再汇总结果。脚本会打印报告、当前状态或错误信息。团队会保存在本机，可运行 `npx gettomo@latest group show release` 查看。

如果没有可用的默认模型，或有多个默认模型，请运行 `npx gettomo@latest models`，从列表中选一个完整 ID，填入 `new GetTomo({ model: "provider/model" })`。[继续团队任务](docs/sdk.md#resume-a-team-run) · [从 SDK 0.2 迁移](docs/sdk.md#migrate-from-sdk-02)

### <a name="terminal"></a><a name="或在终端手动安装"></a>终端命令行

确保终端能运行 `npx` 和 Bun 1.4.4 或更高版本，即可在项目目录直接运行 GetTomo，无需全局安装。如果还没有成员，向导会创建 `@engineering` 团队，由 Alex 负责，Max 参与。如果已有团队，请在最后一条命令中使用实际的团队和成员名称。比如，先试用了上面的 SDK 示例，就把 `@engineering` 和 `max` 换成 `@release` 和 `api`。

```bash
npx gettomo@latest setup
npx gettomo@latest ask @engineering "Have max inspect the repository root and summarize the stack and test commands. Read only."
```

运行 `npx gettomo@latest tasks` 查看团队的任务记录。[CLI 快速开始](docs/quick-start.md) · <a name="install-a-local-release" href="docs/release.md">本地构建</a> · [升级指南](docs/release.md#upgrade-and-roll-back)

### <a name="ai-setup"></a>让 AI 自动安装与配置

也可以让编程助手引导你完成配置。在项目中打开 Claude Code、Codex、Cursor、Windsurf 或 Paseo，粘贴以下提示词。

```text
请阅读 https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/docs/agent-setup.md 并按步骤为当前项目配置 GetTomo。所有 CLI 命令都用 npx gettomo@latest 运行，跳过全局安装。
```

---

## <a name="chat-headquarters"></a>聊天指挥部

[![GetTomo：在同一个会话串里和编程成员协作。点击观看 44 秒演示。](brand/applications/gettomo-readme.png)](https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/brand/demo/GetTomo.mp4)

[44 秒演示 · 100 多个会话，一个指挥部](brand/demo/README.md) · [Slack](docs/slack.md) · [Discord](docs/bots.md#discord) · [Telegram](docs/bots.md#telegram)

<a name="slack"></a><a name="telegram-and-discord"></a>运行 `npx gettomo@latest slack setup`、`npx gettomo@latest discord setup` 或 `npx gettomo@latest telegram setup`，按向导提示配对。在项目目录运行 `npx gettomo@latest bridge start` 启动[本地聊天桥接](docs/coordinator.md)。

**选择谁能看见回复。** 通过 CLI 或配置向导绑定频道时，默认只显示状态。在 Slack 和 Discord 频道里发送 `@GetTomo bind` 会向该频道所有人分享回复。希望只显示进度时，请发送 `@GetTomo bind status`。Telegram 群组始终只显示状态。

<a name="coordinate-a-group"></a><a name="find-and-continue-a-session"></a>使用 SDK 示例团队时，在私信里发送 `@release: 这次发版有什么风险？`，也可以单独提问 `api: 哪些接口改了？`。使用初始团队时，换成 `@engineering` 或 `max`。用 [`/tomo inbox`](docs/sessions.md#what-needs-you) 查看待处理事项和可收取的回复。[在聊天中继续终端会话](docs/sessions.md)

<a name="keep-watch-after-closing-the-terminal"></a><a name="queue-a-group-run"></a><a name="queue-work-explicitly"></a>聊天桥接也会推进[排队的团队任务](docs/groups.md#queue-a-group-run)。在另一个项目目录运行 `npx gettomo@latest bridge start` 即可切换聊天所用的项目。`npx gettomo@latest daemon` 仍可作为别名使用。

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
