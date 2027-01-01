import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { _electron as electron } from "playwright";
import { resolveProviderExecutable } from "../packages/shared/src/executable.ts";
import { spawnProcessSync } from "../packages/shared/src/processRuntime.ts";

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const screens = [
  "welcome",
  "new-project",
  "project-home",
  "quota-tooltip",
  "provider-settings",
  "provider-usage",
  "new-thread",
  "empty-thread",
  "file-diff",
  "thread-details",
  "subagent-chat",
  "transcript",
  "generating",
  "feature-setup",
  "plan-comparison",
  "implementation-review",
  "general-settings",
  "bug-setup",
  "bug-plan-comparison",
  "recovery",
  "recovery-dialog",
  "quick-archive",
  "pstack-setup-thread",
  "pstack-already-set-up",
  "clone-project",
  "new-chat-links-light",
  "new-chat-links-dark",
  "thread-links-light",
  "thread-links-dark",
  "markdown",
  "plan-cards",
  "plan-reader-markdown",
  "approval-request",
  "approval-declined",
  "thread-route",
];
const { values } = parseArgs({
  options: {
    screenshots: { type: "boolean" },
    screen: { type: "string", multiple: true },
    output: { type: "string" },
    list: { type: "boolean" },
  },
});
for (const name of values.screen ?? []) {
  if (!screens.includes(name))
    throw new Error(`Unknown screen "${name}". Use --list to see the available names.`);
}
if (values.list) {
  console.log(screens.join("\n"));
  process.exit(0);
}
const pendingScreens = new Set(
  values.screen ?? (values.screenshots || values.output !== undefined ? screens : []),
);
let screenshotDirectory;

async function capture(page, name) {
  if (!pendingScreens.has(name)) return;
  if (!screenshotDirectory) {
    const output =
      values.output === undefined ? join(root, ".smoke", "screenshots") : resolve(values.output);
    await mkdir(output, { recursive: true });
    screenshotDirectory = await mkdtemp(join(output, "run-"));
    console.log(`Saving Commander screenshots to ${screenshotDirectory}`);
  }
  await page.screenshot({
    path: join(screenshotDirectory, `${name}.png`),
    animations: "disabled",
    scale: "css",
    timeout: 10_000,
  });
  pendingScreens.delete(name);
  console.log(`Captured ${name}.png`);
}

async function captureThemes(page, name) {
  const setDark = (dark) =>
    page.evaluate((on) => document.documentElement.classList.toggle("dark", on), dark);
  await capture(page, `${name}-light`);
  await setDark(true);
  await capture(page, `${name}-dark`);
  await setDark(false);
}

// The placeholder is drawn inside the empty line, so it is not part of the text.
const promptText = (field) =>
  field.evaluate((content) =>
    content.querySelector(".cm-placeholder")
      ? ""
      : Array.from(content.querySelectorAll(".cm-line"), (line) => line.textContent).join("\n"),
  );
const isFocused = (field) =>
  field.evaluate((content) => content.getRootNode().activeElement === content);
const typedLinks = (field) =>
  field
    .locator("[part]")
    .evaluateAll((nodes) => nodes.map((node) => [node.getAttribute("part"), node.textContent]));

const mainPath = resolve(root, "apps/shell/dist/main.cjs");
await access(mainPath);

const tempRoot = await mkdtemp(join(tmpdir(), "commander-electron-smoke-"));
const tempPrefix = `${resolve(tmpdir())}${sep}`;
if (!resolve(tempRoot).startsWith(tempPrefix))
  throw new Error("Smoke data must be created under the system temp directory.");
const home = join(tempRoot, "commander-home");
const userData = join(tempRoot, "electron-user-data");
const projectRoot = join(tempRoot, "project-root");
const fakeBin = join(tempRoot, "fake-bin");
const appData = join(tempRoot, "appdata");
const localAppData = join(tempRoot, "localappdata");
const temp = join(tempRoot, "temp");
const codexHome = join(tempRoot, "codex-home");
const claudeConfig = join(tempRoot, "claude-config");
await Promise.all(
  [home, userData, projectRoot, fakeBin, appData, localAppData, temp, codexHome, claudeConfig].map(
    (path) => mkdir(path),
  ),
);

const fakeCliSource = String.raw`
import {appendFileSync,existsSync,mkdirSync,writeFileSync} from "node:fs";
import {createInterface} from "node:readline";
const provider = process.argv[2];
const args = process.argv.slice(3);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null;
const sent = (model, effort) => appendFileSync(new URL("./sent.jsonl",import.meta.url), JSON.stringify({provider,model,effort})+"\n");

if (provider === "gh") {
  if (args.slice(0,3).join(" ") === "repo clone github.com/example/cloned") {
    mkdirSync(args[3], { recursive: true });
    writeFileSync(args[3] + "/cloned.txt", "cloned");
    process.exit(0);
  }
  if(args.join(" ") !== "issue list --repo github.com/example/demo --state open --limit 200 --json number,title,body") process.exit(1);
  emit([{number:42,title:"Compare audit designs",body:"Record an audit log"},{number:21,title:"Other work",body:""}]);
  process.exit(0);
}
if (args.includes("--version")) {
  process.stdout.write(provider + " smoke-cli 2.1.285\n");
  process.exit(0);
}
if (provider === "codex" && args[0] === "login" && args[1] === "status") process.exit(0);
if (provider === "claude" && args[0] === "auth" && args[1] === "status") {
  process.stdout.write('{"loggedIn":true}\n');
  process.exit(0);
}
if (provider === "agy" && args[0] === "login" && args[1] === "--status") process.exit(0);
if (provider === "codex" && args[0] === "debug") {
  process.stdout.write('{"models":[{"slug":"gpt-6-smoke","visibility":"list"}]}\n');
  process.exit(0);
}
if (provider === "agy" && args[0] === "models") {
  process.stdout.write("smoke-model-low\nsmoke-model-high\n");
  process.exit(0);
}
if (provider === "agy" && args[0] === "usage" && args[1] === "--json") {
  appendFileSync(new URL("./agy-reads",import.meta.url),"1");
  process.stdout.write('{"quotas":[{"label":"Gemini Models · Weekly Limit Remaining","window":"weekly","usedPercent":50},{"label":"Gemini Models · Five Hour Limit Remaining","window":"5h","usedPercent":12},{"label":"Claude and GPT models · Five Hour Limit Remaining","window":"5h","usedPercent":85.7}]}\n');
  process.exit(0);
}

if(provider==="claude" && args.includes("/usage")){
  if(existsSync(new URL("./offline",import.meta.url))) process.exit(1);
  emit({type:"assistant",usage_report:{rate_limits:{limits:[
    {kind:"session",percent:18,resets_at:new Date(Date.now()+45000).toISOString()},
    {kind:"weekly_all",percent:45,resets_at:new Date(Date.now()+345600000).toISOString()}
  ]}}});
  emit({type:"result",subtype:"success"});
  process.exit(0);
}
// Each provider keeps stdin open, so read the handshake and the prompt line by line.
const lines = createInterface({input:process.stdin})[Symbol.asyncIterator]();
const next = async () => {
  const line = await lines.next();
  if (line.done) process.exit(0);
  return JSON.parse(line.value);
};
let prompt;
let promptId;
let threadId;
let resume = args.includes("--resume");
if (provider === "claude") {
  let message = await next();
  while (message.type !== "user") {
    const model = flag("--model");
    emit({type:"control_response",response:{subtype:"success",request_id:message.request_id,
      response:{applied:{model:model ? "claude-"+model+"-5-5" : "claude-opus-5-5",effort:flag("--effort") ?? "medium"}}}});
    message = await next();
  }
  const content = message.message.content;
  prompt = typeof content === "string" ? content : content.map((part) => part.text).join("");
  sent(flag("--model"), flag("--effort"));
}
let requestedModel = null;
while (prompt === undefined) {
  const {id,method,params} = await next();
  const reply = (result) => emit({jsonrpc:"2.0",id,result});
  if (method === "account/rateLimits/read") reply({rateLimits:{primary:{windowDurationMins:300,usedPercent:22,resetsAt:Math.floor(Date.now()/1000)+1800}}});
  else if (method === "thread/start" || method === "thread/resume") {
    resume = method === "thread/resume";
    threadId = params.threadId ?? "smoke-codex-" + process.pid;
    requestedModel = params.model ?? null;
    reply({thread:{id:threadId},model:params.model ?? "gpt-6-smoke",reasoningEffort:"medium"});
  } else if (method === "turn/start") {
    prompt = params.input[0].text;
    sent(requestedModel, params.effort ?? null);
    reply({turn:{id:"turn"}});
  } else if (method === "session/prompt") {
    prompt = params.prompt.map((part) => part.text).join("");
    promptId = id;
    sent(requestedModel, null);
  } else if (method === "session/set_model") {
    requestedModel = params.modelId;
    reply({});
  } else if (id !== undefined) reply({protocolVersion:1,sessionId:"smoke-agy-session",models:{currentModelId:"smoke-model-high"}});
}
const item = (value) => emit({method:"item/completed",params:{threadId,turnId:"turn",item:value}});
const say = (delta) => emit({method:"item/agentMessage/delta",params:{threadId,turnId:"turn",itemId:"message",delta}});
const finish = (inputTokens,outputTokens) => {
  const last = {inputTokens,outputTokens,cachedInputTokens:0,totalTokens:inputTokens+outputTokens};
  emit({method:"thread/tokenUsage/updated",params:{threadId,turnId:"turn",tokenUsage:{last,total:last}}});
  emit({method:"turn/completed",params:{threadId,turn:{id:"turn",status:"completed"}}});
};
const normalizedPrompt = prompt.toLowerCase();
if (normalizedPrompt.includes("read-only planning")) {
  if (normalizedPrompt.includes("compare audit designs") && !prompt.includes("https://github.com/example/demo/issues/42")) process.exit(2);
  if (normalizedPrompt.includes("missing audit record") && !prompt.includes("https://github.com/example/demo/issues/21")) process.exit(2);
}
const hold = normalizedPrompt.includes("hold generation");
const follow = normalizedPrompt.includes("follow behavior");
const label = provider === "codex" ? "Codex" : "Claude";

if(provider==="codex"&&normalizedPrompt.includes("uncertain delivery fixture")){
 say("Partial response without terminal evidence");
 process.exit(0);
}else if(provider==="codex"&&normalizedPrompt.includes("permission fixture")){
 emit({id:"ask",method:"item/commandExecution/requestApproval",params:{threadId,turnId:"turn",itemId:"command",command:"npm test",reason:"Check the fix"}});
 const {result} = await next();
 if(result.decision==="accept") say("Fake Codex ran the approved command.");
 finish(1,1);
}else if(!args.includes("quota-fixture") && normalizedPrompt.includes("missing audit record") && normalizedPrompt.includes("read-only planning") && provider!=="agy"){
  const codex=provider==="codex";
  const plan=codex?[
    "Approach","Write the audit entry in the same transaction as the retry. Keep the existing request ID as the idempotency key.",
    "","## Design","- reuse "+String.fromCharCode(96)+"requestId"+String.fromCharCode(96),"- [notes](https://example.com/notes)",
    "","| Table | Write |","| --- | --- |","| audit | insert |","",String.fromCharCode(96).repeat(3),"insert "+"w".repeat(300),String.fromCharCode(96).repeat(3),
    "","Phases","1. Reproduce the dropped entry with a retry fixture.","2. Move the write inside the transaction.","3. Check rollback and replay behavior.",
    "","Files","src/retry.ts and src/audit.ts","","Risks","Longer transactions may delay concurrent writes.","","Verification","Replay a request twice and check that one entry survives.",
    "","Assumptions","The audit store shares the request database."
  ]:[
    "Approach","Persist a pending event with each retry and let the existing worker deliver it after commit.",
    "","Phases","1. Record a pending event with the request.","2. Drain the queue in order.","3. Deduplicate deliveries by event ID.",
    "","Files","src/worker.ts and src/events.ts","","Risks","A stalled worker delays visibility.","","Verification","Interrupt delivery and restart the worker. Confirm there is one audit record.",
    "","Assumptions","The worker can read pending events."
  ];
  const text=plan.join(String.fromCharCode(10));
  if(codex){
    say(text);
    finish(40,120);
  }else{
    emit({type:"system",subtype:"init",session_id:"smoke-bug-claude"});
    emit({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text}}});
    emit({type:"result",subtype:"success",usage:{input_tokens:60,output_tokens:112,total_tokens:172}});
  }
}else if(normalizedPrompt.includes("markdown fixture")){
 const tick=String.fromCharCode(96), fence=tick.repeat(3);
 const text=["## Result","Line one","Line two with "+tick+"inline code"+tick+" and **bold**.","","- first","- second","  - [x] nested task","",
   "| File | Change |","| --- | --- |","| a.ts | renamed |","",fence+"ts","const wide = '"+"w".repeat(300)+"';","  indented();",fence,"",
   "[docs](https://example.com/docs), [local](src/app.ts) and ![pixel](https://example.com/pixel.png) <b>raw</b>"].join(String.fromCharCode(10));
 if(provider==="codex"){
  say(text);
  finish(1,1);
 }else{
  emit({type:"system",subtype:"init",session_id:"smoke-markdown"});
  emit({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text}}});
  emit({type:"result",subtype:"success",usage:{input_tokens:1,output_tokens:1,total_tokens:2}});
 }
}else if(provider==="agy"){
 const plan=["Approach","Trace the missing audit record through the write path.","","Files","src/audit.ts and tests/audit.test.ts","","Risks","Retries could duplicate an entry.","","Verification","Replay the failing request and assert one entry.","","Assumptions","The store supports transactions.","",...Array.from({length:24},(_,i)=>"Phase "+(i+1)+": Reproduce the failure on fixture "+(i+1)+". Check the persisted audit trail before continuing.")].join(String.fromCharCode(10));
 emit({jsonrpc:"2.0",method:"session/update",params:{sessionId:"smoke-agy-session",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:plan}}}});
 emit({jsonrpc:"2.0",id:promptId,result:{stopReason:"end_turn",usage:{inputTokens:8,outputTokens:2,totalTokens:10}}});
}else if (provider === "codex") {
  if (!hold && !resume) {
    const call = { id:"call-1", type:"collabAgentToolCall", tool:"spawnAgent", senderThreadId:threadId,
      receiverThreadIds:["smoke-child"], prompt:"Check the fixture", status:"completed" };
    item({...call,agentsStates:{"smoke-child":{status:"running",message:null}}});
    item({...call,id:"call-2",tool:"wait",prompt:null,
      agentsStates:{"smoke-child":{status:"completed",message:"Fixture checked"}}});
  }
  say(hold ? "Cancellation target " : "Fake " + label + (resume ? " resumed " : " first "));
  if (hold) {
    setInterval(() => {}, 1000);
  } else {
    if (normalizedPrompt.includes("first codex turn")) {
      while (!existsSync(new URL("./finish-first", import.meta.url))) await delay(25);
    } else await delay(600);
    while (existsSync(new URL("./hold-turn", import.meta.url))) await delay(25);
    say("response.");
    await delay(100);
    finish(3,5);
  }
} else if (provider === "claude") {
  emit({ type: "system", subtype: "init", session_id: flag("--resume") ?? "smoke-claude-" + process.pid });
  if (normalizedPrompt.includes("hand off to claude") && !resume) {
    const id = "toolu_review";
    emit({type:"assistant",message:{id:"delegate",content:[{type:"tool_use",id,name:"Agent",input:{subagent_type:"Reviewer"}}]}});
    emit({type:"user",parent_tool_use_id:id,message:{content:"Review the changes"}});
    emit({type:"assistant",parent_tool_use_id:id,message:{id:"reply",content:[{type:"text",text:"The changes look good."}]}});
    emit({type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content:"Done"}]}});
  }
  if(args.includes("quota-fixture")){
    emit({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:"Completed: traced retry. Remaining: regression test."}}});
    emit({type:"rate_limit_event",rate_limit_info:{status:"rejected",rateLimitType:"five_hour"}});
    emit({type:"result",subtype:"error_during_execution"});
    process.exitCode=1;
  } else if (follow) {
    if (!resume) process.exit(2);
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Follow start " } } });
    for (let index = 0; index < 16; index += 1) {
      await delay(120);
      const text = ("follow-chunk-" + index + " ").repeat(200);
      emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
    }
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Follow stream finished." } } });
    await delay(100);
    emit({ type: "result", subtype: "success", usage: { input_tokens: 4, output_tokens: 80, total_tokens: 84 } });
  } else if (hold) {
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Cancellation target " } } });
    while (!existsSync(new URL("./continue-offscreen", import.meta.url))) await delay(25);
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "still running" } } });
    setInterval(() => {}, 1000);
  } else {
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: resume && normalizedPrompt.includes("approved multiphase") ? "Fake Claude resumed " : "Fake Claude " } } });
    if (resume && normalizedPrompt.includes("approved multiphase")) {
      emit({type:"control_request",request_id:"ask",request:{subtype:"can_use_tool",tool_name:"Bash",input:{command:"npm publish"}}});
      await next();
      while (!existsSync(new URL("./finish-plan", import.meta.url))) await delay(25);
    } else await delay(250);
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "response." } } });
    await delay(100);
    emit({ type: "result", subtype: "success", usage: { input_tokens: 4, output_tokens: 6, total_tokens: 10 } });
  }
} else {
  process.exit(2);
}
`;

const nodePath = process.execPath.replaceAll('"', '""');
const fakeCli = join(fakeBin, "fake-provider.mjs");
await writeFile(fakeCli, fakeCliSource, "utf8");
const wrapperPaths = {};
for (const provider of ["codex", "claude", "agy", "gh"]) {
  const wrapper = join(fakeBin, `${provider}.cmd`);
  await writeFile(
    wrapper,
    `@echo off\r\n"${nodePath}" "%~dp0fake-provider.mjs" ${provider} %*\r\n`,
    "utf8",
  );
  wrapperPaths[provider] = wrapper;
}

const environmentKeys = new Set([
  "SYSTEMROOT",
  "WINDIR",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "NUMBER_OF_PROCESSORS",
  "PUBLIC",
]);
const smokeEnvironment = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined && environmentKeys.has(key.toUpperCase())) smokeEnvironment[key] = value;
}
const systemRoot =
  Object.entries(smokeEnvironment).find(([key]) => key.toUpperCase() === "SYSTEMROOT")?.[1] ??
  Object.entries(smokeEnvironment).find(([key]) => key.toUpperCase() === "WINDIR")?.[1];
if (!systemRoot) throw new Error("Windows system root is not available for the Electron smoke.");
const git = resolveProviderExecutable("git");
assert.ok(git, "The desktop smoke needs Git on PATH.");
smokeEnvironment.PATH = [fakeBin, join(systemRoot, "System32"), systemRoot, dirname(git)].join(";");
smokeEnvironment.COMSPEC = join(systemRoot, "System32", "cmd.exe");
smokeEnvironment.TEMP = temp;
smokeEnvironment.TMP = temp;
smokeEnvironment.USERPROFILE = tempRoot;
smokeEnvironment.HOME = tempRoot;
smokeEnvironment.APPDATA = appData;
smokeEnvironment.LOCALAPPDATA = localAppData;
smokeEnvironment.HOMEDRIVE = tempRoot.slice(0, 2);
smokeEnvironment.HOMEPATH = tempRoot.slice(2);
smokeEnvironment.CODEX_HOME = codexHome;
smokeEnvironment.CLAUDE_CONFIG_DIR = claudeConfig;
smokeEnvironment.VIBEINATOR_HOME = home;

const electronPath = require("electron");
let electronApp = null;

async function launch() {
  electronApp = await electron.launch({
    executablePath: electronPath,
    args: [`--user-data-dir=${userData}`, mainPath],
    env: smokeEnvironment,
  });
}

async function configureProvider(page, provider, executablePath) {
  await page.locator("#configure-provider").click();
  await page.locator("#provider").selectOption(provider);
  await page.locator("#provider-executable-input").fill(executablePath);
  await page.locator("#provider-form button[type=submit]").click();
  await page.locator("#provider-dialog").waitFor({ state: "hidden" });
}

async function gracefulQuit() {
  if (!electronApp) return;
  const child = electronApp.process();
  const exited = new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(
      () => rejectExit(new Error("Electron did not finish graceful shutdown.")),
      20_000,
    );
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveExit();
      else rejectExit(new Error(`Electron exited with code ${code}.`));
    });
  });
  await electronApp.evaluate(({ app }) => {
    setTimeout(() => app.quit(), 0);
  });
  await exited;
  await electronApp.close();
  electronApp = null;
}

try {
  const gitOptions = { cwd: projectRoot, env: smokeEnvironment, timeout: 15_000, encoding: "utf8" };
  const init = spawnProcessSync("git", ["init", "-b", "smoke"], gitOptions);
  assert.equal(init.status, 0, init.stderr);
  await writeFile(join(projectRoot, "summary.txt"), "tracked change\n");
  const add = spawnProcessSync("git", ["add", "summary.txt"], gitOptions);
  assert.equal(add.status, 0, add.stderr);
  await launch();
  let page = await electronApp.firstWindow();
  const pageErrors = [];
  // Console errors include anything the content security policy blocks.
  const watch = (page) => {
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") pageErrors.push(message.text());
    });
  };
  watch(page);
  await page.locator("#welcome").waitFor({ state: "visible" });
  await page.locator("#projects").waitFor();

  await page.waitForFunction(
    () => {
      const canvas = document.querySelector("#welcome canvas");
      if (!canvas || canvas.width <= 300) return false;
      return canvas
        .getContext("2d")
        .getImageData(0, 0, canvas.width, canvas.height)
        .data.some((value) => value > 0);
    },
    undefined,
    { polling: 250 },
  );
  await page.locator("#welcome-new-project").getByText("Create a project").waitFor();
  await capture(page, "welcome");
  await page.locator("#welcome-new-project").click();
  await page.locator("#project-dialog").waitFor({ state: "visible" });
  await page.locator("#project-name-input").fill("Commander smoke project");
  await capture(page, "new-project");
  await page.locator("#project-root-input").fill(projectRoot);
  const setupPstack = page.getByRole("checkbox", { name: "Set up pstack" });
  assert.equal(await setupPstack.isChecked(), false);
  await setupPstack.check();
  await page.locator("#project-form button[type=submit]").click();
  await page
    .locator("#projects .item-button")
    .filter({ hasText: "Commander smoke project" })
    .waitFor();
  await page.locator("#project-dialog").waitFor({ state: "hidden" });
  const newChat = () => page.locator("#new-chat-prompt .cm-content");
  const prompt = () => page.locator("#prompt .cm-content");
  await newChat().waitFor();
  assert.ok(await isFocused(newChat()));
  await capture(page, "project-home");
  await page.locator("#new-task").click();
  assert.ok(await isFocused(newChat()));
  const linkText =
    "See https://github.com/example/demo/issues/42 and https://example.com/a_(b). javascript:alert(1)";
  const links = [
    ["link github", "https://github.com/example/demo/issues/42"],
    ["link", "https://example.com/a_(b)"],
  ];
  await page.keyboard.type("  " + linkText);
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("second line");
  assert.equal(await promptText(newChat()), `  ${linkText}\nsecond line`);
  assert.deepEqual(await typedLinks(newChat()), links);
  await captureThemes(page, "new-chat-links");
  await newChat().fill("");
  // Enter that confirms an input method's text must not send it.
  const devtools = await page.context().newCDPSession(page);
  await devtools.send("Input.imeSetComposition", {
    text: "にほん",
    selectionStart: 3,
    selectionEnd: 3,
  });
  await devtools.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 229,
  });
  await devtools.send("Input.insertText", { text: "日本" });
  assert.equal(await promptText(newChat()), "日本");
  await newChat().fill("");
  const secondRoot = join(tempRoot, "second-project");
  await mkdir(secondRoot);
  await page.locator("#new-project").click();
  await page.locator("#project-name-input").fill("Second project");
  await page.locator("#project-root-input").fill(secondRoot);
  await page.locator("#project-form button[type=submit]").click();
  await page.locator("#project-dialog").waitFor({ state: "hidden" });
  const project = page.locator("#projects button").filter({ hasText: "Commander smoke project" });
  // Empty threads come from the CLI. The new chat screen always sends a first message.
  for (const title of ["Other thread", "Streaming and recovery smoke"])
    await page.evaluate(async (title) => {
      const list = await window.commander.dispatch(crypto.randomUUID(), { type: "projects.list" });
      const { id } = list.value.projects.find((p) => p.name === "Commander smoke project");
      const created = await window.commander.dispatch(crypto.randomUUID(), {
        type: "tasks.create",
        projectId: id,
        title,
      });
      if (!created.ok) throw new Error(created.error.message);
    }, title);
  await project.click();
  await page
    .locator("#projects [aria-expanded=true]")
    .filter({ hasText: "Commander smoke project" })
    .waitFor();

  await configureProvider(page, "antigravity", wrapperPaths.agy);
  const agyRow = page.locator("#usage-overview button").filter({ hasText: "Antigravity" });
  await agyRow.getByText("88% left").waitFor();
  const readsPath = join(fakeBin, "agy-reads");
  const reads = await readFile(readsPath, "utf8");
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
  });
  const tip = page.getByRole("tooltip");
  // Moving the real mouse during the run can end a hover before the tooltip opens.
  for (let tries = 0; tries < 5 && !(await tip.isVisible()); tries += 1) {
    await agyRow.hover();
    await tip.waitFor({ timeout: 2_000 }).catch(() => {});
  }
  await tip.getByText("Gemini · Weekly").waitFor();
  await tip.getByText("Gemini · 5h").waitFor();
  await tip.getByText(/Updated/).waitFor();
  await capture(page, "quota-tooltip");
  await page.mouse.move(0, 0);
  assert.equal(await readFile(readsPath, "utf8"), reads);
  await page.locator("#configure-provider").click();
  await page.locator("#show-usage").click();
  await page.locator("#usage-result").getByText("88% left").waitFor();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await configureProvider(page, "codex", wrapperPaths.codex);
  await page.locator("#configure-provider").click();
  await page
    .locator("#provider-status")
    .getByText(/Installed.*signed in/i)
    .waitFor();
  await capture(page, "provider-settings");
  await page.locator("#show-usage").click();
  await page.locator("#usage-result").getByText("78% left").waitFor();
  await capture(page, "provider-usage");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  const other = () => page.locator("#tasks button").filter({ hasText: "Other thread" });
  const origin = page
    .locator("#projects button")
    .filter({ hasText: "Streaming and recovery smoke" });
  await page.locator("#quick-options").getByText("Other thread").waitFor();
  await capture(page, "new-thread");
  await origin.click();
  await page.locator("#task-title").getByText("Streaming and recovery smoke").waitFor();

  await page.locator("#chat-tokens").getByText("0 tok", { exact: true }).waitFor();
  if ((await page.locator("#toggle-summary").getAttribute("aria-expanded")) !== "true")
    await page.locator("#toggle-summary").click();
  await page.getByText("Send a message to start this thread.").waitFor();
  await capture(page, "empty-thread");
  await page.getByRole("button", { name: "View diff for summary.txt" }).click();
  await page.locator("#summary-diff pre").filter({ hasText: "+tracked change" }).waitFor();
  await capture(page, "file-diff");
  await page.keyboard.press("Escape");
  await page.locator("#toggle-summary").click();
  await page.locator("#task-summary").waitFor({ state: "hidden" });
  await page.locator("#toggle-summary").click();
  await page.locator("#thread-details-button").click();
  await page.locator("#thread-details").waitFor();
  await page.keyboard.press("Tab");
  assert.ok(
    await page
      .locator("#thread-details")
      .evaluate((dialog) => dialog.contains(document.activeElement)),
  );
  await capture(page, "thread-details");
  await page.keyboard.press("Escape");
  await page.locator("#thread-details").waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.id === "thread-details-button");
  await page.getByRole("button", { name: "Thread actions" }).click();
  await page.getByRole("menu").waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await page.getByRole("menu").waitFor({ state: "hidden" });
  await prompt().fill("First Codex turn");
  await page.locator("#send-turn").click();
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll(".message-content")).some(
      (node) => node.textContent === "Fake Codex first",
    ),
  );
  assert.equal(await page.locator(".message-content").last().textContent(), "Fake Codex first");
  await other().click();
  await page.locator("#task-title").getByText("Other thread").waitFor();
  await origin.locator(".activity-mark").waitFor();
  assert.equal(await other().locator(".activity-mark").count(), 0);
  assert.equal(await page.locator("#stop-turn, #messages .message-content").count(), 0);
  await prompt().fill("Draft in the other thread");
  await page.locator("#new-task").click();
  await newChat().fill("Hold generation in parallel!");
  // Keys can queue up while the page is busy. Enter must still send the text without the "!".
  await newChat().evaluate((field) => {
    for (const key of ["Backspace", "Enter"])
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, composed: true }),
      );
  });
  await page
    .locator("#task-title")
    .getByText("Hold generation in parallel", { exact: true })
    .waitFor();
  const parallel = page.locator("#tasks button").filter({ hasText: "Hold generation in parallel" });
  await page.locator("#messages").getByText("Cancellation target", { exact: true }).waitFor();
  assert.equal(await page.locator('.message[data-role="user"]').count(), 1);
  assert.equal(await page.locator("#permission-profile-select").inputValue(), "read-only");
  assert.equal(await promptText(prompt()), "");
  assert.equal(await page.locator("#tasks .activity-mark").count(), 2);
  await origin.click();
  await page.locator("#messages").getByText("Fake Codex first", { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator("#messages").innerText(), /Cancellation target/);
  await parallel.click();
  await page.locator("#messages").getByText("Cancellation target", { exact: true }).waitFor();
  await page.locator("#stop-turn").click();
  await parallel.locator(".activity-mark").waitFor({ state: "hidden" });
  assert.ok(await origin.locator(".activity-mark").isVisible());
  await other().click();
  await page.locator("#task-title").getByText("Other thread").waitFor();
  assert.equal(await promptText(prompt()), "Draft in the other thread");
  await writeFile(join(fakeBin, "finish-first"), "");
  await origin.locator(".activity-mark").waitFor({ state: "hidden" });
  assert.ok(await page.locator("#task-title").getByText("Other thread").isVisible());
  assert.equal(await page.locator("#messages .message-content").count(), 0);
  assert.equal(await promptText(prompt()), "Draft in the other thread");
  await origin.click();
  await page
    .locator(".message-content")
    .filter({ hasText: "Fake Codex first response." })
    .waitFor();
  await page.waitForFunction(
    () => document.querySelector("#send-turn")?.hasAttribute("disabled") === false,
  );
  assert.equal(await page.locator("#chat-tokens").textContent(), "8 tok · Cache hit 0%");
  const agentThread = (provider) =>
    page.locator("#summary-agents button").filter({ hasText: provider });
  const childChat = page.locator("#task-summary #summary-chat");
  await agentThread("Codex").click();
  await childChat.filter({ hasText: "Fixture checked" }).waitFor();
  assert.match(await childChat.innerText(), /Check the fixture/);
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.doesNotMatch(await page.locator("#chat").innerText(), /Fixture checked/);
  await capture(page, "subagent-chat");
  // Links open through the main process. Never open a real browser here.
  assert.ok(
    await electronApp.evaluate(({ shell }) => {
      globalThis.openedLinks = [];
      shell.openExternal = async (url) => void globalThis.openedLinks.push(url);
      return String(shell.openExternal).includes("openedLinks");
    }),
  );
  const openedLinks = () => electronApp.evaluate(() => globalThis.openedLinks);
  const sentText = `Resume Codex session\n${linkText}`;
  await prompt().click();
  await page.keyboard.type("Resume Codex session");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type(linkText);
  await prompt().locator("[part~=github]").click();
  assert.deepEqual(await openedLinks(), []);
  await prompt()
    .locator("[part~=github]")
    .click({ modifiers: ["Control"] });
  assert.deepEqual(await openedLinks(), [links[0][1]]);
  await page.keyboard.press("Enter");
  await page
    .locator(".message-content")
    .filter({ hasText: "Fake Codex resumed response." })
    .waitFor();
  await page.waitForFunction(
    () => document.querySelector("#send-turn")?.hasAttribute("disabled") === false,
  );

  const sent = page.locator('.message[data-role="user"] .message-content').last();
  assert.equal(await sent.textContent(), sentText);
  assert.deepEqual(
    await sent
      .locator("a")
      .evaluateAll((nodes) => nodes.map((node) => [node.className, node.textContent])),
    links,
  );
  await sent.locator("a").last().click();
  assert.deepEqual(await openedLinks(), [links[0][1], links[1][1]]);
  // Undo must not bring back the sent message.
  await prompt().press("Control+z");
  assert.equal(await promptText(prompt()), "");
  await page.keyboard.type("Then https://github.com/example/demo/pull/7");
  await captureThemes(page, "thread-links");

  assert.ok(await childChat.isVisible());
  await configureProvider(page, "claude", wrapperPaths.claude);
  await prompt().fill("Hand off to Claude");
  await page.locator("#send-turn").click();
  await page.getByRole("button", { name: "Send with Claude" }).click();
  await page.locator(".message-content").filter({ hasText: "Fake Claude response." }).waitFor();
  await page.waitForFunction(
    () => document.querySelector("#send-turn")?.hasAttribute("disabled") === false,
  );

  assert.equal(await page.locator("#chat-tokens").textContent(), "26 tok");
  await agentThread("Claude").click();
  await childChat.filter({ hasText: "The changes look good." }).waitFor();
  assert.match(await childChat.innerText(), /Review the changes/);
  assert.doesNotMatch(await childChat.innerText(), /Fixture checked/);
  assert.doesNotMatch(await page.locator("#chat").innerText(), /The changes look good/);
  await agentThread("Codex").click();
  await childChat.filter({ hasText: "Fixture checked" }).waitFor();
  await page.getByRole("button", { name: "Back to summary" }).press("Enter");
  await page.locator("#summary-files").waitFor();
  assert.equal(await childChat.count(), 0);
  await capture(page, "transcript");
  await prompt().fill("Follow behavior in transcript");
  await page.locator("#send-turn").click();
  await page.waitForFunction(() => {
    const bodies = document.querySelectorAll(".message[data-role='assistant'] .message-content");
    const body = bodies.item(bodies.length - 1);
    return body?.textContent?.includes("follow-chunk-3") ?? false;
  });
  const attachedGap = await page.evaluate(() => {
    const view = document.querySelector("#messages");
    return view ? view.scrollHeight - view.clientHeight - view.scrollTop : Number.POSITIVE_INFINITY;
  });
  assert.ok(attachedGap <= 24, "an attached transcript reader should follow streamed growth");
  await page.evaluate(() => {
    const view = document.querySelector("#messages");
    if (view) view.scrollTop = 0;
  });
  await page.waitForFunction(() => {
    const bodies = document.querySelectorAll(".message[data-role='assistant'] .message-content");
    const body = bodies.item(bodies.length - 1);
    return body?.textContent?.includes("follow-chunk-7") ?? false;
  });
  const detachedTop = await page.evaluate(
    () => document.querySelector("#messages")?.scrollTop ?? -1,
  );
  assert.equal(detachedTop, 0, "stream growth should not pull a reader away from older messages");
  await page.evaluate(() => {
    const view = document.querySelector("#messages");
    if (view) view.scrollTop = view.scrollHeight;
  });
  await page.waitForFunction(() => {
    const bodies = document.querySelectorAll(".message[data-role='assistant'] .message-content");
    const body = bodies.item(bodies.length - 1);
    return body?.textContent?.includes("follow-chunk-11") ?? false;
  });
  const reattachedGap = await page.evaluate(() => {
    const view = document.querySelector("#messages");
    return view ? view.scrollHeight - view.clientHeight - view.scrollTop : Number.POSITIVE_INFINITY;
  });
  assert.ok(reattachedGap <= 24, "scrolling back to the bottom should restore end-follow");
  await page.locator(".message-content").filter({ hasText: "Follow stream finished." }).waitFor();
  await page.waitForFunction(
    () => document.querySelector("#send-turn")?.hasAttribute("disabled") === false,
  );
  const settledGap = await page.evaluate(() => {
    const view = document.querySelector("#messages");
    return view ? view.scrollHeight - view.clientHeight - view.scrollTop : Number.POSITIVE_INFINITY;
  });
  assert.ok(settledGap <= 24, "the final settled transcript should remain attached to the bottom");

  await page.evaluate(() => {
    window.__commanderSmokeEvents = [];
    window.commander.onEvent((event) => window.__commanderSmokeEvents.push(event));
  });
  const cancelEventOffset = await page.evaluate(() => window.__commanderSmokeEvents.length);
  await prompt().fill("Hold generation for cancellation");
  await page.locator("#send-turn").click();
  await page.locator(".message-content").filter({ hasText: "Cancellation target" }).waitFor();
  assert.equal(await page.locator("#messages canvas").count(), 0);
  const mark = page.locator("#messages [role=status] .activity-mark");
  await mark.waitFor();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const strip = mark.locator(":scope > span");
  const offset = await strip.evaluate((el) => getComputedStyle(el).transform);
  await page.waitForFunction((previous) => {
    const strip = document.querySelector("#messages [role=status] .activity-mark > span");
    return getComputedStyle(strip).transform !== previous;
  }, offset);
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await mark.evaluate((el) => el.getAnimations({ subtree: true }).length), 0);
  await page.emulateMedia({ reducedMotion: null });
  await page.locator("#stop-turn").waitFor();
  await capture(page, "generating");
  await page.locator("#projects button").filter({ hasText: "Second project" }).click();
  await page.locator("#new-chat").waitFor();
  await origin.locator(".activity-mark").waitFor();
  await writeFile(join(fakeBin, "continue-offscreen"), "");
  await page.waitForFunction(() =>
    window.__commanderSmokeEvents.some(
      (event) => event.type === "turn.text.delta" && event.text.includes("still running"),
    ),
  );
  await origin.click();
  await page
    .locator("#messages .message-content")
    .filter({ hasText: "Cancellation target still running" })
    .waitFor();
  assert.equal(
    await page
      .locator("#messages .message-content")
      .filter({ hasText: "Hold generation for cancellation" })
      .count(),
    1,
  );
  await page.locator("#stop-turn").click();
  await page.locator("#send-turn").waitFor({ state: "visible" });
  await page.waitForFunction(
    () => document.querySelector("#send-turn")?.hasAttribute("disabled") === false,
  );
  const cancelEvents = await page.evaluate(
    (offset) => window.__commanderSmokeEvents.slice(offset),
    cancelEventOffset,
  );
  const cancelRequestIds = new Set(cancelEvents.map((event) => event.requestId));
  assert.equal(
    cancelRequestIds.size,
    1,
    "all events from the cancelled generation must share its request ID",
  );
  const cancelRequestId = [...cancelRequestIds][0];
  assert.ok(
    cancelEvents.some(
      (event) => event.type === "turn.stop-requested" && event.requestId === cancelRequestId,
    ),
  );
  assert.ok(
    cancelEvents.some(
      (event) =>
        event.type === "turn.finished" &&
        event.requestId === cancelRequestId &&
        event.outcome === "cancelled",
    ),
  );

  await page.locator("#configure-provider").click();
  await page.locator("#show-usage").click();
  await page.locator("#usage-result").waitFor({ state: "visible" });
  assert.equal(await page.locator("#chat-tokens").textContent(), "110 tok");
  assert.match(await page.locator("#usage-result").textContent(), /82% left/);
  assert.match(await page.locator("#usage-result").textContent(), /94 total/);
  const meters = page.locator("#usage-result").getByRole("meter");
  assert.deepEqual(
    await meters.evaluateAll((nodes) =>
      nodes.map((node) => Number(node.getAttribute("aria-valuenow"))).sort(),
    ),
    [55, 82],
  );
  assert.equal(
    await page
      .locator("#usage-overview button")
      .filter({ hasText: "Claude" })
      .locator("circle[pathLength]")
      .getAttribute("stroke-dasharray"),
    "82 100",
  );
  const countdown = await page.locator("#usage-result small").first().textContent();
  assert.match(countdown, /Resets in/);
  await page.waitForFunction(
    (old) => document.querySelector("#usage-result small")?.textContent !== old,
    countdown,
  );
  await writeFile(join(fakeBin, "offline"), "");
  await page.locator("#refresh-usage").click();
  await page
    .locator("#usage-status")
    .getByText(/Refresh failed/)
    .waitFor();
  assert.match(await page.locator("#usage-result").textContent(), /55% left/);
  await page.getByRole("button", { name: "Close", exact: true }).click();

  const readResult = await page.evaluate(async () =>
    window.commander.dispatch(crypto.randomUUID(), { type: "projects.list" }),
  );
  assert.equal(readResult.ok, true, "a project read should work after cancelling one generation");
  const binary = join(
    dirname(mainPath),
    process.platform === "win32" ? "commander.exe" : "commander",
  );
  const cli = (...args) => {
    const output = spawnProcessSync(binary, [...args, "--json"], {
      env: smokeEnvironment,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(output.status, 0, output.stderr);
    return JSON.parse(output.stdout.trim().split("\n").at(-1));
  };
  const server = cli("server", "status").status;
  assert.ok(server.activeConnections >= 2);
  assert.deepEqual(cli("project", "list").value, readResult.value);
  assert.equal(cli("server", "status").status.instanceId, server.instanceId);
  await gracefulQuit();

  await launch();
  page = await electronApp.firstWindow();
  watch(page);
  await page.locator("#chat").waitFor({ state: "visible" });
  await page.locator("#task-title").getByText("Streaming and recovery smoke").waitFor();
  await page
    .locator(".message-content")
    .filter({ hasText: "Fake Codex first response." })
    .waitFor();
  await page
    .locator(".message-content")
    .filter({ hasText: "Fake Codex resumed response." })
    .waitFor();
  await page.locator(".message-content").filter({ hasText: "Fake Claude response." }).waitFor();
  await page
    .locator("#usage-overview")
    .getByText(/82% left.*stale/)
    .waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("commander.provider")), "claude");
  assert.equal(await page.locator("#chat-tokens").textContent(), "110 tok");
  if ((await page.locator("#toggle-summary").getAttribute("aria-expanded")) !== "true")
    await page.locator("#toggle-summary").click();
  await agentThread("Claude").click();
  await page.locator("#summary-chat").filter({ hasText: "The changes look good." }).waitFor();
  await agentThread("Codex").click();
  await page.locator("#summary-chat").filter({ hasText: "Fixture checked" }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#summary-files").waitFor();
  await page.locator("#configure-provider").click();
  await page.waitForFunction(() => {
    const text = document.querySelector("#provider-status")?.textContent ?? "";
    return text.includes("Installed") && text.includes("signed in");
  });
  await page.locator("#show-usage").click();
  await page
    .locator("#usage-status")
    .getByText(/Refresh failed/)
    .waitFor();
  await page.locator("#usage-result").getByText("55% left").waitFor();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page
    .locator("#projects button")
    .filter({ hasText: "Commander smoke project" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Configure project" }).click();
  await page.locator('input[name="githubRepo"]').fill("https://github.com/example/demo.git");
  await page.locator("#project-submit").click();
  await page.locator("#project-dialog").waitFor({ state: "hidden" });
  await page.locator("#new-task").click();
  const guidance = () => page.getByRole("checkbox", { name: /Use pstack guidance/ });
  await newChat().press("#");
  await page.locator("#quick-options button").first().waitFor();
  await page.keyboard.press("ArrowDown");
  assert.ok(
    await page
      .locator("#quick-options button")
      .first()
      .evaluate((option) => option === document.activeElement),
  );
  await page.keyboard.press("Escape");
  await page.keyboard.type("record");
  await page
    .locator("#quick-options")
    .getByText("Compare audit designs", { exact: true })
    .waitFor();
  assert.equal(
    await page.locator("#quick-options").getByText("Other work", { exact: true }).count(),
    0,
  );
  await newChat().press("Enter");
  await page.locator("#linked-issue").getByText("Compare audit designs").waitFor();
  assert.equal(await promptText(newChat()), "");
  await page.keyboard.press("Control+z");
  assert.equal(await promptText(newChat()), "");
  assert.equal((await page.locator("#new-chat-send").innerText()).trim(), "Build");
  await page.locator("#thread-settings").click();
  await page.locator("#thread-settings-panel input[type=range]").fill("2");
  assert.equal(await guidance().isChecked(), true);
  await page.getByRole("checkbox", { name: "Codex planner", exact: true }).check();
  await page.getByRole("checkbox", { name: "Claude planner", exact: true }).check();
  await capture(page, "feature-setup");
  await page.locator("#new-chat-send").getByText("Start planning").click();
  await page
    .locator(".workflow-plan-select")
    .filter({ hasText: "Fake Claude response." })
    .waitFor();
  await page
    .locator(".workflow-plan-select")
    .filter({ hasText: "Fake Codex first response." })
    .click();
  await page.locator("#expand-plans").click();
  await page.locator("#plan-reader-content").waitFor();
  await capture(page, "plan-comparison");
  await page
    .locator("#plan-reader-content article")
    .filter({ hasText: "Fake Claude response." })
    .getByRole("button", { name: "Use this plan" })
    .click();
  assert.equal(await page.locator("#workflow-implement-provider").inputValue(), "claude");
  await page.locator("#workflow-implement-model").fill("different");
  assert.match(await page.locator("#workflow-reuse-note").textContent(), /fresh handoff/i);
  await page.locator("#workflow-implement-model").fill("");
  await page.getByRole("checkbox", { name: "Allow workspace writes", exact: true }).check();
  assert.match(await page.locator("#workflow-reuse-note").textContent(), /reus|resum/i);
  await page.locator("#workflow-implement-button").click();
  await page.locator("#messages").getByText("Fake Claude resumed", { exact: true }).waitFor();
  // Claude planned in its own hidden thread. Its refusal shows here while the turn still runs.
  await page.locator("#approval-card").getByRole("button", { name: "Decline" }).click();
  await page.locator(".approval-refused").getByText("npm publish").waitFor();
  assert.ok(await page.locator("#stop-turn").isVisible());
  await other().click();
  await page.locator("#task-title").getByText("Other thread").waitFor();
  const implementation = page.locator("#tasks button").filter({ hasText: "Compare audit designs" });
  await implementation.locator(".activity-mark").waitFor();
  await implementation.click();
  await page.locator("#stop-turn").waitFor();
  // While a turn runs, the composer shows that turn.
  const runningAs = async (name) => {
    await page.locator("#prompt .cm-placeholder").getByText(`Message ${name}…`).waitFor();
    assert.ok((await page.locator("#model-menu-trigger").textContent()).startsWith(name));
  };
  await runningAs("Claude");
  await writeFile(join(fakeBin, "finish-plan"), "");
  await page.locator("#workflow-phase").getByText("implemented", { exact: true }).waitFor();
  await page.locator("#model-menu-trigger").click();
  await page.getByRole("menuitemradio", { name: "High", exact: true }).click();
  await page.getByRole("menu").waitFor({ state: "hidden" });
  if ((await page.locator("#workflow-toggle").getAttribute("aria-expanded")) === "false")
    await page.locator("#workflow-toggle").click();
  await page.locator("#workflow-verify").waitFor();
  await page
    .locator(".message-content")
    .filter({ hasText: "Fake Claude resumed response." })
    .waitFor({ state: "attached" });
  assert.equal(await page.locator("#chat-tokens").textContent(), "28 tok");
  await page.locator("#workflow-verify-provider").selectOption("codex");
  await writeFile(join(fakeBin, "hold-turn"), "");
  await page.locator("#workflow-verify-button").click();
  await runningAs("Codex");
  await rm(join(fakeBin, "hold-turn"));
  await page.locator("#chat-tokens").getByText("36 tok", { exact: true }).waitFor();
  assert.match(await page.locator("#model-menu-trigger").textContent(), /^Claude.*High$/);
  await gracefulQuit();
  await launch();
  page = await electronApp.firstWindow();
  watch(page);
  await page.locator("#chat-tokens").getByText("36 tok", { exact: true }).waitFor();
  await page.locator("#workflow-panel").waitFor();
  await page.locator("#expand-plans").click();
  await page.locator("#plan-reader-content").waitFor();
  assert.equal(await page.locator("#plan-reader-content article").count(), 2);
  await page.keyboard.press("Escape");
  await page.locator("#plan-reader").waitFor({ state: "hidden" });
  await page.locator("#workflow-toggle").click();
  await page.getByRole("region", { name: "Implementation review" }).waitFor();
  await capture(page, "implementation-review");
  await page.getByRole("button", { name: "Mark complete" }).click();
  await page.locator("#task-status").getByText("completed", { exact: true }).waitFor();
  await page.locator("#toggle-nav").click();
  assert.equal(await page.locator(".sidebar").isVisible(), false);
  await page.keyboard.press("Control+b");
  assert.equal(await page.locator(".sidebar").isVisible(), true);
  await page.locator("#configure-provider").click();
  await page.locator("#config-general").click();
  await page.getByRole("button", { name: "Switch to dark theme" }).waitFor();
  await capture(page, "general-settings");
  await page.locator("#theme-toggle").click();
  await page.locator("html[data-theme=dark]").waitFor({ state: "attached" });
  await page.keyboard.press("Escape");
  await page.locator("#provider-dialog").waitFor({ state: "hidden" });
  await page.locator("#new-task").click();
  await newChat().fill("#21");
  await page.locator("#quick-options").getByText("Other work", { exact: true }).waitFor();
  await newChat().press("Tab");
  await page.locator("#linked-issue").getByText("Other work").waitFor();
  await newChat().fill("Fix the missing audit record after retry");
  await page.locator("#thread-settings").click();
  await page.locator("#thread-settings-panel input[type=range]").fill("2");
  assert.equal(await guidance().isChecked(), true);
  await guidance().uncheck();
  assert.equal(await guidance().isChecked(), false);
  await page.getByRole("checkbox", { name: "Antigravity planner", exact: true }).check();
  await capture(page, "bug-setup");
  await page.locator("#new-chat-send").click();
  await page.locator(".workflow-plan-select").filter({ hasText: "Phase 24" }).waitFor();
  const card = page.locator(".workflow-plan-select").filter({ hasText: "idempotency key" });
  assert.equal(await card.locator("h2").textContent(), "Design");
  assert.equal(await card.locator("li code").textContent(), "requestId");
  assert.equal(await card.locator("table td").first().textContent(), "audit");
  assert.ok(await card.locator("pre").evaluate((node) => node.scrollWidth > node.clientWidth));
  assert.equal(await card.locator("a, input").count(), 0, "a button cannot contain controls");
  assert.match(await card.innerText(), /notes \(https:\/\/example\.com\/notes\)/);
  // A narrow window scrolls the row whatever the plans hold, so compare the cards with each other.
  const widths = await page
    .locator(".workflow-plan-card")
    .evaluateAll((cards) => cards.map((node) => node.getBoundingClientRect().width));
  assert.ok(Math.max(...widths) - Math.min(...widths) < 1, "a wide plan must not widen its card");
  await card.locator("li code").click();
  assert.equal(await card.getAttribute("aria-pressed"), "true");
  await capture(page, "plan-cards");
  await page.locator("#expand-plans").click();
  assert.equal(await page.locator("#plan-reader-content article").count(), 3);
  await page.locator(".comparison-topic select").selectOption("risks");
  const third = page.locator("#plan-reader-content article").nth(2);
  assert.match(await third.textContent(), /duplicate an entry/);
  assert.doesNotMatch(await third.textContent(), /Phase 24/);
  await capture(page, "bug-plan-comparison");
  await page.locator(".comparison-topic select").selectOption("all");
  const full = page.locator("#plan-reader-content article").first();
  assert.equal(await full.locator("a").getAttribute("href"), "https://example.com/notes");
  assert.equal(await full.locator("table td").first().textContent(), "audit");
  await capture(page, "plan-reader-markdown");
  await third.getByRole("button", { name: "Use this plan" }).click();
  assert.equal(await page.locator("#workflow-implement-provider").inputValue(), "antigravity");
  assert.equal(
    await page.getByRole("checkbox", { name: "Allow workspace writes", exact: true }).isChecked(),
    false,
  );
  await page.locator("#usage-overview button").filter({ hasText: "Antigravity" }).click();
  await page.locator("#usage-result").getByText("88% left").waitFor();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  // Verifying with Codex did not change what new threads start with.
  assert.equal(await page.evaluate(() => localStorage.getItem("commander.provider")), "claude");
  await page.locator("#workflow-implement-provider").selectOption("claude");
  await page.locator("#workflow-implement-model").fill("quota-fixture");
  await page.locator("#workflow-fallbacks summary").click();
  await page.getByRole("checkbox", { name: "Allow fallback to Codex", exact: true }).check();
  await page.getByRole("checkbox", { name: "Allow workspace writes", exact: true }).check();
  await writeFile(join(fakeBin, "hold-turn"), "");
  await page.locator("#workflow-implement-button").click();
  await runningAs("Codex");
  await rm(join(fakeBin, "hold-turn"));
  await page.locator("#workflow-phase").getByText("implemented", { exact: true }).waitFor();
  const checkpoint = await page.locator("#workflow-checkpoint").textContent();
  assert.match(checkpoint, /claude · quota exhausted/);
  assert.match(checkpoint, /traced retry/);
  assert.match(checkpoint, /codex · completed/);
  // Neither does a fallback to Codex. The next fixture needs Codex, so pick it.
  assert.equal(await page.evaluate(() => localStorage.getItem("commander.provider")), "claude");
  await configureProvider(page, "codex", wrapperPaths.codex);
  await page.keyboard.press("Control+n");
  await newChat().fill("Uncertain delivery fixture");
  await newChat().press("Enter");
  await page.locator("#recovery-panel").waitFor();
  assert.ok(await page.locator("#send-turn").isDisabled());
  await gracefulQuit();
  await launch();
  page = await electronApp.firstWindow();
  watch(page);
  await page.locator("#recovery-panel").waitFor();
  assert.ok(await page.locator("#send-turn").isDisabled());
  assert.equal(
    await page
      .locator(".message-content")
      .filter({ hasText: "Uncertain delivery fixture" })
      .count(),
    1,
  );
  await capture(page, "recovery");
  await page.locator("#recovery-panel button").click();
  assert.ok(await page.getByRole("button", { name: "Save recovery note" }).isDisabled());
  await page.locator("#recovery-dialog select").selectOption("failed");
  await page
    .locator("#recovery-dialog textarea")
    .fill("Offline fixture exited without a terminal record.");
  await capture(page, "recovery-dialog");
  await page.getByRole("button", { name: "Save recovery note" }).click();
  await page.locator("#recovery-panel").waitFor({ state: "hidden" });
  await page.waitForFunction(() => !document.querySelector("#send-turn")?.disabled);
  // Quick archive: archiving another thread leaves the open one in place.
  const openTitle = await page.locator("#task-title").innerText();
  const otherRow = page.locator("#tasks .item-button").filter({ hasText: "Other thread" });
  await otherRow.hover();
  await capture(page, "quick-archive");
  await page.getByRole("button", { name: "Archive thread Other thread" }).click();
  await otherRow.waitFor({ state: "detached" });
  assert.equal(await page.locator("#task-title").innerText(), openTitle);
  // Build writes without a plan phase.
  const build = async (text) => {
    await page.locator("#new-task").click();
    await page
      .locator("#new-chat")
      .getByRole("button", { name: "Build", exact: true })
      .first()
      .click();
    await newChat().fill(text);
    await newChat().press("Enter");
    await page.locator("#task-title").getByText(text).waitFor();
  };
  await build("Direct scope fixture");
  await page
    .locator(".message-content")
    .filter({ hasText: "Do not write a plan first." })
    .waitFor();
  assert.equal(await page.locator("#permission-profile-select").inputValue(), "auto");
  await page
    .locator(".message-content")
    .filter({ hasText: "Fake Codex first response." })
    .waitFor();
  await page.waitForFunction(() => !document.querySelector("#send-turn")?.disabled);
  // A provider waits for the user's answer, from the card or from another client.
  const directRow = page.locator("#tasks .item-button").filter({ hasText: "Direct scope fixture" });
  const approvalCard = page.locator("#approval-card");
  const ask = async () => {
    await prompt().fill("Permission fixture");
    await page.locator("#send-turn").click();
    await approvalCard.getByText("Codex wants to run a command").waitFor();
    await directRow.getByText("Needs approval").waitFor();
    assert.equal(await approvalCard.locator("pre").textContent(), "npm test");
  };
  await ask();
  await approvalCard.getByText("outside the provider's sandbox").waitFor();
  await capture(page, "approval-request");
  await approvalCard.getByRole("button", { name: "Allow once" }).click();
  await page
    .locator(".message-content")
    .filter({ hasText: "Fake Codex ran the approved command." })
    .waitFor();
  assert.equal(await approvalCard.count(), 0);
  await page.waitForFunction(() => !document.querySelector("#send-turn")?.disabled);
  await ask();
  const [waiting] = cli("approvals", "list").value.approvals;
  assert.equal(cli("approvals", "decline", waiting.id).value.approval.state, "declined");
  await approvalCard.waitFor({ state: "detached" });
  await page.locator(".approval-refused").getByText("You declined").waitFor();
  await directRow.getByText("Needs approval").waitFor({ state: "detached" });
  await page.waitForFunction(() => !document.querySelector("#send-turn")?.disabled);
  await page.locator(".approval-refused").getByText("npm test").waitFor();
  await capture(page, "approval-declined");
  await ask();
  await page.locator("#stop-turn").click();
  await approvalCard.waitFor({ state: "detached" });
  await page.locator(".approval-refused").getByText("Declined by Stop").waitFor();
  // The turn holds the folder until its provider is gone, and the next step needs to write there.
  await page.locator("#stop-turn").waitFor({ state: "hidden" });
  // A turn that this window did not start has no local stream. Its refusal still shows here.
  const refusals = await page.locator(".approval-refused li").count();
  const elsewhere = page.evaluate(() =>
    window.commander.dispatch(crypto.randomUUID(), {
      type: "turns.start",
      taskId: localStorage.getItem("commander.taskId"),
      provider: "codex",
      prompt: "Permission fixture",
    }),
  );
  await approvalCard.getByRole("button", { name: "Decline" }).click();
  await page.waitForFunction(
    (count) => document.querySelectorAll(".approval-refused li").length === count + 1,
    refusals,
  );
  assert.ok((await elsewhere).ok);
  // A second writer in the same folder is refused, and its text waits in the new thread.
  await build("Hold generation as the first writer");
  await page.locator("#messages").getByText("Cancellation target", { exact: true }).waitFor();
  await build("Second writer fixture");
  await prompt().filter({ hasText: "Second writer fixture" }).waitFor();
  assert.equal(await page.locator(".message-content").count(), 0);
  await page
    .locator("#tasks button")
    .filter({ hasText: "Hold generation as the first writer" })
    .click();
  await page.locator("#stop-turn").click();
  await page.locator("#stop-turn").waitFor({ state: "hidden" });
  // This repository has no commits, so the worktree fails. The text must still be kept.
  await page.locator("#new-task").click();
  await newChat().fill("Isolated fixture");
  await page.locator("#thread-settings").click();
  await page.getByRole("checkbox", { name: /isolated Git worktree/ }).check();
  await newChat().press("Enter");
  await prompt().getByText("Isolated fixture", { exact: true }).waitFor();
  assert.equal(await page.locator(".message-content").count(), 0);
  // Unsent text survives opening another thread.
  await page.locator("#new-task").click();
  await newChat().fill("Half a thought");
  await page.locator("#tasks button").filter({ hasText: "Direct scope fixture" }).click();
  await prompt().waitFor();
  await page.keyboard.press("Control+n");
  assert.equal(await promptText(newChat()), "Half a thought");
  await newChat().fill("");
  // Project creation runs pstack setup in its own thread, unless the repository is already set up.
  await mkdir(join(tempRoot, ".agents", "skills", "poteto-mode"), { recursive: true });
  await gracefulQuit();
  await launch();
  page = await electronApp.firstWindow();
  watch(page);
  await page.locator("#providers-ready, #new-project").first().waitFor();
  const setupRoot = join(tempRoot, "setup-project");
  await mkdir(setupRoot);
  await page.locator("#new-project").click();
  await page.locator("#project-name-input").fill("Setup project");
  await page.locator("#project-root-input").fill(setupRoot);
  await page.getByRole("checkbox", { name: "Set up pstack" }).check();
  await page.locator("#project-form button[type=submit]").click();
  await page.locator("#task-title").getByText("Set up pstack").waitFor();
  await page
    .locator(".message-content")
    .filter({ hasText: "installed setup-pstack skill" })
    .waitFor();
  await capture(page, "pstack-setup-thread");
  await page.waitForFunction(() => document.querySelectorAll(".message-content").length > 1);
  await writeFile(join(setupRoot, "AGENTS.md"), "rules\n");
  await mkdir(join(setupRoot, ".agents", "skills", "verify-app"), { recursive: true });
  await writeFile(join(setupRoot, ".agents", "skills", "verify-app", "SKILL.md"), "verify\n");
  await page.locator("#new-project").click();
  await page.locator("#project-root-input").fill(setupRoot);
  await page.getByText("Already set up in this folder").waitFor();
  await capture(page, "pstack-already-set-up");
  await page.keyboard.press("Escape");
  // A chosen checkout links its GitHub remote, and an empty folder is cloned into.
  const linkedRoot = join(tempRoot, "linked-project");
  await mkdir(linkedRoot);
  for (const args of [["init"], ["remote", "add", "origin", "git@github.com:example/linked.git"]]) {
    const result = spawnProcessSync("git", args, { ...gitOptions, cwd: linkedRoot });
    assert.equal(result.status, 0, result.stderr);
  }
  await page.locator("#new-project").click();
  await page.locator("#project-root-input").fill(linkedRoot);
  await page.waitForFunction(
    () => document.querySelector('input[name="githubRepo"]')?.value === "example/linked",
  );
  const clonedRoot = join(tempRoot, "cloned-project");
  await page.locator("#project-root-input").fill(clonedRoot);
  await page.locator('input[name="githubRepo"]').fill("example/cloned");
  await page.locator("#project-name-input").fill("Cloned project");
  await page.getByText("example/cloned will be cloned into the local folder.").waitFor();
  await capture(page, "clone-project");
  await page.locator("#project-form button[type=submit]").click();
  await page.locator("#project-dialog").waitFor({ state: "hidden" });
  await page.locator("#projects button").filter({ hasText: "Cloned project" }).waitFor();
  assert.equal(await readFile(join(clonedRoot, "cloned.txt"), "utf8"), "cloned");
  // Agent replies render as Markdown; only web links leave the app.
  await electronApp.evaluate(({ shell }) => {
    globalThis.smokeOpened = [];
    shell.openExternal = async (url) => void globalThis.smokeOpened.push(url);
  });
  await page.locator("#new-task").click();
  await newChat().fill("Markdown fixture **as typed**");
  await newChat().press("Enter");
  const reply = page.locator(".message[data-role='assistant'] .message-content").last();
  await reply.locator("table td").filter({ hasText: "renamed" }).waitFor();
  await page.locator("#chat-tokens").getByText("2 tok · Cache hit 0%", { exact: true }).waitFor();
  assert.equal(await reply.locator("h2").textContent(), "Result");
  assert.equal(await reply.locator("ul ul li").textContent(), " nested task");
  assert.equal(await reply.locator("ul ul li [aria-label='Done']").count(), 1);
  assert.equal(await reply.locator("p code").textContent(), "inline code");
  assert.match(await reply.locator("pre code").textContent(), /\n  indented\(\);/);
  assert.equal(await reply.locator("img, b").count(), 0);
  assert.match(await reply.innerText(), /Line one\nLine two/);
  assert.match(await reply.innerText(), /<b>raw<\/b>/);
  assert.equal(
    await page.locator(".message[data-role='user'] .message-content").last().textContent(),
    "Markdown fixture **as typed**",
  );
  assert.ok(await reply.locator("pre").evaluate((node) => node.scrollWidth > node.clientWidth));
  assert.ok(
    await page.locator("#messages").evaluate((node) => node.scrollWidth <= node.clientWidth),
    "a wide code block must scroll inside itself",
  );
  assert.deepEqual(await reply.locator("a").allTextContents(), ["docs"]);
  await capture(page, "markdown");
  await reply.locator("a").first().click();
  // The content security policy blocks the javascript: URL below and logs it. Only that is expected.
  const blocked = "Running the JavaScript URL violates";
  const blockedScript = page.waitForEvent("console", (message) =>
    message.text().startsWith(blocked),
  );
  await page.evaluate(() => {
    window.open("file:///C:/Windows/win.ini");
    window.open("javascript:void 0");
  });
  await blockedScript;
  pageErrors.splice(
    pageErrors.findIndex((text) => text.startsWith(blocked)),
    1,
  );
  await page.locator("#messages").waitFor();
  assert.deepEqual(await electronApp.evaluate(() => globalThis.smokeOpened), [
    "https://example.com/docs",
  ]);
  assert.equal(
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length),
    1,
  );
  // Every thread keeps its own provider, model and effort, and says what "Auto" turned into.
  const routeRoot = join(tempRoot, "route-project");
  await mkdir(routeRoot);
  await configureProvider(page, "claude", wrapperPaths.claude);
  await page.locator("#new-project").click();
  await page.locator("#project-name-input").fill("Route project");
  await page.locator("#project-root-input").fill(routeRoot);
  await page.locator("#project-form button[type=submit]").click();
  await page.locator("#project-dialog").waitFor({ state: "hidden" });
  const trigger = () => page.locator("#model-menu-trigger");
  const shows = async (expected) => {
    const read = async () =>
      (await trigger().textContent())
        .replace(/\s+/g, " ")
        .replace(/ ?· ?/g, " · ")
        .trim();
    for (let tries = 0; tries < 50 && (await read()) !== expected; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await read(), expected);
  };
  const choose = async (name) => {
    await trigger().click();
    await page.getByRole("menuitemradio", { name, exact: true }).click();
    await page.getByRole("menu").waitFor({ state: "hidden" });
  };
  const idle = () =>
    page.waitForFunction(() => document.querySelector("#send-turn")?.disabled === false);
  const lastReply = () => page.locator('.message[data-role="assistant"]').last();
  const lastSent = async () =>
    JSON.parse((await readFile(join(fakeBin, "sent.jsonl"), "utf8")).trim().split("\n").at(-1));
  const threadRow = (title) => page.locator("#tasks button").filter({ hasText: title });
  const open = async (title) => {
    await threadRow(title).click();
    await page.locator("#task-title").getByText(title).waitFor();
  };
  const startChat = async (title, model, effort) => {
    await page.locator("#new-task").click();
    if (model) await choose(model);
    if (effort) await choose(effort);
    await newChat().fill(title);
    await newChat().press("Enter");
    await page.locator("#task-title").getByText(title).waitFor();
    await lastReply().waitFor();
    await idle();
  };
  await startChat("Claude Opus thread", "Opus", "High");
  await startChat("Claude Sonnet thread", "Sonnet", "Low");
  // With a thread open, choosing a provider in settings is a pick for that thread.
  await page.locator("#new-task").click();
  await configureProvider(page, "antigravity", wrapperPaths.agy);
  await startChat("Antigravity explicit thread", "Smoke Model", "Low");
  await page.locator("#new-task").click();
  await configureProvider(page, "codex", wrapperPaths.codex);
  await startChat("Codex explicit thread", "GPT-6 Smoke", "High");
  await startChat("Codex thread");
  // Row 1: the last selected provider does not follow you into another thread.
  await open("Claude Opus thread");
  await shows("Claude · Opus · High");
  // Row 2: the same after a restart.
  await gracefulQuit();
  await launch();
  page = await electronApp.firstWindow();
  watch(page);
  await open("Claude Opus thread");
  await shows("Claude · Opus · High");
  // Row 3: and that is what is sent, with no handoff question.
  await prompt().fill("Again with Opus");
  await page.locator("#send-turn").click();
  await page.locator('.message[data-role="user"]').filter({ hasText: "Again with Opus" }).waitFor();
  await idle();
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.deepEqual(await lastSent(), { provider: "claude", model: "opus", effort: "high" });
  for (const [title, chip, asked] of [
    [
      "Codex explicit thread",
      "Codex · GPT-6 Smoke · High",
      { provider: "codex", model: "gpt-6-smoke", effort: "high" },
    ],
    [
      "Antigravity explicit thread",
      "Antigravity · Smoke Model · Low",
      { provider: "agy", model: "smoke-model-low", effort: null },
    ],
  ]) {
    await open(title);
    await shows(chip);
    await prompt().fill("Again");
    await page.locator("#send-turn").click();
    await page.locator('.message[data-role="user"]').filter({ hasText: "Again" }).waitFor();
    await idle();
    assert.equal(await page.getByRole("dialog").count(), 0);
    assert.deepEqual(await lastSent(), asked);
    await shows(chip);
  }
  // Row 4.
  await open("Claude Sonnet thread");
  await shows("Claude · Sonnet · Low");
  // Row 5: an unsent pick stays with its thread.
  await open("Claude Sonnet thread");
  await choose("Opus");
  await shows("Claude · Opus · Low");
  await open("Claude Opus thread");
  await shows("Claude · Opus · High");
  await open("Claude Sonnet thread");
  await shows("Claude · Opus · Low");
  // Changing only the effort keeps what was attached to the message.
  await page.getByRole("button", { name: "Thread actions" }).click();
  await page.locator("#attach-recall").click();
  const recall = page.getByRole("button", { name: /Project recall/ });
  await recall.waitFor();
  await choose("Medium");
  await shows("Claude · Opus · Medium");
  assert.equal(await recall.count(), 1);
  await choose("Low");
  await recall.click();
  // An Auto turn says what was used, and the next one is still sent as Auto.
  const autos = [
    [
      "claude",
      wrapperPaths.claude,
      "Claude auto thread",
      "Claude · Auto (Opus 5.5) · Auto (Medium)",
      "Claude · Opus 5.5 · Medium effort",
      { provider: "claude", model: null, effort: null },
    ],
    [
      "codex",
      wrapperPaths.codex,
      "Codex auto thread",
      "Codex · Auto (GPT-6 Smoke) · Auto (Medium)",
      "Codex · GPT-6 Smoke · Medium effort",
      { provider: "codex", model: null, effort: null },
    ],
    [
      "antigravity",
      wrapperPaths.agy,
      "Antigravity auto thread",
      "Antigravity · Auto (Smoke Model) · Auto (High)",
      "Antigravity · Smoke Model · High effort",
      { provider: "agy", model: null, effort: null },
    ],
  ];
  const authorOfLastReply = () => lastReply().locator("div").first().textContent();
  for (const [provider, executable, title, chip, author, asked] of autos) {
    // Choosing a provider with a thread open starts new chats on Auto. Nothing reads this thread later.
    await open("Codex thread");
    await configureProvider(page, provider, executable);
    await page.locator("#new-task").click();
    await page.locator("#new-chat-prompt").waitFor();
    await newChat().fill(title);
    await newChat().press("Enter");
    await page.locator("#task-title").getByText(title).waitFor();
    await lastReply().waitFor();
    await idle();
    assert.deepEqual(await lastSent(), asked);
    await shows(chip);
    assert.equal(await lastReply().locator("div").first().textContent(), author);
  }
  await gracefulQuit();
  await launch();
  page = await electronApp.firstWindow();
  watch(page);
  // An unsent pick survives the restart.
  await open("Claude Sonnet thread");
  await shows("Claude · Opus · Low");
  for (const [, , title, chip, author, asked] of autos.toReversed()) {
    await open(title);
    await shows(chip);
    assert.equal(await authorOfLastReply(), author);
    await prompt().fill("Still on Auto");
    await page.locator("#send-turn").click();
    await page.locator('.message[data-role="user"]').filter({ hasText: "Still on Auto" }).waitFor();
    await idle();
    assert.deepEqual(await lastSent(), asked);
    await shows(chip);
    assert.equal(await authorOfLastReply(), author);
  }
  await capture(page, "thread-route");
  // The CLI reports what was used too.
  const projectId = cli("project", "list").value.projects.find((project) =>
    JSON.stringify(project).includes("Route project"),
  ).id;
  const taskId = cli("task", "list", projectId).value.tasks.find((task) =>
    JSON.stringify(task).includes("Claude auto thread"),
  ).id;
  assert.match(
    JSON.stringify(cli("task", "show", taskId).value),
    /"used":\{"model":"claude-opus-5-5","reasoningEffort":"medium"\}/,
  );
  assert.deepEqual(pageErrors, [], "the renderer should not throw during startup or recovery");
  assert.deepEqual([...pendingScreens], [], "the smoke flow should capture every requested screen");
  console.log(
    "Commander Electron smoke passed: Git diff, subagent chat, streaming, resume, handoff, exact cancellation, usage, comparison, session reuse, verification, completion, three-way bug planning, quota fallback, keyboard focus, uncertain delivery, reconciliation, permission requests and state roundtrip.",
  );
} finally {
  if (electronApp) {
    try {
      await electronApp.close();
    } catch {
      /* The smoke failure remains the useful error. */
    }
  }
  await rm(tempRoot, { recursive: true, force: true });
}
