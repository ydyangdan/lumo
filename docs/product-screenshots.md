# Lumo 官网产品截图

官网、下载页、移动连接和在线指南共用 ProductShot 和实拍资源目录。每个实拍场景提供中文、英文和亮暗主题的原图及缩略图，点击官网图片可打开当前语言和主题的原图。[ProductShot](../apps/web/src/ProductShot.tsx) · [实拍资源目录](../apps/web/public/captures/)

## 本次取景

| 文件名前缀 | 运行环境 | 原始像素 | 内容 |
| --- | --- | --- | --- |
| `team-console`、`handoffs` | macOS Tauri 应用和原生插件 WebView | 2880 × 1880 | 团队执行台的角色活动、共享交接 |
| `workflow-start`、`workflow-assign` | 桌面端生产前端在 Chrome 中运行 | 2720 × 1760 | 会话模式菜单、角色模式的 @ 建议 |
| `workflow-progress`、`workflow-handoff` | 团队执行台生产插件在 Chrome 中运行 | 2160 × 1125 | 角色任务进度、交接与复核记录 |
| `first-start`、`workbench` | 桌面端生产前端在 Chrome 中运行 | 2720 × 1760 | 欢迎页、实际协作记录 |
| `butler` | 桌面端生产前端在 Chrome 中运行 | 2720 × 1760 | 管家欢迎页、快速开始和未发送的任务草稿 |
| `task-board`、`new-task` | 同一桌面前端 | 2720 × 1760 | 初始看板和新建任务窗口 |
| `share-preview` | Chrome 中运行的桌面端分享组件 | 2720 × 1760 | 发布前的分享标题、有效期、格式预览与原文切换 |
| `settings`、`roles`、`local-agents`、`a2a-agent`、`device-pairing` | 同一桌面前端 | 2720 × 1760 | 通用设置、角色、本地 CLI 检测、A2A 配置和设备设置 |
| `mobile` | Expo 移动网页版，Chrome 390 × 844 视口，2 倍像素密度 | 780 × 1688 | 配对后的销售统计会话、数据分析师回复、JSON 结果和团队进度 |
| `pairing` | 同一移动网页版和视口 | 780 × 1688 | 首次配对前的「连接管理」页面和「扫码连接」按钮 |

### Lumo 管家

首页管家介绍和[管家使用指南](https://lumo.org.cn/docs/guide/butler)使用 `butler`。在独立的浏览器配置中打开桌面端的管家入口，点击内置的「把想法变成方案」，截取快速开始与填入输入框的草稿。两种语言、两种外观均通过客户端设置切换。草稿未发送，未连接个人项目或调用模型。

### 首页协作流程

首页「从分工到交付」按步骤展示会话模式菜单（`workflow-start`）、角色模式的 @ 建议（`workflow-assign`）、团队执行台的角色流水（`workflow-progress`）和共享交接（`workflow-handoff`）。四张截图都以交付并复核两份 JSON 文件为例。前两步由桌面端组件渲染示例项目与草稿，后两步由团队执行台渲染示例任务状态及交接记录。此次取景未派发任务。[首页样式](../apps/web/src/home.less)控制取景位置。图片链接打开当前语言和主题下的完整窗口或面板。

首页首屏和在线指南使用的原生协作截图（`team-console`、`handoffs`）重新载入 2026 年 12 月 14 日 DeepSeek 实际协作验收的已完成记录。原生取景沿用[原生界面验收脚本](../scripts/verify-collaboration-native-visual-20261214.mjs)的独立实例与窗口截图方法，在两种界面语言中分别切换亮暗色。

### 分享预览

[分享会话指南](https://lumo.org.cn/docs/guide/sharing#publish)中的 `share-preview` 来自 Chrome 中实际运行的桌面分享组件。隔离的 Vite 环境启用桌面专用分享入口，载入同一次销售统计验收的四段原文，进入发布前的格式预览。英文版保留原会话中文。截图没有发布到公开分享服务。

### 移动会话与首次配对

首页、移动连接页、下载页和[指南中的「从手机继续跟进」](https://lumo.org.cn/docs/guide/mobile#follow-up)使用 `mobile`。取景时，在独立的本地 Tauri 实例中载入 [2026 年 11 月 25 日 Codex 协作验收](qa/team-regressions-2026-11-25.md)的销售统计记录（`work/team-regressions-real-2026-11-25/result.json`）。移动网页版通过本地配对连接该实例后，打开「生成销售统计报告」，滚动到数据分析师给出 `summary.json` 的回复。英文版保留原会话的中文标题、角色名和消息正文。

首次配对说明使用 `pairing`。在尚未配对的移动网页版中点击「连接电脑」，进入「连接管理」页面，截取「扫码连接」按钮。与它并排的 `device-pairing` 展示桌面端生成二维码的入口。两张图都不含可用配对码。

移动端截图均来自浏览器中的实际移动网页版，没有使用实体手机。此次取景没有重新调用模型。

## 如何更新

1. 用当前工作区构建桌面端、团队执行台插件和移动网页版。使用独立实例、临时浏览器配置和可公开的验收资料。按实际操作打开目标视图，核对没有个人目录、账号、密钥、有效配对码和私人消息。
2. 分别在简体中文、英语及两种外观下等待字体与内容稳定，再截取整个应用窗口或浏览器视口。保留界面比例、真实文字与状态。禁止重绘控件、拼接会话或反色生成暗色图。
3. 按 `场景-语言-主题.webp` 命名。语言取 `zh-CN` 或 `en`，主题取 `light` 或 `dark`。使用 Sharp 等比缩放并启用 smartSubsample。为每张实拍输出宽度为 480 像素、WebP 质量为 89 的缩略图，桌面实拍另输出宽度为 960 和 1600 像素、质量为 92 的缩略图。文件名附加宽度，例如 `workbench-en-dark-480.webp`。
4. 新增场景时同步更新 ProductShot 的名称与尺寸，以及 [指南图片白名单](../apps/web/src/GuideMarkdown.tsx) 中的中英文替代文本。没有配齐外观和语言的历史配图不进入在线指南。
5. 执行 `pnpm --filter @lumo/web build`，再运行 `node scripts/verify-website-loading.mjs`，检查产品展示的原图链接、滚动联动、减少动态效果、主题切换与延迟加载。用同一套配置运行开发服务器后，可用 `node scripts/verify-website-languages.mjs` 验证多语言和窄屏布局。

## 官网背景与品牌资源

首页和下载页的背景与产品截图分开渲染。亮色背景取自 Unsplash 山谷，暗色背景取自 Unsplash 星空。网站按视口加载 720 或 1440 像素宽的 WebP，两种尺寸随生产构建生成带哈希的资源地址。Agent 图标取自桌面端。[山谷原图](https://images.unsplash.com/photo-1493246507139-91e8fad9978e) · [星空原图](https://images.unsplash.com/photo-1519681393784-d120267933ba) · [图标与字体许可](../apps/web/public/licenses/)

## 历史宣传素材

早期图片仍供独立 Markdown 和宣传制作脚本引用。官网的产品展示仅加载 `/captures/` 下的本轮实拍。

| 图片 | 来源 | 取景与内容 |
| --- | --- | --- |
| `workbench.webp` | macOS 上实际运行的 Tauri 2 Lumo Verify | 完整 2880 × 1880 窗口。真实 Codex 在 17 秒内生成三步开发计划，显示会话列表、回复和任务输入框。 |
| `knowledge.webp` | 同一桌面实例中的知识空间插件 0.1.1 | 完整 2880 × 1880 窗口。已保存的“工作台设计笔记”，展示 Markdown 编辑和预览。 |
| `mobile-chat.webp` | Expo / React Native 移动 Web，390 × 844 视口 | 通过本机加密配对读取同一份真实 Codex 会话，显示桌面连接状态、用户消息、Markdown 回复和输入框。该图不是 iOS / Android 真机截图。 |

截图日期：2026-10-31。桌面使用独立的 `studio.lumo.verify` 数据目录，内容为专门准备的产品演示与验收资料。截图不含 API Key、配对令牌、个人文件或用户真实任务。

保留完整界面比例，仅转换图片格式、等比例缩放和压缩，不拼接或重绘界面。桌面图片另有 960 和 1440 像素宽 WebP，通过 `srcSet` 按屏幕选择；原图可点击打开。移动截图保持原尺寸，不放大伪造清晰度。页面图片使用明确的宽高，避免加载时布局跳动，并延迟加载屏幕外图片。

更新实拍截图时先运行当前版本，准备演示数据，隐藏临时提示和敏感字段，再截取实际窗口或移动视口。重新生成响应式图片并核对引用页面的加载和比例。

## README 截图

2026-12-16 更新了中文、英文 README 的截图，资源独立保存在 `docs/assets/readme-20261216/`。首图从当前工作区构建的原生应用截取，展示独立演示会话与实际 Markdown 文件预览；交接图使用原生协作验收记录。来源、尺寸、演示数据边界与校验值见 [截图说明](assets/readme-20261216/README.md)。历史实拍截图继续按上表维护。

## 历史 Markdown 配图

[中文指南源文件](user-guide.md) 还保留以下早期演示与验收资料的引用。官网阅读器仅根据场景名选择上面的实拍版本。

- `workbench.webp` 使用上文的 README 原生工作台截图。
- `roles.webp`、`task-board.webp` 和 `remote-conversation.webp` 分别来自[角色配置](qa/collaboration-role-device-2026-12-15.md)、[任务联动](qa/task-connections-2026-12-15.md)和[远程会话](qa/multi-computer-workspace-2026-12-16.md)验收。远程会话截图使用验收环境中的设备和消息。
- 旧版 `share-preview.webp` 已由上面的中英双主题预览图替换。`model-config.webp` 从桌面生产组件在浏览器中运行的演示界面截取，模型表单使用示例地址与占位密钥。
- `collaboration-dispatch.webp` 和 `remote-desktop.webp` 使用当前桌面生产组件。配图使用演示设备、任务和屏幕帧，未连接实际设备或派发任务。
- `first-start.webp` 来自同目录的欢迎页 `first-start.png`。
- 知识空间沿用历史实拍的 `knowledge-1440.webp`。
