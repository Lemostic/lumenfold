import { useCallback, useEffect, useState } from "react";
import { ArrowsClockwise, Sparkle } from "@phosphor-icons/react";
import { bridge, describeError, hostAvailable } from "../lib/ipc";
import { enhancePercent, enhancementTaskListState } from "../lib/enhancementTasks";
import { Button } from "../components/Button";
import { EnhanceProgressBar } from "../components/EnhanceProgress";
import { BusyState, EmptyState } from "../components/States";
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
    <section className="scroll-area h-full overflow-y-auto">
      <div className="mx-auto flex min-h-full w-full max-w-[1080px] flex-col px-6 py-6">
        <header className="mb-5 flex items-start gap-3">
          <div className="flex-1">
            <h1 className="text-lg font-semibold tracking-tight text-ink">照片增强任务</h1>
            <p className="mt-1 text-xs text-ink-3">查看每张照片的超分处理进度、耗时与输入输出体积。</p>
          </div>
          {state.kind !== "demo" ? (
            <Button size="sm" icon={<ArrowsClockwise size={13} />} onClick={refresh}>
              刷新
            </Button>
          ) : null}
        </header>

        {state.kind === "demo" ? (
          <div className="flex flex-1 items-center justify-center rounded-lg border border-line bg-surface">
            <EmptyState
              icon={<Sparkle size={22} />}
              title="演示模式没有后台增强任务"
              description="画质增强由本地桌面宿主运行 ONNX 超分模型完成。在 Tauri 桌面应用中打开大图预览即可发起增强，进度与历史会实时记录在这里。"
            />
          </div>
        ) : state.kind === "loading" ? (
          <div className="flex flex-1 items-center justify-center rounded-lg border border-line bg-surface">
            <BusyState label="正在读取增强任务列表…" />
          </div>
        ) : state.kind === "error" ? (
          <div className="rounded-lg border border-danger-line bg-danger-soft p-4 text-sm text-danger">
            <p className="font-medium">读不到增强任务列表</p>
            <p className="mt-1 break-words text-xs text-danger/90">{state.message}</p>
            <p className="mt-1 text-2xs text-danger/75">
              这不代表任务丢了——已经启动的增强仍然在宿主后台跑着，只是这一页拿不到它的状态。
            </p>
            <div className="mt-3">
              <Button size="sm" icon={<ArrowsClockwise size={13} />} onClick={refresh}>
                重试
              </Button>
            </div>
          </div>
        ) : state.kind === "empty" ? (
          <div className="flex flex-1 items-center justify-center rounded-lg border border-line bg-surface">
            <EmptyState
              icon={<Sparkle size={22} />}
              title="还没有增强任务"
              description="双击任意照片打开大图预览，点击右上角的画质增强按钮即可把任务加入本地队列。"
            />
          </div>
        ) : (
          <div className="overflow-hidden rounded-lg border border-line bg-surface">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-line bg-sunken text-2xs font-medium text-ink-3">
                <tr>
                  <th className="px-3.5 py-2.5 font-medium">照片</th>
                  <th className="px-3.5 py-2.5 font-medium">状态</th>
                  <th className="px-3.5 py-2.5 font-medium">开始时间</th>
                  <th className="px-3.5 py-2.5 font-medium">完成时间</th>
                  <th className="px-3.5 py-2.5 font-medium">耗时</th>
                  <th className="px-3.5 py-2.5 font-medium">大小</th>
                </tr>
              </thead>
              <tbody>
                {state.tasks.map((task) => (
                  <tr
                    key={task.id}
                    className="border-b border-line-subtle transition-colors last:border-0 hover:bg-surface-2/60"
                  >
                    <td className="max-w-64 truncate px-3.5 py-3 font-medium text-ink" title={task.fileName}>
                      {task.fileName}
                    </td>
                    <td className="px-3.5 py-3">
                      {task.status === "running" ? (
                        <RunningProgressCell task={task} />
                      ) : (
                        <div className="flex items-center gap-2">
                          <StatusPill status={task.status} />
                          {task.error ? (
                            <span className="max-w-44 truncate text-2xs text-danger" title={task.error}>
                              {task.error}
                            </span>
                          ) : null}
                        </div>
                      )}
                    </td>
                    <td className="px-3.5 py-3 tabular text-ink-3">{formatTime(task.startedAt)}</td>
                    <td className="px-3.5 py-3 tabular text-ink-3">{task.finishedAt ? formatTime(task.finishedAt) : "处理中"}</td>
                    <td className="px-3.5 py-3 tabular text-ink-3">{task.durationMs ? formatDuration(task.durationMs) : "处理中"}</td>
                    <td className="px-3.5 py-3 tabular text-ink-2">
                      {formatBytes(task.inputBytes)}
                      <span className="mx-1 text-ink-3">→</span>
                      {task.outputBytes ? formatBytes(task.outputBytes) : "处理中"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

function StatusPill({ status }: { status: EnhancementTask["status"] }) {
  const tone: Record<EnhancementTask["status"], string> = {
    running: "border-accent-line bg-accent-soft text-accent",
    succeeded: "border-success-line bg-success-soft text-success",
    failed: "border-danger-line bg-danger-soft text-danger",
    cancelled: "border-line bg-sunken text-ink-3",
    interrupted: "border-warn-line bg-warn-soft text-warn",
  };
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium ${tone[status]}`}>
      {statusLabel(status)}
    </span>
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
