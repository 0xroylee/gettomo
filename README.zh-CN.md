# gettomo

<p align="center">
  <img src="brand/logo/icon-128.png" alt="GetTomo" width="100" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo">npm</a> · <a href="#安装">安装</a> · <a name="quick-start" href="docs/quick-start.md">快速开始</a> · <a href="docs/README.md">文档</a>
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
- **在 Paseo 中操作** — 在工作区里发起任务、获取回复或打开对应的智能体。[Paseo 面板 →](docs/README.md#native-paseo-panel)
- **先检查改动，再提交 PR** — 通过 Orca、Herdr 或 Rex 让一个智能体在独立的 Git 工作树里修改代码。预览文件并确认后，GetTomo 执行检查并创建 PR。[终端运行环境 →](docs/terminal-runtimes.md)

---

## 安装

需要 [Bun](https://bun.sh) 1.4.4 或更高版本和 npm。[本地构建](docs/release.md) · [从 Agent Friends 升级](docs/release.md#upgrade-and-roll-back)

```bash
npm install -g gettomo
```

启动 [Paseo](https://paseo.sh) 或[选择终端运行环境](docs/terminal-runtimes.md#choose-a-host)，然后在项目目录中运行以下命令。

```bash
gettomo init
gettomo models
```

从列表中选一个模型，组建你的第一支团队，让它找出项目的测试命令。[快速开始 →](docs/quick-start.md)

## 文档

[全部指南](docs/README.md) · [快速开始](docs/quick-start.md) · [推荐合适的智能体](docs/sessions.md#find-the-right-friend) · [复用会话](docs/sessions.md) · [团队](docs/groups.md) · [定时任务](docs/coordinator.md#queue-work-explicitly) · [配置](docs/configuration.md) · [权限与隐私](docs/configuration.md#what-is-not-protected) · [Slack](docs/slack.md) · [Telegram](docs/bots.md#telegram) · [Discord](docs/bots.md#discord) · [GitHub 交付](docs/terminal-runtimes.md#deliver-edits-as-a-pull-request)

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
bun run check    # 全部本地检查
```

[开发指南](docs/development.md) · [架构](docs/architecture.md) · [测试](docs/testing.md) · [品牌素材](brand/README.md)

## 许可证

本仓库尚未指定项目许可证。
