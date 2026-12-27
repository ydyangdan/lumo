import { common, createLowlight } from "lowlight";

const highlighter = createLowlight(common);
const aliases = {
  cjs: "javascript",
  mjs: "javascript",
  jsx: "javascript",
  tsx: "typescript",
  "c++": "cpp",
  "c#": "csharp",
  zsh: "bash",
  shellscript: "bash",
} as const;
const labels: Record<string, string> = {
  js: "JavaScript",
  javascript: "JavaScript",
  ts: "TypeScript",
  typescript: "TypeScript",
  python: "Python",
  py: "Python",
  rust: "Rust",
  rs: "Rust",
  go: "Go",
  java: "Java",
  bash: "Bash",
  sh: "Shell",
  shell: "Shell",
  markdown: "Markdown",
  md: "Markdown",
  cpp: "C++",
  csharp: "C#",
};

export function codeLanguageLabel(info: string) {
  const language = info.trim().split(/\s+/, 1)[0].toLowerCase();
  return Object.hasOwn(labels, language) ? labels[language] : language.slice(0, 32).toUpperCase();
}

export const codeColors = {
  comment: "#647081",
  keyword: "#864997",
  string: "#267348",
  number: "#9d4a24",
  name: "#245c9c",
  property: "#8b580e",
  removed: "#a53b45",
};
type Tone = keyof typeof codeColors;
const tones: Record<string, Tone> = {
  comment: "comment",
  quote: "comment",
  keyword: "keyword",
  meta: "keyword",
  selector: "keyword",
  string: "string",
  regexp: "string",
  addition: "string",
  number: "number",
  literal: "number",
  symbol: "number",
  title: "name",
  name: "name",
  type: "name",
  built_in: "name",
  attr: "property",
  attribute: "property",
  property: "property",
  variable: "property",
  deletion: "removed",
};
type CodeChunk = { text: string; tone?: Tone };
type HighlightNode = ReturnType<typeof highlighter.highlight>["children"][number];

export function highlightCode(source: string, info: string) {
  const name = info.trim().split(/\s+/, 1)[0].toLowerCase();
  const language = Object.hasOwn(aliases, name) ? aliases[name as keyof typeof aliases] : name;
  // Very large tool output stays selectable without creating thousands of views.
  if (!language || source.length > 20_000 || !highlighter.registered(language)) return undefined;
  const chunks: CodeChunk[] = [];
  const visit = (node: HighlightNode, inherited?: Tone) => {
    if (node.type === "text") {
      const previous = chunks.at(-1);
      if (previous && previous.tone === inherited) previous.text += node.value;
      else chunks.push({ text: node.value, tone: inherited });
    } else if (node.type === "element") {
      const className = node.properties.className;
      const name = Array.isArray(className) ? String(className[0]).replace(/^hljs-/, "") : "";
      const tone = Object.hasOwn(tones, name) ? tones[name] : inherited;
      node.children.forEach((child) => visit(child, tone));
    }
  };
  try {
    highlighter.highlight(language, source).children.forEach((node) => visit(node));
    return chunks.length <= 2_000 ? chunks : undefined;
  } catch {
    return undefined;
  }
}
