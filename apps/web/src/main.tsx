import { useMotion } from "@lumo/ui";
import { Button as UiButton, ThemeSelect } from "@lumo/web-shared/primitives";
import React, { useState, useEffect, useLayoutEffect, useRef, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import {
  BrowserRouter,
  Routes,
  Route,
  Link,
  NavLink,
  Navigate,
  useLocation,
} from "react-router-dom";
import {
  adminUrl,
  publicMarketplace,
  publicPlatformFeatures,
  publicSponsorLink,
} from "./site-settings";
import { ArrowUpRight, Download, Menu, X } from "lucide-react";
import { BrandMark } from "@lumo/web-shared";

import "@lumo/web-shared/style.less";
import "./style.less";
import { LanguageSelect } from "./language";
import SiteMetadata from "./SiteMetadata";
import { GitHubLink, repository } from "./GitHubLink";
import { useWebsiteLanguage, watchWebsiteLanguage } from "./language";
const Home = lazy(() => import("./Home"));
const PublisherConsole = publicPlatformFeatures ? lazy(() => import("./PublisherConsole")) : null;
const DownloadPage = lazy(() => import("./DownloadPage"));
const NotFoundPage = lazy(() => import("./NotFoundPage"));
const Docs = publicPlatformFeatures ? lazy(() => import("./DocsPage")) : null;
const UserGuide = lazy(() => import("./UserGuide"));
const Sponsors = lazy(() => import("./SponsorsPage"));
const Market = publicMarketplace ? lazy(() => import("./Marketplace")) : null;
function Header() {
  const { t } = useWebsiteLanguage();
  const [open, setOpen] = useState(false);
  const nav = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const location = useLocation();
  useEffect(() => {
    setOpen(false);
  }, [location.key]);
  useEffect(() => {
    if (open) nav.current?.querySelector("a")?.focus({ preventScroll: true });
  }, [open]);
  // WebKit can blur the first link and hide the menu before the tapped link receives its click.
  function keepMenuFocus(event: React.MouseEvent) {
    if (open && event.button === 0) event.preventDefault();
  }
  return (
    <header
      className="site-header"
      onBlur={(event) => {
        if (open && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        setOpen(false);
        menuButton.current?.focus();
      }}
    >
      <div className="site-bar">
        <a className="site-skip" href="#main-content">
          {t("跳到正文", "Skip to content")}
        </a>
        <Link to="/" className="brand-word">
          <BrandMark />
          Lumo
        </Link>
        <nav
          aria-label={t("主导航", "Main navigation")}
          id="site-navigation"
          ref={nav}
          onMouseDown={keepMenuFocus}
          className={open ? "open" : ""}
        >
          {publicMarketplace && <NavLink to="/plugins">{t("插件市场", "Marketplace")}</NavLink>}
          <NavLink to="/docs/guide">{t("使用指南", "User guide")}</NavLink>
          {publicPlatformFeatures && (
            <NavLink to="/docs/plugins">{t("开发文档", "Developer docs")}</NavLink>
          )}
          <NavLink to="/connect">{t("移动连接", "Mobile")}</NavLink>
          {publicSponsorLink && <NavLink to="/sponsors">{t("赞助", "Sponsors")}</NavLink>}
          {publicPlatformFeatures && (
            <NavLink to="/console">
              {t("开发者控制台", "Developer console")} <ArrowUpRight size={12} />
            </NavLink>
          )}
          <NavLink className="nav-download" to="/download">
            {t("下载客户端", "Download Lumo")}
          </NavLink>
        </nav>
        <div className="site-controls">
          <GitHubLink />
          <LanguageSelect />
          <ThemeSelect localize={t} />
          <UiButton asChild variant="default" className="header-download">
            <NavLink to="/download" aria-label={t("下载 Lumo", "Download Lumo")}>
              <Download size={15} aria-hidden="true" />
              <span>{t("下载", "Download")}</span>
            </NavLink>
          </UiButton>
          <UiButton
            ref={menuButton}
            aria-label={open ? t("收起导航", "Close navigation") : t("展开导航", "Open navigation")}
            aria-expanded={open}
            aria-controls="site-navigation"
            size="icon"
            className="menu-toggle"
            onMouseDown={keepMenuFocus}
            onClick={() => setOpen(!open)}
          >
            {open ? <X /> : <Menu />}
          </UiButton>
        </div>
      </div>
    </header>
  );
}
function Footer() {
  const { t } = useWebsiteLanguage();
  return (
    <footer className="site-footer">
      <div className="footer-links">
        <div>
          <Link className="brand-word" to="/">
            <BrandMark />
            Lumo
          </Link>
          <p>{t("开源的本地 AI 工作台", "An open-source, local AI workbench")}</p>
        </div>
        <nav aria-label={t("产品", "Product")}>
          <strong>{t("产品", "Product")}</strong>
          <Link to="/download">{t("下载客户端", "Download")}</Link>
          <Link to="/connect">{t("移动连接", "Mobile")}</Link>
          {publicMarketplace && <Link to="/plugins">{t("插件市场", "Marketplace")}</Link>}
        </nav>
        <nav aria-label={t("资源", "Resources")}>
          <strong>{t("资源", "Resources")}</strong>
          <Link to="/docs/guide">{t("使用指南", "User guide")}</Link>
          {publicPlatformFeatures && (
            <>
              <Link to="/docs/plugins">{t("开发文档", "Developer docs")}</Link>
              <Link to="/console">{t("开发者控制台", "Developer console")}</Link>
            </>
          )}
        </nav>
        <nav aria-label={t("项目", "Project")}>
          <strong>{t("项目", "Project")}</strong>
          <a href={repository} target="_blank" rel="noreferrer">
            GitHub <ArrowUpRight size={13} />
          </a>
          {publicSponsorLink && <Link to="/sponsors">{t("赞助", "Sponsors")}</Link>}
          {publicPlatformFeatures && (
            <a href={adminUrl}>
              {t("管理中心", "Admin center")} <ArrowUpRight size={13} />
            </a>
          )}
        </nav>
      </div>
      <small className="site-footer-legal">
        <span>© {new Date().getFullYear()} Lumo</span>
        <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer" lang="zh-CN">
          蜀ICP备2026068073号-1
        </a>
      </small>
    </footer>
  );
}
function PageContent({ children }: React.PropsWithChildren) {
  const { pathname, hash } = useLocation();
  const motion = useMotion();
  const content = useRef<HTMLDivElement>(null);
  const previous = useRef<{ pathname: string; page: Element }>(null);

  useLayoutEffect(() => {
    // Run inside Suspense so scrolling and motion start with the resolved route.
    const page = content.current?.firstElementChild;
    if (!page) return;
    const from = previous.current;
    previous.current = { pathname, page };
    if (from?.pathname === pathname) return;
    if (!hash) window.scrollTo({ top: 0, behavior: "instant" });
    if (!from || !motion) return;

    // Chapter changes keep the reader and its navigation mounted.
    const target = page === from.page ? page.querySelector(".guide-article") : page;
    if (!target) return;
    const effect = hash ? "page-fade" : "page-enter";
    target.classList.add(effect);
    return () => target.classList.remove(effect);
  }, [pathname, hash, motion]);

  return (
    <div id="main-content" ref={content} tabIndex={-1}>
      {children}
    </div>
  );
}

function App() {
  const { t } = useWebsiteLanguage();
  return (
    <BrowserRouter>
      <SiteMetadata />
      <Header />
      <Suspense
        fallback={
          <main
            className="site-loading"
            role="status"
            aria-label={t("正在加载页面", "Loading page")}
          >
            <span className="site-loading-spinner" />
          </main>
        }
      >
        <PageContent>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/connect" element={<DownloadPage key="mobile" mobileOnly />} />
            <Route path="/download" element={<DownloadPage key="all" />} />
            <Route path="/sponsors" element={<Sponsors />} />
            <Route path="/plugins" element={Market ? <Market /> : <Navigate to="/" replace />} />
            <Route
              path="/docs/plugins/:chapter?"
              element={Docs ? <Docs /> : <Navigate to="/docs/guide" replace />}
            />
            <Route path="/docs" element={<Navigate to="/docs/guide" replace />} />
            <Route path="/docs/guide/:chapter?" element={<UserGuide />} />
            <Route
              path="/console/*"
              element={
                PublisherConsole ? (
                  <PublisherConsole />
                ) : (
                  <Navigate to={publicMarketplace ? "/plugins" : "/"} replace />
                )
              }
            />
            <Route path="*" element={<NotFoundPage />} />
          </Routes>
        </PageContent>
        <Footer />
      </Suspense>
    </BrowserRouter>
  );
}
watchWebsiteLanguage();
createRoot(document.getElementById("root")).render(<App />);
