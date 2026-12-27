import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function verifyMobileComposerViewport(page, screenshot) {
  const input = page.getByRole("textbox", { name: "任务消息", exact: true });
  await input.fill("键盘弹出时继续输入");
  const dock = page.getByTestId("mobile-composer-dock");
  const initial = await dock.boundingBox();
  const viewport = page.viewportSize();
  const width = viewport.width;
  const height = Math.min(340, viewport.height - 130);
  const top = Math.min(122, viewport.height - height);
  try {
    await page.evaluate((height) => {
      Object.defineProperty(visualViewport, "height", { configurable: true, value: height });
      visualViewport.dispatchEvent(new Event("resize"));
    }, height);
    await page.waitForFunction(
      (height) =>
        document.querySelector('[data-testid="mobile-composer-dock"]').getBoundingClientRect()
          .bottom <= height,
      height,
    );
    await page.evaluate((top) => {
      Object.defineProperty(visualViewport, "offsetTop", { configurable: true, value: top });
      visualViewport.dispatchEvent(new Event("scroll"));
    }, top);
    await page.waitForFunction((bottom) => {
      const dock = document.querySelector('[data-testid="mobile-composer-dock"]');
      const edge = dock.getBoundingClientRect().bottom;
      return edge > bottom - 28 && edge <= bottom;
    }, height + top);
    for (const control of [input, page.getByRole("button", { name: "发送消息", exact: true })]) {
      const bounds = await control.boundingBox();
      assert.ok(bounds.y >= top && bounds.y + bounds.height <= top + height);
    }
    assert.equal(await input.inputValue(), "键盘弹出时继续输入");
    assert.equal(await input.evaluate((node) => document.activeElement === node), true);
    assert.equal(await page.evaluate(() => scrollY), 0);
    if (screenshot)
      await page.screenshot({ path: screenshot, clip: { x: 0, y: top, width, height } });
  } finally {
    await input.evaluate((node) => {
      node.blur();
      delete visualViewport.height;
      delete visualViewport.offsetTop;
      visualViewport.dispatchEvent(new Event("resize"));
    });
  }
  await page.waitForFunction(
    (bottom) =>
      Math.abs(
        document.querySelector('[data-testid="mobile-composer-dock"]').getBoundingClientRect()
          .bottom - bottom,
      ) < 2,
    initial.y + initial.height,
  );
  assert.equal(await input.inputValue(), "键盘弹出时继续输入");
  await input.fill("");
  await input.blur();
  console.log(
    "PASS: viewport resize and Safari-style panning keep the focused composer and send button visible, with draft and position restored",
  );
}

// Exercise the real exported mobile app. A shrinking visual viewport models an
// iOS keyboard without changing the layout viewport, as on the supplied video.
export async function verifyMobileSearchNavigation(page) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForTimeout(50);
  const searchPage = page.getByTestId("mobile-search-page");
  const waitClosed = () =>
    page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="mobile-search-page"]')
          ?.getAttribute("data-search-state") === "closed",
    );
  const drawer = page.getByRole("dialog", { name: "会话列表", exact: true });
  const search = page.getByRole("textbox", { name: "搜索会话", exact: true });
  await search.waitFor();
  assert.ok(
    Number(await search.evaluate((node) => getComputedStyle(node).fontSize.replace("px", ""))) >=
      16,
    "Safari form focus must not trigger text zoom",
  );
  await page.waitForFunction(
    () =>
      Math.abs(
        document.querySelector('[data-testid="mobile-search-page"]').getBoundingClientRect().left,
      ) < 1,
  );
  await page.evaluate(() => {
    window.__retainedSearch = document.querySelector('[data-testid="mobile-search-page"]');
  });
  const before = await page.evaluate(() => ({
    height: document.documentElement.clientHeight,
    x: scrollX,
    y: scrollY,
  }));
  await page.evaluate(() => {
    const viewport = window.visualViewport;
    window.__originalVisualHeight = Object.getOwnPropertyDescriptor(viewport, "height");
    window.__setKeyboardHeight = (height) => {
      Object.defineProperty(viewport, "height", {
        configurable: true,
        get: () => height,
      });
      viewport.dispatchEvent(new Event("resize"));
    };
    window.__setKeyboardHeight(440);
  });
  await page.waitForTimeout(60);
  assert.ok(
    Math.abs((await searchPage.boundingBox()).height - before.height) < 2,
    "search shell stays full height with keyboard",
  );
  await page.evaluate(() => {
    window.__searchFrames = [];
    window.__watchSearch = true;
    const tick = () => {
      if (!window.__watchSearch) return;
      const drawer = document.querySelector('[aria-label="会话列表"]');
      const panel = document.querySelector('[data-testid="mobile-search-page"]');
      const rect = drawer?.getBoundingClientRect(),
        p = panel?.getBoundingClientRect();
      window.__searchFrames.push({
        drawerHeight: rect?.height,
        drawerTop: rect?.top,
        searchX: p?.left,
        searchWidth: p?.width,
        focused: document.activeElement?.getAttribute("aria-label"),
      });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.getByRole("button", { name: "取消搜索", exact: true }).click();
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="mobile-search-page"]').getBoundingClientRect().left >
      180,
  );
  const returnPaint = await page.screenshot({
    clip: { x: 8, y: 12, width: 140, height: 700 },
  });
  await page.waitForTimeout(15);
  await page.evaluate(() => window.__setKeyboardHeight(560));
  await page.waitForTimeout(70);
  await page.evaluate(() => window.__setKeyboardHeight(690));
  await page.waitForTimeout(70);
  await page.evaluate((height) => window.__setKeyboardHeight(height), before.height);
  await waitClosed();
  await drawer.waitFor();
  const settledPaint = await page.screenshot({
    clip: { x: 8, y: 12, width: 140, height: 700 },
  });
  assert.ok(
    returnPaint.equals(settledPaint),
    "exposed session list pixels must remain unchanged across the final search-layer handoff",
  );
  assert.ok(
    await page.evaluate(
      () =>
        !document
          .querySelector('[data-testid="mobile-search-page"]')
          .contains(document.activeElement),
    ),
    "focus must leave the closed search layer",
  );
  assert.ok(
    await page.evaluate(() => {
      const node = document.querySelector('[data-testid="mobile-search-page"]');
      node.querySelector("input").focus();
      return node.inert && !node.contains(document.activeElement);
    }),
    "retained off-screen controls must not receive focus or reopen the keyboard",
  );
  assert.ok(
    await page.evaluate(() =>
      ["hidden", "clip"].includes(
        getComputedStyle(document.querySelector('[data-testid="mobile-search-page"]').parentElement)
          .overflow,
      ),
    ),
    "navigation pages must remain clipped to one surface",
  );
  const frames = await page.evaluate(() => {
    window.__watchSearch = false;
    return window.__searchFrames;
  });
  const report = process.env.LUMO_SEARCH_REPORT || "work/mobile-search-20261115/geometry.json";
  await mkdir(dirname(report), { recursive: true });
  await writeFile(report, JSON.stringify({ frames }, null, 2));
  assert.ok(frames.length > 3);
  assert.ok(
    await page.evaluate(
      () =>
        document.querySelector('[data-testid="mobile-search-page"]') === window.__retainedSearch,
    ),
    "return must retain the same painted search layer",
  );
  assert.ok(
    frames.every(
      (row) => Math.abs(row.drawerHeight - before.height) < 2 && Math.abs(row.drawerTop) < 2,
    ),
    "returning drawer must never render at keyboard height",
  );
  assert.ok(
    frames.some((row) => row.searchX > 4 && row.searchX < row.searchWidth - 4),
    "search must slide out horizontally",
  );
  assert.ok(
    frames.filter((row) => row.searchX > 0).every((row) => row.focused !== "搜索会话"),
    "search input blurs before return animation",
  );
  assert.ok(
    frames.every((row) => !row.searchWidth || Math.abs(row.searchWidth - 393) < 2),
    "page must translate without scaling",
  );
  assert.deepEqual(
    await page.evaluate(() => ({ x: scrollX, y: scrollY })),
    { x: before.x, y: before.y },
    "focusing incoming search must not scroll the document",
  );
  // Repeated entry should reuse the same drawer, preserving its scroll position.
  await page.evaluate(() => {
    const root = document.querySelector('[aria-label="会话列表"]');
    const list = [...root.querySelectorAll("div")].find(
      (node) =>
        getComputedStyle(node).overflowY === "auto" ||
        getComputedStyle(node).overflowY === "scroll",
    );
    if (list) {
      list.scrollTop = 30;
      window.__searchDrawerScroll = list;
      window.__searchScrollBefore = list.scrollTop;
    }
    window.__searchEntry = [];
    window.__watchEntry = true;
    const tick = () => {
      if (!window.__watchEntry) return;
      const panel = document.querySelector('[data-testid="mobile-search-page"]');
      if (panel) {
        const r = panel.getBoundingClientRect();
        window.__searchEntry.push({
          x: r.left,
          width: r.width,
          focused: panel.contains(document.activeElement),
        });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.getByRole("button", { name: "搜索会话", exact: true }).click();
  await search.waitFor();
  await page.waitForTimeout(300);
  const entry = await page.evaluate(() => {
    window.__watchEntry = false;
    return window.__searchEntry;
  });
  assert.ok(
    entry.some((row) => row.x > 4 && row.x < row.width - 4),
    "search must push in from the right",
  );
  assert.ok(
    entry.every((row) => Math.abs(row.width - 393) < 2),
    "incoming page never scales",
  );
  assert.ok(
    entry.filter((row) => row.x > 1).every((row) => !row.focused),
    "incoming input must not focus until push finishes",
  );
  await page.goBack();
  await waitClosed();
  await drawer.waitFor();
  assert.ok(
    await page.evaluate(
      () =>
        !window.__searchDrawerScroll ||
        window.__searchDrawerScroll.scrollTop === window.__searchScrollBefore,
    ),
    "drawer scroll survives navigation",
  );
  // Reduced motion keeps the same cancel/reopen navigation contract.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("button", { name: "搜索会话", exact: true }).click();
  await search.waitFor();
  await page.getByRole("button", { name: "取消搜索", exact: true }).click();
  await waitClosed();
  await drawer.waitFor();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.getByRole("button", { name: "搜索会话", exact: true }).click();
  await search.waitFor();
  await page.evaluate(() => {
    const viewport = window.visualViewport;
    if (window.__originalVisualHeight)
      Object.defineProperty(viewport, "height", window.__originalVisualHeight);
    else delete viewport.height;
    viewport.dispatchEvent(new Event("resize"));
  });
  console.log(
    "PASS: search push/pop without scaling, 16px focus, stable full-height drawer through keyboard resize, blur before return, browser back, retained list scroll and reduced motion",
  );
  return {
    passed: true,
    keyboardFrames: frames.length,
    entryFrames: entry.length,
  };
}
