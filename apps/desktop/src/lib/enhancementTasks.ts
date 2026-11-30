/**
 * 增强任务列表的显示状态。
 *
 * # 为什么要单独抽出来
 *
 * 这页以前只有两句话：「还没有增强任务」和一张表。中间少了「读不到」这一档，于是
 * **任何一次 IPC 失败都会被显示成「一个任务都没有」**——包括宿主那边命令名对不
 * 上、invoke 直接 reject 的那种。用户点了增强、任务确实在跑，关掉大图预览再回来
 * 看到的却是「还没有增强任务」，只能理解成任务丢了。
 *
 * 「读失败」和「没有」是两件完全不同的事：前者要报出来并且能重试，后者才是空状态。
 * 优先级写死在这里，就不会再有哪个分支把错误悄悄咽成空列表。
 */
import type { EnhancementTask } from "./types";

export type EnhancementTaskListState =
  /** 演示模式：没有后台任务这回事。 */
  | { kind: "demo" }
  /** 头一次读，还没读回来。 */
  | { kind: "loading" }
  /** 读失败了。必须显示原始信息，而不是退化成空列表。 */
  | { kind: "error"; message: string }
  /** 读成功了，确实一个任务都没有。 */
  | { kind: "empty" }
  | { kind: "list"; tasks: EnhancementTask[] };

export function enhancementTaskListState(input: {
  hostAvailable: boolean;
  /** 是否至少成功取回过一次。取回过一次之后即使出错，也还留着上一次的结果。 */
  loaded: boolean;
  error: string | null;
  tasks: readonly EnhancementTask[];
}): EnhancementTaskListState {
  if (!input.hostAvailable) return { kind: "demo" };
  if (input.error !== null) return { kind: "error", message: input.error };
  if (!input.loaded && input.tasks.length === 0) return { kind: "loading" };
  if (input.tasks.length === 0) return { kind: "empty" };
  // 最新的任务排在最前面，和用户「刚刚点了增强」的心智一致。
  return { kind: "list", tasks: [...input.tasks].reverse() };
}

/**
 * 增强进度的百分比，0–100 的整数。
 *
 * `total` 为 0 时返回 `null` 而不是 0：那 9-11 秒是在建推理模型，连总瓦片数
 * 都还没算出来，进度是**未知**，不是零。把未知画成 0% 的横条看起来就像卡死了。
 * 超过 100 的夹回 100——瓦片计数与快照读取之间隔着一次竞态，多算一格是正常的。
 */
export function enhancePercent(done: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.min(100, Math.round((done / total) * 100));
}
