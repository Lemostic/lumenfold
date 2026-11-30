/**
 * 禁掉整页的网页右键菜单。
 *
 * 这是桌面应用，不是浏览器标签页。WebView2 默认会在右键时弹出 Chromium 那一整套
 * 菜单——「重新加载 / 另存为 / 页面源代码 / 检查」。那一列对图库没有一项是对的：
 * 「重新加载」会直接掐掉正在跑的增强任务和扫描，「另存为」会把当前视图当成网页文件，
 * 「页面源代码」把整个前端 bundle 摊开给用户看。这些都是「把它当浏览器用」才成立的选项。
 *
 * # 为什么必须在 capture 阶段拦
 *
 * `contextmenu` 事件是冒泡的，默认监听器挂在 target 阶段，此时事件已经经过
 * 组件上的处理函数。`{ capture: true }` 让监听器在捕获阶段就动手，
 * 先于任何组件看到这个事件——不给「局部保留右键菜单」留后门。
 *
 * # 为什么必须写 `passive: false`
 *
 * `contextmenu` 在部分引擎里默认是被动监听器，被动监听器中调用 `preventDefault()`
 * 会被忽略，菜单照样弹出来。不写这一项，代码看起来对、行为是错的。
 */
export function suppressContextMenu(target: Window = window): void {
  target.addEventListener(
    "contextmenu",
    (event) => {
      event.preventDefault();
    },
    { capture: true, passive: false },
  );
}