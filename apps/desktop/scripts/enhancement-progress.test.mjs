/**
 * 增强进度百分比的计算契约。
 *
 * # 为什么值得单独一条脚本
 *
 * `enhancePercent` 只有四行，但它的边界就是三处进度显示（保存面板、任务页、
 * 大图按钮）共同的手感来源：
 *
 * - `total` 为 0 是**进度未知**（模型还在建，9-11 秒），必须返回 `null`，
 *   让界面画不定态，而不是把未知画成一条静止的 0%——那看起来就像卡死了。
 * - 超过 100 要夹回 100：瓦片计数与快照读取隔着一次竞态，多算一格是正常的，
 *   显示上不允许出现「104%」。
 *
 * 跑法：pnpm --filter @lumenfold/desktop test:enhancement-progress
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
  const { enhancePercent } = await server.ssrLoadModule("/src/lib/enhancementTasks.ts");

  // 还在建模型：总瓦片数是 0，进度未知。
  assert.equal(enhancePercent(0, 0), null, "total=0 is unknown progress, not 0%");
  assert.equal(enhancePercent(5, 0), null);

  // 总数已知之后，0% 才是合法的：一块瓦片都还没跑完。
  assert.equal(enhancePercent(0, 10), 0);
  assert.equal(enhancePercent(1, 4), 25);
  assert.equal(enhancePercent(12, 24), 50);
  assert.equal(enhancePercent(24, 24), 100);

  // 竞态多算的那一格要夹回 100，不能显示 104%。
  assert.equal(enhancePercent(30, 24), 100);

  // 四舍五入：1/3 在界面上是 33%。
  assert.equal(enhancePercent(1, 3), 33);
} finally {
  await server.close();
}

console.log("enhancement progress contract passed");
