import { useCallback, useEffect, useRef, useState } from "react";

interface ElementSize {
  width: number;
  height: number;
}

/**
 * 容器尺寸。justified 网格必须按实际像素重算,
 * 用 ResizeObserver 而不是 window.resize,窗口缩放之外的布局变化也能跟上。
 *
 * 之所以返回 width 和 height 两个值,是因为 WallView 单图大图模式需要按容器高度
 * 计算主图区域的最大尺寸——它在受限的高度下保持宽高比居中。
 *
 * 量的是**内容盒**：clientWidth 减掉左右内边距。客户端宽度已经排除了滚动条,
 * 而外层量到的是父盒子的宽度——两者差出的那十几像素,落到「铺满容器宽度」
 * 的排版上就是右端越界,或者多出一条横向滚动条。
 *
 * 节点用回调 ref 接管,而不是把 ref 对象直接丢给元素：被测节点有可能一开始
 * 并不在树上(加载中渲染的是骨架屏),而 ref 对象在挂载那一刻是空的,观察器
 * 就再也建立不起来。回调 ref 让节点出现的那一刻成为重新测量的时机。
 */
export function useElementWidth<T extends HTMLElement>() {
  const inner = useRef<T | null>(null);
  const [node, setNode] = useState<T | null>(null);
  const [size, setSize] = useState<ElementSize>({ width: 0, height: 0 });

  const ref = useCallback((element: T | null) => {
    inner.current = element;
    setNode(element);
  }, []);

  useEffect(() => {
    const element = node;
    if (!element) return;

    /**
     * 取整到整数像素。
     *
     * 子像素宽度会因为滚动条的存在而与真实宽度有差,若把它直接当宽度用,
     * `justifyRows` 的 memo 键就会持续变化、整个网格一直重算。整数化让宽度真正变了才重算。
     */
    const round = (value: number) => Math.round(value);

    const read = () => {
      const style = window.getComputedStyle(element);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      return {
        width: round(element.clientWidth - padX),
        height: round(element.clientHeight - padY),
      };
    };

    const apply = (next: ElementSize) =>
      setSize((prev) => {
        if (prev.width === next.width && prev.height === next.height) return prev;
        return next;
      });

    const observer = new ResizeObserver(() => apply(read()));
    observer.observe(element);
    apply(read());

    return () => observer.disconnect();
  }, [node]);

  return { ref, inner, width: size.width, height: size.height };
}
