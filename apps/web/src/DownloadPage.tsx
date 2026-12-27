import { ProductShot } from "./ProductShot";
import { useMotion } from "@lumo/ui";
import { Button as UiButton } from "@lumo/web-shared/primitives";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Download, Monitor, Smartphone, Check, ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { detectPlatform, platforms, suggestedVariant } from "./platform.ts";
import { clientDownloadURL } from "@lumo/protocol/client-download";
import { useWebsiteLanguage } from "./language";
import "./download.less";

// A phone scanning a local preview cannot open the developer machine’s loopback address.
const localPreview =
  import.meta.env.DEV && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
const mobileOrigin = localPreview ? "https://lumo.org.cn" : location.origin;
const iosPath = localPreview ? mobileOrigin + "/mobile/" : "/mobile/";

export default function DownloadPage({ mobileOnly = false }) {
  const { locale, t } = useWebsiteLanguage();
  const motion = useMotion();
  const previewRef = useRef<HTMLDivElement>(null);
  const [detected, setDetected] = useState(() => detectPlatform(navigator));
  const [selection, setSelection] = useState(() => {
    const selected = new URLSearchParams(window.location.search).get("platform");
    return platforms.some((p) => p.variants.some((v) => v.id === selected)) ? selected : null;
  });
  const [qr, setQr] = useState<{ url: string; image: string } | null>(null);
  const [release, setRelease] = useState(null);
  const [loadError, setLoadError] = useState(false);
  useEffect(() => {
    let active = true;
    (navigator as import("./platform.ts").PlatformNavigator).userAgentData
      ?.getHighEntropyValues?.(["architecture", "bitness", "platformVersion"])
      .then((hints) => {
        if (active) setDetected(detectPlatform(navigator, hints));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/downloads/latest.json", {
      cache: "no-cache",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Release manifest unavailable");
        const data = await response.json();
        if (!Array.isArray(data.artifacts)) throw new Error("Invalid release manifest");
        setRelease(
          data.artifacts.flatMap((item) => {
            const url = clientDownloadURL(item);
            return url ? [{ ...item, url }] : [];
          }),
        );
      })
      .catch((error) => {
        if (error.name !== "AbortError") setLoadError(true);
      });
    return () => controller.abort();
  }, []);
  const choices = mobileOnly
    ? platforms.filter((item) => ["ios", "android"].includes(item.id))
    : platforms;
  const selected =
    selection && choices.some((item) => item.variants.some((v) => v.id === selection))
      ? selection
      : mobileOnly
        ? detected.os === "ios"
          ? "ios"
          : "android"
        : suggestedVariant(detected);
  const platform = platforms.find((item) => item.variants.some((v) => v.id === selected));
  const variant = platform.variants.find((item) => item.id === selected);
  const variantLabel = t(variant.label[0], variant.label[1]);
  const artifact = release?.find((item) => item.platform === selected);
  const mobile = ["ios", "android"].includes(platform.id);
  const previousMobile = useRef(mobile);
  useLayoutEffect(() => {
    const changed = previousMobile.current !== mobile;
    previousMobile.current = mobile;
    if (!changed || !motion) return;

    const animation = previewRef.current?.animate?.([{ opacity: 0.5 }, { opacity: 1 }], {
      duration: 160,
      easing: "ease-out",
    });
    return () => animation?.cancel();
  }, [mobile, motion]);

  const iosWeb = platform.id === "ios";
  const qrArtifact = mobile ? artifact : null;
  const mobileURL = iosWeb
    ? new URL(iosPath, mobileOrigin).href
    : qrArtifact
      ? new URL(qrArtifact.url, mobileOrigin).href
      : "";
  useEffect(() => {
    let active = true;
    if (!mobileURL) return;
    import("qrcode")
      .then(({ default: qrCode }) =>
        qrCode.toDataURL(mobileURL, { width: 312, margin: 4, errorCorrectionLevel: "M" }),
      )
      .then((image) => {
        if (active) setQr({ url: mobileURL, image });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [mobileURL]);
  const uncertainArch =
    platform.variants.length > 1 && !detected.arch && platform.id === detected.os;

  return (
    <main
      className="download-page"
      data-mobile={mobile}
      aria-label={mobileOnly ? t("移动连接", "Mobile connection") : t("下载 Lumo", "Download Lumo")}
    >
      <section
        className="download-panel"
        aria-label={t("选择客户端下载版本", "Choose a client version")}
      >
        <div
          className={mobileOnly ? "download-client" : "download-client download-client-switchable"}
        >
          <div className="download-client-copy">
            <h1>
              {mobileOnly
                ? t("从手机连接 Lumo", "Connect from your phone")
                : `Lumo for ${platform.name}`}
            </h1>
            <p>
              {mobile
                ? t(
                    "在手机上继续对话、查看任务进度、确认授权。执行任务时，保持电脑端在线。",
                    "Continue conversations, check tasks and approve requests on your phone. Keep your computer online while it works.",
                  )
                : t(
                    "安装桌面客户端，连接你已有的 Agent 和本地项目。无需注册 Lumo 账户。",
                    "Connect your existing agents and local projects in the desktop app. No Lumo account required.",
                  )}
            </p>
            <div
              className="download-platforms"
              role="group"
              aria-label={t("设备系统", "Operating system")}
            >
              {choices.map((item) => (
                <UiButton
                  key={item.id}
                  aria-pressed={platform.id === item.id}
                  onClick={() =>
                    setSelection(
                      item.id === detected.os ? suggestedVariant(detected) : item.variants[0].id,
                    )
                  }
                >
                  {["ios", "android"].includes(item.id) ? (
                    <Smartphone size={16} />
                  ) : (
                    <Monitor size={16} />
                  )}
                  {item.name}
                </UiButton>
              ))}
            </div>
            {platform.variants.length > 1 && (
              <div
                className="download-architectures"
                role="group"
                aria-label={t("处理器版本", "Processor architecture")}
              >
                {platform.variants.map((item) => (
                  <UiButton
                    key={item.id}
                    aria-pressed={item.id === selected}
                    onClick={() => setSelection(item.id)}
                  >
                    {item.id === selected && <Check size={14} />}
                    {t(item.label[0], item.label[1])}
                  </UiButton>
                ))}
              </div>
            )}
            {uncertainArch && (
              <p className="download-compatibility">
                {t(
                  "浏览器无法可靠识别处理器，请确认芯片类型后下载。",
                  "Your browser couldn’t identify the processor. Check the chip type before downloading.",
                )}
                {platform.id === "mac" &&
                  t("可在苹果菜单 → 关于本机中查看。", " Check Apple menu → About This Mac.")}
              </p>
            )}
            {iosWeb ? (
              <UiButton asChild variant="default" size="lg" className="download-action">
                <a href={iosPath}>
                  <Smartphone size={17} /> {t("打开 iOS 网页版", "Open the iOS web app")}
                </a>
              </UiButton>
            ) : artifact ? (
              <>
                <UiButton asChild variant="default" size="lg" className="download-action">
                  <a href={artifact.url} download>
                    <Download size={17} />
                    {t(`下载 ${platform.name} 版`, `Download for ${platform.name}`)}
                    {variantLabel !== platform.name && ` · ${variantLabel}`}
                  </a>
                </UiButton>
                <div className="download-file-meta">
                  v{artifact.version} · {artifact.preview ? t("预览版 · ", "Preview · ") : ""}
                  {new Intl.NumberFormat(locale, {
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 1,
                  }).format(artifact.bytes / 1048576)}{" "}
                  MB · {artifact.url.split(".").pop().toUpperCase()}
                </div>
              </>
            ) : (
              <div className="download-unavailable" role="status">
                {loadError
                  ? t(
                      "暂时无法获取下载信息，请稍后重新打开本页。",
                      "Download information couldn’t be loaded. Reload this page in a moment.",
                    )
                  : !release
                    ? t("正在获取可用版本…", "Checking available versions…")
                    : t(
                        "此版本正在准备中，暂未开放下载。",
                        "This version isn’t available to download yet.",
                      )}
              </div>
            )}
            <p className="download-requirement">
              {t(variant.requirement[0], variant.requirement[1])}
            </p>
            {platform.id === "ios" && (
              <p className="download-compatibility">
                {t(
                  "在 Safari 中打开即可使用，也可以通过分享菜单「添加到主屏幕」，从桌面快速打开。",
                  "Open it in Safari, or use Share → Add to Home Screen for quick access.",
                )}
              </p>
            )}

            {mobileURL && (
              <div className="download-qr">
                <div className="download-qr-code">
                  {qr?.url === mobileURL && (
                    <img
                      src={qr.image}
                      width="112"
                      height="112"
                      alt={
                        iosWeb
                          ? t("扫码打开 iOS 网页版", "QR code for the iOS web app")
                          : t("扫码下载 Android 安装包", "QR code for the Android installer")
                      }
                    />
                  )}
                </div>
                <div>
                  <strong>
                    {iosWeb
                      ? t("扫码打开网页版", "Scan to open the web app")
                      : t("扫码下载安装包", "Scan to download the app")}
                  </strong>
                  <p>
                    {t(
                      "安装或打开后，再扫描电脑端生成的配对码。",
                      "Once the app is open, scan the pairing code generated on your computer.",
                    )}
                  </p>
                </div>
              </div>
            )}
          </div>
          <div ref={previewRef} className={mobile ? "phone-stage" : "download-art"}>
            {mobile ? (
              <ProductShot
                name="mobile"
                eager
                sizes="(max-width: 380px) 65vw, 264px"
                alt={t(
                  "配对后在手机上查看项目会话和 Agent 回复",
                  "Project conversation and agent reply on a paired phone",
                )}
              />
            ) : (
              <ProductShot
                name="first-start"
                eager
                alt={t("Lumo 的首次启动界面", "First launch of Lumo")}
              />
            )}
          </div>
        </div>
        {mobile && (
          <section className="pairing-guide">
            <div>
              <h2>{t("配对你的电脑", "Pair your computer")}</h2>
              <ol>
                <li>
                  {t(
                    "打开电脑端「设置 → 设备与协作 → 移动端连接」，点「生成手机二维码」。",
                    "On your computer, open Settings → Devices & collaboration → Mobile connection and generate a pairing QR code.",
                  )}
                </li>
                <li>
                  {t(
                    "在手机上点「连接电脑 → 扫码连接」，允许使用相机并扫描电脑上的二维码。",
                    "Tap Connect a computer, choose Scan to connect, allow camera access and scan the code on your computer.",
                  )}
                </li>
                <li>
                  {t(
                    "在电脑上核对设备并确认。保持电脑在线，手机就可以继续原会话。",
                    "Confirm the device on your computer. Leave it online to continue the conversation from your phone.",
                  )}
                </li>
              </ol>
              <Link to="/docs/guide/mobile">
                {t("阅读连接指南", "Read the pairing guide")} <ArrowRight size={16} />
              </Link>
            </div>
            <div className="pairing-shots">
              <ProductShot
                name="device-pairing"
                alt={t("电脑端的配对码生成入口", "Generate a pairing code on the desktop")}
              />
              <ProductShot
                name="pairing"
                alt={t("手机端的扫码连接入口", "Scan to connect on your phone")}
              />
            </div>
          </section>
        )}
        {mobile && !iosWeb && artifact && (
          <details className="mobile-checksum">
            <summary>
              {t("查看安装包校验值（SHA-256）", "View installer checksum (SHA-256)")}
            </summary>
            <code>{artifact.sha256}</code>
          </details>
        )}
        {!mobile && artifact && (
          <div className="download-installation">
            <h2>{t("安装与开始", "Install and get started")}</h2>
            <ol>
              <li>
                {platform.id === "mac"
                  ? artifact.url.toLowerCase().endsWith(".dmg")
                    ? t(
                        "打开下载的 DMG，将 Lumo 拖入右侧的「应用程序」。",
                        "Open the downloaded DMG and drag Lumo into Applications.",
                      )
                    : t(
                        "下载并解压 ZIP，将 Lumo 拖入「应用程序」。",
                        "Download and unzip the ZIP file, then drag Lumo into Applications.",
                      )
                  : t(
                      "下载对应系统的安装包，并按系统提示完成安装。",
                      "Download the installer for your system and follow the installation prompts.",
                    )}
              </li>
              <li>
                {t(
                  "打开 Lumo，连接本机已有的 Agent，即可开始对话。",
                  "Open Lumo, connect an agent installed on your computer, and start a conversation.",
                )}
              </li>
            </ol>
          </div>
        )}
      </section>
      <div className="download-bottom">
        <Link to={mobileOnly ? "/download" : "/connect"}>
          {mobileOnly
            ? t("下载桌面端", "Download the desktop app")
            : t("查看移动连接说明", "Connect your phone")}
          <ArrowRight size={15} />
        </Link>
        <Link to="/docs/guide/install">
          {t("安装与连接 Agent", "Install and connect agents")}
          <ArrowRight size={15} />
        </Link>
      </div>
    </main>
  );
}
