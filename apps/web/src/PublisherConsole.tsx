import { officialPluginMetadata } from "@lumo/i18n/official-plugins";
import { CatalogPluginIcon } from "@lumo/ui/plugin-icon";
import { Auth, Modal, useAccount } from "@lumo/web-shared";
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  Input,
  MessageFeedback,
  SearchInput,
  Textarea,
} from "@lumo/web-shared/primitives";
import {
  ArrowRight,
  ArrowUpRight,
  BadgeCheck,
  BookOpen,
  Check,
  ChevronDown,
  Copy,
  LogOut,
  Plus,
  RefreshCw,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useWebsiteLanguage } from "./language";
import { pluginSource } from "./plugin-source";
import { publisherError } from "./publisher-errors";
import { adminUrl, publicMarketplace } from "./site-settings";
import "./publisher.less";

type Account = ReturnType<typeof useAccount>;
type Release = {
  id: string;
  packageName: string;
  manifest: { name: string; description?: string };
  official: boolean;
  iconData?: string;
  version: string;
  notes?: string;
  submittedAt: number;
  reviewNotes?: string;
  reviewedAt?: number;
  releaseStatus: "pending" | "published" | "rejected" | "withdrawn";
};

function PublisherId({ id }: { id: string }) {
  const { t } = useWebsiteLanguage();
  const [status, setStatus] = useState<"copied" | "error" | null>(null);
  useEffect(() => {
    if (status !== "copied") return;
    const timeout = window.setTimeout(() => setStatus(null), 3000);
    return () => clearTimeout(timeout);
  }, [status]);
  return (
    <div className="publisher-id">
      <span>{t("发布者 ID", "Publisher ID")}</span>
      <div>
        <code>{id}</code>
        <Button
          type="button"
          size="icon"
          aria-label={t("复制发布者 ID", "Copy publisher ID")}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(id);
              setStatus("copied");
            } catch {
              setStatus("error");
            }
          }}
        >
          {status === "copied" ? <Check size={16} /> : <Copy size={16} />}
        </Button>
      </div>
      <small role="status">
        {status === "copied"
          ? t("已复制发布者 ID", "Publisher ID copied")
          : status === "error"
            ? t(
                "复制失败，请手动复制发布者 ID。",
                "Copy failed. Select and copy the publisher ID manually.",
              )
            : ""}
      </small>
    </div>
  );
}

export default function PublisherConsole() {
  const account = useAccount();
  const { locale, t } = useWebsiteLanguage();
  const errorText = (message: string) => publisherError(message, locale);
  if (account.state === "loading")
    return (
      <main className="publisher-login" role="status">
        {t("正在恢复登录状态…", "Restoring your session…")}
      </main>
    );
  if (account.user) return <PublisherWorkspace key={account.user.id} account={account} />;
  return (
    <main className="publisher-login">
      {account.state === "error" ? (
        <section className="publisher-offline">
          <h1>{t("暂时无法连接", "Can’t connect")}</h1>
          <MessageFeedback>{errorText(account.error)}</MessageFeedback>
          <Button variant="outline" onClick={account.refresh}>
            <RefreshCw size={16} />
            {t("重新连接", "Reconnect")}
          </Button>
        </section>
      ) : (
        <Auth
          showBrand={false}
          onLogin={account.onLogin}
          notice={errorText(account.error)}
          localize={t}
          formatError={errorText}
        />
      )}
      <section className="publisher-instructions">
        <h2>{t("发布第一个插件", "Publish your first plugin")}</h2>
        <ol>
          <li>
            <strong>{t("获取发布者 ID", "Get your publisher ID")}</strong>
            <p>
              {t("登录后复制 ID，填入 package.json 的 ", "Sign in and copy your ID into the ")}
              <code>lumo.publisherId</code>
              {t(" 字段。", " field in package.json.")}
            </p>
          </li>
          <li>
            <strong>{t("发布到 npm", "Publish to npm")}</strong>
            <p>
              {t(
                "核对插件清单和版本号，公开发布安装包。",
                "Check the manifest and version, then publish your package publicly.",
              )}
            </p>
          </li>
          <li>
            <strong>{t("提交审核", "Submit for review")}</strong>
            <p>
              {t(
                "提交包名和版本号。审核通过后，用户即可在桌面端安装。",
                "Submit the package name and version. Once approved, it’s available in the desktop app.",
              )}
            </p>
          </li>
        </ol>
        <Link className="plugin-reference" to="/docs/plugins">
          {t("阅读开发文档", "Read the developer docs")} <ArrowRight size={16} />
        </Link>
      </section>
    </main>
  );
}

function PublisherWorkspace({ account }: { account: Account }) {
  const { locale, t } = useWebsiteLanguage();
  const statusNames = {
    pending: t("待审核", "In review"),
    published: t("已发布", "Published"),
    rejected: t("未通过", "Rejected"),
    withdrawn: t("已下架", "Withdrawn"),
  };
  const date = (value: number) =>
    value
      ? new Date(value).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })
      : "";
  const { user } = account;
  const [rows, setRows] = useState<Release[]>([]);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [submission, setSubmission] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    account
      .request("/v1/publisher/plugins", { signal: controller.signal })
      .then(({ plugins }) => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(plugins)) throw new Error("请求失败，请稍后重试。");
        setRows(plugins);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [revision]);

  // The publisher API orders releases by submission time, newest first.
  const grouped = new Map<string, Release[]>();
  for (const row of rows) {
    if (!grouped.has(row.id)) grouped.set(row.id, []);
    grouped.get(row.id).push(row);
  }
  const plugins = [...grouped.values()].map((versions) => {
    const plugin = versions[0];
    const copy = plugin.official
      ? officialPluginMetadata(locale, plugin.id, plugin.manifest)
      : plugin.manifest;
    return { plugin, versions, copy };
  });
  const shown = plugins.filter(
    ({ plugin, copy }) =>
      (filter === "all" || plugin.releaseStatus === filter) &&
      [copy.name, plugin.manifest.name, plugin.packageName, plugin.id]
        .join(" ")
        .toLocaleLowerCase(locale)
        .includes(query.trim().toLocaleLowerCase(locale)),
  );
  const clearFilters = () => {
    setQuery("");
    setFilter("all");
  };
  const openSubmission = (packageName: string) => {
    setSuccess(false);
    setSubmission(packageName);
  };
  return (
    <main className="plugin-page console-page">
      <header className="plugin-heading">
        <div>
          <h1>{t("我的插件", "My plugins")}</h1>
          <div className="publisher-account">
            <span>{user.name}</span>
            <Button
              size="sm"
              disabled={signingOut}
              onClick={async () => {
                setSigningOut(true);
                try {
                  await account.logout();
                } catch (e) {
                  setError(e.message);
                  setSigningOut(false);
                }
              }}
            >
              <LogOut size={14} /> {t("退出登录", "Sign out")}
            </Button>
          </div>
        </div>
        <div className="plugin-actions">
          {user.role === "admin" && (
            <Button asChild variant="outline">
              <a href={adminUrl} target="_blank" rel="noreferrer">
                {t("管理中心", "Admin center")} <ArrowUpRight size={16} />
              </a>
            </Button>
          )}
          <Button variant="default" disabled={signingOut} onClick={() => openSubmission("")}>
            <Plus size={16} /> {t("提交插件", "Submit plugin")}
          </Button>
        </div>
      </header>
      <div className="plugin-directory">
        <div
          className="plugin-filters"
          role="group"
          aria-label={t("筛选插件状态", "Filter by plugin status")}
        >
          {[["all", t("全部", "All")], ...Object.entries(statusNames)].map(([id, label]) => (
            <Button key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>
              {label}
              <span className="plugin-filter-count">
                {id === "all"
                  ? plugins.length
                  : plugins.filter(({ plugin }) => plugin.releaseStatus === id).length}
              </span>
            </Button>
          ))}
        </div>
        <aside className="publisher-tools" aria-label={t("发布工具", "Publishing tools")}>
          <PublisherId id={user.id} />
          <Link to="/docs/plugins" className="plugin-reference">
            <BookOpen size={16} /> {t("开发文档", "Developer docs")}
          </Link>
          {publicMarketplace && (
            <Link to="/plugins" className="plugin-reference">
              {t("插件市场", "Plugin marketplace")} <ArrowRight size={16} />
            </Link>
          )}
        </aside>
        <div className="plugin-results" aria-busy={loading}>
          <div className="plugin-toolbar">
            <SearchInput
              aria-label={t("搜索我的插件", "Search my plugins")}
              placeholder={t("搜索名称或 npm 包名", "Search by name or npm package")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <Button
              variant="outline"
              size="icon"
              aria-label={t("刷新插件列表", "Refresh plugin list")}
              disabled={loading || signingOut}
              onClick={() => {
                setSuccess(false);
                setRevision((value) => value + 1);
              }}
            >
              <RefreshCw size={16} />
            </Button>
          </div>
          {error && (
            <div className="plugin-feedback" role="alert">
              <p>{publisherError(error, locale)}</p>
              <Button variant="outline" onClick={() => setRevision((value) => value + 1)}>
                {t("重新加载", "Reload")}
              </Button>
            </div>
          )}
          {success && (
            <p className="publisher-submitted" role="status">
              <Check size={16} />{" "}
              {t("版本已提交，等待管理员审核。", "Version submitted for review.")}
            </p>
          )}
          {loading && (
            <p className="plugin-feedback" role="status">
              {t("正在加载插件…", "Loading plugins…")}
            </p>
          )}
          {!loading && !error && !shown.length && (
            <Empty
              title={
                <h2>
                  {plugins.length
                    ? t("没有匹配的插件", "No matching plugins")
                    : t("还没有提交过插件", "No plugins submitted yet")}
                </h2>
              }
              description={
                plugins.length
                  ? t("换一个关键词或筛选条件试试。", "Try a different keyword or filter.")
                  : t(
                      "将发布者 ID 写入 package.json 并发布到 npm，然后提交包名和版本号。",
                      "Add your publisher ID to package.json and publish to npm, then submit the package name and version.",
                    )
              }
            >
              {plugins.length ? (
                <Button variant="outline" onClick={clearFilters}>
                  {t("清除筛选", "Clear filters")}
                </Button>
              ) : (
                <Link to="/docs/plugins/publish" className="plugin-reference">
                  {t("查看发布指南", "Read the publishing guide")} <ArrowRight size={16} />
                </Link>
              )}
            </Empty>
          )}
          {!!shown.length && (
            <section className="publisher-list" aria-label={t("我的插件列表", "My plugin list")}>
              {shown.map(({ plugin, versions, copy }) => (
                <article className="plugin-row" key={plugin.id}>
                  <div className="plugin-emblem">
                    <CatalogPluginIcon plugin={plugin} size={28} />
                  </div>
                  <div className="plugin-info">
                    <header className="plugin-title">
                      <h2>{copy.name}</h2>
                      {plugin.official && (
                        <BadgeCheck
                          className="plugin-verified"
                          size={16}
                          aria-label={t("官方", "Official")}
                        />
                      )}
                      <span className={`release-status ${plugin.releaseStatus}`}>
                        {statusNames[plugin.releaseStatus]}
                      </span>
                    </header>
                    <p>{copy.description}</p>
                    <div className="plugin-byline">
                      <a href={pluginSource(plugin).href} target="_blank" rel="noreferrer">
                        {plugin.packageName} <ArrowUpRight size={14} />
                      </a>
                      <span>
                        v{plugin.version} · {date(plugin.submittedAt)}
                      </span>
                    </div>
                    {plugin.reviewNotes && (
                      <p className="review-feedback">
                        <strong>{t("审核反馈", "Review feedback")}</strong>
                        {plugin.reviewNotes}
                      </p>
                    )}
                  </div>
                  <div className="publisher-release">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={signingOut}
                      onClick={() => openSubmission(plugin.packageName)}
                    >
                      <Plus size={14} /> {t("提交新版本", "Submit a new version")}
                    </Button>
                  </div>
                  <Collapsible className="publisher-history">
                    <CollapsibleTrigger asChild>
                      <Button size="sm">
                        {t("版本记录", "Version history")} · {versions.length}
                        <ChevronDown size={14} />
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="plugin-details">
                      {versions.map((release) => (
                        <div className="version-entry" key={release.version}>
                          <div>
                            <strong>v{release.version}</strong>
                            <span className={`release-status ${release.releaseStatus}`}>
                              {statusNames[release.releaseStatus]}
                            </span>
                            <small>{date(release.submittedAt)}</small>
                          </div>
                          <p>{release.notes || t("暂无更新说明", "No release notes")}</p>
                          {release.reviewNotes && (
                            <p className="review-feedback">
                              <strong>{t("审核反馈", "Review feedback")}</strong>
                              {release.reviewNotes}
                              {release.reviewedAt && <small>{date(release.reviewedAt)}</small>}
                            </p>
                          )}
                        </div>
                      ))}
                    </CollapsibleContent>
                  </Collapsible>
                </article>
              ))}
            </section>
          )}
        </div>
      </div>
      {submission !== null && (
        <SubmitRelease
          account={account}
          packageName={submission}
          onClose={() => setSubmission(null)}
          onSubmitted={() => {
            setSubmission(null);
            setSuccess(true);
            clearFilters();
            setRevision((value) => value + 1);
          }}
        />
      )}
    </main>
  );
}

function SubmitRelease({
  account,
  packageName,
  onClose,
  onSubmitted,
}: {
  account: Account;
  packageName: string;
  onClose: () => void;
  onSubmitted: () => void;
}) {
  const { t, locale } = useWebsiteLanguage();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title={packageName ? t("提交新版本", "Submit a new version") : t("提交插件", "Submit plugin")}
      onClose={onClose}
      busy={busy}
      closeLabel={t("关闭弹窗", "Close dialog")}
      className="publisher-modal"
    >
      <p className="dialog-description">
        {t(
          "在 package.json 的 lumo.publisherId 填入下方 ID，发布到 npm 后再提交。",
          "Set lumo.publisherId in package.json to the ID below. Publish to npm before submitting.",
        )}
      </p>
      <PublisherId id={account.user.id} />
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          const data = new FormData(e.currentTarget);
          setError("");
          setBusy(true);
          try {
            await account.request("/v1/publisher/plugins", {
              method: "POST",
              body: JSON.stringify({
                packageName: String(data.get("packageName")).trim(),
                version: String(data.get("version")).trim(),
                notes: String(data.get("notes")),
              }),
            });
            onSubmitted();
          } catch (e) {
            setError(e.message);
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy}>
          <label className="field">
            {t("npm 包名", "npm package name")}
            <Input
              name="packageName"
              defaultValue={packageName}
              required
              maxLength={214}
              placeholder="@your-name/lumo-plugin"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="field">
            {t("具体版本", "Exact version")}
            <Input
              name="version"
              required
              maxLength={50}
              placeholder="1.0.0"
              autoComplete="off"
              spellCheck={false}
            />
            <small className="muted">
              {t(
                "填写准确版本号，已提交版本不可覆盖。",
                "Enter the exact version. You can’t overwrite a submitted version.",
              )}
            </small>
          </label>
          <label className="field">
            {t("更新说明", "Release notes")}
            <Textarea
              name="notes"
              maxLength={2000}
              rows={4}
              placeholder={t("介绍插件能力或本次更新内容", "Describe the plugin or what changed")}
            />
          </label>
          {error && <MessageFeedback>{publisherError(error, locale)}</MessageFeedback>}
          <footer className="dialog-actions">
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("取消", "Cancel")}
            </Button>
            <Button type="submit" variant="default" loading={busy}>
              {busy
                ? t("正在校验安装包…", "Validating package…")
                : t("提交审核", "Submit for review")}
              {!busy && <ArrowRight size={16} />}
            </Button>
          </footer>
        </fieldset>
      </form>
    </Modal>
  );
}
