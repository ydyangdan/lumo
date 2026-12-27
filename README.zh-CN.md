<div align="center">

<h1 align="center">
  <a href="https://lumo.org.cn">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/readme-20261216/lumo-lockup-dark.png" />
      <img src="https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/readme-20261216/lumo-lockup-light.png" alt="Lumo" width="420" />
    </picture>
  </a>
</h1>

[![Release](https://img.shields.io/github/v/release/bubugx/lumo?label=release&color=296aaf)](https://github.com/bubugx/lumo/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-33765a)](LICENSE)
[![Desktop](https://img.shields.io/badge/desktop-macOS%20%C2%B7%20Windows-444)](https://lumo.org.cn/download)
[![GitHub stars](https://img.shields.io/github/stars/bubugx/lumo?style=flat)](https://github.com/bubugx/lumo/stargazers)

### 把想法，交给你和你的 AI 团队。

本地优先的 AI 工作台。连接自己的 Agent、模型与项目资料，让需求、设计、开发、验证和交付围绕同一项工作展开；也能从另一台电脑或手机继续跟进。

**本地 CLI 与 A2A · Lumo 管家 · 项目与任务 · 角色协作 · 多电脑与移动端**

[English](README.md) · [官网下载](https://lumo.org.cn/download) · [GitHub Releases](https://github.com/bubugx/lumo/releases) · [使用指南](docs/user-guide.md) · [插件市场](https://lumo.org.cn/plugins) · [参与共建](#-参与共建)

</div>

<br />

[![Lumo 当前桌面工作台：项目会话、任务沟通与交付文件预览](https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/readme-20261216/workbench.png)](https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/readme-20261216/workbench.png)

<p align="center"><sub>原生桌面工作台示例。会话、执行过程与交付文件在同一处查看。</sub></p>

## ✨ 主要功能

| | 你可以怎么用 |
| --- | --- |
| 💻 **连接自己的 Agent** | 沿用本机 CLI 账号和模型配置，也能连接远端 A2A Agent；按会话选择 Agent、账号和模型。 |
| 📋 **从会话跟进到交付** | 把聊天转成任务，附上需求文档、设计稿和项目资料，在工作台检查文件与变更。 |
| 🤝 **把实现和复核分给不同角色** | 配置任务依赖与文件范围，查看角色间的交接、来源和交付物。 |
| 📱 **在多台设备上继续跟进** | 使用配对的手机或电脑看进度、回答提问和处理审批。项目文件留在执行电脑。 |
| 🧩 **用插件和定时任务扩展工作台** | 复用 MCP、Skills、规则和知识库，安装插件或设置定时执行。 |
| 🔓 **免费开源** | Lumo 自有代码采用 [Apache-2.0 许可证](LICENSE)。桌面工作台无需 Lumo 账号，平台服务支持[私有部署](docs/self-hosting.md)。 |

## 🧭 工作台能力对比

不同工作台的产品重点不同。下面的 Orca 与 T3 Code 信息依据两者官方 README 和文档整理，Lumo 一列对应当前版本。具体功能会随各项目版本变化。移动端可以横向滑动查看完整表格。

| 能力 | Lumo | [Orca](https://github.com/stablyai/orca) | [T3 Code](https://github.com/pingdotgg/t3code) |
| --- | --- | --- | --- |
| **任务管理与交付** | 将会话转成任务，支持看板、依赖、业务队列、执行记录、审批和交付验收 | 官方 README 提到 GitHub、Linear、Jira 任务入口，Bot 可处理任务并回到已测试的 PR，也支持 Diff 审阅与 Git 操作 | 每条线程可使用独立 Worktree，审阅 Diff 后提交、推送并创建 Pull Request |
| **个人管家与自动化入口** | Lumo 管家支持 `@lumo` 派发项目工作、跟踪任务、继续原任务和处理待办 | Orca Bots 可从 Slack、Linear、GitHub 发起工作，支持计划和 Webhook 触发 | 公开产品介绍主要围绕编程 Agent 线程展开，自动化能力记录在工作流、计划、Webhook 和 MCP 中，并非单独的个人管家入口 |
| **工作流、触发器与外部 Agent** | 围绕项目和任务历史组合插件、MCP、Skills、规则及定时工作 | Orca CLI、Skills、计划任务和 Webhook 可扩展 Bot 与工作区流程 | Workflows（Labs）可将持久化 TypeScript 脚本、Agent 与代码步骤、计划、Webhook、Issue/PR 触发器和人工审批串成多阶段运行。ACP Registry 与 MCP 可接入外部 Agent |
| **远程运行与审批** | 手机或另一台电脑可继续会话、回答提问、处理审批，并在授权后远程控制桌面 | 支持 Remote Orca Server、SSH 主机、云 VM 和移动端接续 | 支持桌面、Web、手机客户端，以及局域网、Tailscale 或 T3 Connect 远程连接 |
| **多 Agent 协作** | 支持本地 CLI、远端 A2A Agent、角色分工、任务依赖、交接和独立复核 | 可由协调 Agent 拆分任务，在独立工作区启动 Worker Agents 并汇总结果 | 支持在同一处管理多个 Agent，中途切换模型，且可让 Claude 将任务交给 Codex；支持 ACP Agent |
| **模型、账号与订阅** | 按会话或角色选择 Agent、账号、模型和思考深度，也支持兼容模型接口 | “Bring your own everything”，使用用户自己的 CLI Agent 和订阅，支持账号用量查看与切换 | 使用用户已登录的 Agent 订阅，不转售 Token，支持 Claude Code、Codex、OpenCode 等 Agent |
| **插件与工作环境扩展** | [插件市场](https://lumo.org.cn/plugins)、MCP、Skills、规则和知识库可组合使用，覆盖 Design、代码托管、知识空间、工作流、部署和团队执行 | 提供社区插件，可安装主题、编辑器、语言和面板 | 官方 README 明确提供 ACP Agent 和 MCP 外部 Agent 接入，未将插件市场列为核心入口 |
| **本地、多设备与代码工作区** | 项目文件和执行环境留在本机，可从配对手机或电脑跟进，支持私有部署 | 支持本地、远程主机和云环境，提供移动端，Worktree 可并行运行 | Agent 在用户机器上运行，支持桌面、Web、手机和独立 Worktree |

资料来源：[Orca README](https://github.com/stablyai/orca#features) · [Orca 文档](https://orca.dev/docs) · [T3 Code README](https://github.com/pingdotgg/t3code#what-you-get) · [T3 Code 文档](https://github.com/pingdotgg/t3code/tree/main/docs)

## 🚀 快速开始

### 1. 安装并连接 Agent

前往 [官网下载页](https://lumo.org.cn/download)，选择 **macOS Apple Silicon / Intel** 或 **Windows x64**。移动端提供 Android 预览版，以及支持添加到主屏幕的 [iPhone / iPad 移动网页版](https://lumo.org.cn/mobile/)。发布状态与安装步骤以下载页为准；macOS 如遇系统拦截，可按说明在「系统设置 → 隐私与安全性」确认打开。

首次打开会检测已有工具与配置。确认要使用的 Agent、账号和模型；缺少工具时可进入安装管理，只有 API Key 时按引导连接兼容的执行器。已有其他 Agent 的配置与积累时，可直接点「从其他 Agent 导入」，预览并选择 MCP、Skills、规则和历史会话。也可以暂时跳过，之后从「设置 → 通用 → 开始设置」继续。内置接入包括 **Codex、Claude Code、Gemini CLI、OpenCode、Cursor、Kimi、Qwen Code、Kiro CLI、Pi** 等；A2A 服务可从「其他连接方式」接入。[连接与配置说明](docs/user-guide.md#安装与连接-agent)

### 2. 发起一项工作

进入工作台后，可点「体验示例」生成一份 Markdown 待办清单，也可直接开始自己的任务。示例使用独立的普通单 Agent 会话，操作需要批准；点击开始才使用当前模型额度。引导不会自动发起模型测试或反复重发示例。

已有代码或资料时，从侧栏「添加项目」选择目录，或拖入本机文件和文件夹。一个项目可以关联多个目录，也可以只填名称，用于组织会话与任务。

> 阅读这个项目，梳理主要用户流程，给出按优先级排序的改进建议和验收条件。先分析，等我确认后再修改文件。

没有项目也可以整理材料、撰写文档或制作演示文稿。文件保存在项目或当前会话的工作目录。

### 3. 检查并继续

在会话中处理提问和审批，并在右侧检查文件、变更及工具结果。示例完成后点「打开成果」查看真实文件；进度会保存，重载页面不会自动重发。完整功能介绍可从「设置 → 通用 → 了解功能」打开。

需要代为安排工作时，再打开侧栏「Lumo 管家」，或在普通单人会话中输入 `@lumo` 并从候选项选中。管家把项目实现安排到独立任务，并在「已安排的工作」里显示进度和待处理事项。后续可以点名原任务继续补充要求。[图文使用指南](docs/user-guide.md#使用-lumo-管家)

<details>
<summary>从源码运行</summary>

准备 Node.js 22.13+、pnpm 10.33.0、Rust 稳定版及对应平台的 Tauri 2 开发依赖。在仓库根目录安装依赖并准备本地配置。

```sh
pnpm install --frozen-lockfile
cp .env.example .env # 仅首次配置
```

分别在两个终端从仓库根目录启动 API 和原生桌面。用 PowerShell 时，可用 `Copy-Item .env.example .env` 完成首次配置。

```sh
pnpm run dev:server
pnpm run desktop
```

仅预览前端使用 `pnpm run dev`；本机 Agent、终端和文件能力需要在桌面应用中验证。[本机开发](docs/local-development.md)

官网安装包已配置官方服务。需要自己的 API、设备中继、插件目录与更新服务时，可按 [私有部署指南](docs/self-hosting.md) 部署并构建客户端。

</details>

## 🗂️ 把已有工作接进来，持续跟进到交付

| 能力 | 你可以怎么用 |
| --- | --- |
| **历史会话导入** | 从「从 Agent 导入 → 历史会话」扫描本机记录，预览并选择会话、关联项目，再基于已有历史继续。原记录保留，重复导入去重，更新导入为新副本。 |
| **远端 A2A 与工具配置** | 在普通单人会话里用 `@` 选择已配置的 A2A Agent。也可让支持 Lumo 工具的 Agent 在授权下查询、新增或更新 A2A 连接，以及配置静态 MCP。 |
| **会话与任务相连** | 将原会话跟进为任务，或从一条消息整理独立事项；核对草稿后创建，在看板中推进状态、补充资料和审核交付，保留来源入口。 |
| **跨 Agent 交接** | 为下一步选择合适的 Agent、模型或角色，结合已有对话和相关材料继续。原生续聊与上下文恢复方式取决于对应 CLI 的支持。 |
| **带来源的会话记忆** | 积累用户偏好、项目约定和已完成工作的摘要，回看原话与来源；支持确认、固定、停用和删除，按项目隔离并按需召回。 |
| **检查点与安全回退** | 在支持的普通任务中，预检文件和 Agent 上下文后恢复到检查点，保留救援快照；不支持或状态冲突时会说明原因。macOS、Linux 和 Windows 均支持文件与上下文联合恢复。Windows 仅支持本地固定 NTFS 卷上的 Git 工作区，升级前未登记的任务不能回退。 |
| **可复用的工作方式** | 用 `/goal` 持续推进目标、用 `/loop` 重复检查；将多步流程整理为工作流，通过 Agent 或画布编辑，再从会话中运行。 |

历史导入的可读范围取决于来源格式与协议；导入记录不会重新执行旧工具，也不等于恢复原来的运行进程。记忆默认使用本机索引；选择远程模型分析或外部工具时，按相应服务的规则使用上下文。

## 角色协作，按成果交接

在角色模式下描述目标，协调者会从角色目录中按需选择成员；也可以直接 `@角色` 指派工作。角色可选择各自的 Agent 与模型；Codex 和 Claude Code 还支持独立账号实例。

有前置依赖的任务等待交付，没有文件冲突的工作可以并行。成员拥有独立上下文，通过共享交接取得相关结果，保留任务、来源和产物记录。交付前安排独立复核；发现问题后返工，失败或额度不足时保留已有成果，等待明确恢复。

在「团队执行台」查看角色流水、依赖、等待原因、共享交接和实际成果。[角色目录](docs/role-catalog.md)

> 例如：产品角色明确需求和验收条件，设计角色给出可编辑方案，工程角色实现，测试与审阅角色检查结果，最后整理文件、验证记录和待确认事项。

<details>
<summary>查看团队执行与共享交接界面</summary>

![Lumo 团队执行台：角色任务、共享交接与成果来源](https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/readme-20261216/collaboration.png)

截图来自原生客户端的协作验收，展示已保存的执行与交接记录。

</details>

## 多台电脑与手机，跟进原来的工作

在目标电脑的「设置 → 设备与协作」生成手机二维码或电脑配对串，用手机扫码或在另一台电脑粘贴配对串。设备通道使用端到端加密。请先在目标电脑核实请求来自自己的可信设备，再点「允许配对与桌面控制」。授权会保留，重连无需再次确认。

要**远程控制桌面**，在手机「设备」或另一台电脑的「已添加电脑」中打开目标设备的「更多 → 控制电脑桌面」。此时才开始共享画面，默认显示主屏幕。控制端可以切换显示器、查看所选屏幕的完整画面、切换应用、点击、拖动和输入文字。被控 Mac 或 Windows 电脑需保持在线、已解锁并运行 Lumo。此前只授权协作的设备需在目标电脑单独确认桌面配对。

「**允许 Lumo 远程连接**」默认关闭，关闭时已授权的远程桌面仍可使用。在目标电脑开启后，可从手机「管家」交办工作，或在另一台电脑继续原会话、发送附件、处理审批、管理任务与计划。还可向多台电脑派发任务并汇总结果。项目、执行器和工具留在各自电脑，项目文件不会自动跨设备同步。[设备连接指南](docs/user-guide.md#设备连接与多电脑协作) · [移动端指南](docs/mobile.md#配对)

<p align="center">
  <img src="https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/user-guide/mobile-lumo.webp" alt="在已配对的手机上使用 Lumo 管家跟进任务" width="224" />
</p>

## 插件，把专业工具带进同一项工作

从 [插件市场](https://lumo.org.cn/plugins) 按需安装。专业资料既能在界面中编辑，也能通过授权工具供 Agent 使用。

| 工作环境 | 主要能力 |
| --- | --- |
| **需求空间 · Design** | 编写需求与段落讨论，关联开发和验收；创建、导入、编辑与导出设计稿，管理图层和设计系统。 |
| **代码托管** | 查看 Git 状态、提交图和差异，管理分支与请求，连接 GitHub、GitLab、Gitee 及兼容自建服务。 |
| **知识空间** | 导入文档、目录和公开网页，检索资料、追溯来源，整理可交给 Agent 的笔记。 |
| **工作流 · 部署空间** | 编排可重复运行的步骤；在授权范围内管理服务器、环境、部署记录和服务状态。 |
| **团队执行台 · 执行分析** | 查看分工与交接、分析 Agent 执行过程。 |

工作台内置 Word、PowerPoint、Excel 生成与预览，以及 PDF、Markdown、图片等文件查看能力。

还可以用 **MCP** 接工具、用 **Skills** 保存方法、用**规则**记录约定、用**知识库**提供资料。资源可全局共享或跟随项目，已有 Agent 的部分配置可直接导入。

在桌面「工具配置 → 插件」安装插件，检查权限后启用。桌面插件使用独立原生 WebView 与沙箱，降低单个插件异常对其他工作的影响。启用的纯逻辑插件会在工作台首屏显示后启动后台实例，插件提供的自定义 Agent 工具在收到调用时按需启动。后台实例随 Lumo 运行，退出客户端时结束。启用并声明通知权限的插件可发送带插件名称的本机系统通知。在同一页面打开「开发文档」可查看开发和调用方式。[插件开发指南](docs/plugin-api.md)

## 定时交付，也能从聊天工具派发任务

为例行工作设置执行环境、权限和计划，在执行记录中查看每一轮答复、文件、状态与审批。任务看板可通过业务队列组织工作，按队列设置人工确认，并在验收后将交付标为完成。

- **接收结果**：系统通知、微信 ClawBot / iLink、飞书 / Lark、企业微信、钉钉、Slack、Telegram、QQ 官方机器人 / OneBot、ntfy 和自定义 Webhook。
- **从聊天派发**：为支持的渠道开启“聊天任务控制”，绑定 Agent、工作区与授权用户后，可发文字创建任务，用 `/status`、`/result`、`/stop` 查询或控制执行，用 `/reply 任务ID 内容` 补充要求。
- **先核对再执行**：外部请求可先进入任务收件箱；在桌面或手机任务中心补充信息、确认执行和审核交付。

从「设置 → 消息通知」添加渠道并测试，再为定时任务选择接收渠道。执行和推送分别记录，通知失败保留回执。计划由运行中的桌面调度，退出或休眠期间不会在云端执行。[通知与聊天接入](docs/notifications.md) · [任务收件箱](docs/task-inbox.md)

## 本地优先，保留选择与边界

会话、角色、知识索引和配置保存在本机，产物保存在项目或会话目录。「设置 → 存储空间」可以按类型查看本机占用、定位相关会话或任务，并清理过期日志和可重建缓存。日常使用桌面、移动连接和公开插件目录无需注册 Lumo 账号。

Agent 账号与模型费用遵循所选供应商。调用模型或外部工具时，相应上下文会发送到你配置的服务。定时任务将结果摘要和文件名发送到所选通知渠道，渠道凭据独立保存在本机。会话审批、插件权限和设备确认共同约束操作范围，实际执行能力以对应 Agent 的支持为准。

[数据存储](docs/data-storage.md) · [知识库检索](docs/knowledge-retrieval.md) · [平台架构](docs/platform-architecture.md)

## 文档与开发

[使用指南](docs/user-guide.md) · [角色目录](docs/role-catalog.md) · [本机开发](docs/local-development.md) · [项目迁移](docs/project-transfer.md) · [私有部署](docs/self-hosting.md) · [发布与管理](docs/publisher-and-admin.md) · [服务器维护](docs/server-operations.md)

<details>
<summary>致谢与设计参考</summary>

感谢 Agent、MCP、Skills 与开源工具生态。Lumo 的 Agent 接入、模型配置和工作台交互曾参考以下项目的设计，桌面采用独立的 Tauri / Rust 实现与原创伙伴形象：

- [stablyai/orca](https://github.com/stablyai/orca)：参考提交 `8cc687818e59e455d355281c9c1acbf05e9c3de8`。
- [farion1231/cc-switch](https://github.com/farion1231/cc-switch)：参考提交 `ddcb111765be66ed9e7e43e240497fd2c9576688`。

角色来源与第三方声明见 [角色目录](docs/role-catalog.md)。

</details>

## 🔓 许可证

Lumo 自有代码采用 [Apache-2.0](LICENSE)。随仓库分发的第三方组件与独立许可插件遵循各自的许可证和版权声明。[第三方许可文件](docs/third-party/)

## ❤️ 赞助

[![感谢赞助商 Yuzu · 查看 Lumo 官网赞助名单](https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/readme-20261216/sponsors-zh-CN.png)](https://lumo.org.cn/sponsors)

## 🙌 参与共建

欢迎带着自己的工作场景参与：反馈安装与使用问题、改进文档、开发插件，或提交代码与测试。可以先通过 GitHub Issues 交流想法，再按 [贡献指南](CONTRIBUTING.md) 提交 PR；客户端中的「问题反馈」也支持附上诊断日志与截图。[反馈指南](docs/feedback.md)

**联系作者：微信 `bangtz`，添加时请留言 `lumo`。** 欢迎交流使用体验、插件想法与共建合作。
