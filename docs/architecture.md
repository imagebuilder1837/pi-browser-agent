# Architecture

The MV3 service worker ([`src/service-worker.ts`](../src/service-worker.ts)) opens the offscreen document and owns privileged browser operations. The offscreen document ([`src/offscreen.ts`](../src/offscreen.ts)) binds extension ports and composes the modules that keep Sessions and Runs alive across side panel closures. [`src/extension-messages.ts`](../src/extension-messages.ts) defines the UI message contracts.

| Module | Responsibility |
| --- | --- |
| [`src/ui/`](../src/ui/) | Side panel and Settings entries, rendering and draft handoffs. |
| [`src/session/`](../src/session/) | Session persistence, command admission, and the Pi Run loop. |
| [`src/providers/`](../src/providers/) | Provider configuration and storage, the shared Pi Models runtime, Model Pool choices, and model request transport. |
| [`src/subscription/`](../src/subscription/) | OpenAI browser authorization, renewal and revocation, and account model discovery. |
| [`src/codemode/`](../src/codemode/) | Offscreen Code Mode host and isolated QuickJS Worker. |
| [`src/browser/`](../src/browser/) | Browser tool schemas, privileged argument validation, and the service worker's tab and DevTools operations. |

## Key flows

- **Provider configuration.** [ProviderRuntime](../src/providers/provider-runtime.ts) serializes saves and updates one Pi `Models` registry in place. Each custom Provider gets a UUID that stays the same across edits and backup imports. [Provider storage](../src/providers/provider-storage.ts) commits custom Keys with their endpoint configuration and exposes the shared Pi CredentialStore and ModelsStore.
- **Model Pool and Run.** ProviderRuntime uses the same registered models for side-panel choices and new Runs. A Run keeps its starting model parameters; Pi resolves credentials on each request. A same-endpoint Key change takes effect on the next request. A changed address or API protocol, or a deleted Provider, makes the old Run's next request fail before dispatch. The browser transport checks the exact endpoint and omits cookies, cache, redirects, and anonymous Authorization headers.
- **OpenAI subscription.** The [OpenAI adapter](../src/subscription/openai-provider.ts) derives model choices from the signed-in account's catalog, Pi's model parameters, and user overrides. Pi refreshes and stores the catalog, which loads before the first panel snapshot. OAuth renewal and revocation use the shared credential store. Each Run request uses the subscription active at the time; signing out makes its next request fail unless another account has signed in. The adapter maps `system` to `developer` for subscription requests.
- **Code Mode.** The [browser tool catalog](../src/browser/tool-contract.ts) supplies the Run prompt's discovery section and the offscreen host's bindings. Namespaces organize discovery; script calls stay flat under `tools`. The Worker runs only QuickJS and exchanges messages with the host, which invokes privileged browser tools over an extension port and terminates the Worker when the execution ends. Screenshots go directly from the host into the result, sharing an image budget with script `image()` output; the Worker receives only screenshot receipts.
- **Session persistence.** The [Session store](../src/session/session-store.ts) writes Pi messages alongside an execution log for Run state, pending tool calls, and user-message deduplication. A completed tool reply and its store writes commit in one transaction. Recovery records a started call as having an unknown result and a persisted intent as unexecuted.
- **Draft handoff.** The [panel controller](../src/ui/panel-controller.ts) saves unsent drafts in `chrome.storage.session` by window, separately from the IndexedDB Session records. It saves handoffs before sending or confirming them. The Session snapshot settles which handoffs committed after disconnect; edits made after submission remain in the draft.
