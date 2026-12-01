import {
  Aperture,
  Camera,
  ClockCounterClockwise,
  FilmStrip,
  GearSix,
  Images,
  Monitor,
  Panorama,
  SidebarSimple,
  Sparkle,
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
 * 整列任何时刻只亮一处琥珀主激活态：
 * - 在图库且未按类别筛时，亮「图库」，「全部」以静默中性态提示无筛选；
 * - 在图库且选中具体类别时，亮该类别，「图库」以静默中性态提示所属视图；
 * - 在时间线、人物、增强任务或设置时，只亮对应主导航，分类区不抢戏。
 */

interface NavItem {
  id: ViewId;
  label: string;
  icon: typeof Images;
}

const BROWSE: NavItem[] = [
  { id: "library", label: "图库", icon: Images },
  { id: "timeline", label: "时间线", icon: ClockCounterClockwise },
  { id: "people", label: "人物", icon: UsersThree },
];

const TOOLS: NavItem[] = [
  { id: "enhancement-tasks", label: "照片增强任务", icon: Sparkle },
  { id: "settings", label: "设置", icon: GearSix },
];

/** 类别图标映射：展开态与 56px 折叠态统一图标轴线，不再用单字截断兜底。 */
const CATEGORY_ICON: Record<string, typeof SquaresFour> = {
  "live-photo": Aperture,
  animated: FilmStrip,
  screenshot: Monitor,
  raw: Camera,
  panorama: Panorama,
};

interface SidebarProps {
  stats: LibraryStats | null;
}

export function Sidebar({ stats }: SidebarProps) {
  const userCollapsed = useUi((s) => s.sidebarCollapsed);
  const view = useUi((s) => s.view);
  const tagFilter = useUi((s) => s.tagFilter);
  const narrow = useMediaQuery("(max-width: 1023px)");
  const collapsed = userCollapsed || narrow;

  return (
    <nav
      aria-label="主导航"
      data-collapsed={collapsed ? "true" : "false"}
      className={[
        "lf-panel-top flex shrink-0 flex-col overflow-hidden border-r border-line bg-surface",
        "transition-[width] duration-(--lf-duration) ease-(--lf-ease)",
        collapsed ? "w-(--lf-chrome-sidebar-collapsed)" : "w-(--lf-chrome-sidebar)",
      ].join(" ")}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-2 scroll-area">
        <NavGroup
          label="浏览"
          items={BROWSE}
          collapsed={collapsed}
          active={view}
          subtleId={view === "library" && tagFilter !== null ? "library" : null}
        />
        <CategoryGroup collapsed={collapsed} inLibrary={view === "library"} />
        <NavGroup label="工具" items={TOOLS} collapsed={collapsed} active={view} />
      </div>

      {!collapsed ? <LibrarySummary stats={stats} /> : null}

      <div className="shrink-0 border-t border-line p-1.5">
        <NavRow
          label={collapsed ? "展开侧边栏" : "收起侧边栏"}
          title={collapsed ? "展开侧边栏" : "收起侧边栏"}
          onClick={() => ui.toggleSidebar()}
          collapsed={collapsed}
          muted
        >
          <SidebarSimple size={15} />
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
  subtle = false,
  muted = false,
  trailing,
  children,
}: {
  label: string;
  title: string;
  onClick(): void;
  collapsed: boolean;
  /** 主激活态：琥珀 2px 竖条 + 琥珀底 + 琥珀文字 */
  active?: boolean;
  /** 静默上下文态：当前视图的子筛选生效时，用于指示所属父项而不与主激活争抢 */
  subtle?: boolean;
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
        "relative flex h-7 w-full items-center rounded-md text-left lf-press",
        collapsed ? "justify-center px-0" : "gap-2.5 px-2",
        active
          ? "lf-nav-active bg-accent-soft font-medium text-accent"
          : subtle
            ? "bg-surface-2/80 font-medium text-ink"
            : muted
              ? "text-ink-3 hover:bg-surface-2 hover:text-ink"
              : "text-ink-2 hover:bg-surface-2 hover:text-ink",
      ].join(" ")}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">{children}</span>
      {collapsed ? null : (
        <span className="min-w-0 flex-1 truncate text-sm tracking-[0.01em]">{label}</span>
      )}
      {collapsed ? null : trailing}
    </button>
  );
}

function NavGroup({
  label,
  items,
  collapsed,
  active,
  subtleId = null,
}: {
  label: string;
  items: NavItem[];
  collapsed: boolean;
  active: ViewId;
  subtleId?: ViewId | null;
}) {
  return (
    <div>
      {collapsed ? null : <p className="lf-section-label px-2 pb-1.5">{label}</p>}
      <ul className="flex flex-col gap-0.5">
        {items.map((item) => {
          const Icon = item.icon;
          const isSubtle = item.id === subtleId;
          const isActive = item.id === active && !isSubtle;
          return (
            <li key={item.id}>
              <NavRow
                label={item.label}
                title={item.label}
                collapsed={collapsed}
                active={isActive}
                subtle={isSubtle}
                onClick={() => {
                  if (item.id === "library") ui.setTagFilter(null);
                  ui.setView(item.id);
                }}
              >
                <Icon size={15} weight={isActive ? "fill" : "regular"} />
              </NavRow>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function CategoryGroup({ collapsed, inLibrary }: { collapsed: boolean; inLibrary: boolean }) {
  const active = useUi((s) => s.tagFilter);
  const counts = useTagCounts();

  const rows = counts.status === "ready" ? counts.value : null;
  const total = rows?.[0]?.total ?? null;
  const classified = rows?.[0]?.classified ?? null;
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
      <div className="border-t border-line-subtle pt-3">
        <ul className="flex flex-col gap-0.5">
          <li>
            <NavRow
              label="全部照片"
              title="全部照片"
              collapsed
              onClick={() => pick(null)}
              subtle={inLibrary && active === null}
            >
              <SquaresFour size={15} />
            </NavRow>
          </li>
          {TAG_META.map((entry) => {
            const Icon = CATEGORY_ICON[entry.id] ?? SquaresFour;
            const isSelected = inLibrary && active === entry.id;
            return (
              <li key={entry.id}>
                <NavRow
                  label={entry.label}
                  title={entry.label}
                  collapsed
                  onClick={() => pick(active === entry.id ? null : entry.id)}
                  active={isSelected}
                >
                  <Icon size={15} weight={isSelected ? "fill" : "regular"} />
                </NavRow>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <div>
      <p className="lf-section-label px-2 pb-1.5">分类</p>
      <ul className="flex flex-col gap-0.5">
        <CategoryRow
          label="全部"
          icon={<SquaresFour size={15} />}
          count={total}
          active={false}
          subtle={inLibrary && active === null}
          onClick={() => pick(null)}
        />
        {TAG_META.map((entry) => {
          const Icon = CATEGORY_ICON[entry.id] ?? SquaresFour;
          const isSelected = inLibrary && active === entry.id;
          return (
            <CategoryRow
              key={entry.id}
              label={entry.label}
              icon={<Icon size={15} weight={isSelected ? "fill" : "regular"} />}
              hint={entry.hint}
              count={countFor(entry.id)}
              active={isSelected}
              onClick={() => pick(active === entry.id ? null : entry.id)}
            />
          );
        })}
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
  icon,
  hint,
  count,
  active,
  subtle = false,
  onClick,
}: {
  label: string;
  icon: ReactNode;
  hint?: string;
  count: number | null;
  active: boolean;
  subtle?: boolean;
  onClick(): void;
}) {
  const zero = count === 0;
  return (
    <li>
      <NavRow
        label={label}
        title={hint ?? label}
        collapsed={false}
        active={active}
        subtle={subtle}
        onClick={onClick}
        trailing={
          <span
            className={[
              "tabular shrink-0 text-2xs",
              active ? "text-accent" : zero ? "text-ink-disabled" : "text-ink-3",
            ].join(" ")}
          >
            {count === null ? "—" : count.toLocaleString("zh-CN")}
          </span>
        }
      >
        {icon}
      </NavRow>
    </li>
  );
}

/**
 * 图库概况。全应用唯一显示图库路径的地方；点击可直达设置里的图库目录管理。
 */
function LibrarySummary({ stats }: { stats: LibraryStats | null }) {
  const label = stats === null ? null : libraryLabel(stats.roots);
  const dotClass =
    stats === null || label === null
      ? "bg-ink-disabled"
      : stats.scanning
        ? "bg-accent animate-pulse"
        : stats.cancelled
          ? "bg-warn"
          : "bg-success";

  return (
    <button
      type="button"
      onClick={() => ui.setView("settings")}
      title="在设置中管理图库目录"
      className="lf-press mx-2 mb-2 block rounded-md border border-line bg-sunken/85 p-2.5 text-left hover:border-line-strong hover:bg-surface-2"
    >
      <div className="lf-section-label flex items-center justify-between gap-1.5">
        <span className="flex items-center gap-1.5">
          <SquaresFour size={12} />
          本地图库
        </span>
        <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
      </div>
      {stats === null ? (
        <p className="mt-2 text-xs leading-relaxed text-ink-3">正在读取图库状态</p>
      ) : label !== null ? (
        <ul className="mt-2 flex flex-col gap-1">
          <li className="truncate text-xs font-medium text-ink" title={stats.roots.join("\n")}>
            {label}
          </li>
          <Row label="资产" value={stats.assetCount.toLocaleString("zh-CN")} />
          <Row label="索引" value={indexState(stats)} />
        </ul>
      ) : (
        <p className="mt-2 text-xs leading-relaxed text-ink-3">还没有选择目录，索引为空</p>
      )}
    </button>
  );
}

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
