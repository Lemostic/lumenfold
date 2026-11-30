import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./styles/app.css";
import { AppShell } from "./layout/AppShell";
import { bindEditHandler } from "./components/Lightbox";
import { bridge, hostAvailable } from "./lib/ipc";
import { suppressContextMenu } from "./lib/suppressContextMenu";

// 桌面外壳不该有网页右键菜单。必须在挂载前装上：装在 React 挂载之后
// 会有一小段时间窗口，用户在这段时间右键仍然会弹出 WebView2 的菜单。
suppressContextMenu();

bindEditHandler(
  hostAvailable
    ? (request) =>
        bridge.editImage(
          request.assetId,
          request.transform,
          request.mode,
          request.enhance ?? false,
        )
    : null,
);

const container = document.getElementById("root");
if (!container) throw new Error("缺少 #root 挂载点");

createRoot(container).render(
  <StrictMode>
    <AppShell />
  </StrictMode>,
);
