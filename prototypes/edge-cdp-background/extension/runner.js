// Disposable Windows Edge experiment. No remote debugging port or foreground activation.
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message !== "run-background-fixtures" || !sender.tab?.id || !sender.url) return;
  const origin = new URL(sender.url);
  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.pathname !== "/foreground.html") return;
  run(sender.tab, origin).then(respond, error => respond({fatal: String(error)}));
  return true;
});

async function run(a, origin) {
  const started = Date.now();
  const ms = () => Date.now() - started;
  const report = {environment: {userAgent: navigator.userAgent}, states: [], activations: [], windowFocus: [], dialogEvents: [], stages: {}};
  let b, attached = false, stage = "setup";
  const debuggerTarget = () => ({tabId: b.id});
  const cdp = (method, params = {}) => chrome.debugger.sendCommand(debuggerTarget(), method, params);
  const name = tabId => tabId === a.id ? "A" : tabId === b?.id ? "B" : "other";
  const onActivated = ({tabId, windowId}) => {
    if (windowId === a.windowId) report.activations.push({stage, ms: ms(), active: name(tabId)});
  };
  const onWindowFocus = windowId => {
    report.windowFocus.push({stage, ms: ms(), fixtureWindowFocused: windowId === a.windowId, noWindow: windowId === -1});
  };
  let onPendingDialog;
  const onEvent = ({tabId}, method, params) => {
    if (tabId !== b?.id || !["Page.javascriptDialogOpening", "Page.javascriptDialogClosed"].includes(method)) return;
    report.dialogEvents.push({stage, ms: ms(), event: method, type: params.type,
      fixtureMessage: params.message === "B fixture confirms", hasBrowserHandler: params.hasBrowserHandler, result: params.result});
    if (method === "Page.javascriptDialogOpening") onPendingDialog?.(params);
  };
  const onDetach = ({tabId}, reason) => {
    if (tabId === b?.id) report.detached = {stage, ms: ms(), reason};
  };
  const state = async at => {
    const [active] = await chrome.tabs.query({windowId: a.windowId, active: true});
    const focused = (await chrome.windows.get(a.windowId)).focused;
    const result = {stage, at, ms: ms(), active: name(active?.id), fixtureWindowFocused: focused};
    report.states.push(result);
    return result;
  };
  const evalB = async expression => {
    const result = await cdp("Runtime.evaluate", {expression, returnByValue: true});
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const readB = () => evalB("({fixture: document.body.dataset.fixture, label: document.querySelector('#label').textContent, visibility: document.visibilityState, focused: document.hasFocus(), input: document.querySelector('#text').value, events: window.fixtureLog})");
  const fixtureUrl = doc => new URL("/target.html?doc=" + doc, origin).href;
  const loaded = async doc => {
    for (let i = 0; i < 50; i++) {
      if (await evalB("document.body?.dataset?.fixture").catch(() => undefined) === doc) return;
      await pause(100);
    }
    throw new Error("Fixture did not load: " + doc);
  };
  const click = async (x, y) => {
    await cdp("Input.dispatchMouseEvent", {type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1});
    await cdp("Input.dispatchMouseEvent", {type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1});
  };
  const point = (x, y) => click(Math.floor(x), Math.floor(y));
  const clickNode = async backendNodeId => {
    const {model: {border}} = await cdp("DOM.getBoxModel", {backendNodeId});
    await point((border[0] + border[4]) / 2, (border[1] + border[5]) / 2);
  };
  const center = selector => evalB(`(() => {
    const {x,y,width,height} = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return {x:x+width/2,y:y+height/2};
  })()`);
  const clickSelector = async selector => {
    const {x, y} = await center(selector);
    await point(x, y);
  };
  const documentIdentity = async () => {
    const {frameTree: {frame: {id, loaderId}}} = await cdp("Page.getFrameTree");
    if (!loaderId) throw new Error("Missing top-document loaderId");
    return {frameId: id, loaderId};
  };
  const snapshotTarget = async () => {
    const [{nodes}, doc] = await Promise.all([cdp("Accessibility.getFullAXTree"), documentIdentity()]);
    const node = nodes.find(n => n.role?.value === "button" && n.name?.value === "Snapshot target");
    if (!node?.backendDOMNodeId) throw new Error("Fixture button missing from AX tree");
    return {...doc, backendNodeId: node.backendDOMNodeId};
  };
  const clickRef = async ref => {
    const doc = await documentIdentity();
    if (doc.frameId !== ref.frameId || doc.loaderId !== ref.loaderId) throw new Error("STALE_REFERENCE");
    await clickNode(ref.backendNodeId);
  };
  const fixtureMetrics = () => evalB("({dpr: devicePixelRatio, cssWidth: innerWidth, cssHeight: innerHeight, scrollX, scrollY, vvScale: visualViewport.scale})");
  const lastClick = async () => (await readB()).events.filter(e => e.type === "click").at(-1);
  const hitTest = (x, y) => evalB(`document.elementFromPoint(${x},${y})?.id || null`);
  const screenshot = () => cdp("Page.captureScreenshot", {format: "png", fromSurface: true, captureBeyondViewport: false});
  const testRef = async (row, ref) => {
    const {model: {border}} = await cdp("DOM.getBoxModel", {backendNodeId: ref.backendNodeId});
    row.css = await center("#snapshot");
    row.cdpPoint = {x: Math.floor((border[0] + border[4]) / 2), y: Math.floor((border[1] + border[5]) / 2)};
    row.hitTest = await hitTest(row.cdpPoint.x, row.cdpPoint.y);
    await clickRef(ref);
    await pause(120);
    row.cold = await readB();
    if (row.cold.events.some(e => e.type === "snapshot action")) return;
    await screenshot();
    await clickRef(ref);
    await pause(120);
    row.afterScreenshot = await readB();
    if (!row.afterScreenshot.events.some(e => e.type === "snapshot action")) {
      await clickSelector("#snapshot");
      await pause(120);
      row.afterDomPerimeterClick = await readB();
    }
  };
  const observe = async (label, body) => {
    stage = label;
    const start = await state("before");
    if (start.active !== "A" || !start.fixtureWindowFocused) {
      report.stages[label] = {skipped: "A was not active and foreground at start"};
      return;
    }
    const row = report.stages[label] = {};
    try {
      await body(row);
    } catch (error) {
      row.error = String(error);
    } finally {
      await pause(200);
      await state("after");
    }
  };
  try {
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.windows.onFocusChanged.addListener(onWindowFocus);
    chrome.debugger.onEvent.addListener(onEvent);
    chrome.debugger.onDetach.addListener(onDetach);
    report.environment.versions = (await navigator.userAgentData?.getHighEntropyValues(["fullVersionList"]))?.fullVersionList;
    const initial = await state("before creating B");
    if (initial.active !== "A" || !initial.fixtureWindowFocused) throw new Error("A is not active and foreground");
    b = await chrome.tabs.create({windowId: a.windowId, url: fixtureUrl("before"), active: false});
    await state("before attach");
    await chrome.debugger.attach(debuggerTarget(), "1.3");
    attached = true;
    await cdp("Page.enable");
    await loaded("before");
    await state("after attach and load");
    let ref;
    await observe("readFillClick", async row => {
      row.before = await readB();
      ref = await snapshotTarget();
      row.snapshot = {frameId: ref.frameId, loaderId: ref.loaderId, backendNodeId: ref.backendNodeId};
      const {root: {nodeId}} = await cdp("DOM.getDocument");
      const input = await cdp("DOM.querySelector", {nodeId, selector: "#text"});
      await cdp("DOM.focus", {nodeId: input.nodeId});
      await cdp("Input.insertText", {text: "typed in background"});
      await testRef(row, ref);
    });

    let baseDpr;
    for (const zoom of [1, 1.25]) {
      await observe("screenshot@" + zoom, async row => {
        await chrome.tabs.setZoomSettings(b.id, {mode: "automatic", scope: "per-tab"});
        await chrome.tabs.setZoom(b.id, zoom);
        row.zoom = await chrome.tabs.getZoom(b.id);
        for (let retry = 0; retry < 20; retry++) {
          row.metrics = await fixtureMetrics();
          if (zoom === 1 || Math.abs(row.metrics.dpr - baseDpr * zoom) < 0.03) break;
          await pause(100);
        }
        if (zoom === 1) baseDpr = row.metrics.dpr;
        if (Math.abs(row.zoom - zoom) > 0.01 || Math.abs(row.metrics.dpr - baseDpr * zoom) >= 0.03) throw new Error("Page zoom not applied as expected");
        const {cssVisualViewport: v} = await cdp("Page.getLayoutMetrics");
        row.viewport = v;
        if (row.metrics.scrollX || row.metrics.scrollY || v.offsetX || v.offsetY || v.scale !== 1) throw new Error("Expected an unscrolled, unpinched fixture");
        const {data} = await screenshot();
        row.png = await findMarker(data);
        const {x, y, width, height} = row.png;
        row.fullImageOverVisualViewport = {x: width / v.clientWidth, y: height / v.clientHeight};
        row.css = {x: Math.round(x / row.metrics.dpr), y: Math.round(y / row.metrics.dpr)};
        row.markerCenterCSS = await center("#marker");
        if (zoom !== 1) {
          row.rawPixelHitTest = await hitTest(x, y);
          if (x < v.clientWidth && y < v.clientHeight) {
            await point(x, y);
            row.rawPixelClick = await lastClick();
          }
        }
        row.convertedHitTest = await hitTest(row.css.x, row.css.y);
        await point(row.css.x, row.css.y);
        row.convertedClick = await lastClick();
      });
    }

    await observe("navigationStaleRef", async row => {
      ref ??= await snapshotTarget();
      row.oldRef = ref;
      const navigation = await cdp("Page.navigate", {url: fixtureUrl("after")});
      if (navigation.errorText) throw new Error(navigation.errorText);
      await loaded("after");
      row.newRef = await snapshotTarget();
      try {
        await clickRef(ref);
        row.staleClick = "unexpectedly dispatched";
      } catch (error) {
        row.staleClick = error.message;
      }
      try {
        const {object} = await cdp("DOM.resolveNode", {backendNodeId: ref.backendNodeId});
        row.rawOldBackendId = {resolved: true, description: object.description};
      } catch (error) {
        row.rawOldBackendId = {resolved: false, error: String(error)};
      }
      row.afterOldRef = await readB();
      row.freshRef = {};
      await testRef(row.freshRef, row.newRef);
    });

    await observe("nativeConfirm", async row => {
      const opening = new Promise(resolve => { onPendingDialog = resolve; });
      // Do not await the triggering CDP call before handling the modal.
      row.css = await center("#dialog");
      row.hitTest = await hitTest(row.css.x, row.css.y);
      let trigger = clickSelector("#dialog").then(() => "completed", error => String(error));
      try {
        let dialog = await Promise.race([opening, pause(1200).then(() => undefined)]);
        if (!dialog) {
          row.afterMouse = await readB();
          if (!row.afterMouse.events.some(e => e.type === "confirm entered")) {
            row.scriptedFallback = true;
            trigger = cdp("Runtime.evaluate", {expression: "document.querySelector('#dialog').click()", userGesture: true})
              .then(() => "completed", error => String(error));
            dialog = await Promise.race([opening, pause(1200).then(() => undefined)]);
          }
          if (!dialog) {
            row.trigger = await Promise.race([trigger, pause(100).then(() => "still pending")]);
            row.page = await readB();
            throw new Error("No javascriptDialogOpening event");
          }
        }
        if (dialog.type !== "confirm" || dialog.message !== "B fixture confirms") throw new Error("Unexpected modal");
        await state("dialog opening");
        await pause(300);
        await state("while dialog pending");
        await cdp("Page.handleJavaScriptDialog", {accept: true});
        row.trigger = await Promise.race([trigger, pause(700).then(() => "still pending")]);
        row.page = await readB();
      } finally {
        onPendingDialog = undefined;
      }
    });

    await observe("pageRequestsFocus", async row => {
      await clickSelector("#focus");
      await pause(300);
      row.page = await readB();
      if (!row.page.events.some(e => e.type === "window.focus requested")) {
        row.scriptedFallback = true;
        await cdp("Runtime.evaluate", {expression: "document.querySelector('#focus').click()", userGesture: true});
        await pause(300);
        row.page = await readB();
      }
    });
  } catch (error) {
    report.fatal = String(error);
  } finally {
    stage = "cleanup";
    if (attached) await chrome.debugger.detach(debuggerTarget()).catch(error => { report.detachError = String(error); });
    await state("after detach").catch(() => {});
    chrome.tabs.onActivated.removeListener(onActivated);
    chrome.windows.onFocusChanged.removeListener(onWindowFocus);
    chrome.debugger.onEvent.removeListener(onEvent);
    chrome.debugger.onDetach.removeListener(onDetach);
  }
  return report;
}

async function findMarker(base64) {
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], {type: "image/png"}));
  const {width, height} = image;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", {willReadFrequently: true});
  ctx.drawImage(image, 0, 0);
  image.close();
  const {data} = ctx.getImageData(0, 0, width, height);
  let count = 0, sx = 0, sy = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 245 && data[i + 1] < 10 && data[i + 2] > 222 && data[i + 2] < 246) {
      const j = i / 4;
      count++;
      sx += j % width;
      sy += Math.floor(j / width);
    }
  }
  if (count < 30) throw new Error("Marker not found in screenshot: " + width + "x" + height);
  return {width, height, x: Math.round(sx / count), y: Math.round(sy / count), markerPixels: count};
}
