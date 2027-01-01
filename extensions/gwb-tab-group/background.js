const GROUP_TITLE = "GWB";
const GROUP_COLOR = "grey";
const GWB_CLOSE_MARKER_RE = /^about:blank#gwb-close(?:-|$)/i;
const GWB_MARKER_RE = /^about:blank#gwb-(?!close(?:-|$))/i;
const SELF_ECHO_SUPPRESS_MS = 400;
const DRAG_RETRY_DELAY_MS = 1500;
const CLOSE_RETRY_DELAY_MS = 1000;
const MAX_BUSY_RETRIES = 3;

const windowQueues = new Map();
const inFlightTabs = new Set();
const suppressSelfGroupUntil = new Map();
const retryTimers = new Map();

function isGwbCloseMarkerTab(tab) {
  if (!tab || typeof tab.id !== "number") return false;
  const url = String(tab.url || "");
  const pendingUrl = String(tab.pendingUrl || "");
  return GWB_CLOSE_MARKER_RE.test(url) || GWB_CLOSE_MARKER_RE.test(pendingUrl);
}

function isGwbMarkerTab(tab) {
  if (!tab || typeof tab.id !== "number") return false;
  const url = String(tab.url || "");
  const pendingUrl = String(tab.pendingUrl || "");
  if (GWB_CLOSE_MARKER_RE.test(url) || GWB_CLOSE_MARKER_RE.test(pendingUrl)) return false;
  return GWB_MARKER_RE.test(url) || GWB_MARKER_RE.test(pendingUrl);
}

function isTabsBusyError(err) {
  const msg = String(err?.message || err || "");
  return /cannot be edited right now|dragging a tab/i.test(msg);
}

function markSelfGroupWrite(groupId) {
  if (typeof groupId === "number") {
    suppressSelfGroupUntil.set(groupId, Date.now() + SELF_ECHO_SUPPRESS_MS);
  }
}

function isSelfGroupWriteSuppressed(groupId) {
  const until = suppressSelfGroupUntil.get(groupId);
  if (!until) return false;
  if (Date.now() >= until) {
    suppressSelfGroupUntil.delete(groupId);
    return false;
  }
  return true;
}

function scheduleBusyRetry(key, task, attempt = 0, delayMs = DRAG_RETRY_DELAY_MS) {
  if (attempt >= MAX_BUSY_RETRIES) return;
  const prev = retryTimers.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    retryTimers.delete(key);
    Promise.resolve()
      .then(() => task(attempt + 1))
      .catch(() => {});
  }, delayMs);
  retryTimers.set(key, timer);
}

function clearBusyRetry(key) {
  const prev = retryTimers.get(key);
  if (prev) {
    clearTimeout(prev);
    retryTimers.delete(key);
  }
}

function buildGroupPatch(currentGroup, desired) {
  const patch = {};
  if (desired.title !== undefined && currentGroup?.title !== desired.title) {
    patch.title = desired.title;
  }
  if (desired.color !== undefined && currentGroup?.color !== desired.color) {
    patch.color = desired.color;
  }
  if (desired.collapsed !== undefined && currentGroup?.collapsed !== desired.collapsed) {
    patch.collapsed = desired.collapsed;
  }
  return patch;
}

async function updateGroupIfNeeded(groupId, desired, currentGroup = null) {
  let liveGroup = currentGroup;
  if (!liveGroup) {
    try {
      liveGroup = await chrome.tabGroups.get(groupId);
    } catch {
      return { updated: false, busy: false, missing: true };
    }
  }
  const patch = buildGroupPatch(liveGroup, desired);
  if (Object.keys(patch).length === 0) {
    return { updated: false, busy: false };
  }
  markSelfGroupWrite(groupId);
  try {
    await chrome.tabGroups.update(groupId, patch);
    return { updated: true, busy: false };
  } catch (err) {
    if (isTabsBusyError(err)) return { updated: false, busy: true };
    return { updated: false, busy: false };
  }
}

async function ungroupAndCloseTab(tabId, attempt = 0) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }
  if (!tab || typeof tab.id !== "number") return;
  const noneGroupId = chrome.tabGroups?.TAB_GROUP_ID_NONE ?? -1;
  if (typeof tab.groupId === "number" && tab.groupId !== noneGroupId) {
    // Ungroup BEFORE closing so Chrome's Saved Tab Groups dissolves the empty group instead of
    // pinning a dead 'GWB' entry onto the Bookmarks Bar.
    try {
      markSelfGroupWrite(tab.groupId);
      await chrome.tabs.ungroup(tab.id);
    } catch (err) {
      if (isTabsBusyError(err)) {
        scheduleBusyRetry(
          `close:${tab.id}`,
          (nextAttempt) => ungroupAndCloseTab(tab.id, nextAttempt),
          attempt,
          CLOSE_RETRY_DELAY_MS
        );
        return;
      }
    }
  }
  try {
    await chrome.tabs.remove(tab.id);
    clearBusyRetry(`close:${tab.id}`);
  } catch (err) {
    if (isTabsBusyError(err)) {
      scheduleBusyRetry(
        `close:${tab.id}`,
        (nextAttempt) => ungroupAndCloseTab(tab.id, nextAttempt),
        attempt,
        CLOSE_RETRY_DELAY_MS
      );
    }
  }
}

function enqueueForWindow(windowId, task) {
  const prev = windowQueues.get(windowId) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  windowQueues.set(
    windowId,
    next.finally(() => {
      if (windowQueues.get(windowId) === next) {
        windowQueues.delete(windowId);
      }
    })
  );
  return next;
}

async function moveGwbGroupLeft(groupId, windowId) {
  const allTabs = await chrome.tabs.query({ windowId }).catch(() => []);
  if (!allTabs.length) return { moved: false, busy: false };
  const pinnedCount = allTabs.filter((t) => t.pinned).length;
  const groupTabs = allTabs
    .filter((t) => t.groupId === groupId)
    .sort((a, b) => a.index - b.index);
  if (!groupTabs.length) return { moved: false, busy: false };
  if (groupTabs[0].index === pinnedCount) return { moved: false, busy: false };
  markSelfGroupWrite(groupId);
  try {
    await chrome.tabGroups.move(groupId, { index: pinnedCount });
    return { moved: true, busy: false };
  } catch (err) {
    if (isTabsBusyError(err)) return { moved: false, busy: true };
    return { moved: false, busy: false };
  }
}

async function collapseAndAlignGwbGroup(groupId, windowId, { moveLeft = false, currentGroup = null } = {}) {
  // Apply diff-only metadata/collapse FIRST so newly created groups immediately get title="GWB".
  // Avoid redundant tabGroups.update() calls that trigger Chrome's onUpdated self-feedback loop.
  const upd = await updateGroupIfNeeded(
    groupId,
    { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: true },
    currentGroup
  );
  if (upd.busy) return { busy: true };
  if (moveLeft) {
    const mv = await moveGwbGroupLeft(groupId, windowId);
    if (mv.busy) return { busy: true };
  }
  return { busy: false };
}

async function collapseGwbIfUnfocused(activeTabId, windowId, attempt = 0) {
  await enqueueForWindow(windowId, async () => {
    const groups = await chrome.tabGroups.query({ windowId, title: GROUP_TITLE }).catch(() => []);
    const expanded = groups.filter((g) => !g.collapsed);
    if (!expanded.length) return;

    const activeTab = await chrome.tabs.get(activeTabId).catch(() => null);
    if (!activeTab || activeTab.windowId !== windowId) return;

    let hitBusy = false;
    for (const group of expanded) {
      if (activeTab.groupId === group.id) continue;
      const groupTabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
      if (groupTabs.some((t) => t.active)) continue;
      const res = await updateGroupIfNeeded(group.id, { collapsed: true }, group);
      if (res.busy) hitBusy = true;
    }
    if (hitBusy) {
      scheduleBusyRetry(`collapse:${windowId}`, (nextAttempt) =>
        collapseGwbIfUnfocused(activeTabId, windowId, nextAttempt),
      attempt);
    } else {
      clearBusyRetry(`collapse:${windowId}`);
    }
  });
}

async function consolidateGwbGroups(windowId, { moveLeft = false, ensureStyled = false } = {}) {
  const groups = await chrome.tabGroups.query({ windowId, title: GROUP_TITLE }).catch(() => []);
  if (!groups.length) return { primary: null, merged: false, busy: false };

  const allTabs = await chrome.tabs.query({ windowId }).catch(() => []);
  const groupMinIndex = new Map();
  for (const g of groups) {
    const indices = allTabs.filter((t) => t.groupId === g.id).map((t) => t.index);
    groupMinIndex.set(g.id, indices.length ? Math.min(...indices) : Number.MAX_SAFE_INTEGER);
  }
  const sorted = [...groups].sort((a, b) => (groupMinIndex.get(a.id) ?? 0) - (groupMinIndex.get(b.id) ?? 0));
  const primary = sorted[0];
  let merged = false;

  if (sorted.length > 1) {
    const duplicateIds = new Set(sorted.slice(1).map((g) => g.id));
    const tabsToMerge = allTabs
      .filter((t) => typeof t.id === "number" && duplicateIds.has(t.groupId))
      .sort((a, b) => a.index - b.index)
      .map((t) => t.id);
    if (tabsToMerge.length > 0) {
      // Ungroup duplicate tabs first so Chrome dissolves the duplicate group cleanly.
      try {
        for (const dupId of duplicateIds) markSelfGroupWrite(dupId);
        markSelfGroupWrite(primary.id);
        await chrome.tabs.ungroup(tabsToMerge);
        await chrome.tabs.group({ groupId: primary.id, tabIds: tabsToMerge });
        merged = true;
      } catch (err) {
        if (isTabsBusyError(err)) return { primary, merged: false, busy: true };
      }
    }
  }

  // Only mutate properties/position when actually merging duplicates or explicitly requested
  // (startup scan / newly created group). When a single GWB group already exists, stay hands-off
  // so Chrome's TabDragController is never interrupted while the user drags tabs.
  if (merged || moveLeft || ensureStyled) {
    const primaryTabs = await chrome.tabs.query({ groupId: primary.id }).catch(() => []);
    if (primaryTabs.length > 0 && !primaryTabs.some((t) => t.active)) {
      const res = await collapseAndAlignGwbGroup(primary.id, windowId, {
        moveLeft: merged || moveLeft,
        currentGroup: primary,
      });
      if (res.busy) return { primary, merged, busy: true };
    }
  }

  return { primary, merged, busy: false };
}

async function groupTabIntoGwb(tabId, attempt = 0) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }
  if (!tab || tab.windowId === undefined || tab.id === undefined) return;
  if (tab.active) {
    // Still disable discarding, but avoid collapsing or disturbing a tab the user actively focused.
    if (tab.autoDiscardable !== false) {
      await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
    }
    return;
  }

  await enqueueForWindow(tab.windowId, async () => {
    let liveTab;
    try {
      liveTab = await chrome.tabs.get(tabId);
    } catch {
      return;
    }
    if (!liveTab || liveTab.active) return;

    // Prevent Chrome Memory Saver from discarding background Gemini / Drive tabs.
    if (liveTab.autoDiscardable !== false) {
      await chrome.tabs.update(liveTab.id, { autoDiscardable: false }).catch(() => {});
    }

    const { primary: existing, busy: consolidateBusy } = await consolidateGwbGroups(liveTab.windowId);
    if (consolidateBusy) {
      scheduleBusyRetry(`group:${liveTab.id}`, (nextAttempt) => groupTabIntoGwb(liveTab.id, nextAttempt), attempt);
      return;
    }

    if (existing && liveTab.groupId === existing.id) {
      if (!existing.collapsed) {
        const groupTabs = await chrome.tabs.query({ groupId: existing.id }).catch(() => []);
        if (!groupTabs.some((t) => t.active)) {
          const upd = await updateGroupIfNeeded(existing.id, { collapsed: true }, existing);
          if (upd.busy) {
            scheduleBusyRetry(`group:${liveTab.id}`, (nextAttempt) => groupTabIntoGwb(liveTab.id, nextAttempt), attempt);
            return;
          }
        }
      }
      clearBusyRetry(`group:${liveTab.id}`);
      return;
    }

    if (existing) {
      try {
        markSelfGroupWrite(existing.id);
        await chrome.tabs.group({ groupId: existing.id, tabIds: [liveTab.id] });
      } catch (err) {
        if (isTabsBusyError(err)) {
          scheduleBusyRetry(`group:${liveTab.id}`, (nextAttempt) => groupTabIntoGwb(liveTab.id, nextAttempt), attempt);
        }
        return;
      }
      if (!existing.collapsed) {
        const groupTabs = await chrome.tabs.query({ groupId: existing.id }).catch(() => []);
        if (!groupTabs.some((t) => t.active)) {
          const upd = await updateGroupIfNeeded(existing.id, { collapsed: true }, existing);
          if (upd.busy) {
            scheduleBusyRetry(`group:${liveTab.id}`, (nextAttempt) => groupTabIntoGwb(liveTab.id, nextAttempt), attempt);
            return;
          }
        }
      }
      clearBusyRetry(`group:${liveTab.id}`);
      return;
    }

    let groupId;
    try {
      groupId = await chrome.tabs.group({
        createProperties: { windowId: liveTab.windowId },
        tabIds: [liveTab.id],
      });
    } catch (err) {
      if (isTabsBusyError(err)) {
        scheduleBusyRetry(`group:${liveTab.id}`, (nextAttempt) => groupTabIntoGwb(liveTab.id, nextAttempt), attempt);
      }
      return;
    }
    const res = await collapseAndAlignGwbGroup(groupId, liveTab.windowId, { moveLeft: true });
    if (res.busy) {
      scheduleBusyRetry(`group:${liveTab.id}`, (nextAttempt) => groupTabIntoGwb(liveTab.id, nextAttempt), attempt);
      return;
    }
    clearBusyRetry(`group:${liveTab.id}`);
  });
}

function handleCandidateTab(tab) {
  if (!tab || typeof tab.id !== "number") return;
  if (isGwbCloseMarkerTab(tab)) {
    if (inFlightTabs.has(tab.id)) return;
    inFlightTabs.add(tab.id);
    ungroupAndCloseTab(tab.id)
      .catch(() => {})
      .finally(() => {
        inFlightTabs.delete(tab.id);
      });
    return;
  }
  if (!isGwbMarkerTab(tab)) return;
  if (inFlightTabs.has(tab.id)) return;
  inFlightTabs.add(tab.id);
  groupTabIntoGwb(tab.id)
    .catch(() => {})
    .finally(() => {
      inFlightTabs.delete(tab.id);
    });
}

async function maybeConsolidateDuplicates(windowId, groupId, attempt = 0) {
  if (typeof windowId !== "number") return;
  if (typeof groupId === "number" && isSelfGroupWriteSuppressed(groupId)) return;
  const groups = await chrome.tabGroups.query({ windowId, title: GROUP_TITLE }).catch(() => []);
  // Fast exit: never touch the tab strip when there are 0 or 1 GWB groups.
  if (groups.length <= 1) return;
  await enqueueForWindow(windowId, async () => {
    const res = await consolidateGwbGroups(windowId, { moveLeft: false });
    if (res.busy) {
      scheduleBusyRetry(
        `dup:${windowId}`,
        (nextAttempt) => maybeConsolidateDuplicates(windowId, undefined, nextAttempt),
        attempt
      );
    } else {
      clearBusyRetry(`dup:${windowId}`);
    }
  });
}

async function alignExistingGwbGroups() {
  const groups = await chrome.tabGroups.query({ title: GROUP_TITLE }).catch(() => []);
  const windowIds = [...new Set(groups.map((g) => g?.windowId).filter((id) => typeof id === "number"))];
  for (const windowId of windowIds) {
    await enqueueForWindow(windowId, async () => {
      await consolidateGwbGroups(windowId, { moveLeft: true, ensureStyled: true });
    });
  }
}

async function scanOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      handleCandidateTab(tab);
    }
    await alignExistingGwbGroups();
  } catch {
    // ignore startup errors
  }
}

chrome.tabs.onCreated.addListener((tab) => {
  handleCandidateTab(tab);
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.pendingUrl) {
    const u = String(changeInfo.url || "");
    const p = String(changeInfo.pendingUrl || "");
    if (
      GWB_CLOSE_MARKER_RE.test(u) ||
      GWB_CLOSE_MARKER_RE.test(p) ||
      GWB_MARKER_RE.test(u) ||
      GWB_MARKER_RE.test(p)
    ) {
      handleCandidateTab({ ...tab, url: changeInfo.url || tab.url, pendingUrl: changeInfo.pendingUrl || tab.pendingUrl });
    }
  }
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  collapseGwbIfUnfocused(tabId, windowId).catch(() => {});
});

if (chrome.tabGroups?.onCreated) {
  chrome.tabGroups.onCreated.addListener((group) => {
    if (group?.title === GROUP_TITLE && typeof group.windowId === "number") {
      maybeConsolidateDuplicates(group.windowId, group.id).catch(() => {});
    }
  });
}

if (chrome.tabGroups?.onUpdated) {
  chrome.tabGroups.onUpdated.addListener((group) => {
    if (group?.title === GROUP_TITLE && typeof group.windowId === "number") {
      maybeConsolidateDuplicates(group.windowId, group.id).catch(() => {});
    }
  });
}

chrome.runtime.onInstalled.addListener(() => {
  scanOpenTabs();
});

chrome.runtime.onStartup.addListener(() => {
  scanOpenTabs();
});
