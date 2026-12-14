import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const source = path => readFileSync(join(root, path), "utf8");
const composer = source("apps/web/src/components/MessageInput.tsx");
// Exercise the actual pure parsing/validation functions, not a copied implementation.
const ast = ts.createSourceFile("MessageInput.tsx", composer, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const names = ["SLASH_COMMANDS", "TEXT_MACRO_COMMANDS", "parseSlashCommand", "parseTextMacroCommand",
  "ATTACHMENT_MAX_BYTES", "ATTACHMENT_MAX_BYTES_VIDEO", "MAX_PER_MESSAGE", "ALLOWED_MIME",
  "clientSizeLimit", "validateComposerFile", "dataTransferHasType", "isHtmlDragArtifact", "attachmentFilesFromDrop", "imageFilesFromClipboard"];
const selected = ast.statements.filter(node =>
  ts.isFunctionDeclaration(node) ? names.includes(node.name?.text) :
  ts.isVariableStatement(node) && node.declarationList.declarations.some(decl => names.includes(decl.name.getText(ast))));
const scope = {};
runInNewContext(ts.transpileModule(selected.map(node => node.getText(ast)).join("\n") +
  "\nObject.assign(result, { parseSlashCommand, parseTextMacroCommand, clientSizeLimit, validateComposerFile, attachmentFilesFromDrop, imageFilesFromClipboard, MAX_PER_MESSAGE });",
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText,
  { result: scope, Set, Array });

// Run the actual history effects with a transport that can finish even after abort.
function historyFixture(hook) {
  const tree = ts.createSourceFile("hook.ts", source(`apps/web/src/hooks/${hook}.ts`), ts.ScriptTarget.Latest, true);
  const fn = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === hook);
  const effect = fn.body.statements.find(n => ts.isExpressionStatement(n) &&
    ts.isCallExpression(n.expression) && n.expression.expression.getText(tree) === "useEffect" &&
    n.getText(tree).includes("/messages?take="));
  const body = effect.expression.arguments[0].getText(tree);
  const requests = [];
  const state = { loading: true, error: null, messages: [], actions: [] };
  const context = {
    AbortController, Error, ApiError: Error, socket: null, historyRequestRef: { current: null },
    defaultLifecycle: m => m,
    setMessages: rows => { state.messages = rows; },
    setOpenActionItems: rows => { state.actions = rows; },
    setError: error => { state.error = error; },
    setLoading: value => { state.loading = value; },
    apiJson: (url, { signal }) => new Promise((resolve, reject) => {
      requests.push({ url, signal, resolve, reject });
    }),
  };
  const js = ts.transpileModule(`(id: string) => {
    const channelId = id, conversationId = id;
    return (${body})();
  }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return { start: runInNewContext(js, context), requests, state };
}

for (const hook of ["useDirectMessages", "useMessages"]) {
  test(`${hook}: leaving aborts pending requests and stale results cannot replace the selected chat`, async () => {
    const { start, requests, state } = historyFixture(hook);
    const leave = start("old");
    const old = requests.splice(0);
    leave();
    const close = start("new");
    assert.equal(old.length, hook === "useMessages" ? 2 : 1);
    assert.ok(old.every(r => r.signal.aborted));
    for (const r of requests) r.resolve({ messages: [{ id: "new" }], actions: ["new"] });
    await new Promise(setImmediate);
    for (const r of old) r.resolve({ messages: [{ id: "old" }], actions: ["old"] });
    await new Promise(setImmediate);
    assert.equal(state.messages[0].id, "new");
    if (hook === "useMessages") assert.equal(state.actions[0], "new");
    assert.equal(state.loading, false);
    assert.equal(state.error, null);
    close();
  });

  test(`${hook}: old errors cannot end the next load, current errors remain visible`, async () => {
    const { start, requests, state } = historyFixture(hook);
    const leave = start("old");
    const old = requests.splice(0);
    leave();
    const close = start("new");
    for (const r of old) r.reject(new Error("old error"));
    await new Promise(setImmediate);
    assert.equal(state.loading, true);
    assert.equal(state.error, null);
    for (const r of requests) r.reject(new Error("network error"));
    await new Promise(setImmediate);
    assert.equal(state.error, "network error");
    assert.equal(state.loading, false);
    close();
  });
}

test("all five operator types and text macros stay available", () => {
  for (const [command, type] of [["task", "TASK"], ["decision", "DECISION"], ["followup", "FOLLOW_UP"], ["risk", "RISK"], ["requirement", "REQUIREMENT"]]) {
    const parsed = scope.parseSlashCommand("/" + command + " Проверить выпуск");
    assert.equal(parsed.type, type);
    assert.equal(parsed.title, "Проверить выпуск");
  }
  assert.equal(scope.parseSlashCommand("/task "), null);
  assert.equal(scope.parseSlashCommand("Обычное сообщение"), null);
  assert.match(scope.parseTextMacroCommand("/shrug"), /ツ/);
});
test("upload limits stay 10 files, 50 MiB files, 200 MiB video; HTML is not accepted", () => {
  const MiB = 1024 * 1024;
  const check = (type, size) => scope.validateComposerFile({ type, size, name: "attachment" });
  assert.equal(scope.MAX_PER_MESSAGE, 10);
  assert.equal(scope.clientSizeLimit("video/mp4"), 200 * MiB);
  assert.equal(scope.clientSizeLimit("application/pdf"), 50 * MiB);
  assert.equal(check("application/pdf", 50 * MiB), null);
  assert.match(check("application/pdf", 50 * MiB + 1), /50/);
  assert.equal(check("video/mp4", 200 * MiB), null);
  assert.match(check("video/mp4", 200 * MiB + 1), /200/);
  assert.match(check("text/html", 100), /Не поддерживается/);
  assert.match(check("application/javascript", 100), /Не поддерживается/);
  assert.equal(check("", 100), null, "unknown browser MIME is validated authoritatively on server");
});
test("HTML drag artifacts are not converted into file uploads", () => {
  const image = { type: "image/png", name: "photo.png" };
  const files = scope.attachmentFilesFromDrop({ files: [{ type: "text/html" }, image], types: ["text/html", "Files"] });
  assert.equal(files.length, 1);
  assert.equal(files[0], image);
});
test("clipboard images use the same attachment path as file and drop uploads", () => {
  const image = { type: "image/png", name: "clipboard.png", size: 12 };
  const text = { type: "text/plain", name: "note.txt", size: 8 };
  assert.deepEqual(scope.imageFilesFromClipboard({ files: [image, text], items: [] }), [image]);
  assert.deepEqual(scope.imageFilesFromClipboard({ files: [], items: [
    { kind: "string", type: "text/plain", getAsFile: () => null },
    { kind: "file", type: "image/jpeg", getAsFile: () => image },
  ] }), [image]);
});
test("send failure retains draft, blocks double submit and never clears a different room", () => {
  assert.match(composer, /sendingRef.current \|\| disabled/);
  assert.match(composer, /if \(!ok\) throw new Error/);
  assert.match(composer, /draftKeyRef.current === sendingKey/);
  assert.match(composer, /catch \{[\s\S]*setSendError/);
  assert.match(composer, /sendingRef.current = false/);
  assert.match(composer, /e.nativeEvent.isComposing/);
  assert.match(composer, /pendingRef.current/);
  assert.match(composer, /URL.revokeObjectURL\(item.previewUrl\)/);
  assert.match(composer, /onTaskRequestHandled\?\.\(\)/);
  assert.match(composer, /onPaste=\{handlePaste\}/);
  assert.match(composer, /event\.preventDefault\(\);\s*addFiles\(imageFiles\)/);
});
test("message overflow menu keeps every action and supports keyboard/viewport dismissal", () => {
  const list = source("apps/web/src/components/MessageList.tsx");
  const menu = source("apps/web/src/components/MessageActions.tsx");
  for (const action of ["copy", "memory", "edit", "unpin", "pin", "delete"]) assert.ok(list.includes('id: "' + action + '"'));
  for (const feature of ["onReply", "onTask", "onReact", "onPickReaction", 'role="menu"', '"ArrowDown"', '"ArrowUp"', '"Escape"', '"Home"', '"End"', "createPortal"]) assert.ok(menu.includes(feature), feature);
  assert.match(menu, /window.innerHeight - 24/);
  assert.match(menu, /removeEventListener\("pointerdown"/);
  assert.match(list, /hasPermission\(currentRole, "TASK_CREATE"\)/);
});
test("tasks default to list, retain board and personal plan; server-confirmed updates", () => {
  const board = source("apps/web/src/components/StatusBoard.tsx");
  const execution = source("apps/web/src/components/IntelligencePanel.tsx");
  const hook = source("apps/web/src/hooks/useServerActions.ts");
  assert.match(board, /useState<"list" \| "board" \| "plan">\("list"\)/, "list remains the initial view");
  for (const view of ["list", "board", "plan"]) {
    assert.ok(board.includes(`aria-pressed={view === "${view}"}`), `${view} exposes selected state`);
    assert.ok(board.includes(`onClick={() => setView("${view}")}`), `${view} is selectable`);
  }
  assert.match(board, /view === "plan" \? <PersonalPlan key=\{serverId\} serverId=\{serverId\}/, "personal plan is scoped and reset when the workspace changes");
  assert.match(board, /aria-label="Найти задачу"/);
  assert.match(board, /Сбросить фильтры/);
  assert.match(board, /onCreateTask/);
  assert.match(board, /blockedByOpen/);
  assert.match(board, /ApprovalChip/);
  assert.match(execution, /MessageActionChip key=/);
  assert.doesNotMatch(execution, /Набери в композере/);
  const update = hook.slice(hook.indexOf("const updateStatus"));
  assert.ok(update.indexOf("await apiJson") < update.indexOf("setActions("));
  assert.match(update, /return true/);
  assert.match(update, /return false/);
});
test("media uses existing URL resolver and safe download attributes, no new unsafe HTML", () => {
  const media = source("apps/web/src/components/Attachments.tsx");
  assert.match(media, /resolveAssetUrl\(a.url\)/);
  assert.match(media, /rel="noopener noreferrer"/);
  assert.match(media, /Повторить загрузку видео/);
  assert.match(media, /Повторить загрузку изображения/);
  assert.doesNotMatch(media, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(media, /style.transform = "translateY/);
  const css = source("apps/web/src/styles/conversation-flow.css");
  assert.match(css, /object-fit: contain/);
  assert.match(css, /ec-composer--quiet:not\(:focus-within\) \.ec-composer-feedback__keys/);
  assert.match(css, /ec-workspace-v2 \.ec-composer--quiet \.ec-composer-send-label \{ display: none; \}/);
  assert.match(css, /prefers-reduced-motion: no-preference/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.doesNotMatch(css, /animation:[^;]*infinite/);
});
