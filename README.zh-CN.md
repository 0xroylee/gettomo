# gettomo

<p align="center">
  <img src="brand/logo/icon-128.png" alt="GetTomo" width="100" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo">npm</a> · <a href="#安装">安装</a> · <a href="#让-ai-自动安装与配置">AI 配置</a> · <a name="quick-start" href="docs/quick-start.md">快速开始</a> · <a href="docs/sdk.md">TypeScript SDK</a> · <a href="docs/README.md">文档</a> · <a href="#里程碑">里程碑</a>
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

---

[![GetTomo：在同一个会话串里和编程成员协作。点击观看 44 秒演示。](brand/applications/gettomo-readme.png)](https://raw.githubusercontent.com/0xroylee/gettomo/develop/brand/demo/GetTomo.mp4)

[44 秒演示 · 100 多个会话，一个指挥部](brand/demo/README.md) · [当前支持的运行环境](docs/terminal-runtimes.md) · [术语表](GLOSSARY.md)

**通过 GetTomo，你可以从自己的应用、终端或聊天机器人向本机编程智能体分派工作，并收取回复。**

想把 GetTomo 接入已有的机器人？从 [TypeScript SDK 指南](docs/sdk.md) 开始。搭配安装 `@gettomo/sdk@0.2.0` 和 `gettomo@0.4.0`，即可定义 Bot、在独立的 Thread 中并行审查代码，或向现有成员和团队提问。

- **统一聊天指挥部与成员头像。** 在私信中使用 `pair <CODE>` 连接 [Slack](docs/slack.md) 和 [Discord](docs/bots.md#discord)，或通过 `/start` 连接 [Telegram](docs/bots.md#telegram)，再在频道里发送 `@GetTomo bind` 完成绑定。授予 Slack 应用 `chat:write.customize` 权限后，运行 `gettomo set max avatar :rocket:` 即可更改 Max 回复时的头像。
- **原生 `/` 斜杠命令与零 token 视图。** 私信主机器人 [`/tomo inbox`](docs/sessions.md#what-needs-you)，按项目查看需要处理的阻塞项和待收取的回复。在 Slack、Discord 和 Telegram 中输入 `/` 即可调出 `/whats-going-on`、`/daily-review`、`/team`、`/tasks` 和 `/tomo help`，Telegram 使用下划线格式，还可以在 `commands.yaml` 中扩展只读 `$ARGUMENTS` 模板命令。
- **负责人调度团队与多会话管理。** 在指挥部向 `@engineering` 发送一条任务，由团队负责人 `alex` 拆解分派给 `max` 等成员、统筹多个本地会话并向指挥部汇报汇总结果；也可以通过 `suggest <主题>`、`link #12` 和 `resume #12` 在终端和聊天之间接力。[团队协作 →](docs/groups.md) · [会话管理 →](docs/sessions.md)
- **常驻本地聊天桥接与自动切换项目。** 在任意项目目录运行 `gettomo daemon start` 即可切换当前项目的指挥部路由并推进排队的团队任务，底层实时会话的调度与监管交由运行环境负责。[后台进程 →](docs/coordinator.md)
- **本地角色、记忆与隔离工作树交付。** 为每位成员在本地配置模型、角色和记忆。Paseo 遵循其自身的工具权限模式；在 Orca、Herdr 和 Rex 等终端运行环境中，会话默认只读，仅在本地显式传入 `--edit` 时于独立 Git 工作树中修改代码并在创建 PR 前预览校验。[本地数据 →](docs/configuration.md) · [终端运行环境 →](docs/terminal-runtimes.md)

---

## 安装

需要 [Bun](https://bun.sh) 1.4.4 或更高版本和 npm。[本地构建](docs/release.md) · [从 Agent Friends 升级](docs/release.md#upgrade-and-roll-back)

### 让 AI 自动安装与配置

点击下方代码块右上角的复制按钮，粘贴到你项目里的 Claude Code、Codex、Cursor、Windsurf 或 Paseo：

```text
请阅读 https://raw.githubusercontent.com/0xroylee/gettomo/v0.4.0/docs/agent-setup.md 并按步骤为当前项目配置 GetTomo。
```

### 或在终端手动安装

启动 [Paseo](https://paseo.sh) 并登录模型服务商，或[选择终端运行环境](docs/terminal-runtimes.md#choose-a-host)后执行：

```bash
npm install -g gettomo@latest
gettomo setup
gettomo ask @engineering "Have max inspect the repository root and summarize the stack and test commands. Inspect files only; do not run commands."
```

本地运行 Paseo 时，`gettomo setup` 会自动选中它，只需选择服务商和模型，即可在全新环境中创建 `@engineering` 初始团队，其中 `alex` 担任负责人、`max` 作为成员；已有环境会保留现有团队，请替换为 `setup` 输出的实际团队或成员名称，且每次 `ask` 都会消耗模型服务商额度。需要接入聊天指挥部时，运行 `gettomo slack setup`、`gettomo telegram setup` 或 `gettomo discord setup`。[快速开始 →](docs/quick-start.md) · [AI 自动配置指南 →](docs/agent-setup.md)

## 工作方式与数据边界

![在 Slack、Telegram 或 Discord 指挥部向 @engineering 分派任务。负责人 Alex 让 Max 和 Luna 分别在本地会话中处理任务，再将结果汇总回指挥部。](brand/applications/gettomo-diagram.zh-CN.png)

**指挥部、团队负责人与本地会话如何协作？** 在已配对的聊天窗口里发送 `@engineering: 为什么登录后跳转到了 /home？`。图中，负责人 Alex 让 Max 排查跳转逻辑，让 Luna 检查登录界面。两人在本机的不同会话里同时处理任务，Alex 再把两人的发现汇总成一条消息发回**指挥部**。

初始团队只有 Alex 和 Max。图中的示例团队[增加了 Luna](docs/groups.md)。你也可以直接发消息给单个成员，例如 `max: 哪个测试失败了？`。

为本地会话[选择一个运行环境](docs/terminal-runtimes.md#choose-a-host)。默认使用 Paseo，也可以选择 Orca、Herdr 或 Rex。为保持兼容，命令行和本地文件仍沿用 `group`、`--lead` 和 `friends/` 等名称，详见[术语表](GLOSSARY.md)。

**成员、模型、运行环境与聊天桥接有什么区别？** 把所有层级都叫做“bot”容易混淆四个完全不同的概念：

| 层级 | 规范术语 | 示例 | 实际作用 |
| --- | --- | --- | --- |
| 聊天接入 | **聊天桥接 / Chat bridge** | Slack 应用、Discord 机器人、Telegram 机器人 | 把聊天里的**指挥部**连接到本机的 GetTomo。 |
| 中层管理 | **成员 / 团队 / 负责人** | `alex`、`max`、`@engineering` | 拥有独立职责与私有记忆的角色，负责拆解任务、分派成员并向**指挥部**汇总结果。 |
| 大脑引擎 | **模型 / Model** | Grok、Claude、Codex | 驱动成员思考的模型服务商与具体模型，本身不是独立的机器人软件。 |
| 会话协调宿主 | **运行环境 / Runtime** | Paseo、Orca、Herdr、Rex | 在本机启动、协调和监管实时**会话**的宿主管理层，不是大模型也不是聊天机器人。 |

**我的数据会流向哪里？** GetTomo 本身没有托管后端或云端中继，新建的本地状态文件在 POSIX 上默认使用 `0600` 权限，其中包括保存明文机器人令牌的 SQLite 数据库。外部流量只流向你自己接入的服务：模型服务商会收到提示词和本地上下文，聊天平台会看到你发出的提示词、状态更新，以及私信或共享频道中的回复，仅同步状态的频道不包含智能体回复内容，`gettomo deliver` 会与 GitHub 通信。GetTomo 自身不额外提供文件系统沙箱，详情见[权限与隐私](docs/configuration.md#what-is-not-protected)。

## 文档

[TypeScript SDK 指南](docs/sdk.md) · [SDK 方法与工作流示例](packages/sdk/README.md)

[全部指南](docs/README.md) · [术语表](GLOSSARY.md) · [快速开始](docs/quick-start.md) · [推荐合适的成员](docs/sessions.md#find-the-right-friend) · [复用会话](docs/sessions.md) · [团队](docs/groups.md) · [定时任务](docs/coordinator.md#queue-work-explicitly) · [配置](docs/configuration.md) · [权限与隐私](docs/configuration.md#what-is-not-protected) · [Slack](docs/slack.md) · [Telegram](docs/bots.md#telegram) · [Discord](docs/bots.md#discord) · [GitHub 交付](docs/terminal-runtimes.md#deliver-edits-as-a-pull-request) · [更新日志](CHANGELOG.md)

## 里程碑

在 [GitHub 里程碑](https://github.com/0xroylee/gettomo/milestones) 查看进度，在 [CHANGELOG.md](CHANGELOG.md) 查看已发布版本的变更记录。

- [x] [**v0.3.0**](https://github.com/0xroylee/gettomo/milestone/1)，[已发布](https://github.com/0xroylee/gettomo/releases/tag/v0.3.0)：面向 Paseo、Orca、Herdr 和 Rex 的无界面命令行版本，支持隔离工作树修改、经校验的 PR 交付、团队队列、Slack/Telegram/Discord 桥接与按角色区分的 Discord 机器人身份。[#45](https://github.com/0xroylee/gettomo/issues/45) · [#48](https://github.com/0xroylee/gettomo/issues/48)
- [x] [**v0.4.0**](https://github.com/0xroylee/gettomo/milestone/2) [已发布](https://github.com/0xroylee/gettomo/releases/tag/v0.4.0)，支持 [SDK 0.2.0 的 Space 和工作流 API](docs/sdk.md)、供个人智能体使用的 [MCP 服务](docs/mcp.md)，以及指定 Space 的 Slack 每日简报。[Focus-Shield 设计](docs/focus-shield.md)介绍了后续计划中的通知和可选交叉审查。
- [ ] [**v0.5.0**](https://github.com/0xroylee/gettomo/milestone/3)：按 token 预算组装上下文、自动会话摘要、`MEMORY.md` 压缩以及跨运行环境的精简交接包。[#51](https://github.com/0xroylee/gettomo/issues/51)
- [ ] [**v0.6.0**](https://github.com/0xroylee/gettomo/milestone/4)：可复用的团队技能、按需加载的成员技能，以及用于比较模型和提出角色改进建议的 `gettomo bench`。[#52](https://github.com/0xroylee/gettomo/issues/52) · [#53](https://github.com/0xroylee/gettomo/issues/53)
- [ ] [**v1.0.0**](https://github.com/0xroylee/gettomo/milestone/5)：稳定 SDK、无界面入口和运行环境契约，并提供带版本号的 SQLite 迁移保障。[#54](https://github.com/0xroylee/gettomo/issues/54)

## 致谢

感谢[贡献者](https://github.com/0xroylee/gettomo/graphs/contributors)和在自己的项目里试用 GetTomo 的开发者。[反馈问题 →](https://github.com/0xroylee/gettomo/issues/new/choose)

## 智能体须知

修改仓库前请阅读 [AGENTS.md](AGENTS.md)，提交议题或 PR 前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开发

```bash
git clone https://github.com/0xroylee/gettomo.git
cd gettomo
bun install --frozen-lockfile
bun run build

bun run test     # 单元测试
bun run check    # 快速本地检查（完整 e2e 使用 check:release）
```

[开发指南](docs/development.md) · [架构](docs/architecture.md) · [测试](docs/testing.md) · [品牌素材](brand/README.md)

## 许可证

采用 [MIT](LICENSE) 许可证。[brand/fonts](brand/fonts/) 目录下的随附字体继续遵循其各自的 SIL Open Font License 1.1 协议。
