import { Moon, Prohibit, Sun } from "@phosphor-icons/react";
import { formatBytes, formatCount } from "../lib/format";
import { ui, useUi } from "../state/ui";
import type { LibraryStats } from "../lib/types";

interface StatusBarProps {
  stats: LibraryStats | null;
  /** 演示图库在浏览器里跑,状态栏必须让人知道看到的数据不是真的 */
  demoMode: boolean;
  onCancelScan?(): void;
  onRescan?(): void;
}

/**
 * 状态栏。数字一律用等宽表格数字,扫读时列能对齐。
 * 演示模式必须显式说明,否则用户会把占位图库当成真实索引结果。
 *
 * 扫描进行中时,「取消」就摆在这一行:全应用只有这一个地方能叫停扫描,
 * 放在工具栏里会被批量操作条顶掉,放在标题栏又会和窗口按钮抢注意力。
 *
 * v2:左侧三个分栏用 1px 分隔线分开,字号统一到 11px,数字走 tabular。
 */
export function StatusBar({ stats, demoMode, onCancelScan, onRescan }: StatusBarProps) {
  const selectedCount = useUi((s) => s.selected.size);
  const theme = useUi((s) => s.theme);

  const scanning = stats?.scanning === true;
  const cancelled = stats?.cancelled === true;

  return (
    <footer className="lf-panel-top flex h-7 shrink-0 items-center gap-2.5 border-t border-line bg-surface px-3 text-2xs text-ink-3">
      {demoMode ? (
        <>
          <span className="rounded-full border border-accent-line bg-accent-soft px-1.5 py-px text-accent">
            演示图库
          </span>
          <Divider />
        </>
      ) : null}

      <span className="tabular" title="图库里的资产总数">
        {stats && stats.roots.length > 0
          ? `${formatCount(stats.assetCount)} 项`
          : "未打开图库"}
      </span>

      {scanning ? (
        <>
          <Divider />
          <span className="flex items-center gap-1.5 text-accent">
            <span className="relative flex h-1.5 w-1.5">
              <span className="absolute inset-0 animate-ping rounded-full bg-accent opacity-60" />
              <span className="relative h-1.5 w-1.5 rounded-full bg-accent" />
            </span>
            正在扫描目录
          </span>
          {onCancelScan ? (
            <button
              type="button"
              onClick={onCancelScan}
              className="lf-press inline-flex items-center gap-1 rounded-xs px-1 py-px text-ink-2 hover:bg-surface-2 hover:text-ink"
              title="停止扫描。已经扫到的照片会保留下来。"
            >
              <Prohibit size={11} />
              取消
            </button>
          ) : null}
        </>
      ) : cancelled ? (
        <>
          <Divider />
          <span className="text-ink-2">扫描已取消,已保留上面这些照片</span>
          {onRescan ? (
            <button
              type="button"
              onClick={onRescan}
              className="lf-press rounded-xs px-1 py-px text-accent hover:underline"
            >
              继续扫描
            </button>
          ) : null}
        </>
      ) : null}

      <Divider />

      <span className="tabular">已选 {formatCount(selectedCount)}</span>

      <Divider />

      <span className="tabular" title="缩略图缓存当前占用">
        缓存 {stats ? formatBytes(stats.cacheBytes) : "0 B"}
      </span>

      {/* 增量扫描到底跑没跑，得让人能看见。「上次扫描」那一句只在真的
          扫过一遍、而且至少复用过一张的时候才出现——没有快照时它没话可说。 */}
      {!scanning && stats && !demoMode && (stats.scanReused > 0 || stats.scanProbed > 0) ? (
        <>
          <Divider />
          <span
            className="tabular"
            title={`复用 ${stats.scanReused} 张，没有重新读取；重新读取 ${stats.scanProbed} 张。`}
          >
            复用 {formatCount(stats.scanReused)} / 重读 {formatCount(stats.scanProbed)}
          </span>
        </>
      ) : null}

      <div className="flex-1" />

      {/* 图库路径不在这里重复一遍。侧栏「本地图库」已经把目录、资产数、索引状态
          放在一个带标题的块里说清楚了；状态栏再抄一次路径，同一件事在屏幕上出现两遍，
          而且两处都会在窗口变窄时先被截断——用户看到的是两个半截路径，而不是一个完整的。 */}
      <button
        type="button"
        onClick={() => ui.setTheme(theme === "dark" ? "light" : "dark")}
        aria-label={theme === "dark" ? "切换到亮色主题" : "切换到暗色主题"}
        title={theme === "dark" ? "切换到亮色主题" : "切换到暗色主题"}
        className="lf-press -mr-1 inline-flex h-5 w-5 items-center justify-center rounded-xs text-ink-3 hover:bg-surface-2 hover:text-ink"
      >
        {theme === "dark" ? <Moon size={13} /> : <Sun size={13} />}
      </button>
    </footer>
  );
}

/** 状态栏分栏线。高度写死 12px：跟着 11px 字号走，线会比文字高一圈。 */
function Divider() {
  return <span aria-hidden="true" className="h-3 w-px shrink-0 bg-line" />;
}
