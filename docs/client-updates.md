# 客户端应用更新

桌面端使用 Tauri 官方 updater，覆盖 macOS、Windows 和 Linux。更新接口只接收平台、CPU 架构与当前版本，不记录设备标识、会话或用户数据；使用应用无需登录。发布版本需要管理中心管理员账户，与插件版本分开管理。

官方客户端的 Release PR、合并验证、多平台构建、GitHub Release 与官网自动同步见[客户端发布流水线](client-release-pipeline.md)。下文继续说明客户端行为、签名与手动管理入口。

## 用户流程

1. 主窗口初始化完成、退出开屏引导后自动检查；也可从「设置 → 应用更新」或 macOS「Lumo → 检查更新…」手动检查。
2. 有新版本时展示更新说明，用户点击「下载更新」，可以关闭弹窗让下载继续。
3. 下载完成，先校验 Minisign 签名及签名绑定的版本号，再提供「安装并重启」。没有用户点击不会安装。
4. 安装前保存本地会话。有 Agent、目标或团队任务进行时，按钮不可用；原生端还会检查运行进程并阻止安装，安装期间拒绝启动新任务。重启会关闭终端，请先保存终端中的工作。
5. 官方 updater 替换原安装位置的应用并处理备份，macOS/Linux 由应用重启，Windows 由系统安装程序执行覆盖并拉起应用。需要系统权限时可能显示系统授权框。
6. 更新成功后删除下载缓存，不把更新包放进用户「下载」目录。

启动检查失败不打断工作；设置页面可查看错误并手动重试。下载失败会清除未完成文件，再次点击重新下载。当前不支持断点续传；下载连接超时 20 秒、请求最长 30 分钟，包体上限 512 MiB。

## 缓存、校验与清理

- `~/.lumo/updates/package.part`：下载中，不可安装。
- `~/.lumo/updates/package.bin`：完整并已校验的更新包。
- `~/.lumo/updates/release.json`：待安装版本元数据。

缓存目录仅当前用户可访问。重新启动应用时，通过编译进客户端的公钥重新校验缓存、重新确认签名绑定版本，不信任缓存中的公钥或路径。包损坏则丢弃，继续在线检查。已下载的有效更新可在离线情况下继续安装；版本被后台下架不会远程删除已下载的有效签名包。

安装成功清除上述目录。若清理失败，新版启动检查发现缓存版本不高于当前版本，会再清理。Windows 官方安装程序另有系统临时目录：在移交给安装程序前记录本次目录名，更新后由新版启动清理；若文件仍被占用，则在下次启动重试。失败回滚时，Tauri 可能保留用于恢复的应用备份，不强行删除恢复材料。

下载后的签名校验、安装前的再次校验均在 Rust 端执行。只给主窗口开放自定义更新操作，不向插件、网页或宠物窗口授予官方 updater IPC 权限。地址固定在构建配置，不接受前端传入任意更新服务器。正式服务和更新包使用 HTTPS；本地开发仅允许回环 HTTP。

## 发布签名更新包

**应用更新签名与 Apple Developer 签名 / 公证不同。** Minisign 是 Lumo 校验更新来源的必需机制，不会代替 macOS Gatekeeper 公证、Windows 代码签名或 iOS 分发签名。

GitHub 正式 macOS 版本使用 Apple **Developer ID Application**、团队 `F26KA296D2`，并附上 Apple 公证票据。应用标识为 `studio.lumo.desktop`。自动更新用 Apple 信任链、证书类型、Team ID 和 Bundle ID 校验应用身份。Minisign 公钥和版本绑定签名继续用于验证更新来源与版本。 [正式发布配置](client-release-pipeline.md)

本机构建可以继续使用固定的自签名身份 `Lumo Desktop Signing`。运行 `node scripts/setup-macos-signing.mjs` 载入已有签名钥匙串，私有备份保管在 `~/.lumo-signing/macos`。旧自签名客户端仍按原身份校验自身更新。首次使用正式公证版时请从官网下载并覆盖安装，后续公证版之间可以使用自动更新。

`pnpm run desktop` 和 `--debug` 使用独立的 `studio.lumo.desktop.dev`，开发运行显示为 Lumo Dev，数据放在 `~/.lumo/instances/studio.lumo.desktop.dev`；正式数据继续保存在 `~/.lumo`。无证书 CI 检查显式设置 `LUMO_MACOS_CHECK_BUILD=1`，使用 `studio.lumo.desktop.check`。这些包只供检查，不能发布给用户。开发、检查与正式身份分别授权。

首次从旧签名迁移到 Developer ID 版，macOS 可能要求重新确认一次辅助功能或录屏授权。完全退出旧进程，安装到 `/Applications/Lumo.app` 后启动；旧条目仍开启却实际拒绝时，移除旧条目并添加当前安装的应用。后续正式版本复用同一 Apple Developer Team 和应用标识，更新前按既定 Apple 签名要求进行验证。系统要求的重新确认、管理员策略和用户主动撤销权限仍由 macOS 决定。

首次生成正式密钥（私钥放在仓库之外）：

```sh
pnpm --filter @lumo/desktop exec tauri signer generate --write-keys /secure/lumo-updater.key
```

妥善备份私钥及密码。将对应 `.pub` 文件内容设置为 `LUMO_UPDATER_PUBLIC_KEY`。公钥随客户端发布，必须先分发带此公钥的基础版本。若更换密钥，需要单独分发包含新公钥的安装包。

桌面打包需要在构建进程明确设置 `VITE_LUMO_API` 或 `LUMO_PUBLIC_ORIGIN`。Rust updater 默认使用同一个地址，也可设置 `LUMO_UPDATE_SERVICE`。同时提供验证公钥和签名私钥时，打包脚本生成更新产物。未配置公钥的版本可从下载页手动获取新版。

```sh
export TAURI_SIGNING_PRIVATE_KEY=/secure/lumo-updater.key
# 密码通过本机安全环境或 CI Secret 提供，不提交进源码。
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD='<private-key-password>'
export LUMO_UPDATER_PUBLIC_KEY='<.pub 文件完整内容>'
export VITE_LUMO_API=https://api.example.com
node scripts/setup-macos-signing.mjs
pnpm run desktop:build --bundles app
```

先递增应用版本号，再构建；`bundle.createUpdaterArtifacts=true` 会生成更新专用产物和 `.sig`。手动签名时必须绑定版本：

```sh
pnpm --filter @lumo/desktop exec tauri signer sign --private-key-path /secure/lumo-updater.key --app-version 0.1.1 /absolute/path/Lumo.app.tar.gz
```

| 平台标识                             | 更新专用文件                                        |
| ------------------------------------ | --------------------------------------------------- |
| `darwin-aarch64` / `darwin-x86_64`   | `Lumo.app.tar.gz` + `.sig`，不是普通 ZIP / DMG      |
| `windows-x86_64` / `windows-aarch64` | NSIS EXE 或 MSI + `.sig`，被动安装后自动拉起        |
| `linux-x86_64` / `linux-aarch64`     | AppImage / DEB / RPM + `.sig`，必须与原安装形式兼容 |

将更新文件放在自己的 HTTPS 静态服务 / 对象存储中。后台仅保存发布元数据，不把大型客户端包写入 SQLite，不代替文件托管服务。

进入管理中心「客户端版本 → 新增客户端版本」，填写版本、更新说明、平台和下载 URL；签名可以直接导入 `.sig`。保存为草稿，核对文件与架构后点击「发布更新」并确认。每个版本号不可覆盖；修复已发布的包需要递增版本，避免缓存混淆。支持下架，操作均记录审计。当前只发布稳定语义版本，不支持灰度或 beta 通道。

## 服务接口

| 接口                                        | 用途                                                |
| ------------------------------------------- | --------------------------------------------------- |
| `GET /v1/client-updates/:os/:arch/:version` | 匿名检查；无更新返回 204，有更新返回 Tauri 动态清单 |
| `GET /v1/admin/client-releases`             | 管理员查看版本                                      |
| `POST /v1/admin/client-releases`            | 管理员保存不可变草稿                                |
| `POST /v1/admin/client-releases/:id/status` | 管理员发布 / 下架                                   |

清单按平台取语义版本最高、已发布且高于当前版本的版本。客户端不允许降级；签名的 trusted comment 必须带与清单一致的 `version:`。服务端检查元数据格式，最终真实性以客户端公钥验签为准。后台发布前仍需确保 URL 可下载且对应正确平台。

## 首次安装与 Apple 拦截提示

官网 macOS 下载页在预览包下展示首次安装指引：先从下载页获取并放入「应用程序」，尝试打开一次；若提示开发者无法验证，进入「系统设置 → 隐私与安全性」，在安全性区域找到 Lumo，选择「仍要打开 / 仍然打开」，按提示完成系统确认。按钮通常在拦截后一小时内出现，找不到时可再次尝试打开。设备管理策略可能禁止放行，需要联系管理员；不引导用户关闭系统整体安全防护。

iOS 不使用 macOS 的公证或「仍要打开」流程，也不使用桌面 updater。iOS 必须通过 TestFlight、App Store 或适用的有效开发签名分发；当前没有正式 iOS 安装包，不提供无效的通用信任步骤。

## 当前验证范围

服务单元测试覆盖权限、来源校验、草稿、发布、下架、平台隔离、版本排序、签名版本约束与地址格式。桌面状态测试覆盖启动检查、提示、下载重试、禁止重复下载和安装错误恢复。

macOS 使用独立的真实 Tauri 应用、直接引用生产更新模块完成了 0.1.0 → 0.1.1 的签名下载、覆盖安装、自动重启和缓存清理；同时验证损坏下载、签名版本不匹配、损坏缓存、缓存恢复和执行中任务阻止安装，没有替换用户主应用。后台界面使用隔离的真实服务验证管理员登录、签名导入、重复版本拒绝、发布与下架。桌面弹窗以浏览器注入状态检查亮色 / 暗色、下载进度、任务保护和最小窗口布局，这部分不等同于原生点击验收。

Windows/Linux 的实际安装仍需要对应系统构建与验收；当前已生成可用的 macOS 更新专用包及其绑定版本签名。正式部署、Apple 公证、正式发行密钥及公共下载地址仍需按发布环境配置。

## 0.1.3 发布流水线

`client:build` 自动暂存 macOS ARM64、macOS Intel 和 Windows x64 的更新专用包及绑定版本的签名，写入 downloads/updates.json。`node scripts/verify-client-signatures.mjs` 用应用内公钥核验文件、签名、版本以及损坏文件拒绝；`client:publish` 上传不可变文件并更新下载清单。服务器和移动网页部署验收通过后，以 runtime.env 执行 `scripts/publish-client-update.mjs`，创建并发布后台版本，核验 0.1.2 到 0.1.3 的更新接口。与旧版本沿用同一更新公钥。iOS 当前提供移动网页；Android 通过设备页下载安装新版 APK。

## 0.1.4 多 WebView 与更新入口修复

内嵌浏览器会在 main Window 中加入 workspace-browser WebView，原来以 WebviewWindow 提取命令参数会返回 `current webview is not a WebviewWindow`。更新命令现在接收实际调用 Webview，校验 Webview 标签与父窗口标签均为 main；浏览器子视图、伙伴和其他窗口不能调用更新。`scripts/verify-native-update-window.mjs` 使用独立实例验证真实 macOS WebKit IPC 在加入浏览器子视图前后均可检查更新、读取状态和清理缓存。

左下导航栏在有更新、下载中或已就绪时显示带提醒点的更新入口，点击直接打开当前更新弹窗；关闭弹窗不清除提醒。下载时显示进度，就绪时改成安装更新。应用当前版本没有更新时隐藏入口。桌面发布版本为 0.1.4，移动端与 npm 插件为 0.1.3。
