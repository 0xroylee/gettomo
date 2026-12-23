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
  <a href="https://github.com/0xroylee/gettomo/stargazers"><img src="https://img.shields.io/github/stars/0xroylee/gettomo?style=flat&labelColor=333333&color=666666&logo=github" alt="GitHub 星标" /></a>
  <a href="https://github.com/0xroylee/gettomo/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/0xroylee/gettomo/ci.yml?branch=develop&label=CI&labelColor=333333&color=666666" alt="develop 分支的构建状态" /></a>
</p>

---

[![GetTomo — 在同一个会话串里和编程智能体协作。点击观看 44 秒演示。](brand/applications/gettomo-readme.png)](https://raw.githubusercontent.com/0xroylee/gettomo/develop/brand/demo/GetTomo.mp4)

[44 秒发布演示和字幕](brand/demo/README.md) · [当前支持的运行环境](docs/terminal-runtimes.md)

**找到上次的编程会话，接着往下做。**

- **找回上下文** — 给机器人发私信 `suggest login redirect`。如果 Max 在任务 #12 里排查过登录跳转问题，发 `resume #12 哪个测试失败了？` 就能在原会话里追问。[会话管理 →](docs/sessions.md)
- **在终端和聊天工具之间切换** — 在命令行发起任务，再通过 [Slack](docs/slack.md)、[Telegram 或 Discord](docs/bots.md) 私信发送 `link #12`。关联时不会调用模型，回复确认消息才会继续会话。
- **把任务交给团队** — 给 `@engineering` 发一个任务，Alex 可以分派给 Max 和 Luna，等两人完成后汇总结果。[团队协作 →](docs/groups.md)
- **安排队列** — 限制并发数，取消尚未发出的任务，或把确定失败的任务交给另一位成员重试。[队列管理 →](docs/groups.md#queue-a-group-run)
- **发现卡住的任务** — 关掉终端后，本地协调进程会继续监控进度和待处理的权限请求。[后台运行 →](docs/coordinator.md)
- **定义每个智能体的角色** — 分别选择模型、编辑记忆，再用项目笔记共享背景信息。角色配置和任务记录保存在本机。[本地数据 →](docs/configuration.md)
- **先检查改动，再提交 PR** — 通过 Orca、Herdr 或 Rex 让一个智能体在独立的 Git 工作树里修改代码。预览文件并确认后，GetTomo 执行检查并创建 PR。[终端运行环境 →](docs/terminal-runtimes.md)

---

## 安装

需要 [Bun](https://bun.sh) 1.4.4 或更高版本和 npm。[本地构建](docs/release.md) · [从 Agent Friends 升级](docs/release.md#upgrade-and-roll-back)

### 让 AI 自动安装与配置

点击下方代码块右上角的复制按钮，粘贴到你项目里的 Claude Code、Codex、Cursor、Windsurf 或 Paseo：

```text
请通过网页读取或 curl -fsSL 获取 https://raw.githubusercontent.com/0xroylee/gettomo/develop/docs/agent-setup.md，为当前仓库安装并配置 GetTomo：
1. 检查 Bun >= 1.4.4，执行 `npm install -g gettomo@latest`，若当前 latest 尚未包含 `gettomo setup --help` 则执行 `npm install -g gettomo@next`，并用 `which -a gettomo` 确认没有旧版本遮挡。
2. 执行 `gettomo setup --yes --json` 保存检测到的运行环境，创建由 `alex` 和 `max` 组成的 `@engineering` 初始团队。
3. 查看当前仓库的技术栈与测试命令，用 `gettomo notes add` 记录不超过 3 条关键约定；若仓库包含多个领域，用 `gettomo create` 或 `gettomo set` 补充专业成员。
4. 执行 `gettomo ask @engineering "Have max identify the primary test and check commands in this repository. Summarize in 3 short bullets. Read only."` 并用 `gettomo tasks` 确认完成。
5. 展示 `gettomo list`、`gettomo group list` 和 `gettomo notes`，再询问我是否要在终端接入 Slack、Telegram 或 Discord。
```

### 或手动执行两条命令

启动 [Paseo](https://paseo.sh) 或[选择终端运行环境](docs/terminal-runtimes.md#choose-a-host)后执行：

```bash
npm install -g gettomo@latest
gettomo setup
gettomo ask @engineering "Have max identify the test command in package.json. Summarize the result. Read only."
```

`gettomo setup` 会自动检测 Paseo，只需选择服务商和模型即可创建 `alex` 与 `max` 组成的 `@engineering` 初始团队。需要接入聊天工具时，再运行 `gettomo slack setup`、`gettomo telegram setup` 或 `gettomo discord setup`。[快速开始 →](docs/quick-start.md) · [AI 自动配置指南 →](docs/agent-setup.md)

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

感谢[贡献者](https://github.com/0xroylee/gettomo/graphs/contributors)和在自己的项目里试用 GetTomo 的开发者。[反馈问题 →](https://github.com/0xroylee/gettomo/issues/new/choose)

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

本仓库尚未指定项目许可证。
