import { adminError } from "./errors";
import { useWebsiteLanguage } from "@lumo/web-shared/language";
import {
  Button,
  Empty,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@lumo/web-shared/primitives";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Modal, type useAccount } from "@lumo/web-shared";
import { GripVertical, ListOrdered, Pencil, Plus, Trash2 } from "lucide-react";
import { LoadingState } from "./LoadingState";
import { AdminPagination, useListPagination } from "./AdminPagination";
import { useRecommendationDrag } from "./useRecommendationDrag";
import "./recommendations.less";

type Placement = "model" | "agent" | "skill";
const defaults = { model: 2, agent: 2, skill: 2 };
const protocolLabels = (t: ReturnType<typeof useWebsiteLanguage>["t"]) => ({
  responses: "OpenAI Responses",
  anthropic: "Anthropic Messages",
  openai: "OpenAI Chat Completions",
  auto: t("自动识别", "Auto-detect"),
});
type ModelSetup = {
  endpoints: Partial<Record<keyof ReturnType<typeof protocolLabels>, string>>;
  docsUrl?: string;
};
type Fields = { placement: Placement; title: string; description: string; url: string };
type Item = Fields & {
  id: number;
  enabled: number;
  modelSetup: ModelSetup | null;
  logoUrl?: string | null;
};
type Draft = Fields & { id?: number; modelSetup: ModelSetup | null; logoUrl?: string | null };
type Catalog = { items: Item[]; visibleLimits?: typeof defaults; visibleLimit: number };
const path = "/v1/admin/recommendations";

export function Recommendations({
  request,
  revision,
}: {
  request: ReturnType<typeof useAccount>["request"];
  revision: number;
}) {
  const { t } = useWebsiteLanguage();
  const placements = [
    { value: "model", label: t("模型", "Model") },
    { value: "agent", label: "Agent" },
    { value: "skill", label: "Skill" },
  ] as const;

  const protocols = protocolLabels(t);
  const [rows, setRows] = useState<Item[]>([]);
  const [placement, setPlacement] = useState<Placement>("model");
  const [savedLimits, setSavedLimits] = useState(defaults);
  const [limitDrafts, setLimitDrafts] = useState<Partial<Record<Placement, string>>>({});
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [moving, setMoving] = useState<{ item: Item; position: string } | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [pending, setPending] = useState("");
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const requester = useRef(request);
  requester.current = request;
  const writing = useRef(false);
  const writeVersion = useRef(0);
  const busy = Boolean(pending);
  const disabled = busy || loading || !ready;
  const category = placements.find((option) => option.value === placement);
  const limit = limitDrafts[placement] ?? String(savedLimits[placement]);
  const visibleRows = rows.filter((row) => row.placement === placement);
  const { items, pagination, changePage } = useListPagination(visibleRows, placement);
  const pageOffset = (pagination.page - 1) * pagination.pageSize;
  const drag = useRecommendationDrag(
    disabled,
    `${placement}/${pagination.page}/${pagination.pageSize}`,
  );

  function applyCatalog(result: Catalog) {
    setRows(result.items);
    setSavedLimits(
      result.visibleLimits ?? { ...defaults, model: result.visibleLimit ?? defaults.model },
    );
  }

  useEffect(() => {
    let active = true;
    const version = writeVersion.current;
    setLoading(true);
    setLoadError("");
    requester
      .current(path)
      .then((result) => {
        if (active && !writing.current && version === writeVersion.current) {
          applyCatalog(result);
          setReady(true);
        }
      })
      .catch((e) => {
        if (active && version === writeVersion.current) setLoadError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [revision, refresh]);

  function edit(item: Draft | null, remove = false) {
    setError("");
    setDeleting(remove);
    setDraft(item);
  }

  async function write(endpoint: string, body: object, key = endpoint): Promise<Catalog | null> {
    if (writing.current) return null;
    writing.current = true;
    writeVersion.current++;
    setPending(key);
    setNotice("");
    setError("");
    try {
      const result = await request(path + endpoint, { method: "POST", body: JSON.stringify(body) });
      applyCatalog(result);
      return result;
    } catch (e) {
      setError(e.message);
      if (e.status === 409 || e.status === 404) setRefresh((value) => value + 1);
      return null;
    } finally {
      writing.current = false;
      writeVersion.current++;
      setPending("");
    }
  }

  async function save(item: Draft) {
    const modelSetup = item.modelSetup;
    const endpoints = Object.fromEntries(
      Object.entries(modelSetup?.endpoints ?? {}).filter(([, value]) => value.trim()),
    );
    if (!deleting && modelSetup?.docsUrl?.trim() && !Object.keys(endpoints).length) {
      setError(
        t(
          "填写文档链接时，请同时填写至少一个接入地址。",
          "Add at least one endpoint when linking to setup documentation.",
        ),
      );
      return;
    }
    const body = deleting
      ? { id: item.id, remove: true }
      : {
          id: item.id,
          placement: item.placement,
          title: item.title,
          description: item.description,
          url: item.url,
          logoUrl: item.logoUrl?.trim() ?? "",
          modelSetup: Object.keys(endpoints).length
            ? { endpoints, docsUrl: modelSetup.docsUrl?.trim() }
            : null,
        };
    if (await write("", body, "edit")) {
      edit(null);
      setNotice(
        deleting
          ? t("已删除推荐", "Recommendation deleted")
          : t("已保存推荐", "Recommendation saved"),
      );
    }
  }

  async function toggle(row: Item) {
    const enabled = !row.enabled;
    if (await write("/state", { id: row.id, enabled }, `state-${row.id}`)) {
      setNotice(
        t(
          `${enabled ? "已启用" : "已停用"}「${row.title}」`,
          `${enabled ? "Enabled" : "Disabled"} “${row.title}”`,
        ),
      );
    }
  }

  async function move(id: number, targetId: number, restoreFocus = false) {
    if (disabled || writing.current || id === targetId) return;
    const next = [...visibleRows];
    const index = next.findIndex((row) => row.id === id);
    const destination = next.findIndex((row) => row.id === targetId);
    if (index < 0 || destination < 0) return;
    const [item] = next.splice(index, 1);
    next.splice(destination, 0, item);
    const focusHandle = () => document.getElementById(`recommendation-drag-${id}`)?.focus();
    const applyOrder = () => {
      let cursor = 0;
      setRows(rows.map((row) => (row.placement === placement ? next[cursor++] : row)));
      changePage(Math.floor(destination / pagination.pageSize) + 1);
    };
    if (restoreFocus && !moving) {
      flushSync(applyOrder);
      focusHandle();
    } else applyOrder();
    const result = await write("/order", {
      id,
      targetId,
      expectedOrder: visibleRows.map((row) => row.id),
    });
    if (result) {
      setMoving(null);
      setNotice(
        t(
          `已将「${item.title}」移至第 ${destination + 1} 位`,
          `Moved “${item.title}” to position ${destination + 1}`,
        ),
      );
    } else {
      setRows(rows);
      changePage(pagination.page);
    }
    if (restoreFocus && (moving ? result : !result)) requestAnimationFrame(focusHandle);
  }

  async function saveLimit() {
    if (!limit.trim() || !Number.isSafeInteger(Number(limit)) || Number(limit) < 0) return;
    const result = await write("/visibility", { placement, visibleLimit: Number(limit) });
    if (result) {
      setLimitDrafts((values) => ({ ...values, [placement]: undefined }));
      setNotice(
        t(`已保存${category.label}推荐的默认展示数量`, `Default count saved for ${category.label}`),
      );
    }
  }

  return (
    <section className="card recommendations" aria-labelledby="recommendations-heading">
      <div className="recommendation-bar">
        <h2 id="recommendations-heading">{t("客户端推荐", "Client recommendations")}</h2>
        <Button
          className="button primary"
          disabled={disabled}
          onClick={() =>
            edit({ placement, title: "", description: "", url: "", logoUrl: "", modelSetup: null })
          }
        >
          <Plus size={15} aria-hidden="true" />
          {t("新增推荐", "New recommendation")}
        </Button>
      </div>
      <Tabs
        value={placement}
        onValueChange={(value) => {
          setError("");
          setNotice("");
          setPlacement(value as Placement);
        }}
      >
        <TabsList
          className="recommendation-tabs"
          aria-label={t("推荐分类", "Recommendation categories")}
        >
          {placements.map(({ value, label }) => (
            <TabsTrigger key={value} value={value}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={placement}>
          <form
            className="recommendation-settings"
            onSubmit={(event) => {
              event.preventDefault();
              void saveLimit();
            }}
          >
            <div className="recommendation-settings-copy">
              <label htmlFor="recommendation-limit">
                {t("默认展示数量", "Visible by default")}
              </label>
              <p className="muted" id="recommendation-limit-help">
                {t(
                  "按顺序展示已启用的推荐，其余折叠。设为 0 时全部折叠。",
                  "Show enabled entries in order and collapse the rest. Set to 0 to collapse all entries.",
                )}
              </p>
            </div>
            <div className="recommendation-settings-controls">
              <Input
                id="recommendation-limit"
                type="number"
                inputMode="numeric"
                min={0}
                max={Number.MAX_SAFE_INTEGER}
                aria-describedby="recommendation-limit-help"
                required
                value={limit}
                onChange={(event) =>
                  setLimitDrafts({ ...limitDrafts, [placement]: event.target.value })
                }
                disabled={disabled}
              />
              <Button
                type="submit"
                className="button"
                loading={pending === "/visibility"}
                disabled={disabled || limit === String(savedLimits[placement])}
              >
                {t("保存数量", "Save count")}
              </Button>
            </div>
          </form>
          {notice && (
            <p className="success" role="status">
              {notice}
            </p>
          )}
          {loadError && (
            <div className="recommendation-error" role="alert">
              <span>{adminError(loadError)}</span>
              <Button
                className="button"
                disabled={busy || loading}
                onClick={() => setRefresh(refresh + 1)}
              >
                {t("重试", "Retry")}
              </Button>
            </div>
          )}
          {error && !draft && !moving && (
            <p className="recommendation-error" role="alert">
              {adminError(error)}
            </p>
          )}
          {loading && !ready && <LoadingState />}
          {ready && !visibleRows.length && (
            <Empty
              title={t(`暂无${category.label}推荐`, `No recommendations for ${category.label}`)}
              size="compact"
            />
          )}
          {!!items.length && (
            <>
              <p id="recommendation-drag-help" className="sr-only">
                {t(
                  "拖动手柄调整顺序，或用方向键移动。点击手柄可指定位置。",
                  "Drag the handle or use arrow keys to reorder. Select the handle to enter a position.",
                )}
              </p>
              <table className="recommendation-list" ref={drag.table} role="table">
                <thead role="rowgroup">
                  <tr role="row">
                    <th scope="col" className="recommendation-grip-cell">
                      <span title={t("拖动手柄调整顺序", "Drag to reorder")}>
                        <ListOrdered size={15} aria-hidden="true" />
                        <span className="sr-only">{t("排序", "Order")}</span>
                      </span>
                    </th>
                    <th scope="col">{t("推荐内容", "Recommendation")}</th>
                    <th scope="col">{t("状态", "Status")}</th>
                    <th scope="col">{t("启用", "Enable")}</th>
                    <th scope="col">{t("操作", "Actions")}</th>
                  </tr>
                </thead>
                <tbody role="rowgroup">
                  {items.map((row, index) => {
                    const rank = pageOffset + index;
                    const enabled = Boolean(row.enabled);
                    return (
                      <tr key={row.id} data-item-id={row.id} role="row">
                        <td className="recommendation-grip-cell" role="cell">
                          <Button
                            id={`recommendation-drag-${row.id}`}
                            type="button"
                            className="recommendation-grip"
                            aria-label={t(
                              `调整「${row.title}」的顺序，当前第 ${rank + 1} 位`,
                              `Reorder “${row.title}”, currently at position ${rank + 1}`,
                            )}
                            aria-describedby="recommendation-drag-help"
                            aria-disabled={disabled || visibleRows.length < 2}
                            title={t(
                              "拖动排序，点击指定位置",
                              "Drag to reorder or select to enter a position",
                            )}
                            onPointerDown={(event) => {
                              if (visibleRows.length > 1) drag.onPointerDown(event, row.id);
                            }}
                            onPointerMove={drag.onPointerMove}
                            onPointerUp={(event) => drag.onPointerUp(event, move)}
                            onPointerCancel={drag.cancelPointer}
                            onLostPointerCapture={drag.cancelPointer}
                            onKeyDown={(event) => {
                              if (disabled || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
                              event.preventDefault();
                              const target = visibleRows[rank + (event.key === "ArrowUp" ? -1 : 1)];
                              if (target) void move(row.id, target.id, true);
                            }}
                            onClick={(event) => {
                              if (
                                disabled ||
                                visibleRows.length < 2 ||
                                !drag.canOpenMove(event.detail)
                              )
                                return;
                              setError("");
                              setMoving({ item: row, position: String(rank + 1) });
                            }}
                          >
                            <GripVertical size={16} aria-hidden="true" />
                          </Button>
                        </td>
                        <td className="recommendation-item-copy" role="cell">
                          <div className="recommendation-item-title">
                            <strong>{row.title}</strong>
                            <span>{new URL(row.url).hostname}</span>
                          </div>
                          {row.description && <div className="muted">{row.description}</div>}
                        </td>
                        <td role="cell">
                          <span className="recommendation-tag" data-enabled={enabled}>
                            {enabled ? t("已启用", "Enabled") : t("已停用", "Disabled")}
                          </span>
                        </td>
                        <td role="cell">
                          <Button
                            type="button"
                            className="recommendation-switch"
                            role="switch"
                            aria-checked={enabled}
                            aria-label={t(`启用「${row.title}」`, `Enable “${row.title}”`)}
                            aria-disabled={disabled}
                            aria-busy={pending === `state-${row.id}`}
                            onClick={() => {
                              if (!disabled) void toggle(row);
                            }}
                          >
                            <span aria-hidden="true" />
                          </Button>
                        </td>
                        <td role="cell">
                          <div className="recommendation-actions">
                            <Button
                              className="recommendation-action"
                              aria-label={t(`编辑「${row.title}」`, `Edit “${row.title}”`)}
                              disabled={disabled}
                              onClick={() => edit(row)}
                            >
                              <Pencil size={14} aria-hidden="true" /> {t("编辑", "Edit")}
                            </Button>
                            <Button
                              className="recommendation-action recommendation-action-delete"
                              aria-label={t(`删除「${row.title}」`, `Delete “${row.title}”`)}
                              disabled={disabled}
                              onClick={() => edit(row, true)}
                            >
                              <Trash2 size={14} aria-hidden="true" /> {t("删除", "Delete")}
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}
          <AdminPagination
            {...pagination}
            disabled={disabled}
            label={t(`${category.label}推荐分页`, `${category.label} recommendation pages`)}
          />
        </TabsContent>
      </Tabs>
      {moving && (
        <Modal
          title={t("调整推荐顺序", "Reorder recommendations")}
          busy={busy}
          onClose={() => {
            setMoving(null);
            setError("");
          }}
        >
          <form
            className="recommendation-form"
            onSubmit={(event) => {
              event.preventDefault();
              const target = visibleRows[Number(moving.position) - 1];
              if (target) void move(moving.item.id, target.id, true);
            }}
          >
            <label>
              {t(`将「${moving.item.title}」移至第几位`, `New position for “${moving.item.title}”`)}
              <Input
                autoFocus
                required
                type="number"
                inputMode="numeric"
                min={1}
                max={visibleRows.length}
                value={moving.position}
                onChange={(event) => setMoving({ ...moving, position: event.target.value })}
              />
            </label>
            {error && <p role="alert">{adminError(error)}</p>}
            <footer className="dialog-actions">
              <Button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => {
                  setMoving(null);
                  setError("");
                }}
              >
                {t("取消", "Cancel")}
              </Button>
              <Button
                type="submit"
                className="button primary"
                loading={pending === "/order"}
                disabled={
                  disabled || visibleRows[Number(moving.position) - 1]?.id === moving.item.id
                }
              >
                {t("移动", "Move")}
              </Button>
            </footer>
          </form>
        </Modal>
      )}
      {draft && (
        <Modal
          title={
            deleting
              ? t("删除推荐", "Delete recommendation")
              : draft.id
                ? t("编辑推荐", "Edit recommendation")
                : t("新增推荐", "New recommendation")
          }
          busy={busy}
          onClose={() => edit(null)}
        >
          <form
            className="recommendation-form"
            onSubmit={(event) => {
              event.preventDefault();
              void save(draft);
            }}
          >
            {deleting ? (
              <p>
                {t(
                  `确定删除「${draft.title}」？删除后将停止下发，且无法恢复。`,
                  `Delete “${draft.title}”? It will no longer appear in client updates. This cannot be undone.`,
                )}
              </p>
            ) : (
              <>
                <label>
                  {t("名称", "Name")}{" "}
                  <Input
                    required
                    maxLength={48}
                    value={draft.title}
                    onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                  />
                </label>
                <label>
                  {t("跳转链接", "Destination URL")}{" "}
                  <Input
                    type="url"
                    pattern="https://.+"
                    title={t("请输入 HTTPS 链接", "Enter an HTTPS URL")}
                    required
                    maxLength={2048}
                    placeholder="https://"
                    value={draft.url}
                    onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                  />
                </label>
                <label>
                  {t("说明", "Description")}{" "}
                  <Textarea
                    maxLength={240}
                    rows={3}
                    value={draft.description}
                    onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  />
                </label>
                {draft.placement === "model" && (
                  <>
                    <label>
                      {t("供应商 Logo（可选）", "Provider logo (optional)")}{" "}
                      <Input
                        type="url"
                        pattern="https://.+"
                        title={t("请输入 HTTPS 图片地址", "Enter an HTTPS image URL")}
                        maxLength={2048}
                        placeholder="https://"
                        value={draft.logoUrl ?? ""}
                        onChange={(event) => setDraft({ ...draft, logoUrl: event.target.value })}
                      />
                      <span className="muted">
                        {t(
                          "留空时会从官网尝试读取 favicon。",
                          "Leave blank to use the website favicon when available.",
                        )}
                      </span>
                    </label>
                    <details className="recommendation-setup" open={Boolean(draft.modelSetup)}>
                      <summary>{t("快速接入配置", "Quick setup")}</summary>
                      <p className="muted">
                        {t(
                          "填写供应商支持的 Base URL。留空的接口不会出现在预填选项中。",
                          "Enter the base URLs supported by the provider. Empty fields are omitted from setup.",
                        )}
                      </p>
                      {Object.entries(protocols).map(([protocol, label]) => (
                        <label key={protocol}>
                          {label}
                          <Input
                            type="url"
                            maxLength={2048}
                            placeholder="https://"
                            value={draft.modelSetup?.endpoints[protocol] ?? ""}
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                modelSetup: {
                                  ...draft.modelSetup,
                                  endpoints: {
                                    ...draft.modelSetup?.endpoints,
                                    [protocol]: event.target.value,
                                  },
                                },
                              })
                            }
                          />
                        </label>
                      ))}
                      <label>
                        {t("接入文档（可选）", "Setup documentation (optional)")}{" "}
                        <Input
                          type="url"
                          maxLength={2048}
                          placeholder="https://"
                          value={draft.modelSetup?.docsUrl ?? ""}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              modelSetup: {
                                endpoints: draft.modelSetup?.endpoints ?? {},
                                docsUrl: event.target.value,
                              },
                            })
                          }
                        />
                      </label>
                    </details>
                  </>
                )}
              </>
            )}
            {error && <p role="alert">{adminError(error)}</p>}
            <footer className="dialog-actions">
              <Button
                type="button"
                className="button"
                autoFocus={deleting}
                disabled={busy}
                onClick={() => edit(null)}
              >
                {t("取消", "Cancel")}
              </Button>
              <Button
                type="submit"
                className={deleting ? "button danger" : "button primary"}
                loading={busy}
              >
                {deleting ? t("确认删除", "Confirm deletion") : t("保存", "Save")}
              </Button>
            </footer>
          </form>
        </Modal>
      )}
    </section>
  );
}
