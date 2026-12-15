import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const HOME = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "grok-wechat-test-"));
process.env.GROK_WECHAT_HOME = HOME;

const store = await import("../store.js");
const { safeMediaName, mediaFilePath } = await import("../ilink.js");

const INDEX = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("入站文件名不能写出 media 目录", () => {
  for (const name of ["../../.bashrc", "../../../../home/box/.profile", "a/../../b", "..", ".", "", "x\0y", "..\\..\\evil"]) {
    test(JSON.stringify(name), () => {
      const dir = path.join(HOME, "media");
      const file = mediaFilePath(dir, name);
      assert.equal(path.dirname(file), path.resolve(dir));
    });
  }
  test("正常文件名保留", () => {
    assert.equal(safeMediaName("报告.pdf"), "报告.pdf");
  });
  for (const stem of ["报告".repeat(45), "a".repeat(236) + "😀😀"]) {
    test(`长文件名按 UTF-8 字节截断并保留扩展名 (${Buffer.byteLength(stem)} 字节)`, () => {
      const file = mediaFilePath(path.join(HOME, "media"), `${stem}.pdf`);
      const name = path.basename(file);
      const shortenedStem = name.replace(/^\d+-/, "").slice(0, -4);
      assert.equal(path.extname(name), ".pdf");
      assert.ok(Buffer.byteLength(name) <= 255);
      assert.ok(stem.startsWith(shortenedStem));
      assert.equal(Buffer.from(shortenedStem).toString("utf8"), shortenedStem);
    });
  }
  test("超长扩展名也遵守字节上限", () => {
    const name = path.basename(mediaFilePath(HOME, `file.${"界".repeat(100)}`));
    assert.ok(Buffer.byteLength(name) <= 255);
    assert.match(path.extname(name), /^\.界+$/);
  });
});

describe("MCP stdin 关闭后的监听与登录态", { timeout: 60_000 }, () => {
  let server;
  let monitor;
  let connector;
  const shellMarker = path.join(HOME, "unexpected-shell");
  const account = { ...store.emptyAccount(), token: "tok", ilinkBotId: "bot1", ilinkUserId: "owner" };
  const waitForPoll = () => once(server, "poll", { signal: AbortSignal.timeout(5_000) });

  before(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", async () => {
        if (req.url === "/ilink/bot/getupdates") {
          server.emit("poll");
          await sleep(300);
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ret: 0, msgs: [] }));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    account.baseUrl = `http://127.0.0.1:${server.address().port}`;
    store.saveState({ ...store.emptyState(), accounts: [account] });
    fs.writeFileSync(path.join(HOME, "sh"), '#!/bin/sh\n: > "$GROK_WECHAT_HOME/unexpected-shell"\n', { mode: 0o700 });
    monitor = spawn(process.execPath, [INDEX, "--monitor"], { stdio: "ignore" });
    store.writePid(monitor.pid);
    await waitForPoll();
    connector = spawn(process.execPath, [INDEX], {
      env: { ...process.env, PATH: `${HOME}${path.delimiter}${process.env.PATH || ""}` },
      stdio: ["pipe", "pipe", "inherit"],
    });
  });

  after(() => {
    connector?.kill("SIGKILL");
    monitor?.kill("SIGKILL");
    server?.close();
    server?.closeAllConnections();
    fs.rmSync(HOME, { recursive: true, force: true });
  });

  test("关闭 MCP stdin 超过 30s 后，原 monitor 仍轮询且登录态保留", async () => {
    const reply = once(connector.stdout, "data", { signal: AbortSignal.timeout(5_000) });
    connector.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    const [data] = await reply;
    assert.deepEqual(JSON.parse(data.toString()), { jsonrpc: "2.0", id: 1, result: {} });

    const exited = once(connector, "exit", { signal: AbortSignal.timeout(5_000) });
    connector.stdin.end();
    assert.deepEqual(await exited, [0, null]);
    await sleep(36_000);
    assert.equal(monitor.exitCode, null);
    assert.equal(monitor.signalCode, null);
    assert.equal(store.readPid(), monitor.pid);
    assert.equal(fs.existsSync(shellMarker), false, "关闭 stdin 不应安排卸载");
    assert.deepEqual(store.loadState().accounts, [account]);
    await waitForPoll();
  });
});
