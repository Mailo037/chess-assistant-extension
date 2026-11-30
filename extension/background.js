/**
 * Manifest V3 Background Service Worker (Multi-Frame Aware)
 * - Tracks board detections per (tabId, frameId) so nested game iframes
 *   (like chessmultiplayer.com -> gamedistribution.com) never get clobbered by
 *   empty top frames or ad iframes.
 * - Routes overlay and calibration commands to the exact winning frameId.
 */

// tabId -> Map<frameId, payload>
const tabFrameStates = new Map();
// tabId -> winning frameId
const tabActiveFrame = new Map();

chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
});

function updateBadge(tabId, detected) {
  if (!tabId) return;
  if (detected) {
    chrome.action.setBadgeText({ tabId, text: 'ON' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#4B7A5A' }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  }
}

function scoreCandidate(payload) {
  if (!payload || !payload.detected) return 0;
  // Prefer saved user-confirmed profiles & exact Tier-1 parsers over Tier-2 heuristics/canvas
  if (payload.fromSavedProfile) return 100;
  if (payload.tier === 1) return 90;
  if (payload.parserId === 'dom-heuristic') return 60;
  if (payload.parserId === 'canvas-diff') return 50;
  return 40;
}

function selectBestFrameState(tabId, fallbackHostname = '') {
  const frames = tabFrameStates.get(tabId);
  if (!frames || frames.size === 0) {
    tabActiveFrame.delete(tabId);
    return { type: 'BOARD_STATE', detected: false, hostname: fallbackHostname, tabId };
  }

  let bestFrameId = null;
  let bestPayload = null;
  let bestScore = -1;

  for (const [fId, payload] of frames.entries()) {
    const sc = scoreCandidate(payload);
    if (sc > bestScore || (sc === bestScore && payload.timestamp > (bestPayload?.timestamp || 0))) {
      bestScore = sc;
      bestFrameId = fId;
      bestPayload = payload;
    }
  }

  if (bestPayload && bestPayload.detected) {
    tabActiveFrame.set(tabId, bestFrameId);
    return { ...bestPayload, tabId, frameId: bestFrameId };
  }

  tabActiveFrame.delete(tabId);
  const topFrame = frames.get(0) || bestPayload;
  return {
    type: 'BOARD_STATE',
    detected: false,
    hostname: (topFrame && topFrame.hostname) || fallbackHostname,
    tabId,
  };
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs && tabs[0] ? tabs[0] : null;
}

async function scanAllFramesInTab(tabId, tabUrl = '') {
  let hostname = '';
  try { hostname = new URL(tabUrl).hostname; } catch (_) {}

  // Ensure content scripts are injected into all accessible frames
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['shared/chess.js', 'content/parsers.js', 'content/content.js'],
    });
  } catch (_) {
    // Ignore chrome:// or restricted frames
  }

  // Ask every known frame (plus frame 0) to scan
  const frameMap = tabFrameStates.get(tabId);
  const knownFrameIds = new Set([0]);
  if (frameMap) {
    for (const fid of frameMap.keys()) knownFrameIds.add(fid);
  }

  await Promise.all(
    Array.from(knownFrameIds).map(async (frameId) => {
      try {
        const resp = await chrome.tabs.sendMessage(tabId, { type: 'REQUEST_SCAN' }, { frameId });
        if (resp && resp.type === 'BOARD_STATE') {
          if (!tabFrameStates.has(tabId)) tabFrameStates.set(tabId, new Map());
          tabFrameStates.get(tabId).set(frameId, resp);
        }
      } catch (_) {}
    })
  );

  const best = selectBestFrameState(tabId, hostname);
  updateBadge(tabId, best.detected);
  return best;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  // Content script in any frame pushed an updated board state
  if (msg.type === 'BOARD_STATE' && sender.tab && sender.tab.id != null) {
    const tabId = sender.tab.id;
    const frameId = sender.frameId != null ? sender.frameId : 0;

    if (!tabFrameStates.has(tabId)) tabFrameStates.set(tabId, new Map());
    const map = tabFrameStates.get(tabId);
    map.set(frameId, { ...msg, frameId });

    // Attach top-tab hostname for profile saving when detected inside an embedded iframe
    let topHostname = msg.hostname || '';
    try {
      if (sender.tab.url) topHostname = new URL(sender.tab.url).hostname || topHostname;
    } catch (_) {}

    const best = selectBestFrameState(tabId, topHostname);
    best.topHostname = topHostname;
    updateBadge(tabId, best.detected);

    // Only forward to side panel if this tab is active
    if (sender.tab.active) {
      chrome.runtime.sendMessage(best).catch(() => {});
    }
    return;
  }

  // Side panel requests current active tab board state
  if (msg.type === 'PANEL_GET_ACTIVE_BOARD') {
    (async () => {
      const tab = await getActiveTab();
      if (!tab || !tab.id) {
        sendResponse({ type: 'BOARD_STATE', detected: false, hostname: '' });
        return;
      }
      const best = await scanAllFramesInTab(tab.id, tab.url || '');
      try { best.topHostname = new URL(tab.url || '').hostname || best.hostname; } catch (_) {}
      sendResponse(best);
    })();
    return true;
  }

  // Side panel forwards overlay / turn / calibration / learn / correction command to tab
  if (msg.type === 'PANEL_TO_TAB') {
    (async () => {
      const tab = await getActiveTab();
      if (!tab || !tab.id) {
        sendResponse({ ok: false });
        return;
      }
      const pType = msg.payload && msg.payload.type;
      // Broadcast guided-learn start/cancel to ALL frames so embedded game iframes also listen!
      if (pType === 'START_GUIDED_LEARN' || pType === 'CANCEL_GUIDED_LEARN') {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id, allFrames: true },
            files: ['shared/chess.js', 'content/parsers.js', 'content/content.js'],
          });
        } catch (_) {}
        const frameMap = tabFrameStates.get(tab.id);
        const fids = new Set([0]);
        if (frameMap) for (const fid of frameMap.keys()) fids.add(fid);
        await Promise.all(
          Array.from(fids).map((fid) =>
            chrome.tabs.sendMessage(tab.id, msg.payload, { frameId: fid }).catch(() => {})
          )
        );
        sendResponse({ ok: true });
        return;
      }

      const targetFrameId = tabActiveFrame.has(tab.id) ? tabActiveFrame.get(tab.id) : 0;
      try {
        const res = await chrome.tabs.sendMessage(tab.id, msg.payload, { frameId: targetFrameId });
        sendResponse(res || { ok: true });
      } catch (_) {
        sendResponse({ ok: false });
      }
    })();
    return true;
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    const best = await scanAllFramesInTab(tabId, tab.url || '');
    try { best.topHostname = new URL(tab.url || '').hostname || best.hostname; } catch (_) {}
    chrome.runtime.sendMessage(best).catch(() => {});
  } catch (_) {}
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    tabFrameStates.delete(tabId);
    tabActiveFrame.delete(tabId);
    updateBadge(tabId, false);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabFrameStates.delete(tabId);
  tabActiveFrame.delete(tabId);
});
