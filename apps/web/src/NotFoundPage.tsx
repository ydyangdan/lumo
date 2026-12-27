import { Button } from "@lumo/web-shared/primitives";
import { ArrowLeft, BookOpen } from "lucide-react";
import { Link } from "react-router-dom";
import mascot from "./assets/404-mascot.webp";
import { useWebsiteLanguage } from "./language";
import "./not-found.less";

export default function NotFoundPage() {
  const { t } = useWebsiteLanguage();

  return (
    <main className="not-found-page" aria-labelledby="not-found-title">
      <div className="not-found-copy">
        <p className="not-found-code">404</p>
        <h1 id="not-found-title">{t("页面不存在", "Page not found")}</h1>
        <p className="not-found-description">
          {t(
            "这个链接可能已失效，或页面已移到其他地址。",
            "This link may be outdated, or the page may have moved.",
          )}
        </p>
        <div className="not-found-actions">
          <Button asChild variant="default" size="lg">
            <Link to="/">
              <ArrowLeft size={16} aria-hidden="true" />
              {t("返回首页", "Back to home")}
            </Link>
          </Button>
          <Button asChild variant="outline" size="lg">
            <Link to="/docs/guide">
              <BookOpen size={16} aria-hidden="true" />
              {t("使用指南", "User guide")}
            </Link>
          </Button>
        </div>
      </div>
      <div className="not-found-art" aria-hidden="true">
        <div className="not-found-orbit" />
        <img src={mascot} width="512" height="512" decoding="async" alt="" />
      </div>
    </main>
  );
}
