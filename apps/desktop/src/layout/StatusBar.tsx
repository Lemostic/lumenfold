import { Prohibit } from "@phosphor-icons/react";
import { formatBytes, formatCount } from "../lib/format";
import { useUi } from "../state/ui";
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
 * 主题切换已统一归入标题栏右上角，状态栏专注呈现库计数、扫描进度、缓存与上下文快捷键。
 */
export function StatusBar({ stats, demoMode, onCancelScan, onRescan }: StatusBarProps) {
  const selectedCount = useUi((s) => s.selected.size);
  const view = useUi((s) => s.view);
  const markMode = useUi((s) => s.markMode);

  const scanning = stats?.scanning === true;
  const cancelled = stats?.cancelled === true;

  return (
    <footer className="lf-panel-top flex h-(--lf-chrome-statusbar) shrink-0 items-center gap-2.5 border-t border-line bg-surface px-3 text-2xs text-ink-3">
      {demoMode ? (
        <>
          <span className="rounded-full border border-accent-line bg-accent-soft px-1.5 py-px font-medium text-accent">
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
          <span className="text-ink-2">扫描已取消，已保留现有照片</span>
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

      <span className={`tabular ${selectedCount > 0 && markMode ? "font-medium text-accent" : ""}`}>
        {markMode ? `已标记 ${formatCount(selectedCount)}` : `已选 ${formatCount(selectedCount)}`}
      </span>

      <Divider />

      <span className="tabular" title="缩略图缓存当前占用">
        缓存 {stats ? formatBytes(stats.cacheBytes) : "0 B"}
      </span>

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

      {view === "library" || view === "timeline" ? (
        <span className="hidden items-center gap-2 text-2xs text-ink-3 sm:inline-flex">
          {markMode ? (
            <span>单击标记 · Shift 连选 · Esc 清空</span>
          ) : (
            <span>方向键浏览 · 双击大图 · / 搜索</span>
          )}
        </span>
      ) : null}
    </footer>
  );
}

/** 状态栏分栏线。高度写死 12px：跟着 11px 字号走，线会比文字高一圈。 */
function Divider() {
  return <span aria-hidden="true" className="h-3 w-px shrink-0 bg-line" />;
}
