import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from "@lumo/web-shared/primitives";
import { useResolvedTheme } from "@lumo/web-shared/theme";
import {
  ArrowUpRight,
  Columns3,
  Laptop,
  MonitorSmartphone,
  PanelsTopLeft,
  Pause,
  Play,
  Sparkles,
  Users,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useWebsiteLanguage } from "./language";
import { ProductShot, type ShotName } from "./ProductShot";

type Copy = readonly [zh: string, en: string];
type Scene = {
  shot: ShotName;
  alt: Copy;
};
const sceneDuration = 4500;
const sceneLoadTimeout = 12_000;

const features = [
  {
    id: "workbench",
    title: ["工作台", "Workbench"],
    compact: ["工作台", "Desk"],
    icon: Laptop,
    path: "workbench#files",
    scenes: [
      {
        shot: "workbench-preview",
        alt: [
          "Lumo 工作台中的项目会话与右侧发布清单预览",
          "A project conversation in Lumo with the release checklist open on the right",
        ],
      },
      {
        shot: "workbench",
        alt: [
          "工作台中的项目列表、协作回复和会话输入框",
          "The project list, team replies, and chat composer in the workbench",
        ],
      },
    ],
  },
  {
    id: "assistant",
    title: ["Lumo 管家", "Lumo Assistant"],
    compact: ["管家", "Lumo"],
    icon: Sparkles,
    path: "butler",
    scenes: [
      {
        shot: "butler-work",
        alt: ["Lumo 管家会话与角色分派的活动进度", "The Assistant conversation and delegated work"],
      },
      {
        shot: "butler",
        alt: [
          "管家欢迎页中的快速开始卡片与未发送的任务草稿",
          "The Assistant welcome screen with starter prompts and an unsent draft",
        ],
      },
    ],
  },
  {
    id: "team",
    title: ["团队执行台", "Team console"],
    compact: ["团队", "Team"],
    icon: PanelsTopLeft,
    path: "collaboration",
    scenes: [
      {
        shot: "team-console",
        alt: ["Lumo 团队执行台显示参与角色和分工", "Role activity in the Lumo team console"],
      },
      {
        shot: "handoffs",
        alt: [
          "同一次协作在团队执行台中的共享交接记录",
          "Shared handoffs from the same run in the team console",
        ],
      },
    ],
  },
  {
    id: "tasks",
    title: ["任务看板", "Task board"],
    compact: ["任务", "Tasks"],
    icon: Columns3,
    path: "tasks",
    scenes: [
      {
        shot: "task-board",
        alt: ["任务看板按进度分栏展示示例任务", "Tasks grouped by status on the task board"],
      },
      {
        shot: "new-task",
        alt: [
          "任务看板上的新建任务表单，包含任务名称、说明和执行器",
          "The task board with its new task form for the name, description, and executor",
        ],
      },
    ],
  },
  {
    id: "roles",
    title: ["角色配置", "Team roles"],
    compact: ["角色", "Roles"],
    icon: Users,
    path: "roles",
    scenes: [
      {
        shot: "roles",
        alt: ["团队角色列表及职责设置", "Team roles and responsibilities in settings"],
      },
      {
        shot: "workflow-assign",
        alt: [
          "会话输入区的 @ 菜单中显示可分派的角色",
          "The @ menu in the chat composer showing roles available for assignment",
        ],
      },
    ],
  },
  {
    id: "mobile",
    title: ["移动连接", "Mobile access"],
    compact: ["手机", "Mobile"],
    icon: MonitorSmartphone,
    path: "mobile",
    scenes: [
      {
        shot: "device-pairing",
        alt: ["设备与协作中的配对入口", "Mobile pairing in desktop device settings"],
      },
      {
        shot: "pairing",
        alt: ["移动端连接管理中的扫码连接入口", "The QR scanning entry in mobile connections"],
      },
      {
        shot: "mobile",
        alt: [
          "已配对的移动端会话，显示分析师回复和生成的 JSON 结果",
          "A paired mobile chat showing the analyst’s reply and the resulting JSON",
        ],
      },
    ],
  },
] as const satisfies ReadonlyArray<{
  id: string;
  title: Copy;
  compact: Copy;
  icon: typeof Laptop;
  path: string;
  scenes: readonly Scene[];
}>;

export function HomeGallery() {
  const { locale, t } = useWebsiteLanguage();
  const theme = useResolvedTheme();
  const gallery = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const screenId = useId();
  const [selection, setSelection] = useState({ feature: 0, scene: 0 });
  const [visible, setVisible] = useState(false);
  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  const [reducedMotion, setReducedMotion] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const [playback, setPlayback] = useState<boolean>();
  const [settled, setSettled] = useState<string>();
  const feature = features[selection.feature];
  const scene: Scene = feature.scenes[selection.scene];
  const sceneKey = `${scene.shot}-${locale}-${theme}`;
  const playing = playback ?? !reducedMotion;
  const portrait = scene.shot === "pairing" || scene.shot === "mobile";
  const progress = (selection.feature + 1) / features.length;
  const playbackLabel = playing ? t("暂停演示", "Pause preview") : t("播放演示", "Play preview");

  useEffect(() => {
    const element = preview.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(entry.intersectionRatio >= 0.25),
      { threshold: 0.25 },
    );
    observer.observe(element);
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const syncMotion = () => setReducedMotion(motion.matches);
    const syncVisibility = () => setPageVisible(!document.hidden);
    motion.addEventListener("change", syncMotion);
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      observer.disconnect();
      motion.removeEventListener("change", syncMotion);
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, []);

  useEffect(() => {
    if (!playing || !visible || !pageVisible) return;
    // A stalled image must not hold up the rest of the tour.
    const delay = settled === sceneKey ? sceneDuration : sceneLoadTimeout;
    const timer = window.setTimeout(() => {
      setSelection(({ feature, scene }) =>
        scene + 1 < features[feature].scenes.length
          ? { feature, scene: scene + 1 }
          : { feature: (feature + 1) % features.length, scene: 0 },
      );
    }, delay);
    return () => window.clearTimeout(timer);
  }, [pageVisible, playing, sceneKey, settled, visible]);

  const scrollToGallery = () => {
    gallery.current?.scrollIntoView({
      block: "start",
      behavior: reducedMotion ? "instant" : "smooth",
    });
  };

  return (
    <Tabs
      ref={gallery}
      value={feature.id}
      onValueChange={(id) =>
        setSelection({ feature: features.findIndex((item) => item.id === id), scene: 0 })
      }
      className="home-gallery"
    >
      <div className="gallery-navigation">
        <TabsList
          aria-label={t("工作台实拍", "Workbench screenshots")}
          onFocus={({ target, currentTarget, relatedTarget }) => {
            if (!target.matches(":focus-visible")) return;
            setPlayback(false);
            if (currentTarget.contains(relatedTarget)) scrollToGallery();
          }}
        >
          {features.map(({ id, icon: Icon, title, compact }) => (
            <TabsTrigger
              key={id}
              value={id}
              aria-label={t(title[0], title[1])}
              onClick={scrollToGallery}
            >
              <Icon size={16} aria-hidden />
              <span>{t(title[0], title[1])}</span>
              <span className="gallery-compact">{t(compact[0], compact[1])}</span>
            </TabsTrigger>
          ))}
        </TabsList>
        <div className="gallery-progress" aria-hidden>
          <span style={{ transform: `scaleX(${progress})` }} />
        </div>
      </div>
      <div className="gallery-landscape" ref={preview}>
        <Button
          className="gallery-playback"
          type="button"
          aria-label={playbackLabel}
          title={playbackLabel}
          aria-controls={screenId}
          size="icon"
          onClick={() => setPlayback(!playing)}
        >
          {playing ? <Pause size={15} aria-hidden /> : <Play size={15} aria-hidden />}
        </Button>
        {features.map(({ id, title, path }) => (
          <TabsContent
            key={id}
            value={id}
            onFocus={({ target }) => {
              if (target.matches(":focus-visible")) setPlayback(false);
            }}
          >
            {id === feature.id && (
              <>
                <div
                  key={scene.shot}
                  id={screenId}
                  className="gallery-screen"
                  data-portrait={portrait || undefined}
                >
                  <ProductShot
                    name={scene.shot}
                    alt={t(...scene.alt)}
                    eager={scene.shot === "workbench-preview"}
                    loading={visible ? "eager" : "lazy"}
                    sizes={
                      portrait
                        ? "(max-width: 660px) max(132px, 26vw), min(340px, max(112px, calc(46.2svh - 125px)))"
                        : "(max-width: 660px) 84vw, min(84vw, 1120px, max(369px, calc(153.5svh - 414px)))"
                    }
                    onSettled={() => setSettled(sceneKey)}
                  />
                </div>
                <Link to={"/docs/guide/" + path}>
                  {t("了解", "Explore ")}
                  {t(title[0], title[1])} <ArrowUpRight size={14} aria-hidden="true" />
                </Link>
              </>
            )}
          </TabsContent>
        ))}
      </div>
    </Tabs>
  );
}
