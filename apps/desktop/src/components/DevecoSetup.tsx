import { t as translate } from "../lib/i18n";
import { Button, message } from "@lumo/ui";
import { ChevronRight, ExternalLink } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { clearAccountQuota, refreshAccountQuota } from "../lib/account-quota";
import { invalidateModelCatalogs } from "../lib/agent-models";
import { call, callWithProgress, errorText } from "../lib/bridge";
import { diagnostic } from "../lib/diagnostics";
import type { Agent } from "../lib/types";
import { AgentMark } from "./AgentMark";
import { Modal } from "./Modal";
import "../deveco-setup.less";

type Agreement = { termsUrl: string; privacyUrl: string; version: string; accepted: boolean };
type DevecoLoginProgress = "starting" | "browserRequested" | "browserUnconfirmed";
type LoginPhase = "checking" | "unknown" | "idle" | DevecoLoginProgress | "success";
type Check<T> = { Ok: T } | { Err: string };
type SetupStatus = { agreement: Check<Agreement>; login: Check<boolean> | null };

export function DevecoSetup({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const [agreement, setAgreement] = useState<Agreement>();
  const [agreementOpen, setAgreementOpen] = useState(false);
  const [reading, setReading] = useState(true);
  const [consenting, setConsenting] = useState(false);
  const [agreementError, setAgreementError] = useState("");
  const [login, setLogin] = useState<LoginPhase>("checking");
  const [loginError, setLoginError] = useState("");
  const [reopening, setReopening] = useState(false);
  const loginAttempt = useRef(0);
  const canRestart = login === "browserRequested" || login === "browserUnconfirmed";

  const showAgreement = useCallback((value: Agreement) => {
    setAgreement(value);
    if (!value.accepted) setAgreementOpen(true);
  }, []);

  const openLogin = useCallback(
    async (checkStatus: boolean, restart = false) => {
      const attempt = ++loginAttempt.current;
      let settled = false;
      setReopening(restart);
      setLogin(checkStatus ? "checking" : "starting");
      setLoginError("");
      const onProgress = (progress: DevecoLoginProgress) => {
        if (!settled && attempt === loginAttempt.current) setLogin(progress);
      };
      try {
        const loggedIn = checkStatus
          ? await callWithProgress<boolean, DevecoLoginProgress>(
              "deveco_login_status",
              { agent },
              onProgress,
            )
          : await callWithProgress<void, DevecoLoginProgress>(
              "deveco_login",
              { agent, restart },
              onProgress,
            ).then(() => true);
        if (attempt === loginAttempt.current) setLogin(loggedIn ? "success" : "idle");
        if (!checkStatus) {
          invalidateModelCatalogs();
          clearAccountQuota(agent.id);
          void refreshAccountQuota({ agentId: agent.id });
        }
      } catch (cause) {
        if (attempt !== loginAttempt.current) return;
        setLogin(checkStatus ? "unknown" : "idle");
        setLoginError(errorText(cause));
      } finally {
        settled = true;
      }
    },
    [agent],
  );

  useEffect(() => {
    let active = true;
    const started = performance.now();
    setReading(true);
    setAgreement(undefined);
    setAgreementError("");
    setLogin("checking");
    setLoginError("");
    void call<SetupStatus>("deveco_setup_status", { agent })
      .then(({ agreement, login }) => {
        const elapsed = performance.now() - started;
        diagnostic("Ok" in agreement ? "native_ok" : "native_error", "deveco_agreement", elapsed);
        if (login !== null) {
          diagnostic("Ok" in login ? "native_ok" : "native_error", "deveco_login_status", elapsed);
        }
        if (!active) return;
        if ("Ok" in agreement) {
          showAgreement(agreement.Ok);
        } else {
          setAgreementError(errorText(agreement.Err));
          setAgreementOpen(true);
        }
        if (login === null) {
          void openLogin(true);
        } else if ("Ok" in login) {
          setLogin(login.Ok ? "success" : "idle");
        } else {
          setLogin("unknown");
          setLoginError(errorText(login.Err));
        }
      })
      .catch((cause) => {
        if (!active) return;
        setAgreementError(errorText(cause));
        setAgreementOpen(true);
        setLogin("unknown");
        setLoginError(errorText(cause));
      })
      .finally(() => {
        if (active) setReading(false);
      });
    return () => {
      active = false;
      loginAttempt.current++;
    };
  }, [agent, openLogin, showAgreement]);

  const refreshAgreement = async () => {
    setAgreement(undefined);
    setAgreementError("");
    setReading(true);
    try {
      showAgreement(await call<Agreement>("deveco_agreement", { agent }));
    } catch (cause) {
      setAgreementError(errorText(cause));
    } finally {
      setReading(false);
    }
  };

  const acceptAgreement = async () => {
    if (!agreement) return;
    const { termsUrl, privacyUrl, version } = agreement;
    setConsenting(true);
    setAgreementError("");
    try {
      const updated = await call<Agreement>("deveco_agreement", {
        agent,
        reviewed: { termsUrl, privacyUrl, version },
      });
      setAgreement(updated);
      invalidateModelCatalogs();
    } catch (cause) {
      setAgreementError(errorText(cause));
    } finally {
      setConsenting(false);
    }
  };

  const openAgreementLink = (url: string) => {
    void call("browser_external", { url }).catch((cause) =>
      message(
        translate("无法打开华为协议页面", "Could not open the Huawei agreement page."),
        "error",
        { description: errorText(cause) },
      ),
    );
  };

  return (
    <Modal
      title={translate("DevEco Code 使用设置", "DevEco Code Use Settings")}
      className="deveco-setup"
      onClose={onClose}
    >
      <section className="deveco-account" aria-label={translate("华为账号", "Huawei account")}>
        <div className="deveco-account-intro">
          <AgentMark agent={agent} size={32} />
          <div>
            <h3>{translate("华为账号", "Huawei account")}</h3>
            {login !== "success" && (
              <p>
                {translate(
                  "登录后可使用 DevEco Code 内置模型。",
                  "Sign in to use the built-in DevEco Code models.",
                )}
              </p>
            )}
          </div>
        </div>
        <div className="deveco-setup-actions">
          {login !== "checking" && login !== "success" && login !== "unknown" && (
            <Button
              className="primary"
              loading={login === "starting"}
              disabled={consenting}
              onClick={() => void openLogin(false, canRestart)}
            >
              {canRestart || (login === "starting" && reopening)
                ? translate("重新发起登录", "Restart sign-in")
                : translate("登录华为账号", "Sign in with Huawei ID")}
              {login !== "starting" && <ExternalLink size={14} aria-hidden="true" />}
            </Button>
          )}
          {login !== "idle" && login !== "unknown" && (
            <p role="status">
              {login === "checking" &&
                translate("正在检查华为账号登录状态…", "Checking Huawei account sign-in…")}
              {login === "starting" &&
                translate("正在启动 DevEco Code 登录…", "Starting DevEco Code login...")}
              {login === "browserRequested" &&
                translate(
                  "请在系统浏览器完成华为账号授权。若页面未打开，可重新发起登录。",
                  "Please complete the user-account authorization on the system browser. If the page is not open, you can restart the login.",
                )}
              {login === "browserUnconfirmed" &&
                translate(
                  "DevEco Code 仍在准备华为账号授权。如果浏览器迟迟没有打开，可重新发起登录。",
                  "DevEco Code is still preparing Huawei account authorization. If the browser does not open, try again.",
                )}
              {login === "success" && translate("华为账号已登录。", "Signed in with Huawei ID.")}
            </p>
          )}
          {login === "success" && (
            <Button
              className="secondary"
              disabled={consenting}
              onClick={() => void openLogin(false)}
            >
              {translate("重新登录", "Sign in again")}
              <ExternalLink size={14} aria-hidden="true" />
            </Button>
          )}
          {login === "unknown" && (
            <Button className="secondary" onClick={() => void openLogin(true)}>
              {translate("重新检查登录状态", "Check sign-in again")}
            </Button>
          )}
        </div>
        {loginError && <p role="alert">{loginError}</p>}
      </section>

      <details
        className="deveco-agreement"
        open={agreementOpen}
        onToggle={(event) => setAgreementOpen(event.currentTarget.open)}
      >
        <summary>
          <ChevronRight size={14} aria-hidden="true" />
          {translate("华为 DevEco Code 产品协议", "Huawei DevEco Code Product Agreements")}
        </summary>
        <div className="deveco-agreement-content">
          <p>
            {translate(
              "开始对话前，请阅读并同意华为 DevEco Code 的产品协议。",
              "Read and accept the Huawei DevEco Code product agreements before starting a chat.",
            )}
          </p>
          {reading && (
            <p role="status">{translate("正在读取产品协议…", "Reading product agreement…")}</p>
          )}
          {agreement && (
            <div className="deveco-setup-actions">
              <Button className="text-button" onClick={() => openAgreementLink(agreement.termsUrl)}>
                {translate("用户协议 ", "User Agreement ")}
                <ExternalLink size={13} aria-hidden="true" />
              </Button>
              <Button
                className="text-button"
                onClick={() => openAgreementLink(agreement.privacyUrl)}
              >
                {translate("隐私声明 ", "Privacy Statement ")}
                <ExternalLink size={13} aria-hidden="true" />
              </Button>
              {agreement.accepted && (
                <p role="status">
                  {translate("本机已同意产品协议", "Product agreements accepted on this device")}
                </p>
              )}
              <Button
                className="secondary"
                loading={consenting}
                disabled={login === "starting"}
                onClick={() => void acceptAgreement()}
              >
                {agreement.accepted
                  ? translate("重新确认协议", "Confirm agreements again")
                  : translate("同意协议", "Accept agreements")}
              </Button>
            </div>
          )}
          {agreementError && (
            <div className="deveco-setup-actions">
              <p role="alert">{agreementError}</p>
              <Button className="text-button" onClick={refreshAgreement}>
                {translate("重新读取", "Re-read")}
              </Button>
            </div>
          )}
        </div>
      </details>
    </Modal>
  );
}
