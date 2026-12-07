# Development

Build the Edge MV3 extension from the repository root:

```sh
npm ci && npm run build
```

`dist/` is the unpacked extension. `npm test` runs a deterministic subscription roundtrip and a stop-during-tool regression using the real Pi loop and packaged QuickJS WASM with synthetic Responses and CDP boundaries.

## Edge: subscription and background read

Use an isolated Edge profile and serve the two fixture routes locally:

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory fixtures
```

1. In `edge://extensions`, enable **Developer mode** and load `dist/` with **Load unpacked**. Use an Edge-accessible copy of `dist/` when building under WSL. Open the extension side panel from its toolbar action, then open **Settings**.
2. The operator selects **Continue with ChatGPT** and completes authorization in Edge. Confirm Settings shows a connected subscription and the dedicated authorization tab closes. Return to the side panel and select a model from the account's list. Keep the authorization flow and credentials in Edge; record only visible status and the fixture value.
3. Open `http://127.0.0.1:8765/edge.html?target`, then open `http://127.0.0.1:8765/edge.html?foreground` in another tab. Keep the foreground fixture active and note its visibility counter.
4. From the side panel, run: “Using codemode, list pages, find Pi Background Target, and evaluate `() => document.body.innerText` on it. Reply with only the value read from the page.” Confirm the foreground tab and its counter stay unchanged through the Run. Then switch to the target and compare the reply with its `PI-EDGE-…` marker.
5. Return to the foreground fixture. Start another Run instructing the model to evaluate `() => new Promise(resolve => setTimeout(() => resolve(document.body.innerText), 10000))` on the target with `timeout: 11000`. Click **Stop** while the Run is active. Confirm **Stopped** remains visible after the wait and start a fresh read to confirm that a new Run can complete.

To exercise authorization cancellation, open Settings in a fresh isolated profile, start sign-in and close the dedicated tab before confirming authorization. Settings should show the closed-tab outcome and offer sign-in again. The **Cancel sign-in** action should show the cancelled outcome and close the dedicated tab.
