/**
 * 增强任务列表的显示状态契约。
 *
 * # 这一页出过什么 bug
 *
 * 用户点了「立即增强」，任务确实在宿主后台跑着；关掉大图预览，再打开「照片增强
 * 任务」，页面显示的是「还没有增强任务」。原因不在任务上，而在这一页把
 * **读失败**当成了 **没有任务**：`bridge.enhancementTasks().then(setTasks)` 没有
 * 第二个参数，invoke 一旦 reject（宿主命令名对不上、进程崩了、权限被拒），setTasks
 * 根本不会被调用，界面就一直停在那句空状态上。
 *
 * 所以这里断言的是一条不变量：**只要报过错，就绝不能显示成空列表**。
 *
 * 跑法：pnpm --filter @lumenfold/desktop test:enhancement-tasks
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const server = await createServer({
  appType: "custom",
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  server: { middlewareMode: true },
});

try {
  const { enhancementTaskListState } = await server.ssrLoadModule("/src/lib/enhancementTasks.ts");

  const task = (id, status = "running") => ({
    id,
    assetId: id,
    fileName: `${id}.HEIC`,
    sourcePath: `C:/photos/${id}.HEIC`,
    outputPath: null,
    startedAt: 1_700_000_000_000,
    finishedAt: null,
    durationMs: null,
    status,
    inputBytes: 1024,
    outputBytes: null,
    error: null,
    previewPath: null,
  });

  // 演示模式先出局：它压根没有后台任务，报不报错都无所谓。
  assert.equal(
    enhancementTaskListState({ hostAvailable: false, loaded: false, error: "boom", tasks: [] }).kind,
    "demo",
  );

  // 没读过 → 加载中，而不是「还没有增强任务」。
  assert.equal(enhancementTaskListState({ hostAvailable: true, loaded: false, error: null, tasks: [] }).kind, "loading");

  // 读过、确实没有 → 才是空状态。
  assert.equal(enhancementTaskListState({ hostAvailable: true, loaded: true, error: null, tasks: [] }).kind, "empty");

  // 核心不变量：读失败绝不能退化成空列表。
  const failed = enhancementTaskListState({
    hostAvailable: true,
    loaded: false,
    error: "Command enhancement_tasks not found",
    tasks: [],
  });
  assert.equal(failed.kind, "error", "an IPC failure must not be rendered as an empty task list");
  assert.equal(failed.message, "Command enhancement_tasks not found", "the host's own message must reach the user");

  // 有过结果之后再出错：仍然要报错，不能悄悄退回上一次那份列表装作没事发生。
  const staleFailure = enhancementTaskListState({
    hostAvailable: true,
    loaded: true,
    error: "读不到增强任务列表",
    tasks: [task("a")],
  });
  assert.equal(staleFailure.kind, "error", "a failed refresh must not keep showing a stale list as if it were current");

  // 正常路径：最新的任务排在最前面。
  const list = enhancementTaskListState({
    hostAvailable: true,
    loaded: true,
    error: null,
    tasks: [task("old"), task("new"), task("mid")],
  });
  assert.equal(list.kind, "list");
  assert.deepEqual(list.tasks.map((row) => row.id), ["mid", "new", "old"]);

  // 输入数组不能被就地改掉：AppShell 的通知轮询和这一页读的是同一份状态。
  const source = [task("a"), task("b")];
  enhancementTaskListState({ hostAvailable: true, loaded: true, error: null, tasks: source });
  assert.deepEqual(source.map((row) => row.id), ["a", "b"]);
} finally {
  await server.close();
}

console.log("enhancement task list contract passed");
