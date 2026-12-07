# Development

Build the Edge MV3 extension from the repository root:

```sh
npm ci && npm run build
```

`dist/` is the unpacked extension. `npm test` uses the real Pi loop and packaged QuickJS WASM with synthetic Responses and browser-tool boundaries. Session regressions cover queue delivery, draft handoff, interrupted and failed transactions, and a late Worker reply.

## Edge: subscription and background read

Use an isolated Edge profile and serve the two fixture routes locally:

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory fixtures
```

1. In `edge://extensions`, enable **Developer mode** and load `dist/` with **Load unpacked**. Use an Edge-accessible copy of `dist/` when building under WSL. Open the extension side panel from its toolbar action, then open **Settings**.
2. If Settings already shows a connected subscription, reuse it. In a fresh profile, the operator selects **Continue with ChatGPT** and completes authorization in Edge. Confirm Settings shows a connected subscription and the dedicated authorization tab closes. Return to the side panel and select a model from the account's list. Keep the authorization flow and credentials in Edge; record only visible status and the fixture value.
3. Open `http://127.0.0.1:8765/edge.html?target`, then open `http://127.0.0.1:8765/edge.html?foreground` in another tab. Keep the foreground fixture active and note its visibility counter.
4. From the side panel, run: “Using codemode, list pages, find Pi Background Target, and evaluate `() => document.body.innerText` on it. Reply with only the value read from the page.” Confirm the foreground tab and its counter stay unchanged through the Run. Then switch to the target and compare the reply with its `PI-EDGE-…` marker.
5. Return to the foreground fixture. Start another Run instructing the model to evaluate `() => new Promise(resolve => setTimeout(() => resolve(document.body.innerText), 10000))` on the target with `timeout: 11000`. Click **Stop** while the Run is active. Confirm **Stopped** remains visible after the wait and start a fresh read to confirm that a new Run can complete.

To exercise authorization cancellation, open Settings in a fresh isolated profile, start sign-in and close the dedicated tab before confirming authorization. Settings should show the closed-tab outcome and offer sign-in again. The **Cancel sign-in** action should show the cancelled outcome and close the dedicated tab.

## Edge: background browser actions

From the repository root, run `npm run build` and then `node test/edge-browser-tools.mjs`. Load the printed test-extension directory in a disposable Edge profile and open the printed foreground URL. Use an Edge-accessible copy of the generated extension if needed under WSL. The fixture runs without a subscription. Keep the fixture window focused through the run and save the terminal's JSON report; its trusted page events and foreground observations distinguish delivered input from a successful CDP reply.

[Edge can activate the target tab when showing a native `beforeunload` confirmation](https://github.com/imagebuilder1837/pi-browser-agent/issues/19#issuecomment-7484911071), even with a preset answer. The receipt's `tabActivation` compares the tab's state at tool start and receipt time, which leaves the cause of a switch undetermined. The fixture starts both leave attempts in a background tab and uses browser events to distinguish native activation from an explicit `select_page` while the operator leaves the window alone.

Use `node test/edge-browser-tools.mjs --visual [unpacked-directory]` for the screenshot and coordinate checks. Open the printed visual foreground URL in a disposable Edge profile. An anonymous loopback Responses fixture verifies the PNG image blocks and their delivered sizes. The report includes background scroll, trusted CSS-coordinate events at 125% page zoom, limit feedback, and the original tab's activity and visibility. Window focus is recorded separately from tab activation.

## Edge: sessions and input recovery

Reuse the connected profile and background fixture from the preceding scenario. For a repeatable input window, request the delayed `evaluate_script` call from step 5; the call's executing status marks the window for the next action.

1. Open the panel in two Edge windows. Create a Session and verify it appears in both. Select different Sessions and type distinct unsent drafts. Close and reopen each panel to check its own selection and draft. Open a background fixture tab in each window and start a delayed Run in each Session against a different tab. While both show active work, queue a Follow-up in one Session, click its **Stop**, and confirm the other finishes. The stopped Session keeps its committed history and shows the queued text under **Review / resend**.
2. With a delayed tool running, close every panel with the panel's **×**, then reopen one before the delay expires. Verify that the executing tool is still visible and yields one result in the original Run. In a separate attempt, ask the model to commit `store('edge-check', 'saved')` in one call and then run the delayed tool in a second call. Queue a Follow-up while the delayed tool is executing. From the extension Service Worker console, run `await chrome.offscreen.closeDocument()` and verify `await chrome.runtime.getContexts({contextTypes: ['OFFSCREEN_DOCUMENT']})` returns `[]` before reopening the panel. Expect **Run interrupted**, the first committed tool result, **Result unknown** for the started call, and the queued text under **Review / resend**. Sending a new message can ask the model to read `load('edge-check')` and return the saved value.
3. During the delayed call, enter distinct Steering and Follow-up instructions. Give each a distinct response marker. Verify Steering is reflected in the next answer after the tool result and Follow-up at the subsequent idle boundary. Repeat after swapping Enter and Alt+Enter in **Settings → General** when the setting is available. With a Chinese IME composition active, use Enter to select a candidate, verify the candidate stays in the draft, then press Enter again to submit.
4. Queue both kinds during another delayed call, type a separate unsent draft, and press Alt+Q. Check that both texts append in queue order to the initiating panel's draft and the Run continues. Use the deterministic handoff regression for the narrow disconnect-before-confirmation window.
