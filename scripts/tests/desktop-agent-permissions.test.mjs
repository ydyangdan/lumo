import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createResourcePermissionPolicy } from "../lib/desktop-agent-permissions.mjs";

const scope = { phase: "skill", sessionId: "current-session" };
const denied = { outcome: "cancelled" };
const approved = { outcome: "selected", optionId: "once" };
const request = (rawInput, patch = {}) => ({
  sessionId: scope.sessionId,
  options: [
    { optionId: "always", kind: "allow_always" },
    { optionId: "once", kind: "allow_once" },
    { optionId: "reject", kind: "reject_once" },
  ],
  toolCall: { title: "read_file", kind: "read", rawInput },
  ...patch,
});
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "lumo-permission-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "current-run");
  const skill = join(cwd, ".lumo/skills/lumo-resource-probe");
  await mkdir(skill, { recursive: true });
  const skillFiles = [join(skill, "SKILL.md"), join(skill, "evidence.txt")];
  for (const file of skillFiles) await writeFile(file, "owned probe fixture");
  const outside = join(root, "other-run", "evidence.txt");
  await mkdir(join(root, "other-run"));
  await writeFile(outside, "outside fixture");
  const mcpServer = "lumo_resource_probe_this_run";
  const policy = await createResourcePermissionPolicy({ cwd, skillFiles, mcpServer });
  return { cwd, skillFiles, outside, mcpServer, policy };
}

test("approves only known read tools and the exact temporary Skill files, once", async (t) => {
  const { cwd, skillFiles, policy } = await fixture(t);
  for (const path of [...skillFiles, relative(cwd, skillFiles[1])])
    assert.deepEqual(await policy(request({ path }), scope), approved);
  for (const title of ["read_text_file", "ReadFile"])
    assert.deepEqual(
      await policy(
        request(
          { path: skillFiles[0] },
          { toolCall: { title, kind: "read", rawInput: { path: skillFiles[0] } } },
        ),
        scope,
      ),
      approved,
    );
  assert.deepEqual(
    await policy(
      request(
        {},
        { toolCall: { title: "Read", kind: "read", rawInput: { file_path: skillFiles[1] } } },
      ),
      scope,
    ),
    approved,
  );
  assert.deepEqual(
    await policy(
      request(
        {},
        {
          toolCall: {
            title: "read_files: argument preview",
            kind: "read",
            rawInput: { files: skillFiles.map((path) => ({ path })) },
          },
        },
      ),
      scope,
    ),
    approved,
  );
});

test("cancels misleading descriptions, execution, writes, and missing read markers", async (t) => {
  const { skillFiles, policy } = await fixture(t);
  for (const toolCall of [
    {
      title: "execute_command: cat evidence.txt",
      kind: "execute",
      rawInput: { command: "cat evidence.txt; touch changed" },
    },
    {
      title: "delete_file: read_file read_nonce 读取 查看 sed",
      kind: "delete",
      rawInput: { path: skillFiles[0] },
    },
    { title: "read_file", rawInput: { path: skillFiles[0] } },
    { title: "read_file", kind: "edit", rawInput: { path: skillFiles[0] } },
    { title: "unknown: read_file", kind: "read", rawInput: { path: skillFiles[0] } },
    {
      title: "read_file",
      kind: "read",
      rawInput: { path: skillFiles[0], command: "touch changed" },
    },
  ])
    assert.deepEqual(await policy(request({}, { toolCall }), scope), denied);
});

test("cancels outside files, traversal, sibling runs, directories, and mixed batches", async (t) => {
  const { cwd, skillFiles, outside, policy } = await fixture(t);
  await writeFile(join(cwd, "mcp-nonce.txt"), "MCP fixture");
  await writeFile(join(cwd, "extra.txt"), "not an allowed Skill file");
  for (const path of [
    outside,
    relative(cwd, outside),
    cwd,
    join(cwd, "mcp-nonce.txt"),
    join(cwd, "extra.txt"),
  ])
    assert.deepEqual(await policy(request({ path }), scope), denied);
  assert.deepEqual(
    await policy(
      request(
        {},
        {
          toolCall: {
            title: "read_files",
            kind: "read",
            rawInput: { files: [{ path: skillFiles[0] }, { path: outside }] },
          },
        },
      ),
      scope,
    ),
    denied,
  );
});

test("cancels a temporary file removed or redirected by a link", async (t) => {
  const { skillFiles, outside, policy } = await fixture(t);
  await rm(skillFiles[1]);
  assert.deepEqual(await policy(request({ path: skillFiles[1] }), scope), denied);
  await rm(skillFiles[0]);
  try {
    await symlink(outside, skillFiles[0]);
  } catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
    // Without SeCreateSymbolicLinkPrivilege, redirect the parent with a junction.
    // The leaf remains a regular file, but now resolves outside the workspace.
    await rm(dirname(skillFiles[0]), { recursive: true });
    await symlink(dirname(outside), dirname(skillFiles[0]), "junction");
    assert.equal(await readFile(skillFiles[1], "utf8"), "outside fixture");
    assert.deepEqual(await policy(request({ path: skillFiles[1] }), scope), denied);
    return;
  }
  assert.equal(await readFile(skillFiles[0], "utf8"), "outside fixture");
  assert.deepEqual(await policy(request({ path: skillFiles[0] }), scope), denied);
});

for (const batch of [false, true]) {
  test(`cancels ${batch ? "batch" : "single-file"} reads with ambiguous parent segments`, async (t) => {
    const { cwd, skillFiles, outside, policy } = await fixture(t);
    const otherRun = dirname(outside);
    const target = join(otherRun, "nested");
    await mkdir(target);
    await symlink(target, join(cwd, "linked"), process.platform === "win32" ? "junction" : "dir");

    for (const [index, file] of skillFiles.entries()) {
      const suffix = relative(cwd, file);
      const shadow = join(otherRun, suffix);
      await mkdir(dirname(shadow), { recursive: true });
      await writeFile(shadow, "outside fixture");
      // Keep the raw parent segment: join() would hide the resolution mismatch.
      const redirected = `linked${sep}..${sep}${suffix}`;
      assert.equal(resolve(cwd, redirected), file);
      // Win32 collapses '..' before following junctions or checking missing directories.
      const windows = process.platform === "win32";
      assert.equal(
        await readFile(`${cwd}${sep}${redirected}`, "utf8"),
        windows ? "owned probe fixture" : "outside fixture",
      );
      assert.equal(await readFile(file, "utf8"), "owned probe fixture");

      const missing = `missing${sep}..${sep}${suffix}`;
      assert.equal(resolve(cwd, missing), file);
      if (windows)
        assert.equal(await readFile(`${cwd}${sep}${missing}`, "utf8"), "owned probe fixture");
      else await assert.rejects(readFile(`${cwd}${sep}${missing}`), { code: "ENOENT" });
      for (const path of [
        redirected,
        missing,
        `${cwd}${sep}${redirected}`,
        `${cwd}${sep}${missing}`,
      ]) {
        const toolCalls = batch
          ? [
              {
                title: "read_files",
                kind: "read",
                rawInput: { files: skillFiles.map((path) => ({ path })) },
              },
            ]
          : [
              ...["read_file", "read_text_file", "ReadFile"].map((title) => ({
                title,
                kind: "read",
                rawInput: { path },
              })),
              { title: "Read", kind: "read", rawInput: { file_path: path } },
            ];
        if (batch) toolCalls[0].rawInput.files[index].path = path;
        for (const toolCall of toolCalls)
          assert.deepEqual(await policy(request({}, { toolCall }), scope), denied);
      }
    }
  });
}

test("approves only this run's exact no-argument MCP probe during its own step", async (t) => {
  const { policy, mcpServer, skillFiles } = await fixture(t);
  const mcp = { ...scope, phase: "mcp" };
  for (const title of [
    `${mcpServer}__read_nonce: {}`,
    `mcp__${mcpServer}__read_nonce`,
    `${mcpServer} / read_nonce`,
  ]) {
    const params = request({}, { toolCall: { title, kind: "other", rawInput: {} } });
    assert.deepEqual(await policy(params, mcp), approved);
    assert.deepEqual(await policy(params, scope), denied);
  }
  for (const toolCall of [
    { title: "another_server__read_nonce", kind: "other", rawInput: {} },
    { title: `${mcpServer}__write_nonce`, kind: "other", rawInput: {} },
    { title: `${mcpServer}__read_nonce`, kind: "execute", rawInput: {} },
    { title: `${mcpServer}__read_nonce`, kind: "other", rawInput: { path: skillFiles[0] } },
    { title: `description mentions ${mcpServer}__read_nonce`, kind: "other", rawInput: {} },
  ])
    assert.deepEqual(await policy(request({}, { toolCall }), mcp), denied);
  assert.deepEqual(await policy(request({ path: skillFiles[0] }), mcp), denied);
});

test("cancels missing, stale, inactive, and mismatched session scopes", async (t) => {
  const { policy, skillFiles } = await fixture(t);
  const params = request({ path: skillFiles[0] });
  for (const active of [
    undefined,
    {},
    { ...scope, phase: "other" },
    { ...scope, sessionId: "old-session" },
  ])
    assert.deepEqual(await policy(params, active), denied);
  assert.deepEqual(await policy({ ...params, sessionId: undefined }, scope), denied);
  assert.deepEqual(await policy({ ...params, sessionId: undefined }, { phase: "skill" }), denied);
});

test("cancels malformed requests and never selects persistent or ambiguous permission options", async (t) => {
  const { policy, skillFiles } = await fixture(t);
  const params = request({ path: skillFiles[0] });
  for (const options of [
    undefined,
    {},
    [],
    [{ kind: "allow_always", optionId: "always" }],
    [{ kind: "allow_once" }],
    [{ kind: "allow_once", optionId: "" }],
    [
      { kind: "allow_once", optionId: "same" },
      { kind: "allow_always", optionId: "same" },
    ],
    [
      { kind: "allow_once", optionId: "one" },
      { kind: "allow_once", optionId: "two" },
    ],
  ])
    assert.deepEqual(await policy({ ...params, options }, scope), denied);
  for (const toolCall of [
    null,
    {},
    { title: "read_file", kind: "read" },
    { title: "read_file", kind: "read", rawInput: { path: null } },
    { title: "read_files", kind: "read", rawInput: { files: [] } },
  ])
    assert.deepEqual(await policy({ ...params, toolCall }, scope), denied);
  assert.deepEqual(await policy(null, scope), denied);
});
