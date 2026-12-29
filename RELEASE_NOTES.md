# Quick Cmd v0.11.9

## 中文

- 读取命令不再经过写入锁：点击编辑、运行命令和刷新列表从秒级等待降到毫秒级，面板首次出现命令列表明显更快。
- Webview 的样式与脚本内联进单个文档，远程开发（SSH、WSL、容器）下打开面板只需一次往返，不再逐个拉取文件。
- 启动时若配置已存在只做校验，不再创建锁文件；滚动命令列表不再每一帧都保存状态。
- 多窗口并发写入的锁协议保持不变，减少了文件操作次数，超时只计入等待其他窗口的时间。

## English

- Reading commands no longer takes the write lock: clicking edit or run and refreshing the list drop from seconds to milliseconds, and the command list appears much faster on first open.
- Webview styles and scripts are inlined into a single document, so opening the panel in remote development (SSH, WSL, containers) takes one round trip instead of fetching files one by one.
- Startup with an existing config only validates it instead of creating lock records; scrolling the command list no longer saves state on every frame.
- The cross-window write lock is unchanged; it performs fewer file operations and measures its timeout only while waiting for other windows.
