import { useCallback } from "react";
import { ArrowsDownUp, GridFour, MagnifyingGlass, SidebarSimple, SquaresFour } from "@phosphor-icons/react";
import { Slider } from "../components/Slider";
import { Button, IconButton } from "../components/Button";
import { Switch } from "../components/Switch";
import { Segmented } from "../components/Segmented";
import { Select } from "../components/Select";
import { BatchBar } from "../components/BatchBar";
import { useBatch } from "../state/batch";
import {
  ROW_HEIGHT_RANGE,
  ROW_HEIGHT_STEP,
  WALL_CELL_RANGE,
  WALL_CELL_STEP,
  ui,
  useUi,
} from "../state/ui";
import type { SortKey } from "../lib/types";

const SORT_LABEL: Record<SortKey, string> = {
  "taken-desc": "拍摄时间 新到旧",
  "taken-asc": "拍摄时间 旧到新",
  name: "文件名",
  size: "文件大小",
  rating: "评分",
};

const SORT_ORDER: SortKey[] = ["taken-desc", "taken-asc", "name", "size", "rating"];

const SORT_OPTIONS = SORT_ORDER.map((key) => ({ value: key, label: SORT_LABEL[key] }));

const LAYOUT_OPTIONS = [
  { value: "grid" as const, label: "网格", icon: <GridFour size={13} /> },
  { value: "wall" as const, label: "照片墙", icon: <SquaresFour size={13} /> },
];

/**
 * 工具栏。
 *
 * 两种模式给的是两种工具栏，不是一种工具栏换文案：
 * 浏览模式下单击只是「看这一张」，所以工具栏保持排序/密度/视图这些浏览控件，
 * 不该冒出来「已标记 1 项 / 取消标记 / 复制 / 剪切」——点开一张照片就变成
 * 待批处理状态，是在替用户宣布一个他没做出的决定。
 * 只有标记模式下攒起东西，工具栏才整条换成批量条。
 *
 * 批量动作会真的改动磁盘上的文件,所以成功之后要重扫图库:
 * 资产 id 是路径的哈希,移动和删除都会让旧 id 失效。
 */
export function Toolbar({ onLibraryChanged }: { onLibraryChanged(): void }) {
  const sort = useUi((s) => s.sort);
  const rowHeight = useUi((s) => s.rowHeight);
  const wallCell = useUi((s) => s.wallCell);
  const layout = useUi((s) => s.layout);
  const wallGroups = useUi((s) => s.wallGroups);
  const markMode = useUi((s) => s.markMode);
  const selected = useUi((s) => s.selected);
  const inspectorOpen = useUi((s) => s.inspectorOpen);

  // 全选/反选都基于「已经加载出来的这一批」,而不是整个图库。
  const visibleIds = useUi((s) => s.visibleIds);
  const batch = useBatch([...selected], onLibraryChanged);

  const selectAll = useCallback(() => ui.selectAll(visibleIds), [visibleIds]);
  const invert = useCallback(() => ui.invertSelection(visibleIds), [visibleIds]);

  /**
   * 批量条只属于标记模式。
   *
   * 浏览模式下 `selected` 最多只有一张，含义是「正在看这一张」；
   * 让它触发批量条，工具栏就会为了一张根本没标记的照片宣布「已标记 1 项」。
   */
  if (markMode && selected.size > 0) {
    return (
      <BatchBar
        selectedCount={selected.size}
        busy={batch.busy}
        awaitingConfirm={batch.awaitingConfirm !== null}
        failure={batch.failure}
        report={batch.report}
        clipboardMessage={batch.clipboardMessage}
        onCopy={() => void batch.request("copy")}
        onMove={() => void batch.request("move")}
        onDelete={() => void batch.request("delete")}
        onConfirm={() => void batch.confirm()}
        onCancelConfirm={batch.cancel}
        onDismissReport={batch.dismissReport}
        onClearSelection={() => ui.clearSelection()}
        onSelectAll={selectAll}
        onInvert={invert}
        markMode={markMode}
        onToggleMarkMode={() => ui.setMarkMode(!markMode)}
      />
    );
  }

  return (
    <div className="lf-panel-top flex h-11 shrink-0 items-center gap-2.5 border-b border-line bg-surface px-3">
      {/*
        排序原来是原生 <select>。原生控件的下拉箭头、点击热区和行高都由 WebView2 决定，
        和两侧自绘的 6px 控件并排放着时明显不属于同一个界面，而且弹出来的是系统菜单
        而不是本应用的颜色体系。换成自绘下拉，键盘语义在组件里补齐。
      */}
      <Select
        label="排序方式"
        icon={<ArrowsDownUp size={14} />}
        value={sort}
        options={SORT_OPTIONS}
        onChange={(next) => ui.setSort(next)}
        width="10.5rem"
      />

      <div aria-hidden="true" className="h-4 w-px bg-line" />

      <Segmented
        label="浏览方式"
        value={layout}
        options={LAYOUT_OPTIONS}
        onChange={(next) => ui.setLayout(next)}
        shape="panel"
      />

      {layout === "wall" ? (
        <>
          {/*
            格子滑块调的是流条里缩略图的高度。
            它以前写着「格子」却没有任何一处读这个值——拖动它，界面不会有
            任何反应。一个不接线的控件比没有控件更糟：用户会以为软件卡住了。
          */}
          <Slider
            label="格子"
            value={wallCell}
            min={WALL_CELL_RANGE.min}
            max={WALL_CELL_RANGE.max}
            step={WALL_CELL_STEP}
            valueText={`${wallCell} px`}
            onChange={ui.setWallCell}
          />
          {/*
            这个按钮以前也只是一个状态位，没有任何视图读它。
            现在它真的把流条按拍摄月份断开——「这一批是什么时候拍的」
            在一条几百张的长流里是看不出来的。
            文案写成动作，与界面里其它按钮一致。
          */}
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={wallGroups}
            onClick={() => ui.setWallGroups(!wallGroups)}
          >
            {wallGroups ? "不按月份分组" : "按月份分组"}
          </Button>
        </>
      ) : (
        <Slider
          label="行高"
          value={rowHeight}
          min={ROW_HEIGHT_RANGE.min}
          max={ROW_HEIGHT_RANGE.max}
          step={ROW_HEIGHT_STEP}
          valueText={`${rowHeight} px`}
          onChange={ui.setRowHeight}
        />
      )}

      {/*
        问题 4:标记模式改成 Switch 开关样式。开关的视觉特征明确表达「两种互斥模式」,
        比起之前可点可按的「标记模式」按钮,一眼就能看出当前在哪个模式。
        onLabel/offLabel 让用户即便不读 tooltip 也能从文字描述里看出来。
      */}
      <Switch
        label="切换标记模式"
        on={markMode}
        onChange={ui.setMarkMode}
        onLabel="标记模式"
        offLabel="浏览模式"
      />

      <div className="flex-1" />

      <IconButton label="搜索(/)" onClick={() => ui.setView("search")}>
        <MagnifyingGlass size={16} />
      </IconButton>

      {/*
        问题 7:检查器打开时,工具栏里这一处折叠按钮让位给检查器标题栏里的。
        之前两者同框,「2 个折叠按钮图标」就是这么来的——它们其实是同一动作。
      */}
      {!inspectorOpen ? (
        <IconButton
          label="展开检查器"
          onClick={() => ui.toggleInspector()}
        >
          <SidebarSimple size={16} />
        </IconButton>
      ) : null}
    </div>
  );
}
