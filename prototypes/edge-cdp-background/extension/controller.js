const button = document.querySelector("#run");
const display = document.querySelector("#report");
display.textContent = "就绪。完成后此处会显示测试证据。";
button.disabled = false;
button.onclick = async () => {
  button.disabled = true;
  display.textContent = "正在运行；请留在 A，不要切页。最后会单独测试 B 主动请求焦点。";
  const foreground = [];
  const note = event => foreground.push({
    event: event.type, visibility: document.visibilityState, focused: document.hasFocus()
  });
  window.addEventListener("focus", note);
  window.addEventListener("blur", note);
  document.addEventListener("visibilitychange", note);
  try {
    note({type: "start"});
    const report = await chrome.runtime.sendMessage("run-background-fixtures");
    note({type: "end"});
    report.foreground = foreground;
    display.textContent = JSON.stringify(report, null, 2);
    const written = await fetch("/report", {
      method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(report)
    });
    if (!written.ok) throw new Error("保存结果失败：" + written.status);
    display.textContent = "完成，结果已保存。\n" + display.textContent;
  } catch (error) {
    display.textContent += "\n" + String(error);
  } finally {
    window.removeEventListener("focus", note);
    window.removeEventListener("blur", note);
    document.removeEventListener("visibilitychange", note);
    button.disabled = false;
  }
};
