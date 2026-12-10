# Provider changes during a Pi Coding Agent Run

Scope: ordinary chat models in Pi Coding Agent v1.9.0 ([source commit `1a6ac0b`](https://github.com/earendil-works/pi/tree/1a6ac0bd5f435e21e35f1f9314ac24765664820d)).

## Selected model and live Provider registry

- The agent's request hooks use the Session's selected model object, rather than looking the model up again by ID on every turn. Request setup looks up the current Provider and resolves current auth by Provider ID. The supplied model still determines the URL and API unless auth supplies a `baseUrl` override. [Session request hook][request-hook] · [request setup][request] · [Pi AI `applyAuth`][apply-auth]
- Editing `models.json` alone leaves the loaded registry unchanged. `ModelRuntime.refresh()` rereads it; opening the interactive `/model` picker triggers a refresh. Interactive `/reload` refuses while the Run is active, including time spent waiting for a tool. An idle `/reload` reloads resources and extensions; extensions can trigger a registry refresh through Provider registration. [registry refresh][refresh] · [model picker][picker] · [reload admission][reload-ui] · [Session reload][reload-session] · [registration][register]
- A refresh that leaves the old model selected can combine its old URL/API with the newly configured Key. Removing only a model entry does not invalidate the selected model for dispatch; removing its entire Provider with no fallback causes the next request to fail before dispatch. A Session-bound extension registration can instead rebind the selection to the newly registered same-ID model. [request setup][request] · [configured API Key][configured-auth] · [Session rebinding][rebind] · [extension callbacks][extension]

## Login and logout

- The normal interactive editor admits `/login` and `/logout` before branching to the Steering or Follow-up path. These commands clear their editor text but leave the Run and its queued messages alone. Logout removes the stored credential and the runtime override for that Provider; ambient or `models.json` auth can still apply. [command admission][commands] · [message queueing][queue] · [logout flow][logout] · [credential changes][credential-changes]
- Authentication is resolved at each request. If no usable credential remains, a request to a known Provider fails with `Provider is not configured`. If login has already committed replacement credentials for that Provider ID, the next request uses them, including credentials for a different account. Auth already resolved for a dispatched request is outside that guarantee. [request setup][request] · [`Models.getAuth`][get-auth] · [credential resolution][auth-order]

The request behavior was checked with a gated SDK tool and synthetic providers/credentials on the v1.9.0 npm builds. Command admission was checked using the editor dispatcher with stubbed auth UI. No real OAuth session or Provider requests were used.

[request-hook]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/agent-session.ts#L874-L898
[request]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/model-runtime.ts#L676-L719
[apply-auth]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/ai/src/models.ts#L880-L926
[refresh]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/model-runtime.ts#L894-L913
[picker]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/modes/interactive/components/model-selector.ts#L157-L209
[reload-ui]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L6779-L6787
[reload-session]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/agent-session.ts#L3884-L3926
[register]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/model-runtime.ts#L974-L1003
[configured-auth]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/provider-composer.ts#L449-L512
[rebind]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/agent-session.ts#L3566-L3578
[extension]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/agent-session.ts#L3695-L3706
[commands]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3532-L3558
[queue]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3605-L3627
[logout]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L6350-L6408
[credential-changes]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/runtime-credentials.ts#L14-L62
[get-auth]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/ai/src/models.ts#L782-L802
[auth-order]: https://github.com/earendil-works/pi/blob/v1.9.0/packages/ai/src/auth/resolve.ts#L47-L93
