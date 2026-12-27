import { adminError } from "./errors";
import { useWebsiteLanguage, getWebsiteLocale } from "@lumo/web-shared/language";
import {
  Button as UiButton,
  Empty,
  ErrorState,
  MessageFeedback,
  Select,
  Textarea as UiTextarea,
} from "@lumo/web-shared/primitives";
import React, { useEffect, useRef, useState } from "react";
import { Download, MessageSquare, RefreshCw, Trash2 } from "lucide-react";
import { Modal } from "@lumo/web-shared";
import { API } from "@lumo/web-shared";
import { LoadingState, TableLoadingRows } from "./LoadingState";
import { AdminPagination, DEFAULT_PAGE_SIZE } from "./AdminPagination";
const time = (value) => new Date(value).toLocaleString(getWebsiteLocale());
function Screenshot({ issue, image }) {
  const { t } = useWebsiteLanguage();
  const preview = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState(""),
    [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let objectURL: string;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      fetch(`${API}/v1/admin/feedback/${issue}/images/${image.id}`, {
        credentials: "include",
        headers: { "X-Lumo-Client": "web" },
        signal: controller.signal,
      })
        .then((response) => {
          if (!response.ok)
            throw new Error(
              t(
                "图片读取失败，请检查登录状态",
                "Could not load the image. Check your sign-in status.",
              ),
            );
          return response.blob();
        })
        .then((blob) => {
          if (controller.signal.aborted) return;
          objectURL = URL.createObjectURL(blob);
          setUrl(objectURL);
        })
        .catch((e) => {
          if (!controller.signal.aborted) setError(e.message);
        });
    });
    observer.observe(preview.current);
    return () => {
      observer.disconnect();
      controller.abort();
      if (objectURL) URL.revokeObjectURL(objectURL);
    };
  }, [issue, image.id]);
  return (
    <div className="feedback-shot" ref={preview}>
      {url ? (
        <a href={url} target="_blank" rel="noreferrer">
          <img src={url} alt={image.name} decoding="async" />
        </a>
      ) : error ? (
        <p>{adminError(error)}</p>
      ) : (
        <LoadingState label={t("正在读取图片…", "Loading image…")} />
      )}
      <small>
        {image.name} · {(image.bytes / 1024).toFixed(0)} KiB
      </small>
    </div>
  );
}
export function Feedback({ request }) {
  const { t } = useWebsiteLanguage();
  const states = {
    open: t("待处理", "Open"),
    investigating: t("排查中", "Investigating"),
    resolved: t("已解决", "Resolved"),
  };

  const [filter, setFilter] = useState("all"),
    [{ page, pageSize }, setCursor] = useState({ page: 1, pageSize: DEFAULT_PAGE_SIZE }),
    [data, setData] = useState({ issues: [], total: 0, page: 1, pageSize: DEFAULT_PAGE_SIZE });
  const [selected, setSelected] = useState(""),
    [detail, setDetail] = useState(null),
    [status, setStatus] = useState("open"),
    [notes, setNotes] = useState("");
  const [loading, setLoading] = useState(true),
    [detailLoading, setDetailLoading] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [revision, setRevision] = useState(0),
    [deleting, setDeleting] = useState(false);
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    request(`/v1/admin/feedback?status=${filter}&page=${page}&pageSize=${pageSize}`)
      .then((d) => {
        if (live) {
          setData(d);
          if (page !== d.page) setCursor({ page: d.page, pageSize });
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [filter, page, pageSize, revision]);
  useEffect(() => {
    setDetail(null);
    setError("");
    setDeleting(false);
    setMessage("");
    if (!selected) return;
    let live = true;
    setDetailLoading(true);
    request(`/v1/admin/feedback/${selected}`)
      .then((d) => {
        if (live) {
          setDetail(d.issue);
          setStatus(d.issue.status);
          setNotes(d.issue.notes);
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      })
      .finally(() => {
        if (live) setDetailLoading(false);
      });
    return () => {
      live = false;
    };
  }, [selected]);
  async function update(remove = false) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await request(`/v1/admin/feedback/${selected}`, {
        method: remove ? "DELETE" : "PATCH",
        ...(remove ? {} : { body: JSON.stringify({ status, notes }) }),
      });
      if (remove) {
        setSelected("");
        setDetail(null);
      } else setMessage(t("处理状态和记录已保存", "Status and notes saved"));
      setRevision((r) => r + 1);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  function download() {
    const url = URL.createObjectURL(new Blob([detail.logs], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `lumo-${detail.id}.jsonl`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <div className="admin-feedback">
      <section className="card feedback-inbox">
        <div className="table-toolbar">
          <h2>
            {t("用户反馈", "User reports")} <small>{data.total}</small>
          </h2>
          <UiButton
            className="button"
            aria-label={t("刷新反馈", "Refresh feedback")}
            loading={loading}
            onClick={() => setRevision((r) => r + 1)}
          >
            <RefreshCw size={15} />
          </UiButton>
        </div>
        <div
          className="status-tabs"
          role="group"
          aria-label={t("反馈状态筛选", "Filter by status")}
        >
          {[["all", t("全部", "All")], ...Object.entries(states)].map(([key, label]) => (
            <UiButton
              key={key}
              disabled={loading}
              aria-pressed={filter === key}
              onClick={() => {
                setFilter(key);
                setCursor({ page: 1, pageSize });
                setSelected("");
              }}
            >
              {label}
            </UiButton>
          ))}
        </div>
        {loading && (
          <span className="sr-only" role="status">
            {t("正在读取反馈…", "Loading feedback…")}
          </span>
        )}
        <div className="table-scroll" aria-busy={loading}>
          <table className="feedback-table">
            <thead>
              <tr>
                <th>{t("反馈内容", "Feedback")}</th>
                <th>{t("状态", "Status")}</th>
                <th>{t("平台 / 版本", "Platform / version")}</th>
                <th>{t("提交时间", "Submitted")}</th>
                <th>{t("操作", "Actions")}</th>
              </tr>
            </thead>
            <tbody>
              {loading && !data.issues.length && <TableLoadingRows />}
              {data.issues.map((i) => (
                <tr
                  key={i.id}
                  onClick={() => {
                    if (!busy) setSelected(i.id);
                  }}
                >
                  <td>
                    <UiButton className="feedback-summary" onClick={() => setSelected(i.id)}>
                      {i.summary || t("未填写问题描述", "No description provided")}
                    </UiButton>
                    <small>
                      {t("编号", "ID")} {i.id}
                    </small>
                  </td>
                  <td>
                    <span className={`feedback-status ${i.status}`}>{states[i.status]}</span>
                  </td>
                  <td>
                    {i.platform}
                    <small>v{i.version}</small>
                  </td>
                  <td>{time(i.created)}</td>
                  <td>
                    <UiButton className="button" onClick={() => setSelected(i.id)}>
                      {t("查看详情", "Details")}
                    </UiButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {error && !selected && (
          <ErrorState
            error={adminError(error)}
            title={t("暂时无法读取反馈", "Could not load feedback")}
          >
            <UiButton className="button" onClick={() => setRevision((r) => r + 1)}>
              {t("重试", "Retry")}
            </UiButton>
          </ErrorState>
        )}
        {!loading && !error && !data.total && (
          <Empty title={t("暂无反馈", "No feedback yet")} size="compact" />
        )}
        <AdminPagination
          total={data.total}
          page={data.page}
          pageSize={data.pageSize}
          onChange={(nextPage, nextSize) => setCursor({ page: nextPage, pageSize: nextSize })}
          disabled={loading}
          label={t("问题反馈分页", "Feedback pages")}
        />
        <p className="muted">
          {t(
            "反馈和附件保留 90 天，仅管理员可查看。",
            "Feedback and attachments are available to administrators for 90 days.",
          )}
        </p>
      </section>
      {selected && (
        <Modal
          title={t("反馈详情", "Feedback details")}
          className="feedback-dialog"
          busy={busy}
          onClose={() => {
            setSelected("");
            setError("");
          }}
        >
          <section className="feedback-detail">
            {error && <MessageFeedback>{adminError(error)}</MessageFeedback>}
            {message && (
              <p className="success" role="status">
                {message}
              </p>
            )}
            {detail ? (
              <>
                <div className="feedback-detail-heading">
                  <h2>{t("问题详情", "Issue")}</h2>
                  <span className={`feedback-status ${status}`}>{states[status]}</span>
                </div>
                <small className="muted">
                  {time(detail.created)} · {detail.platform} · v{detail.version}
                  <br />
                  {t("编号", "ID")} {detail.id}
                </small>
                <p className="feedback-issue-text">
                  {detail.description || t("未填写问题描述", "No description provided")}
                </p>
                {!!detail.images.length && (
                  <div className="feedback-shots">
                    {detail.images.map((image) => (
                      <Screenshot key={image.id} image={image} issue={detail.id} />
                    ))}
                  </div>
                )}
                <details className="feedback-log-details">
                  <summary>
                    {t("客户端诊断日志 ·", "Client diagnostic logs ·")}{" "}
                    {(new TextEncoder().encode(detail.logs).length / 1024).toFixed(1)} KiB
                  </summary>
                  <p className="muted">
                    {time(detail.log_start)} — {time(detail.log_end)}
                    {detail.log_truncated ? t(" · 日志不完整", " · Incomplete log") : ""}
                  </p>
                  <UiButton className="button" disabled={!detail.logs} onClick={download}>
                    <Download size={14} />
                    {t("下载日志", "Download logs")}
                  </UiButton>
                  <pre>
                    {detail.logs ||
                      t(
                        "用户未附带日志，或所选时段暂无记录。",
                        "No logs were attached or recorded for this period.",
                      )}
                  </pre>
                </details>
                <label className="field">
                  {t("处理状态", "Status")}{" "}
                  <Select
                    label={t("处理状态", "Status")}
                    value={status}
                    disabled={busy}
                    onValueChange={setStatus}
                    options={Object.entries(states).map(([value, label]) => ({ value, label }))}
                  />
                </label>
                <label className="field">
                  {t("排查记录", "Investigation notes")}{" "}
                  <UiTextarea
                    aria-label={t("排查记录", "Investigation notes")}
                    rows={5}
                    maxLength={10000}
                    placeholder={t(
                      "记录复现步骤、定位结果或修复版本…",
                      "Add steps to reproduce, findings or the version that fixes this issue…",
                    )}
                    value={notes}
                    disabled={busy}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </label>
                <div className="feedback-detail-actions">
                  <UiButton
                    className="button"
                    disabled={busy}
                    onClick={() => (deleting ? void update(true) : setDeleting(true))}
                  >
                    <Trash2 size={14} />
                    {deleting
                      ? t("确认永久删除反馈与附件", "Permanently delete feedback and attachments")
                      : t("删除反馈", "Delete feedback")}
                  </UiButton>
                  {deleting && (
                    <UiButton className="button" disabled={busy} onClick={() => setDeleting(false)}>
                      {t("取消删除", "Cancel deletion")}
                    </UiButton>
                  )}
                  <UiButton className="button primary" loading={busy} onClick={() => void update()}>
                    {busy ? t("正在保存…", "Saving…") : t("保存处理记录", "Save notes")}
                  </UiButton>
                </div>
              </>
            ) : detailLoading ? (
              <LoadingState label={t("正在读取详情…", "Loading details…")} />
            ) : (
              <Empty
                size="compact"
                title={t("暂时无法读取详情", "Could not load details")}
                description={t("请关闭弹窗后重试。", "Close this dialog and try again.")}
              />
            )}
          </section>
        </Modal>
      )}
    </div>
  );
}
