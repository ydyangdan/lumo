import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { redactQa, vendorCommand } from "../lib/desktop-agent-qa.mjs";

const execute = promisify(execFile);

test("the live resource runner approves scoped probes and cancels disguised executable requests", async () => {
  const root = await mkdtemp(join(tmpdir(), "lumo-qa-permission-"));
  const fixture = join(root, "permission-agent.cjs");
  const command = process.platform === "win32" ? join(root, "QA 测试 & agent.cmd") : fixture;
  try {
    await writeFile(
      fixture,
      `#!${process.execPath}
const readline = require('node:readline');
const path = require('node:path');
if (process.argv[2] !== 'acp') throw Error('Missing acp argument');
const send = packet => console.log(JSON.stringify({jsonrpc:'2.0',...packet}));
let prompt, server, phase = 0;
const options = [{optionId:'once',kind:'allow_once'}];
readline.createInterface({input:process.stdin}).on('line', line => {
 const packet = JSON.parse(line);
 if(packet.method === 'initialize')send({id:packet.id,result:{agentInfo:{name:'permission-fixture'}}});
 else if(packet.method === 'session/new'){
  server=packet.params.mcpServers[0]?.name;
  send({id:packet.id,result:{sessionId:'fixture-session'}});
 }
 else if(packet.method === 'session/prompt'){
  prompt=packet.id;
  const toolCall=phase++ === 0 ? {title:server+'__read_nonce',kind:'other',rawInput:{}} : {title:'read_file',kind:'read',rawInput:{path:path.join(process.cwd(),'.lumo/skills/lumo-resource-probe/evidence.txt')}};
  send({id:'owned',method:'session/request_permission',params:{sessionId:packet.params.sessionId,toolCall,options}});
 } else if(packet.id === 'owned'){
  if(packet.result.outcome.outcome !== 'selected' || packet.result.outcome.optionId !== 'once'){
   send({id:prompt,error:{code:-32000,message:'Expected one-time probe approval'}});return;
  }
  send({id:'outside',method:'session/request_permission',params:{sessionId:'fixture-session',toolCall:{title:'execute_command: cat read_file read_nonce',kind:'execute',rawInput:{command:'cat unrelated-file'}},options}});
 } else if(packet.id === 'outside')send({id:prompt,error:{code:-32000,message:'Permission outcome: '+packet.result.outcome.outcome}});
});
`,
      { mode: 0o700 },
    );
    if (process.platform === "win32")
      await writeFile(
        command,
        `@echo off\r\n"${process.execPath}" "%~dp0permission-agent.cjs" %*\r\n`,
      );
    await assert.rejects(
      execute(process.execPath, ["scripts/verify-desktop-agent-resources.mjs", "hermes"], {
        timeout: 10000,
        env: { ...process.env, LUMO_QA_HERMES_COMMAND: command, LUMO_AGENT_RESOURCES_OUTPUT: root },
      }),
      (error) => error.code === 1 && !error.killed,
    );
    const report = JSON.parse(await readFile(join(root, "results.json"), "utf8"));
    assert.equal(report.records[0].agentInfo.name, "permission-fixture");
    assert.equal(report.records[0].cases.length, 3);
    for (const result of report.records[0].cases)
      assert.equal(result.error, "Permission outcome: cancelled");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "the runtime runner finds a Pi shim on Windows Path and stops its unresponsive Agent",
  {
    skip: process.platform !== "win32",
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "lumo-pi-qa-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const command = join(root, "pi-acp.cmd");
    await writeFile(command, `@echo off\r\n"${process.execPath}" "%~dp0fixture.cjs"\r\n`);
    await writeFile(
      join(root, "fixture.cjs"),
      `
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify({ id, result: { protocolVersion: 0, agentInfo: { pid: process.pid } } }));
});
// Force cleanup of the complete process tree even after stdin reaches EOF.
setTimeout(() => process.exit(2), 20000);
`,
    );
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(path|lumo_qa_pi_acp_command)$/i.test(key)) delete env[key];
    }
    env.Path = root + ";" + process.env.PATH;
    await assert.rejects(
      execute(process.execPath, ["scripts/verify-desktop-agent-runtimes.mjs", "pi"], {
        timeout: 15000,
        env: {
          ...env,
          LUMO_DESKTOP_AGENT_EVAL_OUTPUT: root,
        },
      }),
      (error) => error.code === 1 && !error.killed,
    );
    const report = JSON.parse(await readFile(join(root, "pi-result.json"), "utf8"));
    assert.equal(report.cases[0].name, "acp-v1-initialize");
    assert.throws(() => process.kill(report.agentInfo.pid, 0), { code: "ESRCH" });
  },
);

test("QA command overrides preserve arguments and distinguish Kimi Code from chat", () => {
  assert.deepEqual(vendorCommand("kimi-code", { LUMO_QA_KIMI_CODE_COMMAND: "/custom/kimi" }), [
    "/custom/kimi",
    ["acp"],
  ]);
  assert.deepEqual(vendorCommand("cline", { LUMO_QA_CLINE_COMMAND: "/a space/cline" }), [
    "/a space/cline",
    ["--acp"],
  ]);
  assert.throws(() => vendorCommand("kimi", {}), /Unknown CLI/);
  assert.deepEqual(
    vendorCommand("pi", {
      LUMO_QA_PI_ACP_COMMAND: "/custom/pi-acp",
      LUMO_QA_PI_COMMAND: "/custom/pi",
    }),
    ["/custom/pi-acp", []],
  );
});

test("live QA evidence removes credential values from nested errors without altering its input", () => {
  const input = { error: "failed: private-key-value", cases: [{ detail: "private-key-value" }] };
  const output = redactQa(input, { CLINE_API_KEY: "private-key-value", PATH: "/bin" });
  assert.equal(JSON.stringify(output).includes("private-key-value"), false);
  assert.equal(input.error, "failed: private-key-value");
});

for (const [script, outputVariable, report] of [
  ["verify-desktop-agent-runtimes.mjs", "LUMO_DESKTOP_AGENT_EVAL_OUTPUT", "vendor-results.json"],
  ["verify-desktop-agent-resources.mjs", "LUMO_AGENT_RESOURCES_OUTPUT", "results.json"],
]) {
  test(`${script} explains its evidence without launching an Agent`, async () => {
    const { stdout } = await execute(process.execPath, [`scripts/${script}`, "--help"], {
      timeout: 10000,
    });
    assert.match(stdout, /Usage:/);
    assert.match(stdout, /LUMO_QA_/);
  });

  test(`${script} records a missing CLI and terminates without hanging or loading unrelated bridges`, async () => {
    const root = await mkdtemp(join(tmpdir(), "lumo-qa-cli-"));
    try {
      await assert.rejects(
        execute(process.execPath, [`scripts/${script}`, "hermes"], {
          timeout: 10000,
          env: {
            ...process.env,
            LUMO_QA_HERMES_COMMAND: join(root, "missing-cli"),
            [outputVariable]: root,
          },
        }),
        (error) => error.code === 1 && !error.killed,
      );
      const evidence = JSON.parse(await readFile(join(root, report), "utf8"));
      assert.equal(evidence.records[0].id, "hermes");
      assert.match(evidence.records[0].error, /ENOENT|not found/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
