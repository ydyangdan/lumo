import { adminError } from "./errors";
import { useWebsiteLanguage, getWebsiteLocale } from "@lumo/web-shared/language";
import {
  Button as UiButton,
  Empty,
  ErrorState,
  Input as UiInput,
  MessageFeedback,
  Textarea as UiTextarea,
} from "@lumo/web-shared/primitives";
import React, { useEffect, useState } from "react";
import { Download, Plus, RefreshCw, Upload, Check } from "lucide-react";
import { Modal } from "@lumo/web-shared";
import "./client-releases.less";
import { LoadingState } from "./LoadingState";
import { AdminPagination, useListPagination } from "./AdminPagination";
export function ClientReleases({ request }) {
  const { t } = useWebsiteLanguage();
  const platforms = [
    ["darwin-aarch64", t("macOS · Apple 芯片", "macOS · Apple silicon")],
    ["darwin-x86_64", "macOS · Intel"],
    ["windows-x86_64", "Windows · x64"],
    ["windows-aarch64", "Windows · ARM64"],
    ["linux-x86_64", "Linux · x64"],
    ["linux-aarch64", "Linux · ARM64"],
  ];
  const names = Object.fromEntries(platforms);
  const statuses = {
    draft: t("草稿", "Draft"),
    published: t("已发布", "Published"),
    withdrawn: t("已下架", "Withdrawn"),
  };

  const [releases, setReleases] = useState([]),
    [loading, setLoading] = useState(true);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [creating, setCreating] = useState(false);
  const [action, setAction] = useState(null);
  const [version, setVersion] = useState(""),
    [notes, setNotes] = useState("");
  const [artifacts, setArtifacts] = useState([
    { target: "darwin-aarch64", url: "", signature: "" },
  ]);
  const [formError, setFormError] = useState("");
  const { items, pagination } = useListPagination(releases);
  async function load() {
    setLoading(true);
    setError("");
    try {
      setReleases((await request("/v1/admin/client-releases")).releases);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  function patch(target, value) {
    setArtifacts((items) =>
      items.map((item) => (item.target === target ? { ...item, ...value } : item)),
    );
  }
  return (
    <section className="card client-releases">
      <div className="client-release-toolbar">
        <p>
          {t(
            "版本默认保存为草稿，确认更新包签名和平台后再发布。",
            "Releases start as drafts. Verify each platform and signature before publishing.",
          )}
        </p>
        <div>
          <UiButton
            className="button"
            loading={loading}
            onClick={() => void load()}
            aria-label={t("刷新客户端版本", "Refresh client releases")}
          >
            <RefreshCw size={15} />
          </UiButton>
          <UiButton
            className="button primary"
            onClick={() => {
              setCreating(true);
              setFormError("");
            }}
          >
            <Plus size={16} />
            {t("新增客户端版本", "New release")}
          </UiButton>
        </div>
      </div>
      {error && (
        <ErrorState
          error={adminError(error)}
          title={t("暂时无法读取客户端版本", "Could not load client releases")}
        >
          <UiButton className="button" onClick={() => void load()}>
            {t("重试", "Retry")}
          </UiButton>
        </ErrorState>
      )}
      {loading && !releases.length ? (
        <LoadingState label={t("正在加载版本…", "Loading releases…")} />
      ) : !releases.length ? (
        !error && (
          <Empty
            title={t("尚未发布客户端更新", "No client releases yet")}
            description={t(
              "新建版本并登记签名更新包。",
              "Create a draft and add a signed update package.",
            )}
          />
        )
      ) : (
        <div className="client-release-list">
          {items.map((release) => (
            <article key={release.id}>
              <header>
                <div>
                  <h2>
                    v{release.version}
                    <span className={`release-status ${release.status}`}>
                      {statuses[release.status]}
                    </span>
                  </h2>
                  <small>
                    {new Date(release.published || release.created).toLocaleString(
                      getWebsiteLocale(),
                    )}
                  </small>
                </div>
                <UiButton
                  className={`button ${release.status !== "published" ? "primary" : ""}`}
                  disabled={busy}
                  onClick={() => setAction(release)}
                >
                  {release.status === "published"
                    ? t("下架版本", "Withdraw release")
                    : t("发布更新", "Publish update")}
                </UiButton>
              </header>
              <p className="client-release-notes">{release.notes}</p>
              <div className="client-release-targets">
                {release.artifacts.map((item) => (
                  <span key={item.target}>
                    <Check size={13} />
                    {names[item.target]}
                  </span>
                ))}
              </div>
            </article>
          ))}
        </div>
      )}
      <AdminPagination
        {...pagination}
        disabled={loading || busy}
        label={t("客户端版本分页", "Client version pages")}
      />
      {creating && (
        <Modal
          title={t("新增客户端版本", "New release")}
          busy={busy}
          onClose={() => setCreating(false)}
          className="client-release-dialog"
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setFormError("");
              try {
                await request("/v1/admin/client-releases", {
                  method: "POST",
                  body: JSON.stringify({ version, notes, artifacts }),
                });
                setCreating(false);
                setVersion("");
                setNotes("");
                setArtifacts([{ target: "darwin-aarch64", url: "", signature: "" }]);
                await load();
              } catch (e) {
                setFormError(e.message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <label className="field">
              {t("版本号", "Version")}{" "}
              <UiInput
                aria-label={t("客户端版本号", "Client version")}
                placeholder={t("例如 0.1.1", "e.g. 0.1.1")}
                maxLength={40}
                required
                value={version}
                onChange={(e) => setVersion(e.target.value)}
                disabled={busy}
              />
            </label>
            <label className="field">
              {t("更新说明", "Release notes")}{" "}
              <UiTextarea
                aria-label={t("客户端更新说明", "Client release notes")}
                placeholder={t("告诉用户这次更新了什么", "Describe what changed in this release")}
                maxLength={12000}
                required
                rows={4}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                disabled={busy}
              />
            </label>
            <div className="field">
              <span>{t("包含的平台", "Target platforms")}</span>
              <div
                className="client-release-platforms"
                role="group"
                aria-label={t("更新平台", "Update platforms")}
              >
                {platforms.map(([target, name]) => (
                  <UiButton
                    type="button"
                    key={target}
                    disabled={busy}
                    aria-pressed={artifacts.some((item) => item.target === target)}
                    onClick={() =>
                      setArtifacts((items) =>
                        items.some((item) => item.target === target)
                          ? items.filter((item) => item.target !== target)
                          : [...items, { target, url: "", signature: "" }],
                      )
                    }
                  >
                    {artifacts.some((item) => item.target === target) && <Check size={13} />} {name}
                  </UiButton>
                ))}
              </div>
            </div>
            {artifacts.map((item) => (
              <fieldset className="client-release-artifact" key={item.target} disabled={busy}>
                <legend>{names[item.target]}</legend>
                <label className="field">
                  {t("更新包地址", "Package URL")}{" "}
                  <UiInput
                    aria-label={t(
                      `${names[item.target]} 更新包地址`,
                      `${names[item.target]} package URL`,
                    )}
                    type="url"
                    placeholder={
                      item.target.startsWith("darwin")
                        ? "https://downloads.example.com/Lumo.app.tar.gz"
                        : "https://downloads.example.com/Lumo-setup.exe"
                    }
                    maxLength={2048}
                    required
                    value={item.url}
                    onChange={(e) => patch(item.target, { url: e.target.value })}
                  />
                </label>
                <label className="field">
                  {t("签名（.sig）", "Signature (.sig)")}{" "}
                  <UiTextarea
                    aria-label={t(`${names[item.target]} 签名`, `${names[item.target]} signature`)}
                    placeholder={t(
                      "粘贴 .sig 文件中的完整内容，或从下方导入",
                      "Paste the contents of the .sig file or import it below",
                    )}
                    required
                    rows={3}
                    maxLength={4096}
                    value={item.signature}
                    onChange={(e) => patch(item.target, { signature: e.target.value })}
                  />
                </label>
                <label className="button client-release-signature-import">
                  <Upload size={14} />
                  {t("导入签名文件", "Import signature")}{" "}
                  <UiInput
                    type="file"
                    accept=".sig"
                    aria-label={t(
                      `${names[item.target]} 导入签名文件`,
                      `Import ${names[item.target]} signature`,
                    )}
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      if (file.size > 4096) {
                        setFormError(
                          t(
                            "签名文件不能超过 4 KiB",
                            "Choose a signature file no larger than 4 KiB.",
                          ),
                        );
                        return;
                      }
                      patch(item.target, {
                        signature: (await file.text()).trim(),
                      });
                      e.target.value = "";
                    }}
                  />
                </label>
              </fieldset>
            ))}
            <p className="muted client-release-help">
              {t(
                "请上传 Tauri 构建生成的签名更新包到静态文件服务，并填写 HTTPS 下载地址。macOS 使用 .app.tar.gz；普通 ZIP / DMG 不用于应用内更新。签名必须绑定本次版本号。",
                "Host the signed Tauri update package at an HTTPS URL. For macOS, use the .app.tar.gz package. ZIP and DMG files cannot be used for in-app updates. The signature must match this version.",
              )}
            </p>
            {formError && <MessageFeedback>{adminError(formError)}</MessageFeedback>}
            <footer className="dialog-actions">
              <UiButton
                type="button"
                className="button"
                disabled={busy}
                onClick={() => setCreating(false)}
              >
                {t("取消", "Cancel")}
              </UiButton>
              <UiButton
                type="submit"
                className="button primary"
                loading={busy}
                disabled={!artifacts.length}
              >
                {busy ? t("保存中…", "Saving…") : t("保存草稿", "Save draft")}
              </UiButton>
            </footer>
          </form>
        </Modal>
      )}
      {action && (
        <Modal
          title={
            action.status === "published"
              ? t("下架客户端版本", "Withdraw client release")
              : t("发布客户端更新", "Publish client update")
          }
          busy={busy}
          onClose={() => setAction(null)}
        >
          <p>
            {action.status === "published"
              ? t(
                  `下架 v${action.version} 后，检查更新接口将不再分发该版本。已下载的签名包仍可离线安装。`,
                  `Withdrawing v${action.version} stops new update checks from offering it. Previously downloaded signed packages still work offline.`,
                )
              : t(
                  `发布 v${action.version} 后，对应平台的旧版客户端下次检查时会提示更新。`,
                  `Clients on an earlier version will be offered v${action.version} on their next update check for the selected platforms.`,
                )}
          </p>
          <p className="muted">{action.artifacts.map((a) => names[a.target]).join(" · ")}</p>
          {error && <MessageFeedback>{adminError(error)}</MessageFeedback>}
          <footer className="dialog-actions">
            <UiButton className="button" disabled={busy} onClick={() => setAction(null)}>
              {t("取消", "Cancel")}
            </UiButton>
            <UiButton
              className="button primary"
              loading={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  await request(`/v1/admin/client-releases/${action.id}/status`, {
                    method: "POST",
                    body: JSON.stringify({
                      status: action.status === "published" ? "withdrawn" : "published",
                    }),
                  });
                  setAction(null);
                  await load();
                } catch (e) {
                  setError(e.message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy
                ? t("处理中…", "Working…")
                : action.status === "published"
                  ? t("确认下架", "Confirm withdrawal")
                  : t("确认发布", "Confirm publication")}
            </UiButton>
          </footer>
        </Modal>
      )}
    </section>
  );
}
