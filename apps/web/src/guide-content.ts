export const guideRoot = "/docs/guide";

export const guideGroups = [
  {
    name: ["快速入门", "Get started"],
    chapters: ["install", "first-task"],
  },
  {
    name: ["日常工作", "Everyday work"],
    chapters: ["workbench", "tasks", "butler", "sharing", "automation"],
  },
  {
    name: ["协作与设备", "Collaboration and devices"],
    chapters: [
      "roles",
      "collaboration",
      "mobile",
      "remote-work",
      "multi-computer",
      "remote-desktop",
    ],
  },
  {
    name: ["扩展与接入", "Extensions and connections"],
    chapters: ["plugins", "agents", "models", "a2a"],
  },
  {
    name: ["场景与排查", "Walkthroughs and help"],
    chapters: ["recipes", "troubleshooting"],
  },
] as const;

const legacyChapters = [
  "install",
  "workbench",
  "butler",
  "collaboration",
  "models",
  "workbench#memory",
  "workbench#files",
  "workbench#office",
  "plugins#code",
  "multi-computer",
  "automation#workflows",
  "plugins",
];

export const developerRoot = "/docs/plugins";
type Locale = "zh-CN" | "en";
type Group = { name: readonly [string, string]; chapters: readonly string[] };

export interface Guide {
  title: string;
  root: string;
  groups: readonly Group[];
  chapters: Map<string, GuideChapter>;
  sourceURL: string;
}

export function legacyChapter(guide: Guide, hash: string) {
  const match = /^#section-(\d+)$/.exec(hash);
  if (!match) return;
  if (guide.root === developerRoot) {
    const chapter = [...guide.chapters.values()].find((page) =>
      page.sections.some((section) => section.id === hash.slice(1)),
    );
    if (chapter?.id) return chapter.path + hash;
    return;
  }
  const destination = legacyChapters[Number(match[1])];
  if (destination && guide.chapters.has(destination.split("#", 1)[0]))
    return guideRoot + "/" + destination;
}

interface GuideSection {
  id: string;
  title: string;
  body: string;
  nested: boolean;
}

export interface GuideChapter {
  id: string;
  path: string;
  title: string;
  summary: string;
  keywords: string;
  markdown: string;
  sections: GuideSection[];
}

function page(
  root: string,
  id: string,
  title: string,
  source: string,
  keywords = "",
): GuideChapter {
  // Assign anchors from the same headings the renderer reads. Source markers never
  // appear in the article, its search results, or the clipboard.
  const headings = [...source.matchAll(/^(##|###) (.+?) <!-- ([a-z0-9-]+) -->$/gm)];
  const markdown = source.replace(/^(###? .+?) <!-- [a-z0-9-]+ -->$/gm, "$1");
  return {
    id,
    title,
    markdown,
    keywords,
    path: id ? root + "/" + id : root,
    summary: plainText(markdown.split("\n\n")[0]),
    sections: headings.map((heading, index) => ({
      id: heading[3],
      title: heading[2],
      nested: heading[1] === "###",
      body: source.slice(heading.index + heading[0].length, headings[index + 1]?.index),
    })),
  };
}

const repo = "https://github.com/bubugx/lumo/blob/main/";

const quickLinks = {
  "zh-CN": `
![Lumo 桌面工作台中的协作会话](assets/user-guide/workbench.webp)

## 第一次使用 <!-- get-started -->

1. [安装并连接 Agent](/docs/guide/install)，确认本机已有的账号和模型。
2. [完成第一个任务](/docs/guide/first-task)，把活动安排整理成待办清单。
3. [打开交付文件](/docs/guide/workbench#files)，在同一会话里提出修改。

## 继续探索 <!-- explore -->

- [跟着场景做](/docs/guide/recipes)，尝试让管家整理会议纪要或按周生成报告。
- [连接手机或平板](/docs/guide/mobile)，离开电脑时也能查看进度、处理审批。
- [排查常见问题](/docs/guide/troubleshooting)，检查模型、任务或设备连接。`,
  en: `
![A team conversation in the Lumo workbench](assets/user-guide/workbench.webp)

## Get started <!-- get-started -->

1. [Install Lumo and connect an agent](/docs/guide/install) with your existing account and model.
2. [Run your first task](/docs/guide/first-task) and turn an event schedule into a checklist.
3. [Review the file](/docs/guide/workbench#files) and ask for edits in the same conversation.

## Explore further <!-- explore -->

- [Follow a walkthrough](/docs/guide/recipes) to organize meeting notes or schedule weekly reports.
- [Connect a phone or tablet](/docs/guide/mobile) to review progress and approve requests away from your computer.
- [Troubleshoot a problem](/docs/guide/troubleshooting) with a model, task, or device.`,
};

export function parseGuide(source: string, locale: Locale): Guide {
  const [overview, ...parts] = source.split(/^<!-- chapter: ([a-z0-9-]+) -->\n/gm);
  const [heading, ...intro] = overview.trim().split("\n");
  const title = heading.replace(/^# /, "");
  const chapters = new Map<string, GuideChapter>();
  chapters.set("", page(guideRoot, "", title, intro.join("\n").trim() + "\n" + quickLinks[locale]));
  for (let i = 0; i < parts.length; i += 2) {
    const [titleLine, keywordLine, ...lines] = parts[i + 1].trim().split("\n");
    const id = parts[i];
    let body = lines
      .join("\n")
      .trim()
      .replace(/^### /gm, "## ")
      .replace(/，右侧是实际文件的预览|。图中为演示配置/, "");
    if (id === "tasks") {
      body = body.replace(/^(## .+ <!-- create -->)$/m, "$1\n\n![](new-task.webp)");
    }
    chapters.set(
      id,
      page(
        guideRoot,
        id,
        titleLine.slice(3),
        body,
        keywordLine.match(/^<!-- keywords: (.+) -->$/)?.[1],
      ),
    );
  }
  return {
    root: guideRoot,
    title,
    chapters,
    groups: guideGroups,
    sourceURL:
      repo + (locale === "en" ? "apps/web/src/guides/user-guide.en.md" : "docs/user-guide.md"),
  };
}

// The two developer manuals share the original #section-N sequence. Keep those
// identifiers stable while organizing related API topics into shorter pages.
const developerPages = [
  [
    "quickstart",
    "创建第一个插件",
    "Build your first plugin",
    [1, 2],
    "这个插件会把目标整理成一份聊天草稿。先创建三个文件，再到 Lumo 中加载本地插件并检查输入框。",
    "Turn a goal into a chat draft. Create three files, load the local plugin in Lumo, and check the composer.",
  ],
  [
    "panels",
    "界面与主题",
    "Panels and themes",
    [3, 8, 9],
    "为插件选择合适的展示位置，让面板跟随 Lumo 的明暗主题和窗口宽度。",
    "Choose where your panel opens and adapt it to the current theme and available space.",
  ],
  [
    "host",
    "宿主 API",
    "Host APIs",
    [4],
    "插件通过宿主调用桌面端能力。先在清单中声明所需权限，再选择调用方法并处理返回结果。",
    "Use the host to access desktop features. Declare the permissions in your manifest, choose a method, and handle the response.",
  ],
  [
    "data",
    "项目文件、会话与存储",
    "Files, chats, and storage",
    [5, 6, 7],
    "从当前项目读取资料，将结果写入聊天草稿，或保存在插件自己的存储空间。",
    "Read the current project, add a draft to a chat, or save a result in the plugin’s own storage.",
  ],
  [
    "agent-tools",
    "Agent 工具与网关",
    "Agent tools and gateway",
    [20, 26],
    "在清单中声明可供 Agent 使用的工具，并通过统一网关发现和调用其他工具。",
    "Declare tools for agents in the manifest. Use the gateway to discover and invoke other tools.",
  ],
  [
    "design",
    "Figma 与设计引用",
    "Figma and design references",
    [18, 19],
    "读取 Figma 设计稿，把选中的节点作为设计引用交给 Agent。",
    "Read a Figma document and pass selected nodes to an agent as design references.",
  ],
  [
    "workspace",
    "工作台服务",
    "Workbench services",
    [17, 21, 22, 23, 24],
    "查询执行记录、关联项目需求，或在插件中接入协作视图和文档编辑器。",
    "Read execution records, link requirements to projects, and integrate collaboration views or a document editor.",
  ],
  [
    "debug",
    "生命周期与调试",
    "Lifecycle and debugging",
    [10, 11, 25],
    "了解插件何时加载、何时释放，并排查面板空白或宿主调用失败的原因。",
    "Check when a plugin loads and unloads, and diagnose a blank panel or a failed host call.",
  ],
  [
    "examples",
    "知识空间示例",
    "Knowledge Space example",
    [13, 16],
    "以仓库里的知识空间插件为例，查看文件结构，在本地构建并加载插件。",
    "Explore the Knowledge Space source in the repository, then build and load the plugin locally.",
  ],
  [
    "publish",
    "打包与发布",
    "Packaging and publishing",
    [12, 14, 15],
    "在桌面端验收插件，检查 npm 包的内容，再从[开发者控制台](/console)提交具体版本。",
    "Test your plugin in the desktop app, inspect the npm package, and submit the exact version in the [developer console](/console).",
  ],
] as const;

export function parseDeveloperGuide(source: string, locale: Locale): Guide {
  const [overview, ...parts] = source.trim().split(/^## /gm);
  const [heading, ...intro] = overview.trim().split("\n");
  const title = heading.slice(2);
  const sections = parts.map((part, index) => {
    let subindex = 0;
    return part
      .trim()
      .replace(/^(?:\d+\. )?(.+)/, "## $1 <!-- section-" + index + " -->")
      .replace(
        /^### (.+)$/gm,
        (_, label) => `### ${label} <!-- section-${index}-${subindex++} -->`,
      );
  });
  const chapters = new Map<string, GuideChapter>();
  const more =
    locale === "en"
      ? "[Create your first plugin](/docs/plugins/quickstart) with a manifest, an HTML panel, and a JavaScript entry point."
      : "用一份清单、一个 HTML 面板和一个 JavaScript 入口，[创建第一个插件](/docs/plugins/quickstart)。";
  chapters.set(
    "",
    page(developerRoot, "", title, [intro.join("\n").trim(), more, sections[0]].join("\n\n")),
  );
  for (const [id, zh, en, indices, zhIntro, enIntro] of developerPages) {
    const body = [
      locale === "en" ? enIntro : zhIntro,
      ...indices.map((index) => sections[index]),
    ].join("\n\n");
    chapters.set(id, page(developerRoot, id, locale === "en" ? en : zh, body));
  }
  return {
    title,
    root: developerRoot,
    chapters,
    sourceURL:
      repo + (locale === "en" ? "apps/web/src/guides/plugin-api.en.md" : "docs/plugin-api.md"),
    groups: [
      { name: ["开发入门", "Get started"], chapters: ["quickstart", "panels"] },
      {
        name: ["接口与服务", "API reference"],
        chapters: ["host", "data", "agent-tools", "design", "workspace"],
      },
      { name: ["测试与分发", "Test and distribute"], chapters: ["debug", "examples", "publish"] },
    ],
  };
}

function plainText(markdown: string) {
  return markdown
    .replace(/^[ \t]*\[?!\[.*(?:\n[ \t]*\n\*[^*\n]+\*)?/gm, "")
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s*(?:>\s*)?(?:\d+\.\s+|[-*]\s+|#+\s+)?/gm, "")
    .replace(/[*`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalize(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

export function createGuideIndex(chapters: GuideChapter[]) {
  return chapters.flatMap((chapter) =>
    [{ id: undefined, title: chapter.title, body: chapter.summary }, ...chapter.sections].map(
      (section) => {
        const excerpt = plainText(section.body);
        return {
          path: chapter.path + (section.id ? "#" + section.id : ""),
          title: section.title,
          chapter: section.id ? chapter.title : undefined,
          excerpt,
          titleText: normalize(section.title),
          keywordText: section.id ? "" : normalize(chapter.keywords),
          bodyText: normalize(excerpt),
        };
      },
    ),
  );
}

export function searchGuide(index: ReturnType<typeof createGuideIndex>, query: string) {
  const phrase = normalize(query);
  if (!phrase) return [];
  const terms = query.split(/\s+/).map(normalize).filter(Boolean);
  return index
    .map((entry) => {
      const fullText = entry.titleText + entry.keywordText + entry.bodyText;
      const score = !terms.every((term) => fullText.includes(term))
        ? 0
        : entry.titleText.includes(phrase)
          ? 4
          : entry.keywordText.includes(phrase)
            ? 3
            : entry.bodyText.includes(phrase)
              ? 2
              : 1;
      return { ...entry, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
}
