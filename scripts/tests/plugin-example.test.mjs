import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

/**
 * The plugin guide's three-file example (docs/plugin-api.md section 2) is the
 * first thing a new plugin author copies. Extract the manifest, panel, and
 * entry script straight from the guide so the documented example cannot drift
 * away from the plugin contract or from itself unnoticed.
 */
const source = await readFile(new URL("../../docs/plugin-api.md", import.meta.url), "utf8");

function documentedExample(markdown = source) {
  const guide = markdown.replaceAll("\r\n", "\n");
  const start = guide.indexOf("\n## 2. ");
  const end = guide.indexOf("\n## 3. ", start);
  assert.ok(start >= 0 && end > start, "plugin guide section 2 not found");
  const blocks = {};
  for (const match of guide.slice(start, end).matchAll(/```(\w+)\n([\s\S]*?)```/g)) {
    blocks[match[1]] ??= match[2];
  }
  assert.ok(blocks.json && blocks.html && blocks.js, "three-file example is incomplete");
  return { manifest: JSON.parse(blocks.json), panel: blocks.html, entry: blocks.js };
}

test("the documented example is identical with LF and CRLF checkouts", () => {
  const lf = source.replaceAll("\r\n", "\n");
  assert.deepEqual(documentedExample(lf.replaceAll("\n", "\r\n")), documentedExample(lf));
});

test("the documented three-file plugin manifest matches the plugin contract", async () => {
  const { manifest } = documentedExample();
  const contract = JSON.parse(
    await readFile(
      new URL("../../packages/protocol/plugin-contract.json", import.meta.url),
      "utf8",
    ),
  );

  assert.equal(manifest.apiVersion, contract.apiVersion);
  assert.match(manifest.id, /^[A-Za-z0-9.-]+$/);
  assert.equal(manifest.panel, "panel.html");
  assert.equal(manifest.entry, "index.js");
  for (const permission of manifest.permissions) {
    assert.ok(contract.permissions.includes(permission), `unsupported permission: ${permission}`);
  }
  for (const surface of ["sidebar", "tool"]) {
    const contribution = manifest.contributes[surface];
    assert.match(contribution.id, /^[-a-zA-Z0-9_.]{1,80}$/);
    assert.ok(contribution.label.trim());
    assert.ok(Buffer.byteLength(contribution.label) <= 80);
  }
});

test("the documented panel provides every element and permission the entry uses", () => {
  const { manifest, panel, entry } = documentedExample();

  const panelIds = new Set([...panel.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  for (const match of entry.matchAll(/getElementById\('([^']+)'\)/g)) {
    assert.ok(panelIds.has(match[1]), `panel.html is missing #${match[1]}`);
  }

  const permissionFor = { "storage.get": "storage", "storage.set": "storage" };
  for (const match of entry.matchAll(/lumo\.invoke\('([^']+)'/g)) {
    const permission = permissionFor[match[1]] ?? match[1];
    assert.ok(
      manifest.permissions.includes(permission),
      `${match[1]} needs the undeclared ${permission} permission`,
    );
  }
});

test("the documented entry script restores the saved goal and appends it to the composer", async () => {
  const { entry } = documentedExample();
  const elements = {
    goal: { value: "" },
    status: { textContent: "" },
    draft: {
      disabled: false,
      listeners: {},
      addEventListener(type, listener) {
        this.listeners[type] = listener;
      },
    },
  };
  const calls = [];
  const context = vm.createContext({
    document: { getElementById: (id) => elements[id] },
    lumo: {
      invoke: async (method, args) => {
        // The entry script runs in a vm realm; normalize its objects for assert.
        calls.push([method, JSON.parse(JSON.stringify(args))]);
        return method === "storage.get" ? "saved goal" : { ok: true };
      },
    },
  });
  vm.runInContext(entry, context);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(calls, [["storage.get", { key: "draft" }]]);
  assert.equal(elements.goal.value, "saved goal");

  elements.goal.value = "   ";
  await elements.draft.listeners.click();
  assert.equal(calls.length, 1, "an empty goal must not reach the composer");
  assert.ok(elements.status.textContent);

  elements.goal.value = "Ship the plugin example";
  await elements.draft.listeners.click();
  assert.deepEqual(calls.slice(1), [
    ["storage.set", { key: "draft", value: "Ship the plugin example" }],
    [
      "composer.write",
      {
        mode: "append",
        text: "请完成以下目标：\nShip the plugin example\n\n先说明方案，再实施并验证。",
      },
    ],
  ]);
  assert.equal(elements.draft.disabled, false);
  assert.ok(elements.status.textContent);
});
