import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { CollaborationSummary } from "../src/components/CollaborationSummary";
import { setLanguagePreference } from "../src/lib/i18n";
import type { Session, TeamRun } from "../src/lib/types";

afterEach(() => setLanguagePreference("system"));

function summary(status: TeamRun["status"], detail: string, waitingReason?: string) {
  const session = {
    messages: [
      { id: "work", blocks: [{ type: "text", text: "Result 1081" }] },
      { id: "review", blocks: [{ type: "text", text: "<lumo-team>hidden</lumo-team>" }] },
    ],
    teamRun: {
      status,
      detail,
      tasks: [
        { id: "a", messageId: "work", title: "Calculate", status: "completed" },
        { id: "b", messageId: "review", title: "Review", status: "completed", waitingReason },
      ],
    },
  } as Session;
  return renderToStaticMarkup(createElement(CollaborationSummary, { session }));
}

test.each([
  ["zh-CN", "等待补充"],
  ["en", "Waiting for input"],
] as const)("shows the run's reason after a control-only review in %s", async (locale, label) => {
  await setLanguagePreference(locale);
  const html = summary("waiting", "Provide timing evidence.\n<lumo-team>hidden</lumo-team>");
  expect(html).toContain(label);
  expect(html).toContain("Provide timing evidence.");
  expect(html).toContain("Result 1081");
  expect(html).not.toContain("hidden");
});

test("does not duplicate a task's reason or reveal control-only details", () => {
  expect(summary("waiting", "Need evidence", "Need evidence").split("Need evidence")).toHaveLength(
    2,
  );
  expect(summary("waiting", "<lumo-team>hidden")).not.toContain("hidden");
});

test.each(["active", "complete", "paused", "error"] as const)(
  "ignores stale waiting details when the run is %s",
  (status) => expect(summary(status, "Prior blocker")).not.toContain("Prior blocker"),
);
