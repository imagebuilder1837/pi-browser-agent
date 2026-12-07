import { record } from "./db.js";

const sw = crypto.randomUUID();
const url = chrome.runtime.getURL("offscreen.html");
const panelUrl = chrome.runtime.getURL("panel.html");
const contexts = async (documentUrl) => (await chrome.runtime.getContexts({ documentUrls: [documentUrl] }))
  .map(({ contextId, contextType, documentId }) => ({ contextId, contextType, documentId }));
let creation;

async function ensureOffscreen() {
  if (!(await contexts(url)).length) {
    creation ??= chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["WORKERS"],
      justification: "Run a packaged QuickJS worker while the real side panel is closed.",
    }).finally(() => { creation = undefined; });
    await creation;
  }
  return contexts(url);
}

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});
chrome.sidePanel.onClosed?.addListener(({ path }) => {
  if (path.endsWith("panel.html")) void record("browser.sidePanel.onClosed", { sw });
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.to !== "sw" || sender.url !== panelUrl) return;
  (async () => {
    if (message.kind === "attach") {
      const before = await contexts(url);
      const after = await ensureOffscreen();
      const panels = await contexts(panelUrl);
      await record("panel.attach", { sw, panel: message.panel, before, after, panels });
      return { sw, panels: panels.length };
    }
    if (message.kind === "drop") {
      const before = await contexts(url);
      if (!before.length) throw new Error("No Offscreen instance to stop");
      await chrome.offscreen.closeDocument();
      const after = await contexts(url);
      await record("offscreen.closeDocument", { sw, panel: message.panel, before, after });
      if (after.length) throw new Error("Offscreen still present after closeDocument");
      return { closed: true, before, after };
    }
    if (message.kind === "mark") {
      await record(message.event, { ...message.details, panel: message.panel, sw });
      return {};
    }
    throw new Error("Unexpected command");
  })().then(respond, (error) => respond({ error: String(error) }));
  return true;
});
