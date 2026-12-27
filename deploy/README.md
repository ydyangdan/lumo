# 部署配置与本机信息

本目录保存可提交的部署脚本、Compose、Dockerfile、Nginx 模板和示例。真实 SSH 目标、服务器 IP、TLS 域名、管理员标识放在 `deploy/.env.local`，该文件由 Git 忽略。复制 `.env.local.example` 后填写自己的配置；已有环境变量优先。

`scripts/deploy.mjs`、安装包发布与远端验收入口共用本机配置加载器，未配置 SSH 目标时停止，不默认连接任何真实服务器。部署上传只包含通用文件，排除本机环境文件；服务器需要的有限非凭据配置单独写到 `/opt/lumo/shared/deploy.env`（0600），由 Shell 部署入口读取。密码、服务密钥和运行期变量继续放在服务器的 `/opt/lumo/shared/runtime.env`，SSH 私钥保持在用户的 SSH 配置或密钥管理系统中。

`nginx.conf` 中的 `__LUMO_SERVER_NAME__` 是模板标记，激活与回滚通过 `install-nginx.sh` 渲染，不直接将模板安装到 Nginx。TLS 脚本读取 `LUMO_TLS_IP` / `LUMO_TLS_DOMAIN`，不会在源码中固定某台主机。

`pnpm run deploy` 构建官网时会将分享页的控件、字体和图标打包到 `apps/server/dist/share`。如果单独使用 `deploy/Dockerfile` 构建服务端镜像，请先在仓库根目录运行 `pnpm --filter @lumo/web run build:share` 生成这些文件。

`pnpm run deploy` 默认启用官网备案模式。`VITE_LUMO_FILING_MODE=true` 时，官网关闭插件市场、插件开发文档和开发者控制台，并隐藏管理中心和赞助入口。中英文 README 的赞助链接可直接打开 `/sponsors`，管理员可以通过 `/admin/` 登录。

备案完成后，在 `deploy/.env.local` 中将 `VITE_LUMO_FILING_MODE` 设为 `false`，再将需要恢复的 `VITE_LUMO_PUBLIC_MARKETPLACE`、`VITE_LUMO_PUBLIC_PLATFORM_FEATURES` 或 `VITE_LUMO_PUBLIC_SPONSOR_LINK` 设为 `true`，然后重新部署。`pnpm run deploy:verify` 使用同一套配置。

`pnpm run plugin:pack` / `plugin:publish` 自动发现全部官方插件，先构建并验证所有实际 TGZ 再发布。插件发布与客户端版本独立管理，默认服务部署要求本地插件版本已公开存在于 npm。`pnpm run release --tag <tag> --verify` 负责登记已公开客户端及核验下载、签名与更新接口；自动构建、Release PR 和官网同步配置见[客户端发布流水线](../docs/client-release-pipeline.md)。

继续已打包的发布时，使用 `node scripts/publish-plugins.mjs --prepared --directory=<归档目录>`。后续 `plugin:register` 和 `deploy:verify` 均可传入 `--prepared-directory=<同一归档目录>`，从校验过 SHA-512 的 TGZ 读取版本和清单，避免发布认证期间工作区的后续开发改变本次发布目标。

若只有 npm 发布认证尚未完成，可执行 `pnpm run deploy --defer-plugin-registration` 独立更新服务，保留原有插件目录。npm 发布完成后执行 `pnpm run plugin:register`，服务器仍会重新下载并校验实际包。此期间验收可用 `pnpm run deploy:verify --defer-plugin-registration`，报告明确标记 `pluginRegistrationPending`；全部插件登记后须运行不带该参数的完整验收。
