import { adminError } from "./errors";
import { useWebsiteLanguage } from "@lumo/web-shared/language";
import {
  Button,
  Checkbox,
  Empty,
  Input,
  MessageFeedback,
  Select,
  Textarea,
} from "@lumo/web-shared/primitives";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Modal } from "@lumo/web-shared";
import { ArrowUpRight, Plus } from "lucide-react";
import { AdminPagination, useListPagination } from "./AdminPagination";
import { LoadingState } from "./LoadingState";

type Entry = {
  id?: number;
  kind: "sponsor" | "supporter";
  name: string;
  description: string;
  url: string;
  imageUrl: string;
  position: number;
  enabled: boolean;
};
const defaultEntry: Entry = {
  kind: "sponsor",
  name: "",
  description: "",
  url: "",
  imageUrl: "",
  position: 10,
  enabled: false,
};
const path = "/v1/admin/sponsors";
const SponsorAnalytics = lazy(() => import("./SponsorAnalytics"));

type SponsorManagementProps = {
  request: (path: string, options?: RequestInit) => Promise<any>;
  revision: number;
};

export function Sponsors(props: SponsorManagementProps) {
  const { t } = useWebsiteLanguage();
  const [view, setView] = useState<"directory" | "analytics">("directory");
  return (
    <>
      <div
        className="status-tabs"
        role="group"
        aria-label={t("赞助管理视图", "Sponsor management views")}
      >
        <Button aria-pressed={view === "directory"} onClick={() => setView("directory")}>
          {t("官网名单", "Directory")}
        </Button>
        <Button aria-pressed={view === "analytics"} onClick={() => setView("analytics")}>
          {t("点击统计", "Click analytics")}
        </Button>
      </div>
      {view === "directory" ? (
        <SponsorDirectory {...props} />
      ) : (
        <Suspense
          fallback={<LoadingState label={t("正在加载赞助统计图表…", "Loading sponsor charts…")} />}
        >
          <SponsorAnalytics {...props} />
        </Suspense>
      )}
    </>
  );
}

function SponsorDirectory({ request, revision }: SponsorManagementProps) {
  const { t } = useWebsiteLanguage();
  const kinds = { sponsor: t("赞助商", "Sponsor"), supporter: t("赞助者", "Supporter") };

  const [entries, setEntries] = useState<Entry[]>([]);
  const [filter, setFilter] = useState<"all" | Entry["kind"]>("all");
  const [dialog, setDialog] = useState<{ entry: Entry; remove?: boolean }>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const requester = useRef(request);
  requester.current = request;
  const { items, pagination } = useListPagination(
    entries.filter((entry) => filter === "all" || filter === entry.kind),
    filter,
  );
  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError("");
    requester
      .current(path)
      .then(({ entries: result }) => {
        if (active) setEntries(result);
      })
      .catch((error: Error) => {
        if (active) setLoadError(error.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [revision]);

  function open(entry: Entry, remove = false) {
    setFormError("");
    setDialog({ entry, remove });
  }
  async function save() {
    const { entry, remove } = dialog;
    setBusy(true);
    setFormError("");
    try {
      const result = await request(path, {
        method: "POST",
        body: JSON.stringify(remove ? { id: entry.id, remove: true } : entry),
      });
      setEntries(result.entries);
      setNotice(`${remove ? t("已删除", "Deleted") : t("已保存", "Saved")} ${entry.name.trim()}`);
      setDialog(undefined);
    } catch (error) {
      setFormError(error.message);
    } finally {
      setBusy(false);
    }
  }
  function patch(fields: Partial<Entry>) {
    setDialog({ ...dialog, entry: { ...dialog.entry, ...fields } });
  }
  const draft = dialog?.entry;
  return (
    <section className="card" aria-busy={loading}>
      <div className="recommendation-bar">
        <h2>{t("官网赞助名单", "Website directory")}</h2>
        <Button
          className="button primary"
          disabled={loading || busy}
          onClick={() => open({ ...defaultEntry, kind: filter === "all" ? "sponsor" : filter })}
        >
          <Plus size={15} /> {t("新增条目", "Add entry")}
        </Button>
      </div>
      <p className="muted sponsor-admin-note">
        {t(
          "启用的条目按排序值从小到大显示在官网赞助页。赞助者名单为空时，官网隐藏该区。",
          "Enabled entries appear in ascending order. The supporters section stays hidden until it has entries.",
        )}
      </p>
      <div
        className="status-tabs"
        role="group"
        aria-label={t("赞助名单分类", "Directory category")}
      >
        {(["all", "sponsor", "supporter"] as const).map((kind) => (
          <Button key={kind} aria-pressed={kind === filter} onClick={() => setFilter(kind)}>
            {kind === "all" ? t("全部", "All") : kinds[kind]}
          </Button>
        ))}
      </div>
      {loadError && <MessageFeedback>{adminError(loadError)}</MessageFeedback>}
      {notice && (
        <p className="success" role="status">
          {notice}
        </p>
      )}
      {items.length > 0 ? (
        <div className="table-scroll">
          <table className="recommendation-table">
            <thead>
              <tr>
                <th>{t("名称", "Name")}</th>
                <th>{t("分类", "Category")}</th>
                <th>{t("排序", "Order")}</th>
                <th>{t("官网展示", "Website visibility")}</th>
                <th>{t("操作", "Actions")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((entry) => (
                <tr key={entry.id}>
                  <td className="recommendation-copy">
                    {entry.url ? (
                      <a href={entry.url} target="_blank" rel="noreferrer">
                        <strong>{entry.name}</strong> <ArrowUpRight size={12} />
                      </a>
                    ) : (
                      <strong>{entry.name}</strong>
                    )}
                    {entry.description && <div className="muted">{entry.description}</div>}
                  </td>
                  <td data-label={t("分类", "Category")}>{kinds[entry.kind]}</td>
                  <td data-label={t("排序", "Order")}>{entry.position}</td>
                  <td data-label={t("官网展示", "Website visibility")}>
                    <span className={`release-status ${entry.enabled ? "published" : "withdrawn"}`}>
                      {entry.enabled ? t("已启用", "Enabled") : t("已停用", "Disabled")}
                    </span>
                  </td>
                  <td>
                    <div className="recommendation-actions">
                      <Button
                        className="button"
                        disabled={loading || busy}
                        onClick={() => open(entry)}
                      >
                        {t("编辑", "Edit")}
                      </Button>
                      <Button
                        className="button"
                        disabled={loading || busy}
                        onClick={() => open(entry, true)}
                      >
                        {t("删除", "Delete")}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : loading ? (
        <LoadingState label={t("正在读取赞助名单…", "Loading directory…")} />
      ) : (
        !loadError && (
          <Empty title={t("该分类暂无条目", "No entries in this category")} size="compact" />
        )
      )}
      <AdminPagination
        {...pagination}
        disabled={loading || busy}
        label={t("赞助名单分页", "Directory pages")}
      />
      {draft && (
        <Modal
          title={
            dialog.remove
              ? t("删除赞助条目", "Delete entry")
              : draft.id
                ? t("编辑赞助条目", "Edit entry")
                : t("新增赞助条目", "Add sponsor entry")
          }
          busy={busy}
          onClose={() => setDialog(undefined)}
        >
          <form
            className="recommendation-form"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            {dialog.remove ? (
              <p>
                {t(
                  `确定从官网赞助名单删除「${draft.name}」？`,
                  `Remove “${draft.name}” from the website directory?`,
                )}
              </p>
            ) : (
              <>
                <label>
                  {t("分类", "Category")}{" "}
                  <Select
                    label={t("赞助分类", "Sponsor category")}
                    value={draft.kind}
                    onValueChange={(kind) => patch({ kind: kind as Entry["kind"] })}
                    options={Object.entries(kinds).map(([value, label]) => ({ value, label }))}
                  />
                </label>
                <label>
                  {t("名称", "Name")}{" "}
                  <Input
                    required
                    maxLength={60}
                    value={draft.name}
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                </label>
                <label>
                  {t("说明（选填）", "Description (optional)")}{" "}
                  <Textarea
                    rows={3}
                    maxLength={240}
                    value={draft.description}
                    onChange={(e) => patch({ description: e.target.value })}
                  />
                </label>
                <label>
                  {t("网站链接（选填）", "Website (optional)")}{" "}
                  <Input
                    type="url"
                    maxLength={2048}
                    placeholder="https://"
                    value={draft.url}
                    onChange={(e) => patch({ url: e.target.value })}
                  />
                </label>
                <label>
                  {t("标志或头像地址（选填）", "Logo or avatar URL (optional)")}{" "}
                  <Input
                    type="url"
                    maxLength={2048}
                    placeholder="https://"
                    value={draft.imageUrl}
                    onChange={(e) => patch({ imageUrl: e.target.value })}
                  />
                </label>
                <label>
                  {t("排序", "Order")}{" "}
                  <Input
                    type="number"
                    min={0}
                    max={99999}
                    required
                    value={Number.isNaN(draft.position) ? "" : draft.position}
                    onChange={(e) => patch({ position: e.target.valueAsNumber })}
                  />
                </label>
                <label>
                  <Checkbox
                    checked={draft.enabled}
                    onCheckedChange={(checked) => patch({ enabled: checked === true })}
                  />{" "}
                  {t("在官网展示", "Show on website")}
                </label>
              </>
            )}
            {formError && <MessageFeedback>{adminError(formError)}</MessageFeedback>}
            <footer className="dialog-actions">
              <Button
                className="button"
                type="button"
                disabled={busy}
                onClick={() => setDialog(undefined)}
              >
                {t("取消", "Cancel")}
              </Button>
              <Button
                className={dialog.remove ? "button danger" : "button primary"}
                type="submit"
                loading={busy}
              >
                {dialog.remove ? t("确认删除", "Confirm deletion") : t("保存", "Save")}
              </Button>
            </footer>
          </form>
        </Modal>
      )}
    </section>
  );
}
