# Architecture

The MV3 service worker ([`src/service-worker.ts`](../src/service-worker.ts)) opens the offscreen document and owns privileged browser operations. The offscreen document ([`src/offscreen.ts`](../src/offscreen.ts)) binds extension ports and composes the modules that keep Sessions and Runs alive across side panel closures. [`src/extension-messages.ts`](../src/extension-messages.ts) defines the UI message contracts.

| Module | Responsibility |
| --- | --- |
| [`src/ui/`](../src/ui/) | Side panel and Settings entries, rendering and draft handoffs. |
| [`src/session/`](../src/session/) | Session persistence and command admission, Provider rename recovery, and the Pi Run loop. |
| [`src/providers/`](../src/providers/) | Provider configuration, Model Pool projection and Run resolution, and custom model requests. |
| [`src/subscription/`](../src/subscription/) | ChatGPT authorization tabs, credentials, account model availability, parameter catalog, and per-request subscription access. |
| [`src/codemode/`](../src/codemode/) | QuickJS Worker, tool bindings, timeout and cancellation, and result transfer. |
| [`src/browser/`](../src/browser/) | Tool contracts and the service worker's tab and DevTools operations. |

## Key flows

- **Provider rename.** The [coordinator](../src/session/provider-sessions.ts) saves the new configuration with a rename record before rewriting Sessions. It replays unfinished rewrites on restart and clears the record only after the Session writes succeed. It checks the panel's Provider revision when each model command reaches its Session, so stale choices cannot target a reused Provider ID.
- **Model selection and Run.** The [Model Pool](../src/providers/model-pool.ts) uses the same entries for side-panel choices and new Runs. The subscription account catalog determines availability; the parameter catalog supplies exact or estimated parameters, which user settings can override. A Run keeps its selected parameters while the subscription adapter checks authorization on each request.
- **Code Mode.** The [browser tool catalog](../src/browser/tool-contract.ts) supplies the Run prompt's discovery section and the Worker's bindings. Namespaces organize discovery; script calls stay flat under `tools`. Calls reach the service worker through an extension port, while the offscreen host enforces the Worker deadline. Scripts receive screenshot receipts; PNGs travel separately to Pi. Successful tool results and their store writes commit together in the Session.
- **Draft handoff.** The [panel controller](../src/ui/panel-controller.ts) saves unsent drafts in `chrome.storage.session` by window, separately from the IndexedDB Session records. It saves handoffs before sending or confirming them. The Session snapshot settles which handoffs committed after disconnect; edits made after submission remain in the draft.
