import { officialPluginMetadata } from "@lumo/i18n/official-plugins";
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  SearchInput,
  Select,
} from "@lumo/web-shared/primitives";
import { CatalogPluginIcon } from "@lumo/ui/plugin-icon";
import { api } from "@lumo/web-shared";
import { ArrowUpRight, BadgeCheck, BookOpen, ChevronDown, Plus, RotateCw } from "lucide-react";
import { useEffect, useState, type ComponentProps } from "react";
import { Link } from "react-router-dom";
import { pluginSource } from "./plugin-source";
import { publicPlatformFeatures } from "./site-settings";
import { useWebsiteLanguage } from "./language";

import "./publisher.less";

const teamManagementPlugins = new Set(["lumo.team-console", "lumo.requirements"]);

type MarketPlugin = ComponentProps<typeof CatalogPluginIcon>["plugin"] & {
  author: string;
  version: string;
  packageName: string;
  manifest: { name: string; description?: string };
};

export default function Marketplace() {
  const { t, locale } = useWebsiteLanguage();
  const [plugins, setPlugins] = useState<MarketPlugin[]>();
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("all");
  const [sort, setSort] = useState("catalog");
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api("/v1/plugins", { signal: controller.signal })
      .then(({ plugins }: { plugins: MarketPlugin[] }) => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(plugins)) throw new Error("Invalid plugin list");
        setPlugins(
          publicPlatformFeatures
            ? plugins
            : plugins.filter((plugin) => !teamManagementPlugins.has(plugin.id)),
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [attempt]);

  const search = query.trim().toLocaleLowerCase(locale);
  const visible = plugins
    ?.filter((plugin) => source === "all" || Boolean(plugin.official) === (source === "official"))
    .map((plugin) => ({
      plugin,
      author:
        plugin.official && plugin.author === "管理员"
          ? t("管理员", "Administrator")
          : plugin.author,
      copy: plugin.official
        ? officialPluginMetadata(locale, plugin.id, plugin.manifest)
        : plugin.manifest,
    }))
    .filter(({ plugin, copy, author }) =>
      [
        copy.name,
        copy.description,
        plugin.manifest.name,
        plugin.manifest.description,
        plugin.id,
        plugin.packageName,
        plugin.author,
        author,
      ]
        .join(" ")
        .toLocaleLowerCase(locale)
        .includes(search),
    );
  if (sort === "name") visible?.sort((a, b) => a.copy.name.localeCompare(b.copy.name, locale));

  const sources = [
    ["all", t("全部插件", "All plugins"), t("全部", "All")],
    ["official", t("官方插件", "Official plugins"), t("官方", "Official")],
    ["community", t("社区插件", "Community plugins"), t("社区", "Community")],
  ];

  return (
    <main className="plugin-page market-page">
      <header className="plugin-heading">
        <div>
          <h1>{t("插件市场", "Plugin marketplace")}</h1>
          <p>
            {t(
              "在这里查找插件，前往桌面端的「工具配置 → 插件」安装。",
              "Find a plugin here, then install it from Tools → Plugins in the desktop app.",
            )}
          </p>
        </div>
        <div className="plugin-actions">
          <Button variant="outline" asChild>
            <Link to="/docs/guide/plugins#install">
              <BookOpen size={16} /> {t("安装指南", "Installation guide")}
            </Link>
          </Button>
          {publicPlatformFeatures && (
            <Button variant="default" asChild>
              <Link to="/console">
                <Plus size={16} /> {t("发布插件", "Publish a plugin")}
              </Link>
            </Button>
          )}
        </div>
      </header>
      <section
        className="plugin-directory"
        aria-label={t("插件目录", "Plugin directory")}
        aria-busy={!plugins && !error}
      >
        <div className="plugin-filters" role="group" aria-label={t("插件来源", "Plugin source")}>
          {sources.map(([value, label, compact]) => (
            <Button
              key={value}
              type="button"
              aria-label={label}
              aria-pressed={source === value}
              onClick={() => setSource(value)}
            >
              <span className="source-full">{label}</span>
              <span className="source-compact">{compact}</span>
              {plugins && (
                <span className="plugin-filter-count">
                  {value === "all"
                    ? plugins.length
                    : plugins.filter(
                        (plugin) => Boolean(plugin.official) === (value === "official"),
                      ).length}
                </span>
              )}
            </Button>
          ))}
        </div>
        <div className="plugin-results">
          <div className="plugin-toolbar market-toolbar">
            <SearchInput
              aria-label={t("搜索插件", "Search plugins")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("搜索插件或发布者", "Search plugins or publishers")}
            />
            <Select
              className="market-sort"
              classes={{ menu: "market-sort-menu" }}
              label={t("插件排序", "Sort plugins")}
              value={sort}
              onValueChange={setSort}
              options={[
                { value: "catalog", label: t("默认排序", "Catalog order") },
                { value: "name", label: t("按名称排序", "Name") },
              ]}
            />
          </div>
          {error && (
            <div className="plugin-feedback" role="alert">
              <p>{t("暂时无法加载插件。", "Plugins couldn’t be loaded.")}</p>
              <Button
                variant="outline"
                onClick={() => {
                  setError(false);
                  setAttempt((value) => value + 1);
                }}
              >
                <RotateCw size={16} /> {t("重试", "Retry")}
              </Button>
            </div>
          )}
          {visible && (
            <p className="market-result-count" role="status">
              {t(
                `显示 ${visible.length} 个插件`,
                `Showing ${visible.length} ${visible.length === 1 ? "plugin" : "plugins"}`,
              )}
            </p>
          )}
          <div className="market-cards">
            {visible?.map(({ plugin, copy, author }) => {
              const sourceLink = pluginSource(plugin);
              return (
                <article className="plugin-row market-card" key={plugin.id}>
                  <div className="plugin-emblem">
                    <CatalogPluginIcon plugin={plugin} size={28} />
                  </div>
                  <div className="plugin-info">
                    <header className="plugin-title">
                      <h2>{copy.name}</h2>
                      {plugin.official && (
                        <span className="plugin-verified">
                          <BadgeCheck size={16} /> {t("官方", "Official")}
                        </span>
                      )}
                    </header>
                    <p>{copy.description}</p>
                    <div className="plugin-byline">
                      <span>
                        {author} · v{plugin.version}
                      </span>
                      <a href={sourceLink.href} target="_blank" rel="noreferrer">
                        {sourceLink.label} <ArrowUpRight size={14} aria-hidden="true" />
                      </a>
                    </div>
                  </div>
                  <Collapsible className="plugin-disclosure">
                    <CollapsibleTrigger asChild>
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label={t(`如何安装 ${copy.name}`, `How to install ${copy.name}`)}
                      >
                        {t("如何安装", "How to install")} <ChevronDown size={14} />
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="plugin-details">
                      <p>
                        {t(
                          `在桌面端「工具配置 → 插件 → 插件市场」搜索“${copy.name}”，核对包名和申请的权限后安装。`,
                          `In the desktop app, open Tools → Plugins → Marketplace and search for “${copy.name}”. Check the package name and permissions before installing.`,
                        )}
                      </p>
                      <code>{plugin.packageName}</code>
                    </CollapsibleContent>
                  </Collapsible>
                </article>
              );
            })}
          </div>
          {visible?.length === 0 && (
            <Empty
              title={
                plugins?.length
                  ? t("没有匹配的插件", "No matching plugins")
                  : t("暂无公开插件", "No public plugins yet")
              }
            >
              {!!plugins?.length && (
                <Button
                  variant="outline"
                  onClick={() => {
                    setQuery("");
                    setSource("all");
                  }}
                >
                  {t("清除筛选", "Clear filters")}
                </Button>
              )}
            </Empty>
          )}
          {!plugins && !error && (
            <p className="plugin-feedback" role="status">
              {t("正在加载插件…", "Loading plugins…")}
            </p>
          )}
        </div>
      </section>
    </main>
  );
}
