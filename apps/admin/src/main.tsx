import { lazy, Suspense, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { useAccount } from "@lumo/web-shared";
import { useWebsiteLanguage, watchWebsiteLanguage } from "@lumo/web-shared/language";
import { Button, MessageFeedback } from "@lumo/web-shared/primitives";
import "@lumo/web-shared/style.less";
import "./style.less";
import { AdminLogin, AdminPreferences } from "./AdminLogin";
import { LoadingFailure, LoadingState } from "./LoadingState";
import { adminError } from "./errors";

const AdminWorkspace = lazy(() =>
  import("./AdminWorkspace").catch(() => ({ default: AdminWorkspaceFailure })),
);

function AdminWorkspaceFailure() {
  const { t } = useWebsiteLanguage();
  return (
    <main className="admin-auth">
      <div className="admin-auth-tools">
        <AdminPreferences />
      </div>
      <section className="card">
        <LoadingFailure label={t("管理中心加载失败", "Could not load the admin workspace")} />
      </section>
    </main>
  );
}

function AdminLoading({ label }: { label: string }) {
  return (
    <main className="admin-auth">
      <div className="admin-auth-tools">
        <AdminPreferences />
      </div>
      <LoadingState label={label} />
    </main>
  );
}

function App() {
  const { t } = useWebsiteLanguage();
  const account = useAccount({ admin: true });
  const signedIn = Boolean(account.user);
  const title = t("Lumo 管理中心", "Lumo Admin");
  useEffect(() => {
    if (!signedIn) document.title = title;
  }, [signedIn, title]);

  if (account.state === "loading") {
    return <AdminLoading label={t("正在恢复管理员登录…", "Restoring administrator session…")} />;
  }
  if (account.state === "error") {
    return (
      <main className="admin-auth">
        <div className="admin-auth-tools">
          <AdminPreferences />
        </div>
        <section className="card">
          <h1>{t("暂时无法连接", "Unable to connect")}</h1>
          <MessageFeedback>{adminError(account.error)}</MessageFeedback>
          <Button className="button" onClick={account.refresh}>
            {t("重新连接", "Reconnect")}
          </Button>
        </section>
      </main>
    );
  }
  if (!account.user)
    return <AdminLogin onLogin={account.onLogin} notice={adminError(account.error)} />;
  return (
    <Suspense
      fallback={<AdminLoading label={t("正在加载管理中心…", "Loading admin workspace…")} />}
    >
      <AdminWorkspace key={account.user.id} account={account} />
    </Suspense>
  );
}

watchWebsiteLanguage();
createRoot(document.getElementById("root")).render(<App />);
