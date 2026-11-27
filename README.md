# Shadowmoon Island

> 顶部四态小岛：媒体、天气、性能、事件

对标 eIsland 的 Windows 灵动岛。核心是**状态机 + 鼠标穿透**，不是一个悬浮窗。

属于 **Shadowmoon** 桌面应用家族。每个应用都能单独使用，接入协作总线后可与其它应用联动 ——
散是满天星，聚是一个整体。

## 功能

- 四态：空闲 44px → 悬停 156px → 展开 424px
- 鼠标穿透：空闲时点击直接落到下层窗口，摸到岛上才接管
- SMTC 媒体：抓任意播放器（网易云 / QQ 音乐 / 浏览器），支持播放控制
- 天气（Open-Meteo，免 key）与 CPU / 内存 / 磁盘监控
- 总线事件流：Drop 传文件、下载完成、待办变更都往上冒

## 技术栈

- **外壳**：Tauri 2（Windows 原生窗口 + WebView2）
- **前端**：React 19 + TypeScript + Vite
- **后端**：Rust

SMTC 通过 Windows `Media_Control` WinRT 接口读取，`GetCursorPos` 轮询做悬停检测。

## 开发

```bash
npm install

npm run dev        # 前端开发服务器，默认 http://localhost:1431
npm run tauri dev  # 启动桌面外壳（会自己拉起上面的 dev server）
```

后端测试：

```bash
cd src-tauri
cargo test
```

## 打包

```bash
npm run tauri build
```

产物在 `src-tauri/target/release/bundle/` 下（NSIS 安装包）。

## 许可

[MIT](LICENSE)
