import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useWebsiteLanguage } from "./language";
import { publicSponsorLink } from "./site-settings";

const pages = {
  "/download": [
    "下载 Lumo",
    "Download Lumo",
    "下载适合你的设备的 Lumo 客户端。",
    "Download Lumo for your device.",
  ],
  "/connect": [
    "移动连接",
    "Mobile connection",
    "在 Android、iPhone 或 iPad 上连接 Lumo 桌面端。",
    "Connect to your Lumo desktop from Android, iPhone, or iPad.",
  ],
  "/docs/guide": [
    "使用指南",
    "User guide",
    "了解如何安装 Agent、管理任务与连接设备。",
    "Learn how to install agents, manage tasks, and connect devices.",
  ],
  "/docs/plugins": [
    "插件开发指南",
    "Plugin developer guide",
    "使用 Lumo 的插件接口扩展桌面工作台。",
    "Extend the Lumo desktop workbench with the plugin API.",
  ],
  "/plugins": [
    "插件市场",
    "Plugin marketplace",
    "浏览可以安装到 Lumo 工作台的插件。",
    "Browse plugins you can install in your Lumo workbench.",
  ],
  "/sponsors": [
    "赞助",
    "Sponsors",
    "认识支持 Lumo 开源工作台的赞助商和赞助者。",
    "Meet the sponsors and supporters of the open-source Lumo workbench.",
  ],
  "/console": [
    "开发者控制台",
    "Developer console",
    "发布 Lumo 插件并查看版本审核进度。",
    "Publish Lumo plugins and track release reviews.",
  ],
};

export default function SiteMetadata() {
  const { pathname } = useLocation();
  const { locale } = useWebsiteLanguage();
  useEffect(() => {
    if (publicSponsorLink || !/^\/sponsors\/?$/.test(pathname)) return;
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "noindex";
    document.head.append(robots);
    return () => robots.remove();
  }, [pathname]);
  useEffect(() => {
    if (/^\/docs\/(guide|plugins)\/[^/]+\/?$/.test(pathname)) return;
    const english = locale === "en";
    const path = pathname.startsWith("/console/") ? "/console" : pathname.replace(/\/$/, "");
    const page = pages[path];
    document.title = page
      ? `${page[english ? 1 : 0]} · Lumo`
      : path
        ? english
          ? "Page not found · Lumo"
          : "页面不存在 · Lumo"
        : english
          ? "Lumo · Local AI workbench"
          : "Lumo · 本地 AI 工作台";
    document
      .querySelector('meta[name="description"]')
      ?.setAttribute(
        "content",
        page
          ? page[english ? 3 : 2]
          : path
            ? english
              ? "This Lumo page could not be found. Return to the homepage or open the user guide."
              : "找不到这个 Lumo 页面。你可以返回首页或查看使用指南。"
            : english
              ? "Lumo is a personal AI workbench for using agents locally, organizing knowledge, and managing tasks. Download Lumo or explore the user guide."
              : "Lumo 是个人 AI 工作台，可在本地使用 Agent、整理知识和管理任务。官网提供客户端下载和使用指南。",
      );
  }, [locale, pathname]);
  return null;
}
