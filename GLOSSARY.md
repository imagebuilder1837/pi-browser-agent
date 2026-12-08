# Pi Browser Agent

A browser-native assistant for working with web pages from a conversation.

## Language

**Session**:
A conversation and its context that the user can return to as a unit. The same session can span multiple browser tabs and outlast any individual tab.
_Avoid_: Browser session, tab session

**Run**:
A period of agent execution within a Session. A run starts in response to user input and can handle additional messages before becoming idle or being interrupted.

**Steering**:
A user message that joins the active Run after the current model turn and its tool calls complete.
_Avoid_: Interrupt

**Follow-up**:
A user message held until the agent would otherwise finish its current work.

**Provider**:
A model source and its access configuration. Multiple Providers can share an API endpoint while using separate access configurations.

**Model Pool**:
The model choices made available by connected or configured Providers. Each Session selects its own model from the pool.
