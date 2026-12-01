import { CaretDown } from "@phosphor-icons/react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

export interface SelectOption<T extends string> {
  value: T;
  label: string;
}

interface SelectProps<T extends string> {
  /** 无障碍名。会同时渲染成触发器左侧的说明图标 */
  label: string;
  icon?: ReactNode;
  value: T;
  options: ReadonlyArray<SelectOption<T>>;
  onChange(value: T): void;
  /**
   * 触发器宽度。
   *
   * 必须固定：选项文案长短差很多（「拍摄时间 新到旧」对「文件名」），
   * 让宽度跟着选中项走，工具栏每换一次排序就整体抖动一格。
   */
  width?: string;
}

/**
 * 下拉选择。
 *
 * 之前工具栏用的是原生 `<select>`。原生控件的下拉箭头、点击热区、行高都由 WebView2
 * 决定，和两侧 6px 圆角的自绘控件挨在一起时会明显「不属于同一个界面」——
 * 而且它画出来的是一个系统菜单，不是本应用的颜色体系。这里换成自绘浮层，
 * 但键盘语义全部自己补齐：↑↓ 移动、Home/End 到头尾、Enter/空格选中、Esc 收起。
 *
 * 焦点始终留在触发器上，不做焦点搬运：省掉一整套 focus-trap，也省掉 Esc 之后
 * 焦点丢到 body 导致键盘操作断掉的那一类问题。
 */
export function Select<T extends string>({
  label,
  icon,
  value,
  options,
  onChange,
  width,
}: SelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const selectedIndex = Math.max(
    options.findIndex((option) => option.value === value),
    0,
  );
  const current = options[selectedIndex];

  const close = useCallback(() => setOpen(false), []);

  const openWithCursor = useCallback(() => {
    setActiveIndex(selectedIndex);
    setOpen(true);
  }, [selectedIndex]);

  // 收起：点外面或按 Esc。捕获阶段监听，避免浮层里的 stopPropagation 把它吃掉。
  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      const node = rootRef.current;
      if (node && event.target instanceof Node && !node.contains(event.target)) close();
    };
    const onWindowKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onWindowKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onWindowKey, true);
    };
  }, [open, close]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) openWithCursor();
      else setActiveIndex((index) => (index + 1) % options.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) openWithCursor();
      else setActiveIndex((index) => (index - 1 + options.length) % options.length);
      return;
    }
    if (event.key === "Home" && open) {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End" && open) {
      event.preventDefault();
      setActiveIndex(options.length - 1);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      // 拦下默认行为，否则按钮的 click 会在 preventDefault 之外再触发一次。
      event.preventDefault();
      if (!open) {
        openWithCursor();
        return;
      }
      const picked = options[activeIndex];
      if (picked !== undefined) {
        onChange(picked.value);
        close();
      }
    }
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={label}
        title={label}
        onClick={() => (open ? close() : openWithCursor())}
        onKeyDown={onKeyDown}
        style={width ? { width } : undefined}
        className={[
          "lf-press inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs tracking-[0.015em]",
          open
            ? "border-line-strong bg-surface-3 text-ink"
            : "border-line bg-surface-2 text-ink-2 hover:border-line-strong hover:bg-surface-3 hover:text-ink",
        ].join(" ")}
      >
        {icon ? <span className="shrink-0 text-ink-3">{icon}</span> : null}
        <span className="min-w-0 flex-1 truncate text-left">{current?.label ?? ""}</span>
        <CaretDown
          size={11}
          weight="bold"
          className={["shrink-0 text-ink-3 lf-press", open ? "rotate-180" : ""].join(" ")}
        />
      </button>

      {open ? (
        <div
          id={listId}
          role="listbox"
          aria-label={label}
          className={[
            "absolute top-[calc(100%+4px)] left-0 z-[var(--lf-z-popover)] min-w-full",
            "overflow-hidden rounded-md border border-line-strong bg-popover py-1 shadow-pop",
          ].join(" ")}
        >
          {options.map((option, index) => {
            const selected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={selected}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => {
                  onChange(option.value);
                  close();
                }}
                className={[
                  "flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors",
                  "duration-(--lf-duration-fast) ease-(--lf-ease)",
                  selected
                    ? "font-medium text-accent"
                    : index === activeIndex
                      ? "bg-surface-3 text-ink"
                      : "text-ink-2",
                ].join(" ")}
              >
                <span
                  aria-hidden="true"
                  className={[
                    "h-1 w-1 shrink-0 rounded-full",
                    selected ? "bg-accent" : "bg-transparent",
                  ].join(" ")}
                />
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
