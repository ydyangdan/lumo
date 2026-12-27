import { getLocale, t as translate } from "../lib/i18n";
import {
  formatQuotaPercent,
  quotaLevel,
  quotaRemaining,
  quotaResetTime,
  quotaWindows,
  type AgentQuota,
  type QuotaWindow,
} from "../lib/agent-usage";
import {
  refreshAccountQuota,
  useQuotaReads,
  type QuotaAccount,
  type QuotaRead,
} from "../lib/account-quota";
import { accountKey } from "../lib/provider-instances";
import { useHub } from "../lib/store";
import { RefreshButton } from "./RefreshButton";
import "../agent-usage.less";

export function AccountQuota({
  agentId,
  instanceId,
  disabled,
}: QuotaAccount & { disabled?: boolean }) {
  const key = accountKey(agentId, instanceId);
  const quota = useHub((state) => state.agentQuotas?.[key]);
  const read = useQuotaReads((state) => state[key]);
  return (
    <section className="account-quota" aria-label={translate("订阅额度", "Subscription quota")}>
      <header className="account-quota-header">
        <h3>{translate("订阅额度", "Subscription quota")}</h3>
        <RefreshButton
          className="text-button"
          disabled={disabled}
          loading={read?.reading}
          onRefresh={() => refreshAccountQuota({ agentId, instanceId })}
        >
          {translate("刷新额度", "Refresh Quota")}
        </RefreshButton>
      </header>
      <QuotaReadings quota={quota} read={read} />
      {quota?.updatedAt ? (
        <p className="account-quota-updated">
          {translate("更新于 ", "Update on ")}
          {new Date(quota.updatedAt).toLocaleString(getLocale())}
        </p>
      ) : null}
    </section>
  );
}

export function QuotaReadings({
  quota,
  read,
  now = Date.now(),
}: {
  quota?: AgentQuota;
  read?: QuotaRead;
  now?: number;
}) {
  const windows = quotaWindows(quota);
  const credits = quota?.limits?.find(
    ({ credits }) => credits?.unlimited || credits?.balance != null,
  )?.credits;
  return (
    <>
      {read?.reading && !windows.length && (
        <p role="status">{translate("正在查询订阅额度…", "Querying subscriptions...")}</p>
      )}
      {read?.error && <p role="status">{read.error}</p>}
      {quota?.ordinaryUsageAllowed === false && (
        <p role="status">
          {translate("订阅额度当前不可用", "Current subscription quota is unavailable")}
        </p>
      )}
      {!windows.length && !credits && !read?.reading && !read?.error && (
        <p>
          {quota?.reason ||
            (quota
              ? translate(
                  "当前账号未返回订阅额度。",
                  "This account did not report a subscription quota.",
                )
              : translate("暂无额度数据", "No quota data available."))}
        </p>
      )}
      {!!windows.length && (
        <div className="usage-quota-list">
          {windows.map(({ key, name, window }) => (
            <QuotaMeter key={key} name={name} window={window} now={now} previous={!!read?.error} />
          ))}
        </div>
      )}
      {credits && (
        <p>
          {quota?.source === "deveco"
            ? read?.error
              ? translate("上次点数余额", "Last credit balance")
              : translate("点数余额", "Credit balance")
            : read?.error
              ? translate("上次额外点数", "Last extra point")
              : translate("额外点数", "Extra Points")}{" "}
          {credits.unlimited ? translate("不限量", "Unlimited") : credits.balance}
        </p>
      )}
    </>
  );
}

const resetDate = () =>
  new Intl.DateTimeFormat(getLocale(), {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

function QuotaMeter({
  name,
  window,
  now,
  previous,
}: {
  name: string;
  window: QuotaWindow;
  now: number;
  previous: boolean;
}) {
  const reset = quotaResetTime(window);
  const expired = reset !== undefined && reset <= now;
  const used = window.usedPercent;
  const remaining = 100 - used;
  return (
    <div
      className="usage-quota-window"
      data-expired={expired || undefined}
      data-usage-level={quotaLevel(used)}
    >
      <div className="usage-quota-window-label">
        <span>{name}</span>
        <strong>
          {expired
            ? translate("待刷新", "Refresh needed")
            : `${previous ? translate("上次剩余", "Tasks remaining from last round") : translate("剩余", "Remaining")} ${quotaRemaining(used)}`}
        </strong>
      </div>
      <div
        className="usage-quota-meter"
        role="progressbar"
        aria-label={`${name}${expired || previous ? translate("上次剩余比例", "Last residual ratio") : translate("剩余比例", "Remaining Ratio")}`}
        aria-valuenow={remaining}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <i style={{ width: `${remaining}%` }} />
      </div>
      <div className="usage-quota-window-meta">
        {reset !== undefined && (
          <span>
            {expired
              ? translate("已过重置时间", "Quota exceeded, last reset time")
              : translate("{0} 重置", "Resets {0}", resetDate().format(reset))}
          </span>
        )}
        <span>
          {expired
            ? translate("上次剩余", "Tasks remaining from last round")
            : translate("已用", "Used")}{" "}
          {expired ? quotaRemaining(used) : formatQuotaPercent(used)}
        </span>
      </div>
    </div>
  );
}
