# GWB Auto Tab Group (Optional Companion Extension)

Optional **zero-network, zero-injection** Manifest V3 helper for `windowMode: "main"`.

- **Permissions**: `tabs` and `tabGroups` only (no `host_permissions`, no content scripts, no cookies, no local ports, no `debugger` API).
- **What it does**: Watches for tabs created by Google Web Bridge with the `about:blank#gwb-*` marker URL, places them into a collapsed **`GWB`** tab group anchored at the far left of your main Chrome window (immediately after any pinned tabs), automatically re-collapses the group whenever you switch back to a non-GWB tab, and sets `autoDiscardable: false` so Chrome Memory Saver does not freeze or discard running Gemini / Drive tasks.
- **Zero interference**: Never groups your manually opened Gemini / Drive tabs, never activates or focuses any window, and never collapses the group if you currently have a tab inside it selected.
- **Zero lock-in**: If disabled or not installed, `windowMode: "main"` continues to work identically as normal background tabs.

## One-Time Setup

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select this directory:
   `extensions/gwb-tab-group`
4. Ensure Google Web Bridge uses `windowMode: "main"` (both `~/.google-web-bridge/config.json` via `gwb config set windowMode main`, and `GWB_WINDOW_MODE: "main"` in your MCP config if explicitly set).
