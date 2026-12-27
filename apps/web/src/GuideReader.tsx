import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  Select,
} from "@lumo/web-shared/primitives";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Code2,
  CornerDownLeft,
  Github,
  List,
  Search,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import {
  createGuideIndex,
  developerRoot,
  guideRoot,
  legacyChapter,
  searchGuide,
  type Guide,
  type GuideChapter,
} from "./guide-content";
import { CopyButton, GuideMarkdown } from "./GuideMarkdown";
import { useWebsiteLanguage } from "./language";
import { publicPlatformFeatures } from "./site-settings";
import "./user-guide.less";

export function GuideReader({ guide }: { guide: Guide }) {
  const { chapter: id = "" } = useParams();
  const { hash, key } = useLocation();
  const { t } = useWebsiteLanguage();
  const redirect = id === "" && legacyChapter(guide, hash);
  const current = guide.chapters.get(id);
  const missingTitle = t("找不到这个章节", "Chapter not found");
  const index = useMemo(() => createGuideIndex([...guide.chapters.values()]), [guide]);
  const chapters = useMemo(() => [...guide.chapters.values()], [guide]);
  const number = chapters.findIndex((item) => item === current);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const previousKey = useRef(key);
  const isDeveloper = guide.root === developerRoot;
  const overview = t("概览", "Overview");

  useEffect(() => {
    if (!id) return;
    document.title = `${current?.title ?? missingTitle} · ${guide.title}`;
    document
      .querySelector('meta[name="description"]')
      ?.setAttribute("content", current?.summary || missingTitle);
  }, [id, current, guide.title, missingTitle]);

  useEffect(() => {
    if (redirect) return;
    const frame = requestAnimationFrame(() => {
      const section = current?.sections.find(({ id }) => "#" + id === hash);
      const target = section && document.getElementById(section.id);
      if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ behavior: "instant" });
      } else if (key !== previousKey.current) {
        window.scrollTo({ top: 0, behavior: "instant" });
        titleRef.current?.focus({ preventScroll: true });
      }
      previousKey.current = key;
      const sidebar = document.querySelector(".guide-chapters");
      const link = sidebar?.querySelector<HTMLElement>('[aria-current="page"]');
      if (link) {
        const offset = link.getBoundingClientRect().top - sidebar.getBoundingClientRect().top;
        if (offset < 0 || offset + link.offsetHeight > sidebar.clientHeight) {
          sidebar.scrollTop += offset - sidebar.clientHeight / 2;
        }
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [current, hash, key, redirect]);

  if (redirect) return <Navigate to={redirect} replace />;

  return (
    <main className="guide-layout">
      <aside className="guide-sidebar">
        <GuideSearch index={index} developer={isDeveloper} key={key} />
        <Navigation guide={guide} id={id} />
      </aside>
      <article className="guide-article" key={id} data-selectable>
        {current ? (
          <>
            <div className="guide-mobile-actions">
              <MobileSections chapter={current} />
              <CopyButton markdown value={`# ${current.title}\n\n${current.markdown}`} />
            </div>
            <h1 ref={titleRef} tabIndex={-1}>
              {current.title}
            </h1>
            <GuideMarkdown chapter={current} />
            <nav className="guide-pagination" aria-label={t("章节翻页", "Chapter navigation")}>
              {([chapters[number - 1], chapters[number + 1]] as const).map(
                (chapter, n) =>
                  chapter && (
                    <Link key={chapter.path} to={chapter.path} rel={n === 0 ? "prev" : "next"}>
                      <span>
                        {n === 0 ? (
                          <>
                            <ArrowLeft size={15} />
                            {t("上一篇", "Previous")}
                          </>
                        ) : (
                          <>
                            {t("下一篇", "Next")}
                            <ArrowRight size={15} />
                          </>
                        )}
                      </span>
                      <strong>{chapter.id ? chapter.title : overview}</strong>
                    </Link>
                  ),
              )}
            </nav>
          </>
        ) : (
          <>
            <h1 ref={titleRef} tabIndex={-1}>
              {missingTitle}
            </h1>
            <Link to={guide.root}>{t("返回文档首页", "Back to the guide")}</Link>
          </>
        )}
      </article>
      {current && <PageNav key={current.path} chapter={current} guide={guide} />}
    </main>
  );
}

function Navigation({ guide, id }: { guide: Guide; id: string }) {
  const { t } = useWebsiteLanguage();
  const navigate = useNavigate();
  const overview = t("概览", "Overview");
  const label =
    guide.root === developerRoot
      ? t("开发文档目录", "Developer guide sections")
      : t("指南目录", "Guide chapters");
  const groups = guide.groups.map((group) => ({
    title: t(...group.name),
    pages: group.chapters.map((chapter) => guide.chapters.get(chapter)).filter(Boolean),
  }));
  return (
    <>
      <Select
        className="guide-chapter-select"
        label={label}
        value={id}
        options={[
          { value: "", label: overview },
          ...groups.flatMap(({ title, pages }) =>
            pages.map((page) => ({ value: page.id, label: page.title, group: title })),
          ),
        ]}
        onValueChange={(next) => void navigate(guide.chapters.get(next).path)}
        onCloseAutoFocus={(event) => {
          if (document.activeElement?.closest(".guide-article")) event.preventDefault();
        }}
      />
      {publicPlatformFeatures && (
        <nav className="guide-switch" aria-label={t("文档导航", "Documentation navigation")}>
          <Link to={guideRoot} aria-current={guide.root === guideRoot ? "true" : undefined}>
            <BookOpen size={15} />
            {t("使用指南", "User guide")}
          </Link>
          <Link to={developerRoot} aria-current={guide.root === developerRoot ? "true" : undefined}>
            <Code2 size={15} />
            {t("开发文档", "Developer")}
          </Link>
        </nav>
      )}
      <nav className="guide-chapters" aria-label={label}>
        <Link to={guide.root} aria-current={id ? undefined : "page"}>
          {overview}
        </Link>
        {groups.map(({ title, pages }) => (
          <Collapsible defaultOpen key={pages.some((page) => page.id === id) ? title + id : title}>
            <CollapsibleTrigger asChild>
              <Button className="guide-topic" type="button">
                {title}
                <ChevronDown size={15} aria-hidden="true" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              {pages.map((page) => (
                <Link
                  key={page.id}
                  to={page.path}
                  aria-current={id === page.id ? "page" : undefined}
                >
                  {page.title}
                </Link>
              ))}
            </CollapsibleContent>
          </Collapsible>
        ))}
      </nav>
    </>
  );
}

function MobileSections({ chapter }: { chapter: GuideChapter }) {
  const { t } = useWebsiteLanguage();
  const { hash } = useLocation();
  const navigate = useNavigate();
  const label = t("本页目录", "On this page");
  return (
    <Select
      label={label}
      placeholder={label}
      value={hash.slice(1)}
      searchable={false}
      onValueChange={(id) => void navigate("#" + id)}
      onCloseAutoFocus={(event) => {
        if (document.activeElement?.matches(".guide-article :is(h2, h3)")) event.preventDefault();
      }}
      options={chapter.sections.map(({ id, title }) => ({ value: id, label: title }))}
    />
  );
}

function PageNav({ chapter, guide }: { chapter: GuideChapter; guide: Guide }) {
  const { t } = useWebsiteLanguage();
  const { hash } = useLocation();
  const [active, setActive] = useState(chapter.sections[0]?.id);
  useEffect(() => {
    const targets = chapter.sections.map(({ id }) => document.getElementById(id)).filter(Boolean);
    const header = document.querySelector(".site-header");
    let frame = 0;
    function update() {
      frame = 0;
      const top = (header?.getBoundingClientRect().bottom ?? 0) + 48;
      let next = targets[0];
      for (const target of targets) {
        if (target.getBoundingClientRect().top > top) break;
        next = target;
      }
      if (window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2) {
        // Several anchors near the end can share the same final scroll offset.
        const linked = targets.find((item) => "#" + item.id === hash);
        next = linked && linked.getBoundingClientRect().top >= top - 48 ? linked : targets.at(-1);
      }
      setActive(next?.id);
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(update);
    }
    schedule();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [chapter, hash]);

  const label = t("本页目录", "On this page");
  return (
    <aside className="guide-page-nav">
      <nav aria-label={label}>
        <strong>
          <List size={16} aria-hidden="true" />
          {label}
        </strong>
        {chapter.sections.map(({ id, title, nested }) => (
          <Link
            to={"#" + id}
            key={id}
            className={nested ? "nested" : undefined}
            aria-current={active === id ? "location" : undefined}
          >
            {title}
          </Link>
        ))}
      </nav>
      <div className="guide-tools">
        <CopyButton markdown value={`# ${chapter.title}\n\n${chapter.markdown}`} />
        <a href={guide.sourceURL} target="_blank" rel="noopener noreferrer">
          <Github size={15} aria-hidden="true" />
          {t("在 GitHub 上查看", "View on GitHub")}
          <ArrowUpRight size={14} aria-hidden="true" />
        </a>
        {guide.root === developerRoot && (
          <Link to="/console">
            <Code2 size={15} />
            {t("开发者控制台", "Developer console")}
          </Link>
        )}
      </div>
    </aside>
  );
}

function GuideSearch({
  index,
  developer,
}: {
  index: ReturnType<typeof createGuideIndex>;
  developer: boolean;
}) {
  const { t } = useWebsiteLanguage();
  const navigate = useNavigate();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const results = searchGuide(index, query);
  const label = developer
    ? t("搜索开发文档", "Search developer docs")
    : t("搜索使用指南", "Search the user guide");
  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);
  return (
    <form
      className="guide-search"
      role="search"
      aria-label={label}
      onSubmit={(event) => {
        event.preventDefault();
        if (results[0]) void navigate(results[0].path);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setQuery("");
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape" && query) {
          event.preventDefault();
          setQuery("");
          input.current?.focus();
        }
        if (results.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          event.preventDefault();
          const links = [...event.currentTarget.querySelectorAll<HTMLAnchorElement>("a")];
          const current = links.indexOf(document.activeElement as HTMLAnchorElement);
          const next = current + (event.key === "ArrowDown" ? 1 : -1);
          (links[next] ?? input.current)?.focus();
        }
      }}
    >
      <div className="guide-search-field">
        <Search size={16} aria-hidden="true" />
        <Input
          ref={input}
          type="search"
          aria-label={label}
          placeholder={t("搜索文档", "Search docs")}
          value={query}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
        />
        {!query ? (
          <kbd aria-hidden="true">
            {/Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘" : "Ctrl"} K
          </kbd>
        ) : (
          <Button
            type="button"
            size="icon"
            aria-label={t("清除搜索", "Clear search")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setQuery("");
              input.current?.focus();
            }}
          >
            <X size={16} aria-hidden="true" />
          </Button>
        )}
      </div>
      {query.trim() && (
        <div className="guide-search-results">
          <p role="status">
            {results.length
              ? t(
                  `找到 ${results.length} 条结果`,
                  `${results.length} ${results.length === 1 ? "result" : "results"}`,
                )
              : t("没有找到相关内容。试试更短的关键词。", "No results. Try a shorter search term.")}
          </p>
          {results.map(({ path, title, excerpt, chapter }) => (
            <Link
              key={path}
              to={path}
              onMouseDown={(event) => {
                // WebKit may blur the field without moving focus to the link.
                if (event.button === 0) event.preventDefault();
              }}
            >
              {chapter && (
                <small>
                  {chapter}
                  <ChevronRight size={13} />
                </small>
              )}
              <strong>{title}</strong>
              <span>{excerpt.slice(0, 210)}</span>
              <CornerDownLeft size={16} aria-hidden="true" />
            </Link>
          ))}
        </div>
      )}
    </form>
  );
}
