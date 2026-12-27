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

### A local-first workspace for coding agents

Give an agent a project, follow the work from your phone, and review the files it produces.
Use your own CLI accounts, models, and tools.

[简体中文](README.zh-CN.md) · [Download](https://lumo.org.cn/download) ·
[GitHub Releases](https://github.com/bubugx/lumo/releases) ·
[Website](https://lumo.org.cn) · [Contributing](CONTRIBUTING.md)

</div>

![Lumo native desktop: project conversations and a deliverable preview](https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/readme-20261216/workbench.png)

Example workspace in the native desktop app.

## ✨ Key features

| | What you can do |
| --- | --- |
| 💻 **Use your own agents** | Connect local CLIs, remote A2A agents, or compatible model endpoints. Pick the agent, account, and model for each conversation. |
| 📋 **Track work through delivery** | Turn conversations into tasks, attach project files and briefs, and review files and changes in the workbench. |
| 🤝 **Collaborate across roles** | Assign implementation and review to different roles, set dependencies, and inspect the handoffs and deliverables. |
| 📱 **Continue from another device** | Follow work, answer questions, and handle approvals from a paired phone or computer. |
| 🧩 **Extend and automate** | Reuse MCP servers, skills, rules, and knowledge. Install plugins and schedule recurring work. |
| 🔓 **Free and open source** | Lumo's own code uses the [Apache-2.0 license](LICENSE). Use the desktop workspace without a Lumo account or [self-host the platform services](docs/self-hosting.md). |

## 🧭 Workspace capability comparison

Each workspace has a different product focus. The Orca and T3 Code columns below are based on their official READMEs and documentation, while the Lumo column describes the current release. Features may change as the projects evolve. On mobile, swipe horizontally to view the full table.

| Capability | Lumo | [Orca](https://github.com/stablyai/orca) | [T3 Code](https://github.com/pingdotgg/t3code) |
| --- | --- | --- | --- |
| **Task management and delivery** | Turn conversations into tasks with boards, dependencies, business queues, execution records, approvals, and delivery review | The official README lists GitHub, Linear, and Jira task entry points. Orca Bots can handle a task and return a tested PR, with diff review and Git actions | Each thread can use its own worktree. Review the diff, then commit, push, and open a pull request |
| **Personal concierge and automation entry points** | Lumo concierge dispatches project work with `@lumo`, tracks tasks, continues existing work, and surfaces pending actions | Orca Bots can start work from Slack, Linear, or GitHub, with schedules and webhook triggers | The public product description centers on coding-agent threads. Automation is documented through workflows, schedules, webhooks, and MCP rather than a separate personal-concierge entry point |
| **Workflows, triggers, and external Agents** | Combine plugins, MCP, Skills, rules, and scheduled work around a project and its task history | Orca CLI, Skills, scheduled automations, and webhook triggers extend bot and worktree workflows | Workflows (Labs) chain durable TypeScript scripts, Agent and code steps, schedules, webhooks, issue/PR triggers, and human approvals. ACP Registry and MCP connect external Agents |
| **Remote execution and approvals** | Continue conversations, answer questions, review approvals, and control an authorized desktop from a paired phone or computer | Run through a Remote Orca Server, SSH host, or cloud VM, then continue from the mobile app | Use desktop, web, and phone clients, with remote connections over a local network, Tailscale, or T3 Connect |
| **Multiple Agents and orchestration** | Connect local CLIs and remote A2A Agents, then coordinate roles, dependencies, handoffs, and independent review | A coordinator Agent can split a task, start Worker Agents in separate workspaces, and bring the results back | Manage multiple Agents in one place, change models during a thread, hand work from Claude to Codex, and connect ACP Agents |
| **Models, accounts, and subscriptions** | Choose the Agent, account, model, and reasoning depth per conversation or role, with compatible model endpoints | Bring your own CLI Agents and subscriptions, with usage tracking and account switching | Use Agents already signed in on your machine. T3 Code does not resell tokens and supports Claude Code, Codex, OpenCode, and other listed Agents |
| **Plugins and workspace extensions** | Combine the [plugin marketplace](https://lumo.org.cn/plugins) with MCP, Skills, rules, and knowledge. Current spaces include Design, code hosting, Knowledge, Workflow and Deploy, Team Console, and Execution Analytics | Community plugins can add themes, editors, languages, and panels | The official README explicitly describes ACP Agent and MCP external-Agent connections, but does not present a plugin marketplace as a core entry point |
| **Local, multi-device, and code workspaces** | Keep projects and execution environments on the local machine, follow work from a paired phone or computer, and self-host platform services | Run locally, on remote hosts, or in cloud environments, with mobile support and parallel Worktrees | Run Agents on the user's machines across desktop, web, and phone clients, with separate Worktrees |

Sources: [Orca README](https://github.com/stablyai/orca#features) · [Orca docs](https://orca.dev/docs) · [T3 Code README](https://github.com/pingdotgg/t3code#what-you-get) · [T3 Code docs](https://github.com/pingdotgg/t3code/tree/main/docs)

## 🚀 Get started

1. [Download Lumo](https://lumo.org.cn/download) for macOS Apple Silicon / Intel
   or Windows x64. Android is available as a preview; iPhone and iPad can use
   the [mobile web app](https://lumo.org.cn/mobile/). Follow the download page
   for current platform availability and installation instructions.
2. On first launch, detect and choose your Agent, account, and model. Open the
   installation manager if needed, or connect a compatible executor with your API
   key. Use **从其他 Agent 导入** to preview and migrate MCP servers, Skills,
   rules, and conversation history. You can skip setup and return through
   **Settings → 通用 → 开始设置**.
3. Start your own task, or click **体验示例** to create a Markdown checklist in a
   separate single-agent conversation with approval required. The sample uses
   your selected model's quota only after you click; reloading never resends it.
   Use **添加项目** in the sidebar to group work by one or more local directories.
4. Review execution, questions, approvals, and files in the workbench. Click
   **打开成果** to preview the sample's verified file. The optional feature tour
   remains available at **Settings → 通用 → 了解功能**. Open **Lumo 管家** or select
   `@lumo` in a single-agent chat to assign project work and follow its progress.
   [Illustrated user guide](docs/user-guide.md)

> Review this project's main user flows. Suggest improvements in priority
> order and define acceptance criteria. Complete the analysis first and wait
> for my confirmation before editing files.

<details>
<summary>Run from source</summary>

Install Node.js 22.13+, pnpm 10.33.0, stable Rust, and the Tauri 2 dependencies
for your platform. From the repository root, install dependencies and create
the local configuration on first setup.

```sh
pnpm install --frozen-lockfile
cp .env.example .env # First setup only
```

In PowerShell, use `Copy-Item .env.example .env` for the first setup. Start
the API and native desktop app in separate terminals at the repository root.

```sh
pnpm run dev:server
pnpm run desktop
```

`pnpm run dev` previews the frontend. Native agents, terminals, and file
operations need the desktop application. [Local development](docs/local-development.md)

Official installers use Lumo's public services. You can host the API, device
relay, plugin catalog, and update services yourself and build the corresponding
clients. [Self-hosting](docs/self-hosting.md)

</details>

## 🗂️ Continue existing work

- **Import agent history.** Preview supported local records, select
  conversations, associate a project, and continue from the imported context.
  Original records remain intact; updated imports create separate copies.
- **Connect conversations and tasks.** Keep the source conversation, related
  resources, execution, and delivery review together on the task board.
- **Connect remote agents and tools.** Use `@` in a single-agent conversation
  to select an A2A agent. With permission, agents that support Lumo tools
  can list, add, or update A2A connections and configure static MCP servers.
- **Hand off between agents and roles.** Choose the agent, model, or role for
  the next step. Native continuation and context restoration depend on the CLI.
- **Keep memory with sources.** Review preferences, project conventions, and
  summaries alongside their evidence. Confirm, pin, disable, or delete entries.
- **Restore supported checkpoints.** Preflight files and agent context and
  retain a rescue snapshot. Combined recovery is available in supported modes
  on macOS, Linux, and Windows. On Windows, use a Git workspace on a fixed
  local NTFS volume. Tasks that predate activity tracking cannot be restored.
- **Reuse a workflow.** Continue a goal with `/goal`, repeat checks with
  `/loop`, or edit reusable workflows with an agent or the workflow canvas.

History import does not replay old tools or restore the original running process.

## 🤝 Roles, handoffs, and review

Describe a goal in role mode or address a role with `@`. Roles can use different
agents, models, and account instances. The coordinator arranges dependencies;
work without file conflicts can run in parallel. Handoffs retain their sources,
and delivery review can lead to another round of fixes.

The team console shows role execution, dependencies, waiting reasons, handoffs,
and artifacts.
[Role catalog](docs/role-catalog.md)

<details>
<summary>View the team console and shared handoffs</summary>

![Native Lumo team console showing saved collaboration and handoff records](https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/readme-20261216/collaboration.png)

</details>

## 📱 Computers and mobile access

On the host, generate a QR code or pairing code in **设置 → 设备与协作**
(Settings → Devices and collaboration). Scan the QR code with your phone or
paste the pairing code on another computer. Device connections use end-to-end
encryption. Select **允许配对与桌面控制** (Allow pairing and desktop control) only for a device
you trust. It can reconnect without asking again.

**Remote desktop** starts when you select **更多 → 控制电脑桌面** under **设备** on
your phone or **已添加电脑** on another computer. The primary display opens first.
You can switch displays, see the entire selected screen, switch apps, click,
drag, and type. Keep the Mac or Windows
host online and unlocked with Lumo running. Collaboration-only pairings need explicit
desktop access on the host.

**允许 Lumo 远程连接** (Allow remote Lumo connections) is off by default.
Turning it off leaves authorized desktop control available. Turn it on at
the host to use the **管家** tab on mobile to assign work, or continue a
conversation, send attachments, handle approvals, and manage tasks and
schedules from another computer. You can also distribute tasks across
computers and collect the results. Projects, tools, and execution stay on
each computer. Project files do not sync automatically.
[Device guide](docs/user-guide.md#设备连接与多电脑协作) · [Mobile guide](docs/mobile.md#配对)

<p align="center">
  <img src="https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/user-guide/mobile-lumo.webp" alt="Lumo concierge follows tasks on a paired phone" width="224" />
</p>

## 🧩 Plugins and recurring work

The [plugin catalog](https://lumo.org.cn/plugins) includes requirements, Design,
Git hosting, knowledge, deployment, workflows, the team console, and execution analysis. Built-in tools generate and preview Word,
PowerPoint, and Excel files. MCP servers, skills, rules, and knowledge resources
can be shared globally or attached to a project.

Install plugins in **工具配置 → 插件** (Tool settings → Plugins) and review their
permissions before enabling them. Plugins run in isolated native WebView
sandboxes to limit the impact of a plugin failure. Enabled logic-only plugins
start in the background after the desktop app loads. Plugin-provided Agent tools
start on demand. Background instances run while Lumo is open and stop when you
quit. Enabled plugins that declare the notification permission can send local
system notifications under their own name. Open **开发文档** (Developer docs) on the
same page for details.
[Plugin development](docs/plugin-api.md)

Schedule recurring work on the desktop and deliver summaries to configured
channels including system notifications, WeChat ClawBot / iLink, Feishu / Lark, WeCom, DingTalk, Slack, Telegram, QQ bots / OneBot, ntfy, and custom webhooks.
Supported chat channels can also submit and follow tasks after you configure
the agent, project, and authorized senders. The desktop must be running;
execution and notification outcomes are tracked separately.
Use queues to organize tasks on the board and set when manual confirmation
is required. A delivered task stays in review until you accept it.
[Notifications](docs/notifications.md) · [Task inbox](docs/task-inbox.md)

## 🏠 Local first

Conversations, roles, indexes, and configuration are stored locally. Files stay
in project or session directories. In **Settings → 存储空间**, inspect
local disk usage, find the associated conversations and tasks, and clean up
expired logs and rebuildable caches. Core desktop use, mobile connections, and
the public plugin catalog require no Lumo account. Agent authentication and
model costs follow your provider. External services receive the context you
send to them. Scheduled tasks send result summaries and file names to the
notification channels you select. Channel credentials are stored separately on
your computer. [Data storage](docs/data-storage.md)

## 📚 Documentation and license

[User guide](docs/user-guide.md) · [Local development](docs/local-development.md) ·
[Self-hosting](docs/self-hosting.md) · [Architecture](docs/platform-architecture.md)

Lumo's own code is licensed under [Apache-2.0](LICENSE). Bundled third-party
components and separately licensed plugins retain their own terms.
[Third-party notices](docs/third-party/)

## ❤️ Sponsors

[![Lumo Sponsors · Yuzu · Meet our sponsors](https://raw.githubusercontent.com/bubugx/lumo/0faeb629fb4c755aea41ce002de1606accdfe33a/docs/assets/readme-20261216/sponsors-en.png)](https://lumo.org.cn/sponsors)

## 🙌 Contributing

Share a use case, report an installation issue, improve documentation, create
a plugin, or contribute code and tests. Start a GitHub issue to discuss an idea,
or follow the [contribution guide](CONTRIBUTING.md) to submit a pull request.
The desktop feedback form also accepts diagnostic logs and screenshots.

**Contact the author on WeChat: `bangtz`. Include `lumo` in your friend request.**
