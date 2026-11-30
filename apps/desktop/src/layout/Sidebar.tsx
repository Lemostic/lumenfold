import {
  ClockCounterClockwise,
  Images,
  GearSix,
  Sparkle,
  SidebarSimple,
  SquaresFour,
  UsersThree,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { ui, useUi, type ViewId } from "../state/ui";
import { useMediaQuery } from "../lib/useMediaQuery";
import { useTagCounts } from "../state/library";
import { TAG_META, libraryLabel, type LibraryStats } from "../lib/types";

/**
 * 侧栏。
 *
 * 每一行都是同一个 `NavRow`：同样的高度、圆角、图标尺寸、同样的激活态。
 * 之前这里有四种写法——导航用灰底、分类用琥珀底、图库目录和设置又各写一遍——
 * 于是同一个「当前选中」在屏幕上长得不一样，用户得分别学。现在只有一种说法：
 * 琥珀 2px 竖条 + 琥珀底 + 琥珀文字。
 */

interface NavItem {
  id: ViewId;
  label: string;
  icon: typeof Images;
}

/**
 * 有真实视图支撑的导航项。
 *
 * 只放有真实视图或可操作设置支撑的入口：图库、时间线、人物、工具。
 * 参考界面中的地图、相册、共享、回收站等尚无数据模型，不能画空入口。
 *
 * 三项合在「浏览」一组：它们是同一个问题的三种答案——「看哪一部分照片」。
 * 人物不是另一种工具，它是按人切片的浏览维度。
 */
const BROWSE: NavItem[] = [
  { id: "library", label: "图库", icon: Images },
  { id: "timeline", label: "时间线", icon: ClockCounterClockwise },
  { id: "people", label: "人物", icon: UsersThree },
];

const TOOLS: NavItem[] = [
  { id: "enhancement-tasks", label: "照片增强任务", icon: Sparkle },
  { id: "settings", label: "设置", icon: GearSix },
];

interface SidebarProps {
  /**
   * 图库概况由 AppShell 传下来。
   * 侧边栏自己再取一次 stats，就会在首屏多打一遍 library_stats：
   * 同一份数据两个请求，代价落在冷启动预算上。
   * null 表示宿主状态还在读。
   */
  stats: LibraryStats | null;
}

export function Sidebar({ stats }: SidebarProps) {
  const userCollapsed = useUi((s) => s.sidebarCollapsed);
  const view = useUi((s) => s.view);
  // 窄窗自动收成图标栏：内容区优先，导航保住图标与可访问名称。
  // 钩子必须无条件调用，所以先把结果取出来再合并。
  const narrow = useMediaQuery("(max-width: 1023px)");
  const collapsed = userCollapsed || narrow;

  return (
    <nav
      aria-label="主导航"
      data-collapsed={collapsed ? "true" : "false"}
      className={[
        "lf-panel-top flex shrink-0 flex-col overflow-hidden border-r border-line bg-surface",
        "transition-[width] duration-(--lf-duration) ease-(--lf-ease)",
        collapsed ? "w-14" : "w-56",
      ].join(" ")}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-2 scroll-area">
        <NavGroup label="浏览" items={BROWSE} collapsed={collapsed} active={view} />
        <CategoryGroup collapsed={collapsed} />
        <NavGroup label="工具" items={TOOLS} collapsed={collapsed} active={view} />
      </div>

      {!collapsed ? <LibrarySummary stats={stats} /> : null}

      <div className="shrink-0 border-t border-line p-1.5">
        <NavRow
          label={collapsed ? "展开侧边栏" : "收起"}
          title={collapsed ? "展开侧边栏" : "收起侧边栏"}
          onClick={() => ui.toggleSidebar()}
          collapsed={collapsed}
          muted
        >
          <SidebarSimple size={16} />
        </NavRow>
      </div>
    </nav>
  );
}

/**
 * 侧栏的一行。导航、分类、折叠按钮全都走这里，
 * 形状一致是这一列看起来「被设计过」的前提。
 */
function NavRow({
  label,
  title,
  onClick,
  collapsed,
  active = false,
  muted = false,
  trailing,
  children,
}: {
  /** 无障碍名与收起态下的可见内容 */
  label: string;
  /** 悬停提示。与 label 分开是因为折叠态两者的说法不同 */
  title: string;
  onClick(): void;
  collapsed: boolean;
  active?: boolean;
  /** 折叠按钮用三级文字：它是 chrome 操作，不是内容入口 */
  muted?: boolean;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      title={title}
      className={[
        "relative flex h-7 w-full items-center gap-2.5 rounded-md px-2 text-left lf-press",
        active
          ? "lf-nav-active bg-accent-soft font-medium text-accent"
          : muted
            ? "text-ink-3 hover:bg-surface-2 hover:text-ink"
            : "text-ink-2 hover:bg-surface-2 hover:text-ink",
      ].join(" ")}
    >
      <span className="flex shrink-0 items-center justify-center">{children}</span>
      {collapsed ? null : <span className="min-w-0 flex-1 truncate text-sm">{label}</span>}
      {collapsed ? null : trailing}
    </button>
  );
}

function NavGroup({
  label,
  items,
  collapsed,
  active,
}: {
  /** 分组标题。收起态下没有横向空间，不渲染。 */
  label: string;
  items: NavItem[];
  collapsed: boolean;
  active: ViewId;
}) {
  return (
    <div>
      {collapsed ? null : <p className="lf-section-label px-2 pb-1.5">{label}</p>}
      <ul className="flex flex-col gap-0.5">
        {items.map((item) => {
          const Icon = item.icon;
          const isActive = item.id === active;
          return (
            <li key={item.id}>
              <NavRow
                label={item.label}
                title={item.label}
                collapsed={collapsed}
                active={isActive}
                onClick={() => ui.setView(item.id)}
              >
                <Icon size={16} weight={isActive ? "fill" : "regular"} />
              </NavRow>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * 分类。
 *
 * 之前它是图库视图顶上的一条横栏。搬进侧栏是因为它和「图库 / 时间线」是同一类
 * 东西——都是「看哪一部分照片」——而横栏占的那一行高度，在照片为主的界面里
 * 是最贵的一行。
 *
 * 计数直接来自宿主。加载中显示「—」而不是 0：0 是一个事实，「还没问到」不是。
 */
function CategoryGroup({ collapsed }: { collapsed: boolean }) {
  const active = useUi((s) => s.tagFilter);
  const counts = useTagCounts();

  const rows = counts.status === "ready" ? counts.value : null;
  const total = rows?.[0]?.total ?? null;
  const classified = rows?.[0]?.classified ?? null;
  /**
   * 分类是扫描时逐条补上的：老索引里的记录没有 CLASSIFIED 位，要等增量扫描
   * 把容器头重读一遍。不把这个差说出来，用户会以为自己图库里真的没有动图。
   */
  const pending =
    total !== null && classified !== null && classified < total ? total - classified : 0;

  const countFor = (id: string): number | null => {
    if (rows === null) return null;
    return rows.find((row) => row.id === id)?.count ?? 0;
  };

  const pick = (tag: string | null) => {
    ui.setTagFilter(tag);
    ui.setView("library");
  };

  if (collapsed) {
    return (
      <ul className="flex flex-col gap-0.5">
        <li>
          <NavRow label="全部照片" title="全部照片" collapsed onClick={() => pick(null)} active={active === null}>
            <SquaresFour size={16} />
          </NavRow>
        </li>
        {TAG_META.map((entry) => (
          <li key={entry.id}>
            <NavRow
              label={entry.label}
              title={entry.label}
              collapsed
              onClick={() => pick(entry.id)}
              active={active === entry.id}
            >
              <span className="text-xs font-medium">{entry.label.slice(0, 1)}</span>
            </NavRow>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div>
      <p className="lf-section-label px-2 pb-1.5">分类</p>
      <ul className="flex flex-col gap-0.5">
        <CategoryRow
          label="全部"
          count={total}
          active={active === null}
          onClick={() => pick(null)}
        />
        {TAG_META.map((entry) => (
          <CategoryRow
            key={entry.id}
            label={entry.label}
            hint={entry.hint}
            count={countFor(entry.id)}
            active={active === entry.id}
            // 再点一次当前分类就是取消筛选，省掉一次「先点全部」的往返。
            onClick={() => pick(active === entry.id ? null : entry.id)}
          />
        ))}
      </ul>

      {pending > 0 ? (
        <p className="tabular mt-1.5 px-2 text-2xs leading-relaxed text-ink-3">
          还有 {pending.toLocaleString("zh-CN")} 张没分过类
        </p>
      ) : null}
    </div>
  );
}

function CategoryRow({
  label,
  hint,
  count,
  active,
  onClick,
}: {
  label: string;
  hint?: string;
  /** `null` 表示「还没问到」，和 0 不是一回事 */
  count: number | null;
  active: boolean;
  onClick(): void;
}) {
  return (
    <li>
      <NavRow
        label={label}
        // 原生 title 而不是 Tooltip 组件：这段说明是补充性的，
        // 而侧栏里每一项都套一层气泡容器会让这一列多出十几个包层。
        title={hint ?? label}
        collapsed={false}
        active={active}
        onClick={onClick}
        trailing={
          <span className="tabular shrink-0 text-2xs text-ink-3">
            {count === null ? "—" : count.toLocaleString("zh-CN")}
          </span>
        }
      >
        {/*
          这里只占位、不画图形。导航项有 16px 图标，分类项如果画一个更小的圆点，
          同一列里就出现两种尺寸的图形，读起来像屏幕上的灰点而不是引导位。
          留一个等宽空盒，让所有行的文字都对齐到同一条竖线上；
          「哪一项是当前」由琥珀竖条和底色说，不靠图标。
        */}
        <span aria-hidden="true" className="w-4 shrink-0" />
      </NavRow>
    </li>
  );
}

/**
 * 图库概况。只显示宿主真正报告的量：目录与资产数。
 * 三种状态分开说：还没读到、读到了且没目录、读到了有目录。
 * 读库途中不能先写「还没有选择目录」——那是在替宿主下结论。
 *
 * 这是全应用唯一显示图库路径的地方。状态栏不再重复一遍。
 */
function LibrarySummary({ stats }: { stats: LibraryStats | null }) {
  const label = stats === null ? null : libraryLabel(stats.roots);

  return (
    <div className="mx-2 mb-2 rounded-md border border-line bg-sunken p-2.5">
      <div className="lf-section-label flex items-center gap-1.5">
        <SquaresFour size={12} />
        本地图库
      </div>
      {stats === null ? (
        <p className="mt-2 text-xs leading-relaxed text-ink-3">正在读取图库状态</p>
      ) : label !== null ? (
        <ul className="mt-2 flex flex-col gap-1">
          {/* 多个目录时只显示「第一个 等 N 个目录」；完整列表在设置页里。 */}
          <li className="truncate text-xs text-ink-2" title={stats.roots.join("\n")}>
            {label}
          </li>
          <Row label="资产" value={stats.assetCount.toLocaleString("zh-CN")} />
          <Row label="索引" value={indexState(stats)} />
        </ul>
      ) : (
        <p className="mt-2 text-xs leading-relaxed text-ink-3">还没有选择目录，索引为空</p>
      )}
    </div>
  );
}

/**
 * 索引这一行该说什么。
 *
 * 之前这里写的是「读取方式：只读」。它既没用也不对：只读暗示存在另一种写法，
 * 而应用里根本没有——批量操作会真的移动和删除文件，图库并不是只读的。
 * 一个没有出口的开关摆在界面上，用户只会去找那个不存在的另一半。
 *
 * 换成宿主真正报告的索引状态，三种情况都能对上「现在能不能查」这个问题：
 * 正在扫（结果还在补）、扫到一半被叫停（结果不全）、已就绪（可以随便查）。
 */
function indexState(stats: LibraryStats): string {
  if (stats.scanning) return "扫描中";
  if (stats.cancelled) return "未扫完";
  return "已就绪";
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <li className="flex items-baseline justify-between gap-2 text-xs">
      <span className="text-ink-3">{label}</span>
      <span className="tabular text-ink-2">{value}</span>
    </li>
  );
}
