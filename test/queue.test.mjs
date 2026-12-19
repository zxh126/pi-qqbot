/**
 * 队列机制的功能测试（不需要 QQ 凭据、不联网）。
 *
 * 用假的 pi / 假的 QQApi 驱动真实的扩展代码：
 *   - handleMessage 收消息（忙碌时入队）
 *   - pi.on 注册的 agent_start / message_update / agent_settled 事件
 *
 * 运行：node test/queue.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 把 homedir 指到临时目录：logger 会往 ~/.pi/agent/pi-qqbot.log 追加，别污染真实日志
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qqbot-test-"));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = await jiti.import("../index.ts");
const extension = mod.default ?? mod;
const { createInitialState, handleMessage } = mod;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------------------
// 假对象
// ---------------------------------------------------------------------------

function createFakePi() {
  const events = new Map();
  const dispatched = [];
  const sendErrors = [];
  let failNext = 0;
  let held = null;
  const pi = {
    on(event, handler) {
      const list = events.get(event) ?? [];
      list.push(handler);
      events.set(event, list);
      return () => {};
    },
    registerCommand() {},
    registerTool() {},
    getCommands() {
      return [
        // 不用 /usage：它属于 UI_ONLY 桥接（见 usage-bridge.test.mjs），这里要测的是普通扩展命令
        { name: "mycmd", source: "extension" },
        { name: "tpl", source: "prompt" },
      ];
    },
    getAllTools() {
      return [];
    },
    sendUserMessage(text, options) {
      if (held) {
        const control = held;
        held = null;
        dispatched.push({ text, options });
        return control.promise;
      }
      if (failNext > 0) {
        failNext -= 1;
        sendErrors.push(text);
        return Promise.reject(new Error("Agent is already processing."));
      }
      dispatched.push({ text, options });
      return Promise.resolve();
    },
    failNextSendUserMessage(times = 1) {
      failNext = times;
    },
    /** 让下一次 sendUserMessage 返回一个由测试控制的 promise */
    holdNextSend() {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      held = { promise };
      return { resolve, reject };
    },
    async emit(event, ...args) {
      for (const handler of events.get(event) ?? []) await handler(...args);
    },
    /** 跟 emit 一样派发，但把 handler 的返回值交回来（审批类事件靠返回值阻断） */
    async call(event, ...args) {
      for (const handler of events.get(event) ?? []) {
        const result = await handler(...args);
        if (result !== undefined) return result;
      }
      return undefined;
    },
  };
  return { pi, dispatched, sendErrors };
}

function createFakeApi(sent) {
  return {
    async sendC2C(openid, text, options) {
      sent.push({ openid, text, options });
    },
  };
}

function makeCfg(overrides = {}) {
  return {
    appId: "test-app",
    appSecret: "test-secret",
    sandbox: true,
    allowlist: [],
    markdownReply: false,
    streaming: false,
    toolProgress: false,
    approve: { tools: ["bash"], remember: false },
    commands: { passthrough: true, allowReload: false, allowQuit: false, allowSession: true },
    queue: { max: 3, ack: true },
    attachments: { enabled: true, dir: path.join(tmpHome, "att"), maxBytes: 1024 * 1024, maxPerMessage: 5 },
    ...overrides,
  };
}

/** 假附件下载：同一字节内容，图片按 png 返回 */
function createFakeAttachmentFetch(bytes = Buffer.from("img-bytes")) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? {} });
    return new Response(bytes, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  };
  fetchFn.calls = calls;
  return fetchFn;
}

/** 一套测试环境：真实扩展代码 + 假 pi + 假 QQ */
function setup(cfgOverrides = {}) {
  const sent = [];
  const api = createFakeApi(sent);
  const { pi, dispatched, sendErrors } = createFakePi();
  const state = createInitialState();
  extension(pi, { state });
  const cfg = makeCfg(cfgOverrides);
  state.cfg = cfg;
  state.api = api;
  state.queue.setLimit(cfg.queue.max);
  const attachmentFetch = createFakeAttachmentFetch();
  state.attachmentFetch = attachmentFetch;

  const ctx = { signal: { aborted: false }, aborted: false, abort() { this.aborted = true; this.signal.aborted = true; } };

  const env = {
    cfg,
    api,
    state,
    pi,
    sent,
    dispatched,
    sendErrors,
    ctx,
    /** 模拟 QQ 用户发一条消息（第三个参数是附件数组） */
    async say(content, openid = "user-1", attachments = []) {
      await handleMessage(pi, state, api, cfg, {
        openid,
        content,
        msgId: `msg-${sent.length + 1}`,
        attachments,
      });
    },
    /** 模拟一轮 agent run：start → 流式文本 → settled */
    async run(replyText, { settle = true } = {}) {
      await pi.emit("agent_start", { type: "agent_start" }, env.ctx);
      if (replyText) {
        await pi.emit("message_update", {
          assistantMessageEvent: { type: "text_delta", delta: replyText },
        });
      }
      if (settle) await pi.emit("agent_settled", { type: "agent_settled" });
    },
    /** 最近一条发给 QQ 的文本 */
    lastReply() {
      return sent.length > 0 ? sent[sent.length - 1].text : "";
    },
    replies() {
      return sent.map((item) => item.text);
    },
    /** settled → 排队的下一条被派发，需要再补一轮 run；这里只看派发结果 */
    dispatchedTexts() {
      return dispatched.map((item) => item.text);
    },
  };
  return env;
}

/** 等若干个微任务/宏任务，让 settled 里 fire-and-forget 的发送落地 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

test("空闲时直接执行，忙碌时的消息排队并在任务结束后逐条执行", async () => {
  const env = setup();
  const { state } = env;

  await env.say("任务一");
  assert.deepEqual(env.dispatchedTexts(), ["任务一"]);
  assert.equal(state.busy, true);
  assert.match(env.lastReply(), /收到，正在处理/);

  await env.say("任务二");
  await env.say("任务三");
  assert.deepEqual(env.dispatchedTexts(), ["任务一"], "忙碌时不应该直接派发");
  assert.equal(state.queue.size, 2);
  assert.match(env.lastReply(), /已排队 #2（前面还有 1 条）/);

  // 第一轮结束：先回QQ，再自动开始队列 #1
  await env.run("回复一");
  await flush();
  assert.ok(env.replies().includes("回复一"), "本轮回复要先发给 QQ");
  assert.deepEqual(env.dispatchedTexts(), ["任务一", "任务二"]);
  assert.equal(state.busy, true, "出队后重新进入忙碌状态");
  assert.equal(state.queue.size, 1);
  assert.ok(env.replies().some((text) => text.includes("开始执行队列 #1")));

  // 第二轮结束：队列 #2
  await env.run("回复二");
  await flush();
  assert.ok(env.replies().includes("回复二"));
  assert.deepEqual(env.dispatchedTexts(), ["任务一", "任务二", "任务三"]);
  assert.ok(env.replies().some((text) => text.includes("开始执行队列 #2")));

  // 第三轮结束：队列空了，回到空闲
  await env.run("回复三");
  await flush();
  assert.ok(env.replies().includes("回复三"));
  assert.equal(state.busy, false);
  assert.equal(state.queue.size, 0);
  assert.equal(env.dispatchedTexts().length, 3);
});

test("/queue 可以查看、按编号删除、清空", async () => {
  const env = setup();
  await env.say("长任务");
  await env.say("排队一");
  await env.say("排队二");

  await env.say("/queue");
  assert.match(env.lastReply(), /当前任务：处理中/);
  assert.match(env.lastReply(), /队列：2 条（上限 3）/);
  assert.match(env.lastReply(), /#1 · .*排队一/);
  assert.match(env.lastReply(), /#2 · .*排队二/);

  await env.say("/queue drop 1");
  assert.match(env.lastReply(), /已从队列删除 #1：排队一/);
  assert.equal(env.state.queue.size, 1);

  await env.say("/queue drop 99");
  assert.match(env.lastReply(), /队列里没有 #99/);

  await env.say("/queue clear");
  assert.match(env.lastReply(), /已清空队列（1 条）/);
  assert.equal(env.state.queue.size, 0);

  await env.say("/queue clear");
  assert.match(env.lastReply(), /队列本来就是空的/);
});

test("/status 显示队列长度", async () => {
  const env = setup();
  await env.say("长任务");
  await env.say("排队一");
  await env.say("/status");
  assert.match(env.lastReply(), /状态: 处理中/);
  assert.match(env.lastReply(), /队列: 1 条待执行/);
});

test("队列满了拒绝入队", async () => {
  const env = setup({ queue: { max: 1, ack: true } });
  await env.say("长任务");
  await env.say("排队一");
  assert.equal(env.state.queue.size, 1);
  await env.say("排队二");
  assert.match(env.lastReply(), /队列已满（上限 1 条）/);
  assert.equal(env.state.queue.size, 1);
  assert.deepEqual(env.dispatchedTexts(), ["长任务"]);
});

test("queue.max=0 时回到旧的“请稍候”行为", async () => {
  const env = setup({ queue: { max: 0, ack: true } });
  await env.say("长任务");
  await env.say("排队一");
  assert.match(env.lastReply(), /上一条消息还在处理中/);
  assert.equal(env.state.queue.size, 0);
});

test("/cancel 立即生效：中止当前任务并清空队列，settled 后不继续排队任务", async () => {
  const env = setup();
  const { state } = env;
  await env.say("长任务");
  await env.say("后续一");
  await env.say("后续二");
  assert.equal(state.queue.size, 2);

  await env.pi.emit("agent_start", { type: "agent_start" }, env.ctx);
  await env.say("/cancel");
  assert.equal(state.queue.size, 0, "取消要清空队列");
  assert.match(env.lastReply(), /已取消当前任务/);
  assert.match(env.lastReply(), /队列中的 2 条已清空/);
  assert.equal(state.cancelled, true);
  assert.equal(state.busy, true, "busy 要等到 settled 才释放，避免和正在收尾的 run 撞车");

  // 半截回复 + settled
  await env.pi.emit("message_update", {
    assistantMessageEvent: { type: "text_delta", delta: "半截回复" },
  });
  await env.pi.emit("agent_settled", { type: "agent_settled" });
  await flush();
  assert.ok(!env.replies().includes("半截回复"), "取消后半截回复不能发出去");
  assert.equal(state.busy, false);
  assert.equal(state.cancelled, false);
  assert.equal(state.cancelTimer, null);
  assert.deepEqual(env.dispatchedTexts(), ["长任务"], "队列已清空，不应继续执行");
});

test("取消期间收到的新消息排队，abort 落地后自动执行", async () => {
  const env = setup();
  const { state } = env;
  await env.say("长任务");
  await env.pi.emit("agent_start", { type: "agent_start" }, env.ctx);
  await env.say("/cancel");
  assert.equal(env.ctx.aborted, true, "应该调用 ctx.abort()");
  await env.say("取消后新任务");
  assert.equal(state.queue.size, 1, "busy 未释放，新消息先排队");

  await env.pi.emit("agent_settled", { type: "agent_settled" });
  await flush();
  assert.deepEqual(env.dispatchedTexts(), ["长任务", "取消后新任务"]);
  assert.equal(state.busy, true);
});

test("取消时把待审批一并终止", async () => {
  const env = setup();
  const { state } = env;
  await env.say("长任务");
  await env.pi.emit("agent_start", { type: "agent_start" }, env.ctx);
  const pending = state.approver.register("bash: echo hi", () => {}, { openid: "user-1" });
  assert.equal(state.approver.pendingCount, 1);
  await env.say("/cancel");
  assert.match(env.lastReply(), /并终止了 1 个待审批请求/);
  assert.equal(await pending.done, "terminate");
});

test("排队的位置顺序（FIFO），跨用户也按到达顺序", async () => {
  const env = setup();
  await env.say("a-任务", "user-A");
  await env.say("b-任务", "user-B");
  await env.say("a-后续", "user-A");
  assert.equal(env.state.queue.size, 2);
  await env.run("ok");
  await flush();
  assert.deepEqual(env.dispatchedTexts(), ["a-任务", "b-任务"]);
  await env.run("ok");
  await flush();
  assert.deepEqual(env.dispatchedTexts(), ["a-任务", "b-任务", "a-后续"]);
  // 回复按发送者分发
  const toB = env.sent.filter((item) => item.openid === "user-B");
  assert.ok(toB.length > 0, "user-B 的任务要有回复");
  assert.ok(toB.some((item) => item.text.includes("开始执行队列")));
  const lastToA = env.sent.filter((item) => item.openid === "user-A").at(-1);
  assert.match(lastToA.text, /开始执行队列 #2/);
});

test("提示模板/skill 命令在忙碌时排队，扩展命令直接执行", async () => {
  const env = setup();
  const { state } = env;
  await env.say("长任务");
  const before = env.dispatchedTexts().length;

  await env.say("/mycmd");
  assert.equal(env.dispatchedTexts().length, before + 1, "扩展命令（source=extension）应该直接派发");
  assert.equal(env.dispatchedTexts().at(-1), "/mycmd");
  assert.equal(state.queue.size, 0);
  assert.equal(state.busy, true, "扩展命令不该改动当前任务状态");

  await env.say("/tpl 参数");
  assert.equal(state.queue.size, 1, "提示模板会开新 run，应该排队");
  assert.match(env.lastReply(), /已排队 \/tpl/);
});

test("派发失败（上一轮没收尾）会把任务放回队首，不会丢消息", async () => {
  const env = setup();
  const { state } = env;
  await env.say("长任务");
  await env.say("排队一");
  await env.pi.emit("agent_start", { type: "agent_start" }, env.ctx);

  env.pi.failNextSendUserMessage(1);
  await env.pi.emit("agent_settled", { type: "agent_settled" });
  await flush();
  assert.deepEqual(env.sendErrors, ["排队一"], "第一次派发应该失败");
  assert.equal(state.queue.size, 1, "失败的任务回到队首");
  assert.equal(state.queue.list()[0].text, "排队一");
  assert.equal(state.busy, false);

  // 清理：清空队列，避免 3s 后的重试定时器继续派发
  state.queue.clear();
});

test("run 已经启动后再报错不重试（避免重复执行）", async () => {
  const env = setup();
  const { state } = env;
  const control = env.pi.holdNextSend();
  await env.say("长任务");
  assert.equal(state.busy, true);
  assert.equal(state.runStarted, false);
  await env.pi.emit("agent_start", { type: "agent_start" }, env.ctx);
  assert.equal(state.runStarted, true);

  control.reject(new Error("boom during run"));
  await flush();
  assert.equal(state.queue.size, 0, "已启动的 run 报错不能把消息塞回队列");
  assert.equal(state.busy, true, "busy 交给 agent_settled 释放");
  assert.ok(!env.replies().some((text) => text.includes("执行失败")), "不要给用户报重复的错误");

  await env.pi.emit("agent_settled", { type: "agent_settled" });
  await flush();
  assert.equal(state.busy, false);
});

test("只发图片：落盘后把「图片路径」交给 pi，并回执", async () => {
  const env = setup();
  await env.say("", "user-1", [{ url: "https://gchat.qpic.cn/a", contentType: "image/png" }]);

  assert.equal(env.dispatchedTexts().length, 1);
  const text = env.dispatchedTexts()[0];
  assert.match(text, /^图片路径 /, text);
  const filePath = text.replace(/^图片路径 /, "");
  assert.ok(fs.existsSync(filePath), filePath);
  assert.equal(fs.readFileSync(filePath, "utf8"), "img-bytes");
  assert.ok(
    env.replies().some((t) => /已收到 1 个附件（图片 ×1）/.test(t)),
    env.replies().join(" | "),
  );
  assert.equal(env.state.busy, true);
});

test("文字 + 文档：标记行拼在原文字后面", async () => {
  const env = setup();
  await env.say("看下这个文件", "user-1", [
    { url: "https://x/a", contentType: "application/pdf", filename: "报告.pdf" },
  ]);
  const lines = env.dispatchedTexts()[0].split("\n");
  assert.equal(lines[0], "看下这个文件");
  assert.match(lines[1], /^文档路径 /);
  assert.ok(lines[1].endsWith(".pdf"), lines[1]);
});

test("忙碌时收到的附件消息入队，出队后带路径派发", async () => {
  const env = setup();
  await env.say("长任务");
  await env.say("", "user-1", [{ url: "https://x/a.mp4", contentType: "video" }]);
  assert.equal(env.state.queue.size, 1);
  assert.deepEqual(env.dispatchedTexts(), ["长任务"]);

  await env.run("done");
  await flush();
  const second = env.dispatchedTexts()[1];
  assert.match(second, /^视频路径 /, second);
  assert.ok(fs.existsSync(second.replace(/^视频路径 /, "")));
  env.state.queue.clear();
});

test("attachments.enabled=false：回忽略提示，纯附件不送 pi", async () => {
  const env = setup({ attachments: { enabled: false, dir: path.join(tmpHome, "att-off") } });
  await env.say("", "user-1", [{ url: "https://x/a.png", filename: "a.png" }]);
  assert.equal(env.dispatchedTexts().length, 0);
  assert.match(env.lastReply(), /已忽略 1 个附件（配置 attachments\.enabled=false）：a\.png/);

  await env.say("帮我写个函数", "user-1", [{ url: "https://x/a.png" }]);
  assert.deepEqual(env.dispatchedTexts(), ["帮我写个函数"]);
});

test("带附件时绕过斜杠命令，直接当普通内容交给 pi", async () => {
  const env = setup();
  await env.say("/status", "user-1", [{ url: "https://x/a.png", contentType: "image/png" }]);
  assert.equal(env.dispatchedTexts().length, 1);
  assert.match(env.dispatchedTexts()[0], /^\/status\n图片路径 /);
  assert.ok(!env.replies().some((t) => /状态: /.test(t)), "不应执行 /status");
});

test("附件下载失败：正文照发，并在文本与回执里标注失败", async () => {
  const env = setup();
  env.state.attachmentFetch = async () => new Response("boom", { status: 500 });
  await env.say("看看", "user-1", [{ url: "https://x/a.png", filename: "a.png" }]);
  const text = env.dispatchedTexts()[0];
  assert.match(text, /^看看\n附件下载失败：a\.png（下载失败 HTTP 500）/);
  assert.ok(env.replies().some((t) => /附件下载失败：a\.png/.test(t)), env.replies().join(" | "));
});

test("files.forceApproval=true：发送文件每次都审批，不吃「以后都同意」和会话内记忆", async () => {
  const env = setup({ files: { forceApproval: true } });
  const { state } = env;
  await env.say("长任务");

  // bash 走一次审批并回「以后都同意」→ 会话级自动同意 + 记住 allow
  const bashCall = env.pi.call("tool_call", { toolName: "bash", input: { command: "echo hi" } }, env.ctx);
  await flush();
  assert.equal(state.approver.pendingCount, 1);
  await env.say("以后都同意");
  assert.equal(await bashCall, undefined);
  assert.equal(state.approver.autoAllowed, true);

  // 自动同意开着：bash 直接放行
  assert.equal(
    await env.pi.call("tool_call", { toolName: "bash", input: { command: "echo 2" } }, env.ctx),
    undefined,
  );
  assert.equal(state.approver.pendingCount, 0);

  // qq_send_file 仍然必须问
  let settled = false;
  const firstSend = env.pi
    .call("tool_call", { toolName: "qq_send_file", input: { path: "D:\\a.pdf" } }, env.ctx)
    .then((r) => {
      settled = true;
      return r;
    });
  await flush();
  assert.equal(settled, false, "自动同意不能放行外发文件");
  assert.equal(state.approver.pendingCount, 1);
  assert.ok(
    env.replies().some((t) => /需单独确认/.test(t)),
    env.replies().join(" | "),
  );

  await env.say("同意");
  assert.equal(await firstSend, undefined, "批准后放行");
  assert.equal(state.approver.isRemembered("qq_send_file"), undefined, "不写会话内记忆");

  // 第二次仍然要问，且拒绝后 block 文案对上
  const secondSend = env.pi.call(
    "tool_call",
    { toolName: "qq_send_file", input: { path: "D:\\b.pdf" } },
    env.ctx,
  );
  await flush();
  assert.equal(state.approver.pendingCount, 1, "第二次仍然需要审批");
  await env.say("拒绝");
  assert.deepEqual(await secondSend, { block: true, reason: "QQ 用户拒绝了 发送文件到 QQ: D:\\b.pdf" });
  assert.equal(state.approver.isRemembered("qq_send_file"), undefined, "拒绝也不写记忆");
});

test("files.forceApproval=false（默认）：外发按普通审批规则", async () => {
  // cfg 里连 files 键都没有，顺带覆盖 filesConfig 的兜底路径
  const env = setup();
  const { state } = env;
  await env.say("长任务");

  // bash 走一次审批并回「以后都同意」→ 会话级自动同意
  const bashCall = env.pi.call("tool_call", { toolName: "bash", input: { command: "echo hi" } }, env.ctx);
  await flush();
  assert.equal(state.approver.pendingCount, 1);
  await env.say("以后都同意");
  assert.equal(await bashCall, undefined);
  assert.equal(state.approver.autoAllowed, true);

  // 不在 approve.tools 里：qq_send_file 直接放行，不产生审批
  assert.equal(
    await env.pi.call("tool_call", { toolName: "qq_send_file", input: { path: "D:\\a.pdf" } }, env.ctx),
    undefined,
  );
  assert.equal(state.approver.pendingCount, 0, "默认不再强制审批外发文件");

  // 加进 approve.tools 后按普通规则问，且「以后都同意」直接放行、决策写入记忆
  const env2 = setup({ approve: { tools: ["bash", "qq_send_file"], remember: true } });
  const state2 = env2.state;
  await env2.say("长任务");
  const send = env2.pi.call("tool_call", { toolName: "qq_send_file", input: { path: "D:\\c.pdf" } }, env2.ctx);
  await flush();
  assert.equal(state2.approver.pendingCount, 1);
  await env2.say("同意");
  assert.equal(await send, undefined, "批准后放行");
  assert.equal(state2.approver.isRemembered("qq_send_file"), "allow", "普通规则下写入会话内记忆");

  // 记住之后同类不再问
  assert.equal(
    await env2.pi.call("tool_call", { toolName: "qq_send_file", input: { path: "D:\\d.pdf" } }, env2.ctx),
    undefined,
  );
  assert.equal(state2.approver.pendingCount, 0, "已记住放行，不再询问");
});

test("本机 TUI 发起的任务：QQ 用户可用 /cancel 中断", async () => {
  const env = setup();
  const { state } = env;
  // 模拟本机 TUI 直接开跑：没走 startJob → busy=false / currentOpenid=null，只有 agent_start 记下 ctx
  await env.pi.emit("agent_start", { type: "agent_start" }, env.ctx);
  assert.equal(state.busy, false);
  assert.equal(state.currentOpenid, null);

  await env.say("/status", "user-9");
  assert.match(env.lastReply(), /状态: 处理中/, "本机任务运行期间 /status 也应显示处理中");

  await env.say("/cancel", "user-9");
  assert.equal(env.ctx.aborted, true, "应调用本机 run 的 ctx.abort()");
  assert.equal(state.cancelled, true);
  assert.equal(state.cancelledBy, "user-9");
  assert.equal(state.busy, true, "本机 run 取消宽限期内也要保持忙碌，避免新消息抢跑");
  assert.match(env.lastReply(), /已取消当前任务/);
  await env.pi.emit("agent_settled", { type: "agent_settled" });
  await flush();
  assert.equal(state.busy, false);
});

test("本机任务中断后的宽限期内，QQ 新消息排队并在 settled 后执行", async () => {
  const env = setup();
  const { state } = env;
  await env.pi.emit("agent_start", { type: "agent_start" }, env.ctx);
  await env.say("/cancel", "user-9");
  await env.say("取消后新任务", "user-9");
  assert.equal(state.queue.size, 1, "宽限期内新消息应先排队");
  assert.deepEqual(env.dispatchedTexts(), []);
  await env.pi.emit("agent_settled", { type: "agent_settled" });
  await flush();
  assert.deepEqual(env.dispatchedTexts(), ["取消后新任务"]);
});

test("QQ 发起的任务仍只允许发起人取消，其他 QQ 用户不能打断", async () => {
  const env = setup();
  const { state } = env;
  await env.say("长任务", "user-A");
  await env.pi.emit("agent_start", { type: "agent_start" }, env.ctx);
  await env.say("/cancel", "user-B");
  assert.match(env.lastReply(), /只有发起人可以取消/);
  assert.equal(env.ctx.aborted, false, "非发起人不能 abort 别人的任务");
  assert.equal(state.cancelled, false);

  await env.say("/cancel", "user-A");
  assert.equal(env.ctx.aborted, true, "发起人仍可取消");
  await env.pi.emit("agent_settled", { type: "agent_settled" });
  await flush();
});

// ---------------------------------------------------------------------------

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL ${name}`);
    console.error(error);
  }
}

fs.rmSync(tmpHome, { recursive: true, force: true });

console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
