# gettomo

<p align="center">
  <img src="brand/logo/icon-128.png" alt="GetTomo" width="100" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo">npm</a> · <a href="#安装">安装</a> · <a href="#让-ai-自动安装与配置">AI 配置</a> · <a name="quick-start" href="docs/quick-start.md">快速开始</a> · <a href="docs/README.md">文档</a> · <a href="#里程碑">里程碑</a>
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

[![GetTomo — 在同一个会话串里和编程智能体协作。点击观看 44 秒演示。](brand/applications/gettomo-readme.png)](https://raw.githubusercontent.com/0xroylee/gettomo/develop/brand/demo/GetTomo.mp4)

[44 秒发布演示和字幕](brand/demo/README.md) · [当前支持的运行环境](docs/terminal-runtimes.md)

**把本地编程智能体桥接到 Slack、Discord 和 Telegram，把聊天窗口变成你的指挥部。**

- **统一聊天入口与成员头像。** 通过一次性配对码 `pair <CODE>` 连接 [Slack](docs/slack.md) 和 [Discord](docs/bots.md#discord)，或通过 `/start` 连接 [Telegram](docs/bots.md#telegram)，在频道里发 `@GetTomo bind` 即可绑定，Slack 回复会直接以对应成员的名字和头像发出，并支持 `gettomo set <name> avatar` 自定义。
- **原生 `/` 斜杠命令与零 token 视图。** 在 Slack、Discord 和 Telegram 中输入 `/` 即可调出 `/whats-going-on`、`/daily-review`、`/team`、`/tasks` 和 `/tomo help`（Telegram 使用下划线格式），还可以在 `commands.yaml` 中扩展只读 `$ARGUMENTS` 模板命令。
- **团队协作与会话接力。** 向 `@engineering` 发送任务，由 Alex 分派给 Max 并汇总最终报告；也可以通过 `suggest <主题>`、`link #12` 和 `resume #12` 在终端和聊天之间无缝接力。[团队协作 →](docs/groups.md) · [会话管理 →](docs/sessions.md)
- **自动切换项目与后台卡顿监控。** 在任意项目目录运行 `gettomo daemon start` 即可自动切换当前项目，限制团队并发数，并在终端关闭后继续跟踪卡顿与权限请求。[后台运行 →](docs/coordinator.md)
- **本地角色、记忆与隔离工作树交付。** 为每个成员在本地配置模型、角色和记忆。Paseo 遵循其自身的工具权限模式；在终端运行环境（Orca、Herdr 和 Rex）中，会话默认只读，仅在本地显式传入 `--edit` 时于独立 Git 工作树中修改代码并在创建 PR 前预览校验。[本地数据 →](docs/configuration.md) · [终端运行环境 →](docs/terminal-runtimes.md)

---

## 安装

需要 [Bun](https://bun.sh) 1.4.4 或更高版本和 npm。[本地构建](docs/release.md) · [从 Agent Friends 升级](docs/release.md#upgrade-and-roll-back)

### 让 AI 自动安装与配置

点击下方代码块右上角的复制按钮，粘贴到你项目里的 Claude Code、Codex、Cursor、Windsurf 或 Paseo：

```text
请阅读 https://raw.githubusercontent.com/0xroylee/gettomo/v0.3.4/docs/agent-setup.md 并按步骤为当前项目配置 GetTomo。
```

### 或在终端手动安装

启动 [Paseo](https://paseo.sh) 并登录模型服务商，或[选择终端运行环境](docs/terminal-runtimes.md#choose-a-host)后执行：

```bash
npm install -g gettomo@latest
gettomo setup
gettomo ask @engineering "Have max inspect the repository root and summarize the stack and test commands. Inspect files only; do not run commands."
```

本地运行 Paseo 时，`gettomo setup` 会自动选中它，只需选择服务商和模型，即可在全新环境中创建由 `alex` 与 `max` 组成的 `@engineering` 初始团队；已有环境会保留现有团队，请替换为 `setup` 输出的实际团队或成员名称，且每次 `ask` 都会消耗模型服务商额度。需要接入聊天工具时，再运行 `gettomo slack setup`、`gettomo telegram setup` 或 `gettomo discord setup`。[快速开始 →](docs/quick-start.md) · [AI 自动配置指南 →](docs/agent-setup.md)

## 工作方式与数据边界

**为什么做桥接，而不是再造一个智能体 CLI？** GetTomo 把 Slack、Discord 或 Telegram 桥接到你本机的智能体宿主，让聊天工具成为指挥中心。Paseo 原生管理智能体会话，Orca、Herdr 和 Rex 则提供终端宿主，让 GetTomo 在其中运行 Claude Code 或 Codex。你可以在聊天里发起任务或关联宿主上已有的任务，然后在同一条线程里持续跟进同一位成员或 `@team` 负责人。

**我的数据会流向哪里？** GetTomo 本身没有托管后端或云端中继，新建的本地状态文件在 POSIX 上默认使用 `0600` 权限，其中包括保存明文机器人令牌的 SQLite 数据库。外部流量只流向你自己接入的服务：模型服务商会收到提示词和本地上下文，聊天平台会看到你发出的提示词、状态更新，以及私信或共享频道中的回复（status-only 频道不包含智能体回复内容），`gettomo deliver` 会与 GitHub 通信。GetTomo 自身不额外提供文件系统沙箱，详情见[权限与隐私](docs/configuration.md#what-is-not-protected)。

## 文档

[全部指南](docs/README.md) · [快速开始](docs/quick-start.md) · [推荐合适的智能体](docs/sessions.md#find-the-right-friend) · [复用会话](docs/sessions.md) · [团队](docs/groups.md) · [定时任务](docs/coordinator.md#queue-work-explicitly) · [配置](docs/configuration.md) · [权限与隐私](docs/configuration.md#what-is-not-protected) · [Slack](docs/slack.md) · [Telegram](docs/bots.md#telegram) · [Discord](docs/bots.md#discord) · [GitHub 交付](docs/terminal-runtimes.md#deliver-edits-as-a-pull-request) · [更新日志](CHANGELOG.md)

## 里程碑

在 [GitHub 里程碑](https://github.com/0xroylee/gettomo/milestones) 查看进度，在 [CHANGELOG.md](CHANGELOG.md) 查看已发布版本的变更记录。

- [x] [**v0.3.0**](https://github.com/0xroylee/gettomo/milestone/1)，[已发布](https://github.com/0xroylee/gettomo/releases/tag/v0.3.0)：面向 Paseo、Orca、Herdr 和 Rex 的无界面命令行版本，支持隔离工作树修改、经校验的 PR 交付、团队队列、Slack/Telegram/Discord 桥接与按角色区分的 Discord 机器人身份。[#45](https://github.com/0xroylee/gettomo/issues/45) · [#48](https://github.com/0xroylee/gettomo/issues/48)
- [ ] [**v0.4.0**](https://github.com/0xroylee/gettomo/milestone/2)：面向个人智能体的无界面 `gettomo mcp` 服务、有界多机器人团队讨论和主动会话分流。[#49](https://github.com/0xroylee/gettomo/issues/49) · [#50](https://github.com/0xroylee/gettomo/issues/50)
- [ ] [**v0.5.0**](https://github.com/0xroylee/gettomo/milestone/3)：按 token 预算组装上下文、自动会话摘要、`MEMORY.md` 压缩以及跨运行环境的精简交接包。[#51](https://github.com/0xroylee/gettomo/issues/51)
- [ ] [**v0.6.0**](https://github.com/0xroylee/gettomo/milestone/4)：在隔离工作树中运行有界 `@group` 修改、审查、检查与修复流水线，`gettomo bench` 多模型基准测试，以及 Meta-Optimizer 角色与笔记改进建议。[#52](https://github.com/0xroylee/gettomo/issues/52) · [#53](https://github.com/0xroylee/gettomo/issues/53)
- [ ] [**v1.0.0**](https://github.com/0xroylee/gettomo/milestone/5)：发布公开的 `@gettomo/sdk` TypeScript 包、稳定的无界面入口与运行环境控制器契约，以及带版本号的 SQLite 迁移保障。[#54](https://github.com/0xroylee/gettomo/issues/54)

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
