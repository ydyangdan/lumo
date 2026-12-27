import { Button } from "@lumo/web-shared/primitives";
import type { ScrollTrigger } from "gsap/ScrollTrigger";
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  ChevronRight,
  Download,
  MessageSquare,
  Network,
  Pause,
  PanelsTopLeft,
  Play,
  Sparkles,
  Smartphone,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { useWebsiteLanguage } from "./language";
import { HeroParticleWaves } from "./HeroParticleWaves";
import { HomeGallery } from "./HomeGallery";
import { ProductShot } from "./ProductShot";
import { SpotlightCard } from "./SpotlightCard";
import { publicMarketplace, publicPlatformFeatures } from "./site-settings";
import { repository } from "./GitHubLink";
import "./home.less";

const agents = [
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["gemini", "Gemini CLI"],
  ["cursor", "Cursor"],
  ["opencode", "OpenCode"],
  ["kimi", "Kimi"],
  ["kiro", "Kiro CLI"],
  ["codebuddy", "CodeBuddy"],
  ["qwen", "Qwen Code"],
  ["pi", "Pi (ACP)"],
  ["antigravity", "Antigravity"],
  ["deveco", "DevEco Code"],
  ["omp", "oh-my-pi"],
  ["a2a", "A2A"],
] as const;

// One lap spans exactly one of the two identical lists, including the gap at the seam.
function seekAgents(track: HTMLElement, position: number) {
  const animation = track.getAnimations()[0];
  if (!animation?.effect) return; // Reduced motion uses native horizontal scrolling.
  const lap = track.getBoundingClientRect().width / 2;
  const progress = position / lap;
  animation.currentTime =
    (progress - Math.floor(progress)) * Number(animation.effect.getTiming().duration);
}

function AgentMarquee() {
  const { t } = useWebsiteLanguage();
  const [paused, setPaused] = useState(false);
  const [dragOrigin, setDragOrigin] = useState<number | null>(null);
  const label = paused
    ? t("继续滚动 Agent 列表", "Resume agent scrolling")
    : t("暂停滚动 Agent 列表", "Pause agent scrolling");
  return (
    <section className="home-agents">
      <h2>{t("继续用你熟悉的工具", "Keep the tools you already use")}</h2>
      <div className="agent-marquee">
        <div className="agent-window">
          <div
            className="agent-track"
            data-paused={paused || dragOrigin !== null}
            onFocus={({ currentTarget: track, target }) => {
              if (!target.matches(":focus-visible")) return;
              const view = track.parentElement!.getBoundingClientRect();
              const link = target.getBoundingClientRect();
              if (link.left < view.left + 6 || link.right > view.right - 6) {
                seekAgents(track, Math.max(0, target.offsetLeft - (view.width - link.width) / 2));
              }
            }}
            onTouchStart={({ currentTarget: track, touches }) => {
              if (touches.length !== 1 || !track.getAnimations().length) return;
              const offset =
                track.parentElement!.getBoundingClientRect().left -
                track.getBoundingClientRect().left;
              setDragOrigin(offset + touches[0].clientX);
            }}
            onTouchMove={({ currentTarget: track, touches }) => {
              if (dragOrigin !== null && touches.length === 1)
                seekAgents(track, dragOrigin - touches[0].clientX);
            }}
            onTouchEnd={() => setDragOrigin(null)}
            onTouchCancel={() => setDragOrigin(null)}
          >
            {[false, true].map((copy) => (
              <div key={String(copy)} className="agent-list" aria-hidden={copy || undefined}>
                {agents.map(([id, name]) => (
                  <Link
                    key={id}
                    tabIndex={copy ? -1 : undefined}
                    to={id === "a2a" ? "/docs/guide/a2a" : "/docs/guide/agents"}
                  >
                    {id === "a2a" ? (
                      <Network size="1.6em" strokeWidth={1.7} aria-hidden />
                    ) : (
                      <img
                        src={"/agents/" + id + ".png"}
                        alt=""
                        width="36"
                        height="36"
                        loading="lazy"
                      />
                    )}
                    {name}
                  </Link>
                ))}
              </div>
            ))}
          </div>
        </div>
        <Button
          className="agent-playback"
          size="icon"
          aria-label={label}
          title={label}
          onClick={() => setPaused((value) => !value)}
        >
          {paused ? (
            <Play size={16} fill="currentColor" aria-hidden />
          ) : (
            <Pause size={16} fill="currentColor" aria-hidden />
          )}
        </Button>
      </div>
    </section>
  );
}

function AssistantSection() {
  const { t } = useWebsiteLanguage();
  const { hash } = useLocation();
  const section = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (hash === "#lumo-assistant") section.current?.scrollIntoView({ behavior: "instant" });
  }, [hash]);
  return (
    <section
      className="home-assistant"
      id="lumo-assistant"
      ref={section}
      aria-labelledby="assistant-title"
    >
      <div className="assistant-heading">
        <h2 id="assistant-title">{t("Lumo 管家", "Lumo Assistant")}</h2>
        <p>{t("你的个人 Agent", "Your personal agent")}</p>
      </div>
      <SpotlightCard className="assistant-preview">
        <ProductShot
          name="butler"
          alt={t(
            "Lumo 桌面端的管家欢迎页，显示快速开始示例和任务输入框",
            "The Lumo Assistant welcome screen with starter prompts and the task composer",
          )}
          sizes="(max-width: 900px) 90vw, (max-width: 1420px) 59vw, 824px"
        />
      </SpotlightCard>
      <div className="assistant-details">
        <dl>
          <div>
            <dt>{t("直接提问", "Ask a question")}</dt>
            <dd>
              {t(
                "从侧栏打开管家，直接提问或查任务进度。在单人会话里也能用 @lumo 唤起管家。",
                "Open the Assistant from the sidebar to ask a question or check progress. You can also call it with @lumo in a single-agent chat.",
              )}
            </dd>
          </div>
          <div>
            <dt>{t("交办任务", "Delegate a task")}</dt>
            <dd>
              {t(
                "说清目标和验收条件，管家就能把工作安排给项目里的 Agent 或角色。",
                "Give it a goal and acceptance criteria. It can assign the work to an agent or role in your project.",
              )}
            </dd>
          </div>
          <div>
            <dt>{t("跟进与续接", "Follow up and resume")}</dt>
            <dd>
              {t(
                "从管家活动打开任务，处理审批或核对交付。需要补充时，把新要求发回原任务。",
                "Open a task from Assistant activity to handle approvals or review deliveries. Send new instructions back to the original task.",
              )}
            </dd>
          </div>
        </dl>
        <Button asChild variant="outline">
          <Link to="/docs/guide/butler">
            {t("查看管家使用指南", "Read the Assistant guide")}
            <ArrowRight size={16} aria-hidden="true" />
          </Link>
        </Button>
      </div>
    </section>
  );
}

function useWalkthroughScroll(stepCount: number) {
  const sectionRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const wheelGesture = useRef<{
    time: number;
    direction: number;
    lastStep: number;
    reverseDistance: number;
  }>(undefined);
  const [active, setActive] = useState(0);

  useLayoutEffect(() => {
    const section = sectionRef.current;
    const viewport = viewportRef.current;
    if (!section || !viewport) return;

    const desktop = window.matchMedia(
      "(min-width: 901px) and (min-height: 700px) and (prefers-reduced-motion: no-preference)",
    );
    let trigger: ScrollTrigger | undefined;
    let disposed = false;
    let nearWorkflow = window.location.hash === "#workflow";
    const measureViewport = () => {
      section.style.setProperty("--walk-height", `${viewport.getBoundingClientRect().height}px`);
      trigger?.refresh();
    };
    const syncProgress = ({ progress }: ScrollTrigger) => {
      viewport.style.setProperty("--walk-scroll-progress", String(progress));
      setActive(Math.min(stepCount - 1, Math.floor(progress * stepCount)));
    };
    const handleWheel = (event: WheelEvent) => {
      if (
        !trigger ||
        event.defaultPrevented ||
        !event.cancelable ||
        event.ctrlKey ||
        event.shiftKey
      )
        return;
      const { deltaMode, deltaX, deltaY } = event;
      if (Math.abs(deltaY) <= Math.abs(deltaX)) return;

      const { start, end } = trigger;
      const stepSize = (end - start) / stepCount;
      if (stepSize <= 0) return;
      const units =
        deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? window.innerHeight
          : deltaMode === WheelEvent.DOM_DELTA_LINE
            ? 16
            : 1;
      const pixels = deltaY * units;
      const position = window.scrollY;
      const destination = position + pixels;
      if (Math.max(position, destination) < start || Math.min(position, destination) > end) {
        wheelGesture.current = undefined;
        return;
      }

      const direction = Math.sign(deltaY);
      const time = event.timeStamp;
      let gesture = wheelGesture.current;
      const sameBurst = gesture && time - gesture.time <= 180;
      if (sameBurst && direction !== gesture.direction) {
        // A small opposite pulse can trail the original gesture before its momentum settles.
        gesture.reverseDistance += Math.abs(pixels);
        if (gesture.reverseDistance < 12) {
          gesture.time = time;
          event.preventDefault();
          return;
        }
      }
      // Events in a wheel or trackpad burst share one stage limit, including its momentum tail.
      if (!sameBurst || direction !== gesture.direction) {
        const currentStep = Math.min(stepCount - 1, Math.floor((position - start) / stepSize));
        const lastStep =
          position < start ? 0 : position > end ? stepCount - 1 : currentStep + direction;
        gesture = { direction, lastStep, time, reverseDistance: 0 };
        wheelGesture.current = gesture;
      }
      gesture.time = time;
      gesture.reverseDistance = 0;
      if (gesture.lastStep < 0 || gesture.lastStep >= stepCount) return;

      const boundary = start + (gesture.lastStep + (direction > 0 ? 1 : 0)) * stepSize;
      const limit = boundary - direction * 2;
      if ((destination - limit) * direction <= 0) return;
      event.preventDefault();
      if (Math.abs(position - limit) > 1) window.scrollTo({ top: limit, behavior: "instant" });
    };
    const removeTrigger = () => {
      window.removeEventListener("wheel", handleWheel);
      trigger?.kill();
      trigger = undefined;
      wheelGesture.current = undefined;
      viewport.style.removeProperty("--walk-scroll-progress");
    };
    const syncDesktop = () => {
      if (!desktop.matches) {
        removeTrigger();
        return;
      }
      if (!nearWorkflow) return;
      void Promise.all([import("gsap"), import("gsap/ScrollTrigger")])
        .then(([{ gsap }, { ScrollTrigger }]) => {
          if (disposed || !desktop.matches || trigger) return;
          gsap.registerPlugin(ScrollTrigger);
          trigger = ScrollTrigger.create({
            trigger: section,
            start: () => `top ${getComputedStyle(viewport).top}`,
            end: () =>
              `+=${section.getBoundingClientRect().height - viewport.getBoundingClientRect().height}`,
            onUpdate: syncProgress,
            onRefresh: syncProgress,
          });
          window.addEventListener("wheel", handleWheel, { passive: false });
        })
        .catch((error: unknown) => console.error("Unable to load workflow scrolling", error));
    };

    measureViewport();
    // Content above the section can reflow after the first render.
    const observer = new ResizeObserver(measureViewport);
    observer.observe(viewport);
    if (section.parentElement) observer.observe(section.parentElement);
    const proximity = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        nearWorkflow = true;
        proximity.disconnect();
        syncDesktop();
      },
      { rootMargin: "500px 0px" },
    );
    if (!nearWorkflow) proximity.observe(section);
    desktop.addEventListener("change", syncDesktop);
    syncDesktop();
    return () => {
      disposed = true;
      desktop.removeEventListener("change", syncDesktop);
      observer.disconnect();
      proximity.disconnect();
      removeTrigger();
      section.style.removeProperty("--walk-height");
    };
  }, [stepCount]);

  return {
    sectionRef,
    viewportRef,
    active,
    selectStep(index: number) {
      wheelGesture.current = undefined;
      setActive(index);
      const section = sectionRef.current;
      const viewport = viewportRef.current;
      if (!section || !viewport) return;
      const pinTop = Number.parseFloat(getComputedStyle(viewport).top);
      if (!Number.isFinite(pinTop)) return;

      const bounds = section.getBoundingClientRect();
      const distance = bounds.height - viewport.getBoundingClientRect().height;
      window.scrollTo({
        top: window.scrollY + bounds.top - pinTop + ((index + 0.5) / stepCount) * distance,
        behavior: "instant",
      });
    },
  };
}

function Walkthrough() {
  const { t } = useWebsiteLanguage();
  const { hash } = useLocation();
  const steps = [
    {
      title: t("在会话里发起协作", "Start in chat"),
      text: t(
        "切到「角色模式」或用 @team 发起协作，写明目标和验收标准后发送。",
        "Switch to Role mode or use @team. Send the goal and acceptance criteria.",
      ),
      link: "launch",
      screen: t("会话输入区", "Composer"),
      control: t("会话模式", "Session mode"),
      icon: MessageSquare,
      name: "workflow-start",
      alt: t(
        "会话输入区的模式菜单，提供「对话模式」和「角色模式」",
        "The session mode menu in the composer, showing Single agent and Role mode",
      ),
    },
    {
      title: t("自动或手动分派角色", "Assign roles"),
      text: t(
        "协调者按任务自动选派可用角色。要指定由谁处理，在输入区用 @ 点名。",
        "Let the coordinator pick roles, or type @ to assign work by name.",
      ),
      link: "assign",
      screen: t("角色模式", "Role mode"),
      control: t("@ 选择角色", "@ Mention a role"),
      icon: MessageSquare,
      name: "workflow-assign",
      alt: t(
        "角色模式的 @ 菜单列出工程师和审阅者，输入框底部显示自动协作",
        "Role suggestions for an engineer and a reviewer, with automatic collaboration in the composer",
      ),
    },
    {
      title: t("跟进任务进度", "Track the work"),
      text: t(
        "在会话里点「查看协作」，打开团队执行台，查看各角色的任务状态与等待原因。",
        "Open View Collaboration to see each role’s status and what it’s waiting for.",
      ),
      link: "progress",
      screen: t("团队执行台", "Team console"),
      control: t("角色流水", "Role activity"),
      icon: PanelsTopLeft,
      name: "workflow-progress",
      alt: t(
        "团队执行台显示已完成任务数、执行中的任务和等待复核的原因",
        "The Team console shows overall progress, work in progress, and why review is waiting",
      ),
    },
    {
      title: t("核对交付结果", "Review the handoff"),
      text: t(
        "在「共享交接」查看交接说明、产物和复核记录。需要修改时，回到原会话补充要求。",
        "Check files and review notes in Shared handoffs. Request changes in the original chat.",
      ),
      link: "handoff",
      screen: t("团队执行台", "Team console"),
      control: t("共享交接", "Shared handoffs"),
      icon: PanelsTopLeft,
      name: "workflow-handoff",
      alt: t("共享交接中的文件、交付说明与验收记录", "Files and review notes in Shared handoffs"),
    },
  ] as const;
  const { sectionRef, viewportRef, active, selectStep } = useWalkthroughScroll(steps.length);
  const guide = t("操作指南", "Guide");
  const renderPreview = ({
    title,
    screen,
    control,
    icon: Icon,
    link,
    name,
    alt,
  }: (typeof steps)[number]) => (
    <figure className="walk-preview">
      <figcaption>
        <span className="walk-path">
          <Icon size={16} aria-hidden />
          {screen}
          <ChevronRight size={13} aria-hidden />
          <strong>{control}</strong>
        </span>
        <Link to={`/docs/guide/collaboration#${link}`} aria-label={`${title} · ${guide}`}>
          {guide} <ArrowUpRight size={14} aria-hidden />
        </Link>
      </figcaption>
      <ProductShot
        key={name}
        name={name}
        alt={alt}
        sizes={
          name === "workflow-start" || name === "workflow-assign"
            ? "(max-width: 900px) 200vw, min(135vw, 1680px)"
            : "(max-width: 900px) 100vw, 800px"
        }
      />
    </figure>
  );
  useLayoutEffect(() => {
    if (hash === "#workflow") sectionRef.current?.scrollIntoView({ behavior: "instant" });
  }, [hash, sectionRef]);
  return (
    <section className="home-process" id="workflow" ref={sectionRef} aria-labelledby="walk-title">
      <div className="walk-viewport" ref={viewportRef}>
        <h2 id="walk-title">{t("从分工到交付", "From first brief to final review")}</h2>
        <div className="home-walk">
          <div className="walk-steps">
            <span className="walk-track" aria-hidden>
              <span
                className="walk-progress"
                style={{
                  transform: `scaleY(var(--walk-scroll-progress, ${active / (steps.length - 1)}))`,
                }}
              />
            </span>
            {steps.map((step, index) => (
              <div key={step.name} className="walk-step" data-active={active === index}>
                <span className="walk-number" aria-hidden>
                  {index + 1}
                </span>
                <h3>
                  <Button
                    className="walk-trigger"
                    onClick={() => selectStep(index)}
                    aria-pressed={active === index}
                    aria-controls="walk-detail"
                    aria-describedby={`walk-description-${index}`}
                  >
                    {step.title}
                  </Button>
                  <span className="walk-heading">{step.title}</span>
                </h3>
                <p id={`walk-description-${index}`}>{step.text}</p>
                <div className="walk-inline">{renderPreview(step)}</div>
              </div>
            ))}
          </div>
          <div id="walk-detail" className="walk-stage">
            {renderPreview(steps[active])}
          </div>
        </div>
      </div>
    </section>
  );
}

export default function Home() {
  const { t } = useWebsiteLanguage();
  const { hash } = useLocation();
  if (hash === "#download") return <Navigate to="/download" replace />;
  return (
    <main className="home">
      <HeroParticleWaves>
        <h1>{t("让你的 Agent 一起工作", "One workspace for your agents.")}</h1>
        <p>
          {t(
            "本地运行 Codex、Claude Code 等 Agent。",
            "Run Codex, Claude Code and other agents locally in Lumo.",
          )}{" "}
          <br />
          {t(
            "电脑上分配任务，手机上查看进度。",
            "Assign tasks on your desktop and follow up from your phone.",
          )}
        </p>
        <div className="hero-actions">
          <Button asChild variant="default" size="lg">
            <Link to="/download">
              <Download size={17} />
              {t("下载 Lumo", "Download Lumo")}
            </Link>
          </Button>
          <Button asChild variant="outline" size="lg">
            <Link to="/docs/guide">
              <BookOpen size={17} />
              {t("使用指南", "User guide")}
            </Link>
          </Button>
        </div>
      </HeroParticleWaves>
      <HomeGallery />
      <AgentMarquee />
      <AssistantSection />
      <Walkthrough />
      <section className="home-mobile">
        <div>
          <Smartphone size={30} strokeWidth={1.6} />
          <h2>{t("在手机上接着聊", "Continue the chat on your phone.")}</h2>
          <p>
            {t(
              "手机与桌面端配对后，就能继续对话、查看任务、回应审批。文件和执行环境仍在原来的电脑上。",
              "Pair your phone to continue a thread, check a task or approve a request. Your files stay on the computer running the job.",
            )}
          </p>
          <Button asChild variant="default" size="lg">
            <Link to="/connect">
              {t("连接手机", "Connect your phone")}
              <ArrowRight size={17} />
            </Link>
          </Button>
        </div>
        <div className="phone-stage">
          <ProductShot
            name="mobile"
            alt={t(
              "手机上的销售统计会话，包含数据分析师的回复和分地区统计结果",
              "An analyst’s reply with sales by region in a Lumo mobile conversation",
            )}
          />
        </div>
      </section>
      <section className="home-open">
        <h2>{t("开源，也为扩展而生", "Open source and extensible")}</h2>
        <SpotlightCard className="open-links">
          {publicMarketplace && (
            <Link to="/plugins">
              {t("浏览插件市场", "Browse plugins")}
              <ArrowRight />
            </Link>
          )}
          {publicPlatformFeatures && (
            <Link to="/docs/plugins">
              {t("开发你的插件", "Build a plugin")}
              <ArrowRight />
            </Link>
          )}
          <a href={repository} target="_blank" rel="noreferrer">
            {t("在 GitHub 查看源码", "View source on GitHub")}
            <ArrowUpRight />
          </a>
        </SpotlightCard>
      </section>
    </main>
  );
}
