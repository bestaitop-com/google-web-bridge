const GROUP_TITLE = "GWB";
const GROUP_COLOR = "grey";
const GWB_MARKER_RE = /^about:blank#gwb-/i;

const windowQueues = new Map();
const inFlightTabs = new Set();

function isGwbMarkerTab(tab) {
  if (!tab || typeof tab.id !== "number") return false;
  const url = String(tab.url || "");
  const pendingUrl = String(tab.pendingUrl || "");
  return GWB_MARKER_RE.test(url) || GWB_MARKER_RE.test(pendingUrl);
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
  if (!allTabs.length) return;
  const pinnedCount = allTabs.filter((t) => t.pinned).length;
  const groupTabs = allTabs
    .filter((t) => t.groupId === groupId)
    .sort((a, b) => a.index - b.index);
  if (!groupTabs.length) return;
  if (groupTabs[0].index === pinnedCount) return;
  await chrome.tabGroups.move(groupId, { index: pinnedCount }).catch(() => {});
}

async function collapseAndAlignGwbGroup(groupId, windowId) {
  // Move first, then apply properties + collapsed: true so move never leaves a group expanded.
  await moveGwbGroupLeft(groupId, windowId);
  await chrome.tabGroups
    .update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: true })
    .catch(() => {});
}

async function collapseGwbIfUnfocused(activeTabId, windowId) {
  await enqueueForWindow(windowId, async () => {
    const groups = await chrome.tabGroups.query({ windowId, title: GROUP_TITLE }).catch(() => []);
    const expanded = groups.filter((g) => !g.collapsed);
    if (!expanded.length) return;

    const activeTab = await chrome.tabs.get(activeTabId).catch(() => null);
    if (!activeTab || activeTab.windowId !== windowId) return;

    for (const group of expanded) {
      if (activeTab.groupId === group.id) continue;
      const groupTabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
      if (groupTabs.some((t) => t.active)) continue;
      await chrome.tabGroups.update(group.id, { collapsed: true }).catch(() => {});
    }
  });
}

async function groupTabIntoGwb(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }
  if (!tab || tab.windowId === undefined || tab.id === undefined) return;
  if (tab.active) {
    // Still disable discarding, but avoid collapsing or disturbing a tab the user actively focused.
    await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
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
    await chrome.tabs.update(liveTab.id, { autoDiscardable: false }).catch(() => {});

    const groups = await chrome.tabGroups.query({ windowId: liveTab.windowId }).catch(() => []);
    const existing = groups.find((g) => g.title === GROUP_TITLE) || null;

    if (existing && liveTab.groupId === existing.id) {
      if (!existing.collapsed) {
        const groupTabs = await chrome.tabs.query({ groupId: existing.id }).catch(() => []);
        if (!groupTabs.some((t) => t.active)) {
          await collapseAndAlignGwbGroup(existing.id, liveTab.windowId);
        }
      }
      return;
    }

    if (existing) {
      await chrome.tabs.group({ groupId: existing.id, tabIds: [liveTab.id] });
      const groupTabs = await chrome.tabs.query({ groupId: existing.id }).catch(() => []);
      const userViewingGroup = groupTabs.some((t) => t.active);
      if (!userViewingGroup) {
        await collapseAndAlignGwbGroup(existing.id, liveTab.windowId);
      }
    } else {
      const groupId = await chrome.tabs.group({
        createProperties: { windowId: liveTab.windowId },
        tabIds: [liveTab.id],
      });
      await collapseAndAlignGwbGroup(groupId, liveTab.windowId);
    }
  });
}

function handleCandidateTab(tab) {
  if (!isGwbMarkerTab(tab)) return;
  if (inFlightTabs.has(tab.id)) return;
  inFlightTabs.add(tab.id);
  groupTabIntoGwb(tab.id)
    .catch(() => {})
    .finally(() => {
      inFlightTabs.delete(tab.id);
    });
}

async function alignExistingGwbGroups() {
  const groups = await chrome.tabGroups.query({ title: GROUP_TITLE }).catch(() => []);
  const seenWindows = new Set();
  for (const group of groups) {
    if (!group || group.id === undefined || group.windowId === undefined) continue;
    if (seenWindows.has(group.windowId)) continue;
    seenWindows.add(group.windowId);
    await enqueueForWindow(group.windowId, async () => {
      const groupTabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
      if (!groupTabs.length || groupTabs.some((t) => t.active)) return;
      await collapseAndAlignGwbGroup(group.id, group.windowId);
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
    if (GWB_MARKER_RE.test(String(changeInfo.url || "")) || GWB_MARKER_RE.test(String(changeInfo.pendingUrl || ""))) {
      handleCandidateTab({ ...tab, url: changeInfo.url || tab.url, pendingUrl: changeInfo.pendingUrl || tab.pendingUrl });
    }
  }
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  collapseGwbIfUnfocused(tabId, windowId).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  scanOpenTabs();
});

chrome.runtime.onStartup.addListener(() => {
  scanOpenTabs();
});
