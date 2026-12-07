# 一次性原型：ChatGPT 订阅在 Edge 重启后续期

[验证 ChatGPT 订阅在 Edge 重启后能否续期](https://github.com/imagebuilder1837/pi-browser-agent/issues/3)

## Windows 实验

1. 双击同目录的 `Open Test Edge.cmd`。它每次使用这个目录内的独立 `edge-profile`，无需登录 Microsoft 账号或开启同步。在「扩展」启用开发人员模式，加载同目录的 `extension`。从工具栏扩展菜单打开 **Pi Browser Agent — Renewal Prototype**。
2. 在 OpenAI 页面用自己的订阅授权。记录「首次保存」的代数与最早测试时间。选择模型，点「单次推理」：第 0 代收到 `response.completed`、刷新 POST 为 0，仅表明初始凭据可用。
3. 超过「最早测试时间」后退出测试 Edge，再从同一个脚本打开；保留原配置和扩展安装。可在测试窗口地址栏输入 `edge://quit` 退出该实例。重新打开原型页，确认恢复的是第 0 代，点「并发推理（两次）」。成功标准：本轮刷新 POST 为 1，刷新返回新的访问令牌与刷新令牌，IndexedDB 提交第 1 代，两次请求都使用第 1 代收到 `response.completed`。
4. 超过第 1 代的「最早测试时间」后用同样方式重启，确认启动恢复的是第 1 代，点「单次推理」。成功标准：一次真实刷新 POST、提交第 2 代，且第 2 代收到 `response.completed`。
5. 完成后点「撤销本次会话并清空本地令牌」，记下结果再退出和删除测试配置。若远端撤销未确认，或需同时移除应用连接，用同一账号／工作区在 ChatGPT 设置中[断开应用连接](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites#h_disconnect-an-app-or-site)。

按服务端返回的 `expires_in` 从收到响应时计时；测试时间取该时间与可刷新时间中较晚的一个。OpenAI 文档给出的访问令牌寿命约一小时。等待期间可以关浏览器，保留相同路径和配置；记录自然到期后的结果。每轮只回传原型状态中的阶段、代数、时间、请求次数及简短结果。账号标识、回调 URL、请求头和令牌留在浏览器内。若失败，先保留现场，勿以新的授权覆盖待验证记录。

## 写入前退出：模拟证据

在单独的无真实授权 Windows Edge 158.0.4370.45 实例上自动打开扩展：
- 两个并发的受控凭据请求共执行了一次假刷新；两个请求都取得第 1 代，且重启后仍读到写好的第 1 代。
- 展开「模拟」并点「模拟轮换并暂停」。假服务端提交轮换，扩展收到响应后暂停在客户端写入前。结束 Edge 进程再重开同一配置，点「模拟恢复请求」：读到客户端第 0 代，模拟服务端已轮换；旧刷新令牌收到模拟 `invalid_grant`，页面提示需要重新登录，并清理失效凭据。

模拟证明原型在该错误下的行为；OpenAI 在同一退出窗口中会如何处理旧刷新令牌仍待验证。真实账号的两轮续期结果见上方议题。扩展 IndexedDB 是本次实验路线，[并不符合 OpenAI 的令牌存储指引](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions#credential-security)。
