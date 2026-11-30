/**
 * Content Script (runs in top frame AND nested game iframes via all_frames: true):
 * - Loads saved learned site profiles from chrome.storage.local
 * - Automatically detects chess boards (DOM Tier 1, Heuristic Tier 2, HTML5 Canvas Diff-Tracker)
 * - Tracks board transitions to infer turn, castling & en passant
 * - Renders an optional non-intrusive read-only SVG best-move arrow overlay
 */
(function () {
  'use strict';

  if (window.__CHESS_ASSISTANT_LOADED__) return;
  window.__CHESS_ASSISTANT_LOADED__ = true;

  const ChessCore = window.ChessCore;
  const BoardParsers = window.BoardParsers;
  if (!ChessCore || !BoardParsers) return;

  const OVERLAY_ID = 'chess-assistant-svg-overlay';
  const HOSTNAME = (window.location.hostname || 'local').toLowerCase();

  let savedProfile = null;
  let orientationOverride = null; // null (auto) | 'white' | 'black'
  let trackedState = null;
  let prevTrackedState = null;
  let lastBoardFen = null;
  let lastDetected = null;
  let lastMoveSquaresCache = [];
  let lastMoveCandidates = [];
  let overlayEnabled = true;
  let currentOverlayMoves = [];
  let observer = null;
  let scanTimer = null;
  let settleTimer = null;
  let domPollInterval = null;
  let resizeObserver = null;

  // Canvas Diff-Tracker state
  let canvasInterval = null;
  let canvasStartSig = null;
  let canvasPrevSig = null;
  let canvasPendingSig = null;
  let canvasPendingTicks = 0;
  let canvasDiffThreshold = 22;

  // Guided Learning overlay state
  let learnCleanup = null;

  function loadSavedProfile(cb) {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(['savedSiteProfiles'], (res) => {
          const all = (res && res.savedSiteProfiles) || {};
          savedProfile = all[HOSTNAME] || null;
          cb();
        });
        return;
      }
    } catch (_) {}
    cb();
  }

  function computeTrackedState(detected) {
    // Ignore transient mid-animation frames where a king temporarily disappears
    if (!ChessCore.validateKingPresence(detected.grid) && trackedState) {
      return { changed: false, state: trackedState, lastMove: null };
    }

    const newBoardFen = ChessCore.gridToBoardFen(detected.grid);

    if (trackedState && lastBoardFen === newBoardFen) {
      return { changed: false, state: trackedState, lastMove: null };
    }

    if (trackedState) {
      const transition = ChessCore.inferTransition(trackedState, detected.grid);
      if (transition && !transition.unchanged) {
        prevTrackedState = trackedState;
        const recordedMoves = [];
        if (transition.plies === 2 && transition.prevMove) {
          const midState = ChessCore.applyMoveRaw(trackedState, transition.prevMove);
          recordedMoves.push({
            from: transition.prevMove.from,
            to: transition.prevMove.to,
            uci: transition.prevMove.uci,
            san: ChessCore.moveToSan(trackedState, transition.prevMove),
            color: trackedState.turn,
            fen: ChessCore.buildFen(midState),
          });
        }
        if (transition.matchedMove) {
          recordedMoves.push({
            from: transition.matchedMove.from,
            to: transition.matchedMove.to,
            uci: transition.matchedMove.uci,
            san: transition.san,
            color: ChessCore.oppositeColor(transition.nextState.turn),
            fen: ChessCore.buildFen(transition.nextState),
          });
          lastMoveSquaresCache = [transition.matchedMove.from, transition.matchedMove.to];
        }
        lastMoveCandidates = [];

        trackedState = transition.nextState;
        lastBoardFen = newBoardFen;
        return {
          changed: true,
          state: trackedState,
          recordedMoves,
          lastMove: transition.matchedMove ? {
            from: transition.matchedMove.from,
            to: transition.matchedMove.to,
            uci: transition.matchedMove.uci,
            san: transition.san,
          } : null,
        };
      }
    }

    const isStartPos = newBoardFen === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
    const turn = isStartPos ? 'w' : (detected.turnHint || 'w');
    const castling = ChessCore.inferCastlingFromGrid(detected.grid);

    trackedState = {
      grid: ChessCore.cloneGrid(detected.grid),
      turn,
      castling,
      ep: null,
      halfmove: 0,
      fullmove: 1,
    };
    lastBoardFen = newBoardFen;
    return { changed: true, state: trackedState, lastMove: null, recordedMoves: [] };
  }

  function buildPayload(detected, state, lastMove, recordedMoves = []) {
    if (!detected || !state) {
      return {
        type: 'BOARD_STATE',
        detected: false,
        hostname: HOSTNAME,
        url: window.location.href,
        timestamp: Date.now(),
      };
    }

    return {
      type: 'BOARD_STATE',
      detected: true,
      site: detected.site,
      parserId: detected.parserId,
      tier: detected.tier || 1,
      isCanvas: !!detected.isCanvas,
      learnable: !!detected.learnable && !savedProfile,
      fromSavedProfile: !!detected.fromSavedProfile || !!savedProfile,
      learnedProfile: detected.learnedProfile
        ? { ...detected.learnedProfile, hostname: HOSTNAME }
        : null,
      hostname: HOSTNAME,
      url: window.location.href,
      fen: ChessCore.buildFen(state),
      orientation: detected.orientation || 'white',
      gameOverOnSite: !!detected.gameOverOnSite,
      lastMove,
      recordedMoves,
      candidates: lastMoveCandidates.slice(0, 5),
      lastMoveSquares: detected.lastMoveSquares || [],
      timestamp: Date.now(),
    };
  }

  function sendToExtension(payload) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage(payload).catch(() => {});
      }
    } catch (_) {}
  }

  // --- HTML5 Canvas Legal-Move Diff Tracker ---
  function stopCanvasLoop() {
    if (canvasInterval) {
      clearInterval(canvasInterval);
      canvasInterval = null;
    }
  }

  function resetCanvasTracking(detected, customOrientation = null) {
    if (customOrientation) detected.orientation = customOrientation;
    if (savedProfile && savedProfile.diffThreshold) {
      canvasDiffThreshold = Math.max(12, Math.min(40, savedProfile.diffThreshold));
    }
    trackedState = ChessCore.parseFen(ChessCore.START_FEN);
    prevTrackedState = null;
    lastBoardFen = ChessCore.gridToBoardFen(trackedState.grid);
    lastMoveSquaresCache = [];
    lastMoveCandidates = [];
    const sig = BoardParsers.sampleCanvas64(detected.boardElement, detected.boundsRatio);
    canvasStartSig = sig;
    canvasPrevSig = sig;
    canvasPendingSig = null;
    canvasPendingTicks = 0;
    currentOverlayMoves = [];
    renderOverlay();
  }

  function startCanvasLoop() {
    if (canvasInterval) return;
    canvasInterval = setInterval(() => {
      if (!lastDetected || !lastDetected.isCanvas || !lastDetected.boardElement) {
        stopCanvasLoop();
        return;
      }
      const sig = BoardParsers.sampleCanvas64(lastDetected.boardElement, lastDetected.boundsRatio);
      if (!sig) return;

      if (!canvasPrevSig) {
        canvasStartSig = sig;
        canvasPrevSig = sig;
        return;
      }

      // Check if canvas returned to start baseline (new match started)
      if (canvasStartSig && lastBoardFen !== 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR') {
        const startDiffs = BoardParsers.diffCanvasSignatures(canvasStartSig, sig, lastDetected.orientation);
        if (startDiffs.length && startDiffs[0].delta < 14) {
          resetCanvasTracking(lastDetected);
          sendToExtension(buildPayload(lastDetected, trackedState, null));
          return;
        }
      }

      const diffs = BoardParsers.diffCanvasSignatures(canvasPrevSig, sig, lastDetected.orientation);
      if (!diffs.length || diffs[0].delta < canvasDiffThreshold * 0.9) {
        canvasPendingSig = null;
        canvasPendingTicks = 0;
        return;
      }

      // Wait for piece animation to settle (or force-evaluate after 5 ticks ~1s)
      if (!canvasPendingSig) {
        canvasPendingSig = sig;
        canvasPendingTicks = 1;
        return;
      }
      const settleDiffs = BoardParsers.diffCanvasSignatures(canvasPendingSig, sig, lastDetected.orientation);
      if (settleDiffs.length && settleDiffs[0].delta > 11 && canvasPendingTicks < 5) {
        canvasPendingSig = sig;
        canvasPendingTicks++;
        return;
      }

      // Highlight-resistant 1-ply / 2-ply / self-heal legal move matching
      const match = BoardParsers.matchCanvasLegalMove(trackedState, diffs, {
        prevMoveSquares: lastMoveSquaresCache,
        threshold: canvasDiffThreshold,
      });
      if (match && match.nextState) {
        prevTrackedState = trackedState;
        const recMoves = [];
        let curSt = trackedState;
        for (const m of (match.moves || [])) {
          const san = ChessCore.moveToSan(curSt, m);
          const nextSt = ChessCore.applyMoveRaw(curSt, m);
          recMoves.push({
            from: m.from,
            to: m.to,
            uci: m.uci,
            san,
            color: curSt.turn,
            fen: ChessCore.buildFen(nextSt),
          });
          curSt = nextSt;
        }
        trackedState = match.nextState;
        lastBoardFen = ChessCore.gridToBoardFen(trackedState.grid);
        lastMoveSquaresCache = [match.from, match.to];
        lastMoveCandidates = match.candidates || [];
        canvasPrevSig = sig;
        canvasPendingSig = null;
        canvasPendingTicks = 0;
        currentOverlayMoves = [];
        renderOverlay();
        sendToExtension(buildPayload(lastDetected, trackedState, { from: match.from, to: match.to, uci: match.uci }, recMoves));
      }
    }, 200);
  }

  function startDomSafetyPoll() {
    if (domPollInterval) return;
    domPollInterval = setInterval(() => {
      if (lastDetected && !lastDetected.isCanvas) {
        scanBoard(false);
      }
    }, 500);
  }

  function stopDomSafetyPoll() {
    if (domPollInterval) {
      clearInterval(domPollInterval);
      domPollInterval = null;
    }
  }

  function scanBoard(forceSend = false) {
    const detected = BoardParsers.detectBoard(document, HOSTNAME, savedProfile);

    if (!detected) {
      const wasDetected = !!lastDetected;
      lastDetected = null;
      trackedState = null;
      lastBoardFen = null;
      stopCanvasLoop();
      stopDomSafetyPoll();
      removeOverlay();
      if (wasDetected || forceSend) sendToExtension(buildPayload(null, null, null));
      return buildPayload(null, null, null);
    }

    // Apply explicit user orientation override if set (fixes ambiguous Canvas/custom boards)
    if (orientationOverride && detected.orientation !== orientationOverride) {
      if (detected.grid && (detected.parserId === 'table-grid' || detected.parserId === 'css-grid' || detected.parserId === 'dom-heuristic')) {
        // Flip grid 180° when flipping orientation of visual-only DOM boards
        const flipped = ChessCore.createEmptyGrid();
        for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) flipped[7 - r][7 - c] = detected.grid[r][c];
        detected.grid = flipped;
      }
      detected.orientation = orientationOverride;
    }

    const boardChangedEl = !lastDetected || lastDetected.boardElement !== detected.boardElement;
    const orientationChanged = !lastDetected || lastDetected.orientation !== detected.orientation;
    lastDetected = detected;

    if (boardChangedEl) attachResizeObserver(detected.boardElement);

    // Canvas mode
    if (detected.isCanvas) {
      stopDomSafetyPoll();
      if (!trackedState || boardChangedEl) {
        resetCanvasTracking(detected);
      }
      startCanvasLoop();
      const payload = buildPayload(detected, trackedState, null);
      if (boardChangedEl || orientationChanged || forceSend) sendToExtension(payload);
      return payload;
    }

    // DOM mode
    stopCanvasLoop();
    startDomSafetyPoll();
    const { changed, state, lastMove, recordedMoves } = computeTrackedState(detected);
    const payload = buildPayload(detected, state, lastMove, recordedMoves || []);

    if (changed) {
      currentOverlayMoves = [];
      renderOverlay();
    } else if (orientationChanged) {
      renderOverlay();
    }

    if (changed || orientationChanged || forceSend) sendToExtension(payload);
    return payload;
  }

  function scheduleScan() {
    if (!scanTimer) {
      scanTimer = setTimeout(() => {
        scanTimer = null;
        scanBoard(false);
      }, 100);
    }
    // Also schedule a settled post-animation follow-up scan so CSS slide animations
    // (Chess.com / Lichess / bot replies) are ALWAYS captured after finishing!
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      scanBoard(false);
    }, 420);
  }

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver(() => scheduleScan());
    if (document.body) {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'data-square', 'data-piece', 'src', 'href', 'xlink:href', 'transform', 'x', 'y'],
      });
    }
  }

  function attachResizeObserver(boardEl) {
    if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; }
    if (!boardEl || typeof ResizeObserver === 'undefined') return;
    resizeObserver = new ResizeObserver(() => positionOverlay());
    resizeObserver.observe(boardEl);
  }

  // --- Read-Only SVG Move Arrow Overlay ---
  function removeOverlay() {
    const existing = document.getElementById(OVERLAY_ID);
    if (existing) existing.remove();
  }

  function ensureOverlaySvg() {
    let svg = document.getElementById(OVERLAY_ID);
    if (!svg) {
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.id = OVERLAY_ID;
      svg.setAttribute('viewBox', '0 0 800 800');
      svg.style.position = 'fixed';
      svg.style.pointerEvents = 'none';
      svg.style.zIndex = '2147483640';
      svg.style.overflow = 'visible';
      document.documentElement.appendChild(svg);
    }
    return svg;
  }

  function positionOverlay() {
    const svg = document.getElementById(OVERLAY_ID);
    if (!svg || !lastDetected || !lastDetected.boardElement) return;
    const rect = lastDetected.boardElement.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) {
      svg.style.display = 'none';
      return;
    }
    svg.style.display = 'block';
    if (lastDetected.isCanvas && lastDetected.boundsRatio) {
      const b = lastDetected.boundsRatio;
      svg.style.left = `${rect.left + rect.width * b.x}px`;
      svg.style.top = `${rect.top + rect.height * b.y}px`;
      svg.style.width = `${rect.width * b.w}px`;
      svg.style.height = `${rect.height * b.h}px`;
    } else {
      svg.style.left = `${rect.left}px`;
      svg.style.top = `${rect.top}px`;
      svg.style.width = `${rect.width}px`;
      svg.style.height = `${rect.height}px`;
    }
  }

  function sqToSvgCenter(sq, orientation) {
    const rc = ChessCore.sqToRowCol(sq);
    if (!rc) return null;
    const rowVis = orientation === 'black' ? 7 - rc[0] : rc[0];
    const colVis = orientation === 'black' ? 7 - rc[1] : rc[1];
    return { x: colVis * 100 + 50, y: rowVis * 100 + 50 };
  }

  function createArrowElement(fromSq, toSq, orientation, color, opacity, width) {
    const p1 = sqToSvgCenter(fromSq, orientation);
    const p2 = sqToSvgCenter(toSq, orientation);
    if (!p1 || !p2) return null;
    const dx = p2.x - p1.x, dy = p2.y - p1.y, len = Math.hypot(dx, dy);
    if (len < 1) return null;

    const ux = dx / len, uy = dy / len, px = -uy, py = ux;
    const sx = p1.x + ux * 18, sy = p1.y + uy * 18;
    const bx = p2.x - ux * 34, by = p2.y - uy * 34;
    const hw = width * 1.95, hs = width / 2;

    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    poly.setAttribute('points', [
      `${sx + px * hs},${sy + py * hs}`,
      `${bx + px * hs},${by + py * hs}`,
      `${bx + px * hw},${by + py * hw}`,
      `${p2.x},${p2.y}`,
      `${bx - px * hw},${by - py * hw}`,
      `${bx - px * hs},${by - py * hs}`,
      `${sx - px * hs},${sy - py * hs}`,
    ].join(' '));
    poly.setAttribute('fill', color);
    poly.setAttribute('fill-opacity', String(opacity));
    poly.setAttribute('stroke', '#262522');
    poly.setAttribute('stroke-width', '2');
    poly.setAttribute('stroke-opacity', String(Math.min(0.45, opacity)));
    poly.setAttribute('stroke-linejoin', 'round');
    return poly;
  }

  function renderOverlay() {
    if (!overlayEnabled || !lastDetected || !lastDetected.boardElement || currentOverlayMoves.length === 0) {
      removeOverlay();
      return;
    }
    const svg = ensureOverlaySvg();
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    positionOverlay();

    const orientation = lastDetected.orientation || 'white';
    const styles = [
      { color: '#C96442', opacity: 0.88, width: 16 },
      { color: '#5B7387', opacity: 0.56, width: 12 },
      { color: '#B5883E', opacity: 0.44, width: 10 },
    ];

    const ordered = currentOverlayMoves.slice(0, 3).reverse();
    for (const item of ordered) {
      if (!item.uci || item.uci.length < 4) continue;
      const st = styles[(item.rank || 1) - 1] || styles[0];
      const arrow = createArrowElement(item.uci.slice(0, 2), item.uci.slice(2, 4), orientation, st.color, st.opacity, st.width);
      if (arrow) svg.appendChild(arrow);
    }
  }

  // --- Interactive Guided Learning Mode (Click Board OR Drag Box Over Board) ---
  function stopGuidedLearn() {
    if (learnCleanup) {
      learnCleanup();
      learnCleanup = null;
    }
  }

  function persistSiteProfileLocally(profile) {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(['savedSiteProfiles'], (res) => {
          const all = (res && res.savedSiteProfiles) || {};
          all[HOSTNAME] = profile;
          chrome.storage.local.set({ savedSiteProfiles: all });
        });
      }
    } catch (_) {}
  }

  function startGuidedLearn(requestedOrientation = null) {
    stopGuidedLearn();

    const veil = document.createElement('div');
    veil.id = 'chess-assistant-learn-veil';
    veil.style.cssText = 'position:fixed;inset:0;z-index:2147483645;cursor:crosshair;background:rgba(38,37,34,0.16);';

    const hint = document.createElement('div');
    hint.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#FAF9F5;color:#262522;border:1px solid #D6D1C4;border-radius:10px;padding:8px 14px;font:500 12.5px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,0.18);pointer-events:none;';
    hint.textContent = 'Anlern-Modus: Klicke auf das Schachbrett oder ziehe ein Rechteck exakt über alle 64 Felder (ESC = Abbruch)';

    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;z-index:2147483646;border:2px solid #C96442;background:rgba(201,100,66,0.12);border-radius:6px;pointer-events:none;display:none;';

    document.documentElement.append(veil, box, hint);

    let dragging = false;
    let sx = 0, sy = 0;
    let hoveredTarget = null;

    const findElementAt = (x, y) => {
      veil.style.pointerEvents = 'none';
      const el = document.elementFromPoint(x, y);
      veil.style.pointerEvents = 'auto';
      if (!el) return null;
      // Climb to nearest square-ish board or canvas
      if (el.tagName === 'CANVAS') return el;
      let cur = el;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (cur.tagName === 'CANVAS' || cur.tagName === 'TABLE' || cur.tagName === 'SVG') return cur;
        const r = cur.getBoundingClientRect();
        if (r.width >= 180 && r.height >= 180 && r.width <= window.innerWidth * 0.95) {
          const ratio = r.width / r.height;
          if (ratio >= 0.78 && ratio <= 1.28) return cur;
        }
        cur = cur.parentElement;
      }
      return el;
    };

    const onMove = (ev) => {
      if (dragging) {
        const left = Math.min(sx, ev.clientX);
        const top = Math.min(sy, ev.clientY);
        const w = Math.abs(ev.clientX - sx);
        const h = Math.abs(ev.clientY - sy);
        box.style.display = 'block';
        box.style.left = `${left}px`;
        box.style.top = `${top}px`;
        box.style.width = `${w}px`;
        box.style.height = `${h}px`;
        return;
      }
      const target = findElementAt(ev.clientX, ev.clientY);
      hoveredTarget = target;
      if (target && target.getBoundingClientRect) {
        const r = target.getBoundingClientRect();
        box.style.display = 'block';
        box.style.left = `${r.left}px`;
        box.style.top = `${r.top}px`;
        box.style.width = `${r.width}px`;
        box.style.height = `${r.height}px`;
      }
    };

    const onDown = (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      dragging = true;
      sx = ev.clientX;
      sy = ev.clientY;
    };

    const onUp = (ev) => {
      if (!dragging) return;
      dragging = false;
      ev.preventDefault();
      ev.stopPropagation();

      const dx = Math.abs(ev.clientX - sx);
      const dy = Math.abs(ev.clientY - sy);
      const cx = (sx + ev.clientX) / 2;
      const cy = (sy + ev.clientY) / 2;
      const target = (dx > 30 && dy > 30) ? findElementAt(cx, cy) : (hoveredTarget || findElementAt(ev.clientX, ev.clientY));

      stopGuidedLearn();
      if (!target || !target.getBoundingClientRect) return;

      const tr = target.getBoundingClientRect();
      const selector = target.id
        ? '#' + target.id.replace(/([^\w-])/g, '\\$1')
        : target.tagName.toLowerCase();

      if (target.tagName === 'CANVAS') {
        let boundsRatio;
        if (dx > 30 && dy > 30 && tr.width > 0 && tr.height > 0) {
          const left = Math.max(tr.left, Math.min(sx, ev.clientX));
          const top = Math.max(tr.top, Math.min(sy, ev.clientY));
          const w = Math.min(tr.width, dx);
          const h = Math.min(tr.height, dy);
          boundsRatio = {
            x: (left - tr.left) / tr.width,
            y: (top - tr.top) / tr.height,
            w: w / tr.width,
            h: h / tr.height,
          };
        } else {
          boundsRatio = null; // Let auto checkerboard estimator compute it
        }
        const prelim = BoardParsers.detectCanvasBoard(document, HOSTNAME, {
          protocol: 'canvas-diff',
          selector: 'canvas',
          boundsRatio,
          orientation: requestedOrientation || 'white',
        });
        const finalBounds = boundsRatio || (prelim && prelim.boundsRatio) || { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };
        const sig = BoardParsers.sampleCanvas64(target, finalBounds);
        const autoOrient = requestedOrientation || BoardParsers.detectCanvasOrientationFromSig(sig) || 'white';
        const profile = {
          hostname: HOSTNAME,
          protocol: 'canvas-diff',
          selector: target.id ? selector : 'canvas',
          boundsRatio: finalBounds,
          orientation: autoOrient,
          diffThreshold: 20,
          savedAt: Date.now(),
        };
        savedProfile = profile;
        persistSiteProfileLocally(profile);
        scanBoard(true);
        return;
      }

      // DOM element picked -> learn piece fingerprints from starting position!
      const orient = requestedOrientation || BoardParsers.detectOrientationFromCoords(target, document) || 'white';
      const fpMap = BoardParsers.learnDomFingerprintsFromStart(target, orient);
      const profile = fpMap
        ? { hostname: HOSTNAME, protocol: 'learned-dom', selector, fingerprintMap: fpMap, orientation: orient, savedAt: Date.now() }
        : { hostname: HOSTNAME, protocol: 'dom-heuristic', selector, orientation: orient, savedAt: Date.now() };
      savedProfile = profile;
      persistSiteProfileLocally(profile);
      trackedState = null;
      lastBoardFen = null;
      startObserver();
      scanBoard(true);
    };

    const onKey = (ev) => {
      if (ev.key === 'Escape') stopGuidedLearn();
    };

    veil.addEventListener('pointermove', onMove);
    veil.addEventListener('pointerdown', onDown);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('keydown', onKey, true);

    learnCleanup = () => {
      veil.remove();
      box.remove();
      hint.remove();
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }

  window.addEventListener('scroll', positionOverlay, { passive: true });
  window.addEventListener('resize', positionOverlay, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && lastDetected) {
      setTimeout(() => scanBoard(false), 180);
    }
  });

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return;

      if (msg.type === 'REQUEST_SCAN') {
        loadSavedProfile(() => {
          const payload = scanBoard(true);
          sendResponse(payload);
        });
        return true;
      }

      if (msg.type === 'SET_TURN_OVERRIDE') {
        if (trackedState && (msg.turn === 'w' || msg.turn === 'b')) {
          trackedState.turn = msg.turn;
          const payload = buildPayload(lastDetected, trackedState, null);
          sendToExtension(payload);
          sendResponse(payload);
        }
        return true;
      }

      if (msg.type === 'SET_ORIENTATION_OVERRIDE') {
        orientationOverride = (msg.orientation === 'white' || msg.orientation === 'black') ? msg.orientation : null;
        if (lastDetected && lastDetected.isCanvas) {
          resetCanvasTracking(lastDetected, orientationOverride || lastDetected.orientation);
        } else {
          trackedState = null;
          lastBoardFen = null;
        }
        const payload = scanBoard(true);
        sendResponse(payload);
        return true;
      }

      if (msg.type === 'START_GUIDED_LEARN') {
        startGuidedLearn(msg.orientation || null);
        sendResponse({ ok: true });
        return true;
      }

      if (msg.type === 'CANCEL_GUIDED_LEARN') {
        stopGuidedLearn();
        sendResponse({ ok: true });
        return true;
      }

      if (msg.type === 'CORRECT_LAST_MOVE') {
        // Active error correction: replace wrong last move OR append missed opponent move,
        // re-anchor current canvas signature, and adapt sensitivity threshold!
        const uci = (msg.uci || '').trim().toLowerCase();
        const baseState = msg.replace && prevTrackedState ? prevTrackedState : trackedState;
        if (baseState && uci.length >= 4) {
          const legal = ChessCore.generateLegalMoves(baseState);
          const mv = legal.find((m) => m.uci === uci) || legal.find((m) => m.uci.slice(0, 4) === uci.slice(0, 4));
          if (mv) {
            const san = ChessCore.moveToSan(baseState, mv, legal);
            prevTrackedState = baseState;
            trackedState = ChessCore.applyMoveRaw(baseState, mv);
            lastBoardFen = ChessCore.gridToBoardFen(trackedState.grid);
            lastMoveSquaresCache = [mv.from, mv.to];
            lastMoveCandidates = [];

            // Re-anchor canvas signature & gently adapt sensitivity if a move was missed
            if (lastDetected && lastDetected.isCanvas && lastDetected.boardElement) {
              const curSig = BoardParsers.sampleCanvas64(lastDetected.boardElement, lastDetected.boundsRatio);
              if (curSig) {
                if (!msg.replace && canvasPrevSig) {
                  // A move was missed -> lower sensitivity slightly & save to site profile
                  canvasDiffThreshold = Math.max(14, canvasDiffThreshold - 3);
                  if (savedProfile && savedProfile.protocol === 'canvas-diff') {
                    savedProfile.diffThreshold = canvasDiffThreshold;
                    persistSiteProfileLocally(savedProfile);
                  }
                }
                canvasPrevSig = curSig;
                canvasPendingSig = null;
                canvasPendingTicks = 0;
              }
            }

            const recMove = {
              from: mv.from,
              to: mv.to,
              uci: mv.uci,
              san,
              color: baseState.turn,
              fen: ChessCore.buildFen(trackedState),
              corrected: true,
              replace: !!msg.replace,
            };
            const payload = buildPayload(lastDetected, trackedState, { from: mv.from, to: mv.to, uci: mv.uci }, [recMove]);
            sendToExtension(payload);
            sendResponse(payload);
            return true;
          }
        }
        sendResponse({ ok: false });
        return true;
      }

      if (msg.type === 'RECALIBRATE_CANVAS') {
        if (lastDetected && lastDetected.isCanvas) {
          resetCanvasTracking(lastDetected, msg.orientation || lastDetected.orientation);
          const payload = buildPayload(lastDetected, trackedState, null);
          sendToExtension(payload);
          sendResponse(payload);
        } else {
          sendResponse({ ok: false });
        }
        return true;
      }

      if (msg.type === 'APPLY_SAVED_PROFILE') {
        savedProfile = msg.profile || null;
        const payload = scanBoard(true);
        sendResponse(payload);
        return true;
      }

      if (msg.type === 'UPDATE_OVERLAY') {
        overlayEnabled = msg.enabled !== false;
        currentOverlayMoves = Array.isArray(msg.moves) ? msg.moves : [];
        renderOverlay();
        sendResponse({ ok: true });
        return true;
      }

      if (msg.type === 'CLEAR_OVERLAY') {
        currentOverlayMoves = [];
        removeOverlay();
        sendResponse({ ok: true });
        return true;
      }
    });
  }

  function init() {
    loadSavedProfile(() => {
      const initial = scanBoard(true);
      const isKnownChessHost = /chess|lichess|pychess|chesstempo|chessable|chessgames|2700chess|365chess|nextchessmove|playok|papergames|buddyboardgames|gamedistribution|listudy|chesskid/.test(HOSTNAME);
      if (initial.detected || isKnownChessHost || savedProfile) {
        startObserver();
      } else {
        setTimeout(() => {
          const retry = scanBoard(false);
          if (retry.detected) startObserver();
        }, 2000);
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
