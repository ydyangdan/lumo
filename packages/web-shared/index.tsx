import { Button as UiButton, Input as UiInput } from "./primitives";
import { useState, useEffect, useId, useCallback } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Eye, EyeOff, X } from "lucide-react";
import { useWebsiteLanguage } from "./locale";
import "@fontsource-variable/geist/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";

import lumoIcon from "./assets/lumo-icon.png";

import { api } from "./api.ts";
export { API, api, ApiError } from "./api.ts";

type Localize = (chinese: string, english: string) => string;
const defaultLocalize: Localize = (chinese) => chinese;
const defaultErrorMessage = (message: string) => message;

export function useAccount({ admin = false } = {}) {
  const [user, setUser] = useState(null);
  const [state, setState] = useState("loading");
  const [error, setError] = useState("");
  const refresh = useCallback(async () => {
    setState("loading");
    setError("");
    try {
      const data = await api("/v1/auth/me");
      if (admin && data.user.role !== "admin") {
        setUser(null);
        setState("signed-out");
        setError("当前账户没有管理员权限，请使用管理员账户登录。");
      } else {
        setUser(data.user);
        setState("ready");
      }
    } catch (e) {
      setUser(null);
      setState(e.status === 401 ? "signed-out" : "error");
      if (e.status !== 401) setError(e.message);
    }
  }, [admin]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const onLogin = (next) => {
    setUser(next);
    setState("ready");
    setError("");
  };
  const request = async (path: string, options: RequestInit = {}) => {
    try {
      return await api(path, options);
    } catch (e) {
      if (e.status === 401 || (admin && e.status === 403)) {
        setUser(null);
        setState("signed-out");
        setError(e.status === 401 ? "登录已过期，请重新登录。" : "当前账户没有管理员权限。");
      }
      throw e;
    }
  };
  const logout = async () => {
    await request("/v1/auth/logout", { method: "POST" });
    setUser(null);
    setState("signed-out");
    setError("");
  };
  return { user, state, error, refresh, onLogin, request, logout };
}
export function BrandMark() {
  return <img className="brand-symbol" width="32" height="32" src={lumoIcon} alt="" />;
}

export function Brand({ admin = false, localize = defaultLocalize }) {
  return (
    <div className="brand-word">
      <BrandMark />
      Lumo{!admin && <span>{localize("开发者", "Developers")}</span>}
    </div>
  );
}
export function Modal({ title, children, onClose, busy = false, className = "", closeLabel = "" }) {
  const { t } = useWebsiteLanguage();
  const [previous] = useState(() => document.activeElement);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="web-overlay" data-slot="dialog-overlay" />
        <Dialog.Content
          onCloseAutoFocus={(event) => {
            if (previous instanceof HTMLElement && previous.isConnected) {
              event.preventDefault();
              previous.focus();
            }
          }}
          aria-describedby={undefined}
          data-slot="dialog-content"
          className={`lumo-dialog ${className}`}
        >
          <section className="dialog-content">
            <header className="dialog-heading">
              <Dialog.Title>{title}</Dialog.Title>
              <Dialog.Close asChild>
                <UiButton
                  type="button"
                  size="icon"
                  className="icon-button"
                  disabled={busy}
                  aria-label={closeLabel || t("关闭弹窗", "Close dialog")}
                >
                  <X size={18} />
                </UiButton>
              </Dialog.Close>
            </header>
            {children}
          </section>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function Auth({
  onLogin,
  admin = false,
  notice = "",
  showBrand = true,
  localize = defaultLocalize,
  formatError = defaultErrorMessage,
}) {
  const [register, setRegister] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState(false);
  const passwordId = useId();
  return (
    <div className="auth-card">
      {showBrand && <Brand admin={admin} localize={localize} />}
      <h1>
        {register
          ? localize("创建发布者账户", "Create a publisher account")
          : admin
            ? localize("登录管理中心", "Admin sign in")
            : localize("开发者控制台", "Developer console")}
      </h1>
      <p>
        {admin
          ? localize(
              "使用管理员账户管理版本、插件与用户反馈。",
              "Manage releases, plugins and feedback with your admin account.",
            )
          : localize(
              "浏览与使用 Lumo 无需登录。登录后可以发布和管理插件。",
              "Sign in to publish and manage plugins. You can browse and use Lumo without an account.",
            )}
      </p>
      {notice && !error && (
        <div className="auth-notice" role="status">
          {notice}
        </div>
      )}
      <form
        key={register ? "register" : "login"}
        onSubmit={async (e) => {
          e.preventDefault();
          setError("");
          const body = Object.fromEntries(new FormData(e.currentTarget));
          if (register && body.password !== body.confirm) {
            setError("两次输入的密码不一致。");
            return;
          }
          delete body.confirm;
          if (body.name !== undefined) body.name = String(body.name).trim();
          body.email = String(body.email).trim();
          setBusy(true);
          try {
            const data = await api(
              "/v1/auth/" + (register ? "register" : admin ? "admin/login" : "login"),
              { method: "POST", body: JSON.stringify(body) },
            );
            onLogin(data.user);
          } catch (e) {
            setError(e.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy}>
          {register && (
            <label>
              {localize("昵称", "Display name")}
              <UiInput name="name" required maxLength={50} autoComplete="nickname" />
            </label>
          )}
          <label>
            {admin ? localize("管理员账号", "Admin account") : localize("邮箱", "Email")}
            <UiInput
              name="email"
              type={admin ? "text" : "email"}
              required
              maxLength={200}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
            />
          </label>
          <div className="auth-password">
            <label htmlFor={passwordId}>{localize("密码", "Password")}</label>
            <div className="password-field">
              <UiInput
                id={passwordId}
                name="password"
                type={visible ? "text" : "password"}
                required
                minLength={10}
                maxLength={128}
                autoComplete={register ? "new-password" : "current-password"}
                aria-describedby={register ? "password-hint" : undefined}
              />
              <UiButton
                type="button"
                onClick={() => setVisible(!visible)}
                aria-label={
                  visible
                    ? localize("隐藏密码", "Hide password")
                    : localize("显示密码", "Show password")
                }
                aria-controls={passwordId}
              >
                {visible ? <EyeOff size={17} /> : <Eye size={17} />}
              </UiButton>
            </div>
          </div>
          {register && (
            <>
              <small id="password-hint" className="muted">
                {localize(
                  "至少 10 个字符，建议使用独立密码。",
                  "Use at least 10 characters and choose a unique password.",
                )}
              </small>
              <label>
                {localize("确认密码", "Confirm password")}
                <UiInput
                  name="confirm"
                  type={visible ? "text" : "password"}
                  required
                  minLength={10}
                  maxLength={128}
                  autoComplete="new-password"
                />
              </label>
            </>
          )}
          {error && (
            <div className="auth-error" role="alert">
              {formatError(error)}
            </div>
          )}
          <UiButton
            variant="default"
            type="submit"
            className="button primary auth-submit"
            loading={busy}
          >
            {busy
              ? localize("正在连接…", "Connecting…")
              : register
                ? localize("创建账户并登录", "Create account and sign in")
                : localize("登录", "Sign in")}
          </UiButton>
        </fieldset>
      </form>
      {!admin && (
        <UiButton
          className="text-link"
          disabled={busy}
          onClick={() => {
            setRegister(!register);
            setError("");
            setVisible(false);
          }}
        >
          {register
            ? localize("已有账户，去登录", "Already have an account? Sign in")
            : localize("还没有账户？注册发布者", "Create a publisher account")}
        </UiButton>
      )}
    </div>
  );
}
