import { Auth, Brand } from "@lumo/web-shared";
import { LanguageSelect, useWebsiteLanguage } from "@lumo/web-shared/language";
import { ThemeSelect } from "@lumo/web-shared/primitives";
import { ArrowUpRight } from "lucide-react";
import type { ComponentProps } from "react";
import { adminError } from "./errors";
import "./admin-login.less";

export const siteUrl =
  import.meta.env.VITE_LUMO_WEB_URL ||
  (import.meta.env.DEV && ["localhost", "127.0.0.1"].includes(location.hostname)
    ? `${location.protocol}//${location.hostname}:1430/`
    : "/");

export function AdminPreferences() {
  const { t } = useWebsiteLanguage();
  return (
    <>
      <LanguageSelect />
      <ThemeSelect localize={t} />
    </>
  );
}

export function AdminLogin({
  onLogin,
  notice,
}: Pick<ComponentProps<typeof Auth>, "onLogin" | "notice">) {
  const { t } = useWebsiteLanguage();
  return (
    <main className="admin-login">
      <header className="admin-login-header">
        <a className="admin-brand" href={siteUrl}>
          <Brand admin />
          <span>{t("管理中心", "Admin")}</span>
        </a>
        <div className="admin-tools">
          <AdminPreferences />
        </div>
      </header>
      <div className="admin-login-form">
        <Auth
          admin
          showBrand={false}
          onLogin={onLogin}
          notice={adminError(notice)}
          localize={t}
          formatError={adminError}
        />
        <a className="admin-site-link" href={siteUrl}>
          {t("返回 Lumo 官网", "Back to Lumo")} <ArrowUpRight size={14} />
        </a>
      </div>
    </main>
  );
}
