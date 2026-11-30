import { useCallback, useEffect, useState } from "react";
import { ArrowsClockwise } from "@phosphor-icons/react";
import { bridge, describeError, hostAvailable } from "../lib/ipc";
import { enhancePercent, enhancementTaskListState } from "../lib/enhancementTasks";
import { EnhanceProgressBar } from "../components/EnhanceProgress";
import type { EnhancementTask } from "../lib/types";

/** 轮询间隔。任务本身可能跑好几分钟，1 秒足够看出进度在动。 */
const REFRESH_MS = 1000;

export function EnhancementTasksView() {
  const [tasks, setTasks] = useState<EnhancementTask[]>([]);
  /**
   * 上一次读取失败的原因。
   *
   * 之前这里是 `.then(setTasks)` 裸接一个 then：invoke reject 时 setTasks 根本
   * 不会被调用，页面就一直停在「还没有增强任务」。命令名对不上、宿主崩了、权限
   * 被拒——全都是同一句谎话。
   */
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(() => {
    if (!hostAvailable) return;
    void bridge.enhancementTasks().then(
      (rows) => {
        setTasks(rows);
        setLoaded(true);
        // 读回来了就把上一次的错误抹掉，否则重试成功之后横幅还挂着。
        setError(null);
      },
      (reason: unknown) => {
        setError(describeError(reason));
      },
    );
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const state = enhancementTaskListState({ hostAvailable, loaded, error, tasks });

  return (
    <section className="scroll-area h-full overflow-y-auto p-6">
      <header className="mb-5 flex items-start gap-3">
        <div className="flex-1">
          <h1 className="text-lg font-semibold text-ink">照片增强任务</h1>
          <p className="mt-1 text-sm text-ink-3">查看每张照片的处理进度、耗时和输入输出大小。</p>
        </div>
        {state.kind !== "demo" ? (
          <button
            type="button"
            onClick={refresh}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line bg-surface-2 px-2.5 text-xs text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink"
          >
            <ArrowsClockwise size={13} />
            刷新
          </button>
        ) : null}
      </header>

      {state.kind === "demo" ? (
        <p className="rounded-md border border-line bg-sunken p-4 text-sm text-ink-3">演示模式没有后台增强任务。</p>
      ) : state.kind === "loading" ? (
        <p className="rounded-md border border-line bg-sunken p-4 text-sm text-ink-3">正在读取任务列表…</p>
      ) : state.kind === "error" ? (
        // 读不到任务和没有任务是两回事。这里必须报出来，不能退化成空列表——
        // 那正是「点了增强、关掉大图、再回来一个任务都看不到」的成因。
        <div className="rounded-md border border-danger-line bg-danger-soft p-4 text-sm text-danger">
          <p className="font-medium">读不到增强任务列表</p>
          <p className="mt-1 break-words text-danger/90">{state.message}</p>
          <p className="mt-1 text-2xs text-danger/70">
            这不代表任务丢了——已经启动的增强仍然在宿主后台跑着，只是这一页拿不到它的状态。
          </p>
          <button
            type="button"
            onClick={refresh}
            className="mt-2.5 inline-flex h-7 items-center gap-1.5 rounded-md border border-danger-line bg-surface-2 px-2.5 text-xs font-medium text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink"
          >
            <ArrowsClockwise size={13} />
            重试
          </button>
        </div>
      ) : state.kind === "empty" ? (
        <p className="rounded-md border border-line bg-sunken p-4 text-sm text-ink-3">还没有增强任务。</p>
      ) : (
        <div className="overflow-hidden rounded-lg border border-line bg-surface">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-line bg-sunken text-ink-3">
              <tr>
                <th className="p-3">照片</th>
                <th className="p-3">状态</th>
                <th className="p-3">开始时间</th>
                <th className="p-3">完成时间</th>
                <th className="p-3">耗时</th>
                <th className="p-3">大小</th>
              </tr>
            </thead>
            <tbody>
              {state.tasks.map((task) => (
                <tr key={task.id} className="border-b border-line last:border-0">
                  <td className="max-w-64 truncate p-3 text-ink" title={task.fileName}>{task.fileName}</td>
                  <td className="p-3">
                    {task.status === "running" ? (
                      <RunningProgressCell task={task} />
                    ) : (
                      <>
                        {statusLabel(task.status)}
                        {task.error ? <span className="ml-2 text-danger" title={task.error}>失败详情</span> : null}
                      </>
                    )}
                  </td>
                  <td className="p-3 tabular text-ink-3">{formatTime(task.startedAt)}</td>
                  <td className="p-3 tabular text-ink-3">{task.finishedAt ? formatTime(task.finishedAt) : "处理中"}</td>
                  <td className="p-3 tabular text-ink-3">{task.durationMs ? formatDuration(task.durationMs) : "处理中"}</td>
                  <td className="p-3 tabular text-ink-3">{formatBytes(task.inputBytes)} → {task.outputBytes ? formatBytes(task.outputBytes) : "处理中"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function statusLabel(status: EnhancementTask["status"]) {
  return ({ running: "处理中", succeeded: "成功", failed: "失败", cancelled: "已取消", interrupted: "中断" })[status];
}

/**
 * 运行中那一行的进度格：进度条、百分比和取消。
 *
 * # 为什么放在状态列，而不是给进度单开一列
 *
 * 运行中的行在「完成时间/耗时/大小」三列都退化成「处理中」，一行里的有效信息
 * 本来就少；进度条挤进状态列，别的行不受影响，表格也不会为了它整体变宽。
 *
 * # 百分比旁边的瓦片计数
 *
 * 「43%」回答「还要等多久」，「12/24 块」回答「它确实在动」。模型还在建的
 * 那段时间 total 是 0，此时显示「正在加载模型…」而不是 0%——不动的 0%
 * 看起来就像卡死了，而建模是正常流程的一部分。
 */
function RunningProgressCell({ task }: { task: EnhancementTask }) {
  const percent = enhancePercent(task.doneTiles, task.totalTiles);
  return (
    <div className="flex w-48 flex-col gap-1">
      <EnhanceProgressBar
        progress={{ done: task.doneTiles, total: task.totalTiles }}
        label={`${task.fileName} 的增强进度`}
      />
      <div className="flex items-center justify-between gap-2">
        <span className="tabular text-2xs text-ink-3">
          {percent === null
            ? "正在加载模型…"
            : `${percent}% · ${task.doneTiles}/${task.totalTiles} 块`}
        </span>
        <button
          type="button"
          onClick={() => {
            // 不 await：取消是「请求停」，正在跑的那块瓦片会跑完，下一两次轮询里
            // 状态自己变成「已取消」。任务刚好结束时的取消是安静的空操作。
            void bridge.cancelEnhancementTask(task.id);
          }}
          className="shrink-0 text-2xs text-ink-3 underline-offset-2 transition-colors hover:text-danger hover:underline"
        >
          取消
        </button>
      </div>
    </div>
  );
}
function formatTime(ms: number) { return new Date(ms).toLocaleString("zh-CN", { hour12: false }); }
function formatDuration(ms: number) { return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} 秒`; }
function formatBytes(bytes: number) { return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(2)} MB`; }
