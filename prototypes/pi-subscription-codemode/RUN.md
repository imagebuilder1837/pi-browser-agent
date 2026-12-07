# 一次性实验：Pi 的订阅工具往返

Windows Edge 使用独立配置 `edge-profile`。授权由用户在 OpenAI 页面完成，令牌仅在扩展页的内存中。本实验与续期实验分开，不操作网页、不接 CDP、不测试续期。

1. 先按下方步骤构建。双击 `Open Code Mode Test Edge.cmd`。在打开的 `edge://extensions` 开启「开发人员模式」，点击「加载解压缩的扩展」，选择本目录的 `extension`。
2. 从扩展菜单打开 **Pi Browser Agent — Code Mode Prototype**。点击 **Continue with ChatGPT**，在 OpenAI 页完成订阅授权。
3. 回原型页，选择模型并点击「验证 Code Mode 往返」。成功时，脱敏验证记录末行是「通过：工具调用 → Worker 执行 → 回送 → 最终回答」。分享验证结果时，复制原型页的脱敏记录即可。
4. 验证结束后点「撤销本次会话并清空令牌」。若还要移除应用连接，在同一 ChatGPT 账号/工作区的「设置 → 安全与登录 → 登录连接 → Sign in with ChatGPT」找到本原型并断开连接。

「本地预检」用模拟 SSE 跑同一个 Pi 工具循环和真实的 Worker/QuickJS，无需登录。真实订阅验收见[议题结论](https://github.com/imagebuilder1837/pi-browser-agent/issues/4#issuecomment-7471493065)。

## 重建

将仓库检出到 Windows 可访问的目录。在 WSL 中进入本目录，运行：

```sh
npm ci
npx --no-install esbuild roundtrip.mjs codemode-worker.mjs --platform=browser --bundle --format=esm --target=chrome138 --minify --outdir=extension
cp node_modules/quickjs-wasi/quickjs.wasm extension/
```

三个 Pi 包固定为 1.8.0。登录代码复用首次登录原型。构建完即可加载扩展，无需本地服务。
