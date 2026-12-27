import { Button } from "@lumo/web-shared/primitives";
import { useEffect, useState } from "react";
import { ArrowUpRight, Check, Copy, Heart, RotateCw } from "lucide-react";
import { api } from "@lumo/web-shared";
import { useWebsiteLanguage } from "./language";
import "./sponsors.less";

type Entry = { id: number; name: string; description: string; url: string; imageUrl: string };
type SponsorData = { sponsors: Entry[]; supporters: Entry[] };
const wechat = "bangtz";

// The public directory has a single free-text field. Only translate published
// wording we recognize, leaving any new sponsor-supplied copy intact.
function Description({ text }: { text: string }) {
  const { t } = useWebsiteLanguage();
  if (!text) return null;
  if (text === "提供 OpenAI 和 Anthropic 兼容接口的模型 API 服务。")
    return <p>{t(text, "Provides model APIs compatible with OpenAI and Anthropic.")}</p>;
  return <p lang={/\p{Script=Han}/u.test(text) ? "zh-CN" : undefined}>{text}</p>;
}

async function reportWebsiteClick(entryId: number) {
  if (
    navigator.doNotTrack === "1" ||
    ("globalPrivacyControl" in navigator && navigator.globalPrivacyControl === true)
  )
    return;
  try {
    const key = "lumo.sponsor-visitor";
    const existing = localStorage.getItem(key);
    const visitorId = existing || crypto.randomUUID();
    if (!existing) localStorage.setItem(key, visitorId);
    await api("/v1/sponsors/clicks", {
      method: "POST",
      credentials: "omit",
      keepalive: true,
      body: JSON.stringify({
        source: "web",
        action: "website",
        entryId,
        visitorId,
        eventId: crypto.randomUUID(),
      }),
    });
  } catch {
    // The link still opens if reporting or local storage is unavailable.
  }
}

function SponsorLink({
  entry,
  children,
  label,
}: {
  entry: Entry;
  children: React.ReactNode;
  label?: string;
}) {
  return (
    <a
      href={entry.url}
      aria-label={label}
      target="_blank"
      rel="noreferrer"
      onClick={() => void reportWebsiteClick(entry.id)}
      onAuxClick={(event) => {
        if (event.button === 1) void reportWebsiteClick(entry.id);
      }}
    >
      {children}
    </a>
  );
}

function Portrait({ entry }: { entry: Entry }) {
  const [image, setImage] = useState<"loading" | "loaded" | "failed">("loading");
  return (
    <span className="sponsor-portrait" aria-hidden="true">
      {image !== "loaded" && <span>{Array.from(entry.name)[0]?.toUpperCase()}</span>}
      {entry.imageUrl && image !== "failed" && (
        <img
          src={entry.imageUrl}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          data-loaded={image === "loaded"}
          onLoad={() => setImage("loaded")}
          onError={() => setImage("failed")}
        />
      )}
    </span>
  );
}

export default function SponsorsPage() {
  const { t, locale } = useWebsiteLanguage();
  const [state, setState] = useState<{ data?: SponsorData; error?: boolean }>({});
  const [revision, setRevision] = useState(0);
  const [copyStatus, setCopyStatus] = useState<"success" | "failed">();
  useEffect(() => {
    let active = true;
    api("/v1/sponsors", { credentials: "omit" })
      .then((data: SponsorData) => {
        if (!Array.isArray(data?.sponsors) || !Array.isArray(data?.supporters))
          throw new Error("Invalid sponsors response");
        if (active) setState({ data });
      })
      .catch(() => {
        if (active) setState({ error: true });
      });
    return () => {
      active = false;
    };
  }, [revision]);

  useEffect(() => {
    if (copyStatus !== "success") return;
    const timer = window.setTimeout(() => setCopyStatus(undefined), 3000);
    return () => clearTimeout(timer);
  }, [copyStatus]);

  async function copyWechat() {
    try {
      await navigator.clipboard.writeText(wechat);
      setCopyStatus("success");
    } catch {
      setCopyStatus("failed");
    }
  }

  const { data, error } = state;
  return (
    <main className="sponsors-page">
      <div className="sponsor-message">
        <header>
          <h1>{t("感谢你支持 Lumo", "Thank you for supporting Lumo")}</h1>
          <p>
            {t(
              "Lumo 是一款开源的本地 AI 工作台。感谢每一位赞助者，帮助我们持续维护桌面端、移动连接和插件。",
              "Lumo is an open-source, local AI workbench. Your support helps us maintain the desktop app, mobile connections and plugins.",
            )}
          </p>
        </header>
        <section className="sponsor-contact" aria-labelledby="sponsor-contact-title">
          <h2 id="sponsor-contact-title">
            <Heart size={18} aria-hidden="true" /> {t("成为赞助商", "Become a sponsor")}
          </h2>
          <p>
            {locale === "en" ? (
              <>
                Add <strong>{wechat}</strong> on WeChat with the note <strong>lumo</strong> to reach
                the project author.
              </>
            ) : (
              <>
                添加作者微信 <strong>{wechat}</strong>，备注 <strong>lumo</strong>，洽谈赞助事宜。
              </>
            )}
          </p>
          <Button variant="default" type="button" onClick={() => void copyWechat()}>
            {copyStatus === "success" ? <Check size={16} /> : <Copy size={16} />}
            {t("复制微信号", "Copy WeChat ID")}
          </Button>
          <div className="sponsor-copy-status" role="status">
            {copyStatus === "success"
              ? t("已复制微信号", "WeChat ID copied")
              : copyStatus === "failed" &&
                t(`请手动复制微信号 ${wechat}`, `Select and copy ${wechat} manually.`)}
          </div>
        </section>
      </div>
      <div className="sponsor-directory">
        <section aria-labelledby="sponsors-title">
          <h2 id="sponsors-title">{t("赞助商", "Sponsors")}</h2>
          {error && (
            <div className="sponsors-status">
              <p role="alert">
                {t(
                  "暂时无法读取赞助名单，请稍后重试。",
                  "The sponsor list couldn’t be loaded. Try again in a moment.",
                )}
              </p>
              <Button
                variant="outline"
                onClick={() => {
                  setState({});
                  setRevision((n) => n + 1);
                }}
              >
                <RotateCw size={16} /> {t("重试", "Retry")}
              </Button>
            </div>
          )}
          {!data && !error && (
            <p className="sponsors-status" role="status">
              {t("正在加载赞助名单…", "Loading sponsors…")}
            </p>
          )}
          {data?.sponsors.length === 0 && (
            <p className="sponsors-status">{t("暂无公开赞助商。", "No public sponsors yet.")}</p>
          )}
          {!!data?.sponsors.length && (
            <ul className="sponsor-list">
              {data.sponsors.map((entry) => (
                <li key={entry.id}>
                  <Portrait entry={entry} />
                  <div>
                    <h3>
                      {entry.url ? (
                        <SponsorLink
                          entry={entry}
                          label={t(`访问 ${entry.name} 网站`, `Visit the ${entry.name} website`)}
                        >
                          {entry.name} <ArrowUpRight size={18} aria-hidden="true" />
                        </SponsorLink>
                      ) : (
                        entry.name
                      )}
                    </h3>
                    <Description text={entry.description} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
        {!!data?.supporters.length && (
          <section aria-labelledby="supporters-title">
            <h2 id="supporters-title">{t("赞助者", "Supporters")}</h2>
            <ul className="supporter-grid">
              {data.supporters.map((entry) => (
                <li key={entry.id}>
                  <Portrait entry={entry} />
                  <div>
                    {entry.url ? (
                      <SponsorLink entry={entry}>
                        {entry.name}
                        <ArrowUpRight size={14} aria-hidden="true" />
                      </SponsorLink>
                    ) : (
                      <strong>{entry.name}</strong>
                    )}
                    <Description text={entry.description} />
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </main>
  );
}
