/**
 * Side Panel Controller for Chess Assistant (Stockfish 19 WASM)
 *
 * Modes (tabs):
 *  - auto   "Seite"    : mirrors the board found on the web page. During a live game on a
 *                        website, no engine help is shown (fair play). Analysis unlocks on
 *                        analysis/study pages and once the game is over.
 *  - play   "Spielen"  : play against Stockfish in the panel (strength 1-10, thinking time).
 *  - manual "Analyse"  : free board with full engine analysis.
 *  - editor "Aufbauen" : set up any position.
 *
 * Every mode keeps its own board (history + moves + transcript). Any board can be reviewed
 * move by move ("Partie auswerten") with an eval graph, accuracy and mistake marks.
 */
(function () {
  'use strict';

  const ChessCore = window.ChessCore;
  const { StockfishController, formatEval, evalToWhitePercent } = window.StockfishController;
  const PIECE_SVGS = window.CHESS_PIECE_SVGS;

  const isExtension = typeof chrome !== 'undefined' && !!(chrome.runtime && chrome.runtime.id);
  const START_BOARD = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
  const MAX_PLIES = 400;
  const REVIEW_DEPTH = 11;

  // Calibrated Stockfish 19 play levels (1-10):
  // Levels 1-3 use low Skill Level + controlled candidate sampling for natural beginner play;
  // Levels 4-9 use genuine UCI_LimitStrength + UCI_Elo + realistic movetime cap;
  // Level 10 plays full-strength Stockfish 19.
  const LEVELS = [
    null,
    { skill: 0, elo: null, depth: 2, movetime: 300, multiPv: 4, temp: 220, eloLabel: 'ca. 450' },
    { skill: 1, elo: null, depth: 3, movetime: 350, multiPv: 3, temp: 130, eloLabel: 'ca. 750' },
    { skill: 3, elo: null, depth: 5, movetime: 450, multiPv: 3, temp: 65, eloLabel: 'ca. 1050' },
    { skill: 6, elo: 1350, depth: 8, movetime: 650, multiPv: 1, temp: 0, eloLabel: 'ca. 1350' },
    { skill: 9, elo: 1550, depth: 10, movetime: 800, multiPv: 1, temp: 0, eloLabel: 'ca. 1550' },
    { skill: 12, elo: 1750, depth: 12, movetime: 1000, multiPv: 1, temp: 0, eloLabel: 'ca. 1750' },
    { skill: 15, elo: 2000, depth: 14, movetime: 1200, multiPv: 1, temp: 0, eloLabel: 'ca. 2000' },
    { skill: 17, elo: 2250, depth: 15, movetime: 1500, multiPv: 1, temp: 0, eloLabel: 'ca. 2250' },
    { skill: 19, elo: 2550, depth: 16, movetime: 1800, multiPv: 1, temp: 0, eloLabel: 'ca. 2550' },
    { skill: 20, elo: null, depth: 18, movetime: 2400, multiPv: 1, temp: 0, eloLabel: '3000+' },
  ];

  const CLS_INFO = {
    best: { sym: '★', label: 'Bester' },
    good: { sym: '✓', label: 'Gut' },
    inaccuracy: { sym: '?!', label: 'Ungenau' },
    mistake: { sym: '?', label: 'Fehler' },
    blunder: { sym: '??', label: 'Patzer' },
  };

  // --- Storage Adapter ---
  function storageGet(keys, cb) {
    try {
      if (isExtension && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(keys, (res) => cb(res || {}));
        return;
      }
      const out = {};
      for (const k of keys) {
        const raw = localStorage.getItem(k);
        if (raw) { try { out[k] = JSON.parse(raw); } catch (_) {} }
      }
      cb(out);
    } catch (_) { cb({}); }
  }

  function storageSet(obj) {
    try {
      if (isExtension && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set(obj);
        return;
      }
      for (const [k, v] of Object.entries(obj)) localStorage.setItem(k, JSON.stringify(v));
    } catch (_) {}
  }

  // --- Custom Select Component ---
  const allCustomSelects = [];

  function initCustomSelect(rootEl, { labelMap = null, onChange = () => {} } = {}) {
    const trigger = rootEl.querySelector('.cselect-trigger');
    const labelEl = rootEl.querySelector('.cselect-label');
    const listEl = rootEl.querySelector('.cselect-list');
    const options = Array.from(rootEl.querySelectorAll('.cselect-opt'));

    const api = {
      rootEl,
      getValue() { return rootEl.dataset.value || ''; },
      setValue(val) {
        const strVal = String(val);
        rootEl.dataset.value = strVal;
        let matchedText = strVal;
        for (const opt of options) {
          const active = opt.dataset.val === strVal;
          opt.classList.toggle('selected', active);
          opt.setAttribute('aria-selected', String(active));
          if (active) matchedText = (labelMap && labelMap[strVal]) || opt.querySelector('span')?.textContent || strVal;
        }
        if (labelEl) labelEl.textContent = matchedText;
      },
      close() {
        rootEl.classList.remove('open');
        listEl.classList.add('hidden');
        trigger.setAttribute('aria-expanded', 'false');
      },
      open() {
        closeAllCustomSelects(api);
        rootEl.classList.add('open');
        listEl.classList.remove('hidden');
        trigger.setAttribute('aria-expanded', 'true');
      },
    };

    trigger.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (rootEl.classList.contains('open')) api.close();
      else api.open();
    });

    for (const opt of options) {
      opt.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const nextVal = opt.dataset.val;
        const changed = nextVal !== api.getValue();
        api.setValue(nextVal);
        api.close();
        if (changed) onChange(nextVal);
      });
    }

    allCustomSelects.push(api);
    return api;
  }

  function closeAllCustomSelects(except = null) {
    for (const cs of allCustomSelects) if (cs !== except) cs.close();
  }

  // --- Boards ---
  function createFreshTranscript(startFen, site) {
    const now = Date.now();
    return {
      id: 'tr_' + now + '_' + Math.floor(Math.random() * 1000),
      site: site || 'Analyse',
      url: '',
      startedAt: now,
      updatedAt: now,
      lastMoveAt: now,
      playerSide: settings.playerSide || 'both',
      orientation,
      startFen,
      finalFen: startFen,
      resultStatus: 'Laufend',
      moves: [],
    };
  }

  function siteNameForKind(kind) {
    if (kind === 'auto') return pageSite || 'Webseite';
    if (kind === 'play') return 'Gegen Stockfish';
    return 'Analyse';
  }

  function createBoard(kind, startFen = ChessCore.START_FEN) {
    return {
      kind,
      history: [startFen],
      moves: [null],
      idx: 0,
      transcript: createFreshTranscript(startFen, siteNameForKind(kind)),
      review: null,
      // play only
      color: 'w',
      playOver: false,
      result: '',
    };
  }

  /** Rebuilds the move list (SAN/UCI) from a list of FENs, e.g. for old saved games. */
  function rebuildMovesFromHistory(fens) {
    const moves = [null];
    for (let i = 1; i < fens.length; i++) {
      const prev = ChessCore.parseFen(fens[i - 1]);
      const next = ChessCore.parseFen(fens[i]);
      let entry = null;
      if (prev && next) {
        const tr = ChessCore.inferTransition(prev, next.grid);
        if (tr && !tr.unchanged && tr.plies !== 2 && tr.matchedMove) {
          entry = { san: tr.san, uci: tr.matchedMove.uci, color: prev.turn };
        }
      }
      moves.push(entry || { san: '…', uci: '', color: prev ? prev.turn : 'w' });
    }
    return moves;
  }

  // --- State ---
  let pageDetected = false;
  let pageSite = '';
  let pageUrl = '';
  let pageIsCanvas = false;
  let pageGameEndedOnSite = false;
  let pageLearnable = false;
  let pageLearnedProfile = null;
  let pageLastCandidates = [];
  let lastPageFen = null;

  // Active move correction state (for fixing misread or missed opponent moves in "Seite" mode)
  let correctModeOpen = false;
  let correctAction = 'append'; // 'append' (missed move) | 'replace' (fix wrong last move)

  const settings = {
    playerSide: 'both',
    depth: 15,
    showLines: false,
    overlayEnabled: true,
    autoAnalyze: true,
    theme: 'light',
    sound: true,
    coords: true,
    play: { level: 5, delay: 'natural', color: 'w', hints: false },
  };

  let orientation = 'white';
  const boards = {
    auto: createBoard('auto'),
    manual: createBoard('manual'),
    play: createBoard('play'),
  };
  let mode = 'manual';
  let B = boards.manual; // active board
  let boardState = ChessCore.parseFen(ChessCore.START_FEN);
  let lastMoveSquares = [];
  let autoFellBack = false;
  let initialBootScan = true;


  let savedGames = [];
  let savedSiteProfiles = {};

  let selectedSq = null;
  let legalMovesForSelected = [];
  let editorTool = 'P';

  let currentAnalysis = null;
  let lastValidBest = null;
  let hoveredPvRank = null;
  let engineStateText = 'lädt…';
  let statusHintTimer = null;
  let toastTimer = null;

  // play state
  let engineMoveReq = null; // { id, fen, t0, delay }
  let engineMoveTimer = null;
  let hintOnce = false;
  let hintSearchId = null;
  let playHintText = '';

  // review state
  let reviewRunning = false;
  let reviewToken = 0;

  // --- DOM Refs ---
  const $ = (id) => document.getElementById(id);
  const el = {
    modeTabs: $('modeTabs'),
    engineDot: $('engineDot'),
    statusSub: $('statusSub'),
    sideSelectEl: $('sideSelect'),
    depthSelectEl: $('depthSelect'),
    themeSelectEl: $('themeSelect'),
    btnMenu: $('btnMenu'),
    popoverMenu: $('popoverMenu'),
    chkOverlay: $('chkOverlay'),
    chkShowLines: $('chkShowLines'),
    chkAutoAnalyze: $('chkAutoAnalyze'),
    chkSound: $('chkSound'),
    chkCoords: $('chkCoords'),
    btnViewCurrentTranscript: $('btnViewCurrentTranscript'),
    btnSaveGame: $('btnSaveGame'),
    savedGamesList: $('savedGamesList'),
    btnRescan: $('btnRescan'),
    btnGuidedLearnMenu: $('btnGuidedLearnMenu'),
    btnToggleCorrectMenu: $('btnToggleCorrectMenu'),
    btnReset: $('btnReset'),
    fenInput: $('fenInput'),
    btnLoadFen: $('btnLoadFen'),
    btnCopyFen: $('btnCopyFen'),
    learnedRow: $('learnedRow'),
    learnedCountText: $('learnedCountText'),
    btnClearProfiles: $('btnClearProfiles'),

    analysisCard: $('analysisCard'),
    btnGuidedLearn: $('btnGuidedLearn'),
    btnCorrectMove: $('btnCorrectMove'),
    correctStrip: $('correctStrip'),
    correctModeSeg: $('correctModeSeg'),
    correctCandidates: $('correctCandidates'),
    correctMoveInput: $('correctMoveInput'),
    btnApplyCorrect: $('btnApplyCorrect'),
    btnCloseCorrect: $('btnCloseCorrect'),
    learnStrip: $('learnStrip'),
    learnText: $('learnText'),
    btnRecalibrate: $('btnRecalibrate'),
    btnSaveProfile: $('btnSaveProfile'),
    moveTop: $('moveTop'),
    liveLock: $('liveLock'),
    bestMoveSan: $('bestMoveSan'),
    bestMoveUci: $('bestMoveUci'),
    evalScore: $('evalScore'),
    btnPlayBest: $('btnPlayBest'),
    pvList: $('pvList'),

    playCard: $('playCard'),
    oppLevelText: $('oppLevelText'),
    oppStatus: $('oppStatus'),
    thinkDots: $('thinkDots'),
    playResult: $('playResult'),
    playResultText: $('playResultText'),
    btnPlayReview: $('btnPlayReview'),
    levelRange: $('levelRange'),
    levelValue: $('levelValue'),
    delaySeg: $('delaySeg'),
    colorSeg: $('colorSeg'),
    btnNewGame: $('btnNewGame'),
    btnHint: $('btnHint'),
    btnTakeback: $('btnTakeback'),
    btnResign: $('btnResign'),
    chkPlayHints: $('chkPlayHints'),

    editorPalette: $('editorPalette'),
    paletteWhite: $('paletteWhite'),
    paletteBlack: $('paletteBlack'),
    toolErase: $('toolErase'),
    btnEditorClear: $('btnEditorClear'),
    btnEditorStart: $('btnEditorStart'),
    btnEditorDone: $('btnEditorDone'),

    evalVBar: $('evalVBar'),
    evalBarWhite: $('evalBarWhite'),
    matTop: $('matTop'),
    matBottom: $('matBottom'),
    boardShell: $('boardShell'),
    boardGrid: $('boardGrid'),
    boardArrows: $('boardArrows'),
    promoOverlay: $('promoOverlay'),
    promoDialog: $('promoDialog'),

    btnToggleTurn: $('btnToggleTurn'),
    turnSwatch: $('turnSwatch'),
    gameStatusLabel: $('gameStatusLabel'),
    btnFirst: $('btnFirst'),
    btnUndo: $('btnUndo'),
    btnRedo: $('btnRedo'),
    btnLast: $('btnLast'),
    btnFlip: $('btnFlip'),

    btnReview: $('btnReview'),
    reviewBox: $('reviewBox'),
    reviewProgress: $('reviewProgress'),
    reviewFill: $('reviewFill'),
    reviewProgressText: $('reviewProgressText'),
    btnReviewCancel: $('btnReviewCancel'),
    evalGraph: $('evalGraph'),
    reviewStats: $('reviewStats'),
    movesList: $('movesList'),

    transcriptModal: $('transcriptModal'),
    trTitle: $('trTitle'),
    trMeta: $('trMeta'),
    trDetails: $('trDetails'),
    trMoves: $('trMoves'),
    btnCloseTranscript: $('btnCloseTranscript'),
    btnCopyPgn: $('btnCopyPgn'),
    btnExportJson: $('btnExportJson'),
    btnLoadTranscriptBoard: $('btnLoadTranscriptBoard'),
    toast: $('toast'),
  };

  let sideSelect = null;
  let depthSelect = null;
  let themeSelect = null;
  let viewingTranscript = null;

  // --- Small helpers ---
  function currentFen() {
    return ChessCore.buildFen(boardState);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    clearTimeout(toastTimer);
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 2200);
  }

  function flashStatusMessage(msg) {
    clearTimeout(statusHintTimer);
    el.gameStatusLabel.textContent = msg;
    statusHintTimer = setTimeout(() => {
      el.gameStatusLabel.textContent = ChessCore.getGameStatus(boardState).label;
    }, 1800);
  }

  function isMyTurn() {
    return settings.playerSide === 'both' || boardState.turn === settings.playerSide;
  }

  // --- Fair play: no engine help during live games on websites ---
  function isAnalysisUrl(url) {
    try {
      const u = new URL(url);
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return true;
      return /\/(analysis|study|studies|editor|explorer|broadcast|opening|openings|practice|learn|lessons|puzzles?|training|tactics|play\/computer|bot)(\/|$|\?)/i.test(u.pathname + '/');
    } catch (_) {
      return false;
    }
  }

  function pageGameOver() {
    if (pageGameEndedOnSite) return true;
    const A = boards.auto;
    const parsed = ChessCore.parseFen(A.history[A.history.length - 1]);
    return !!(parsed && ChessCore.getGameStatus(parsed, A.history).over);
  }

  /** True while a real game seems to be running on the website. */
  function pageLive() {
    return pageDetected && !isAnalysisUrl(pageUrl) && !pageGameOver();
  }

  function hintsAllowed() {
    if (mode === 'editor') return false;
    if (mode === 'auto') return !pageLive();
    if (mode === 'play') return B.playOver || settings.play.hints || hintOnce;
    return true;
  }

  // --- Sounds (tiny WebAudio clicks, no files needed) ---
  let audioCtx = null;
  function playSound(kind) {
    if (!settings.sound) return;
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const now = audioCtx.currentTime;
      const tones = kind === 'capture' ? [[420, 0], [300, 0.05]] : kind === 'check' ? [[740, 0], [980, 0.06]] : kind === 'end' ? [[520, 0], [390, 0.12], [260, 0.24]] : [[560, 0]];
      for (const [freq, at] of tones) {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'triangle';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, now + at);
        gain.gain.exponentialRampToValueAtTime(0.09, now + at + 0.008);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.09);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(now + at);
        osc.stop(now + at + 0.1);
      }
    } catch (_) {}
  }

  // --- Messaging Bridge ---
  function sendToPageTab(payload) {
    if (isExtension) {
      chrome.runtime.sendMessage({ type: 'PANEL_TO_TAB', payload }).catch(() => {});
    } else if (window.parent && window.parent !== window) {
      window.parent.postMessage({ source: 'chess-assistant-panel', payload }, '*');
    }
  }

  function requestActiveBoardScan() {
    if (isExtension) {
      chrome.runtime.sendMessage({ type: 'PANEL_GET_ACTIVE_BOARD' }, (resp) => {
        if (chrome.runtime.lastError) return;
        if (resp) handleBoardStateMessage(resp);
      });
    } else if (window.parent && window.parent !== window) {
      window.parent.postMessage({ source: 'chess-assistant-panel', payload: { type: 'REQUEST_SCAN' } }, '*');
    }
  }

  // --- Transcripts ---
  function recordTranscriptMove(board, { san, uci, color, fen }) {
    const tr = board.transcript;
    const now = Date.now();
    const prevAt = tr.lastMoveAt || tr.startedAt || now;
    const lastEntry = tr.moves[tr.moves.length - 1];
    if (lastEntry && lastEntry.fen === fen && lastEntry.uci === uci) return;

    const prevBest = board === B && hintsAllowed() ? lastValidBest : null;
    tr.moves.push({
      ply: tr.moves.length + 1,
      color: color || 'w',
      san: san || uci || '?',
      uci: uci || '',
      fen,
      timestamp: now,
      elapsedMs: Math.max(0, now - prevAt),
      evalScore: prevBest ? prevBest.evalText : null,
      bestMoveSan: prevBest ? prevBest.san : null,
    });
    tr.lastMoveAt = now;
    tr.updatedAt = now;
    tr.finalFen = fen;
    if (board.kind === 'auto') {
      tr.site = pageSite || tr.site;
      if (pageUrl) tr.url = pageUrl;
    }
    tr.playerSide = board.kind === 'play' ? board.color : (settings.playerSide || 'both');
    tr.orientation = orientation;

    const parsed = ChessCore.parseFen(fen);
    const st = parsed ? ChessCore.getGameStatus(parsed) : { over: false };
    tr.resultStatus = st.over ? st.label : 'Laufend';
    if (st.over && tr.moves.length >= 2) archiveBoard(board);
  }

  function makeSlotLabel(tr) {
    const dt = new Date(tr.startedAt || Date.now());
    const dateStr = `${String(dt.getDate()).padStart(2, '0')}.${String(dt.getMonth() + 1).padStart(2, '0')}. ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
    return `${tr.site || 'Analyse'} · ${Math.ceil((tr.moves || []).length / 2)} Züge · ${dateStr}`;
  }

  function archiveBoard(board, forceNewId = false) {
    const tr = board.transcript;
    if (!tr || !tr.moves || tr.moves.length === 0) return;
    const copy = JSON.parse(JSON.stringify(tr));
    if (forceNewId) copy.id = 'tr_' + Date.now();
    copy.updatedAt = Date.now();
    const slot = {
      id: copy.id,
      label: makeSlotLabel(copy),
      fen: board.history[board.history.length - 1],
      history: board.history.slice(-MAX_PLIES),
      moves: board.moves.slice(-MAX_PLIES),
      historyIdx: Math.min(board.history.length, MAX_PLIES) - 1,
      orientation,
      transcript: copy,
    };
    const existingIdx = savedGames.findIndex((g) => g.id === slot.id);
    if (existingIdx >= 0) savedGames[existingIdx] = slot;
    else savedGames.unshift(slot);
    if (savedGames.length > 40) savedGames = savedGames.slice(0, 40);
    saveGamesList();
  }

  function formatDuration(ms) {
    const sec = Math.max(0, Math.round(ms / 1000));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
  }

  function buildPgnFromTranscript(tr) {
    const dt = new Date(tr.startedAt || Date.now());
    const pgnDate = `${dt.getFullYear()}.${String(dt.getMonth() + 1).padStart(2, '0')}.${String(dt.getDate()).padStart(2, '0')}`;
    const lines = [
      `[Event "Chess Assistant"]`,
      `[Site "${tr.url || tr.site || 'Local'}"]`,
      `[Date "${pgnDate}"]`,
      `[Result "*"]`,
    ];
    if (tr.startFen && tr.startFen !== ChessCore.START_FEN) {
      lines.push(`[SetUp "1"]`);
      lines.push(`[FEN "${tr.startFen}"]`);
    }
    lines.push('');
    const parts = [];
    for (let i = 0; i < (tr.moves || []).length; i++) {
      const m = tr.moves[i];
      const num = Math.floor(i / 2) + 1;
      const prefix = m.color === 'w' ? `${num}. ` : (i === 0 ? `${num}... ` : '');
      const commentParts = [];
      if (m.evalScore) commentParts.push(`eval ${m.evalScore}`);
      if (m.elapsedMs != null) commentParts.push(`${(m.elapsedMs / 1000).toFixed(1)}s`);
      parts.push(`${prefix}${m.san}${commentParts.length ? ` {${commentParts.join(', ')}}` : ''}`);
    }
    lines.push(parts.join(' ') + ' *');
    return lines.join('\n');
  }

  function isLiveTranscript(tr) {
    return !!tr && tr === boards.auto.transcript && pageLive();
  }

  function openTranscriptViewer(tr) {
    if (!tr) return;
    viewingTranscript = tr;
    closeAllPopovers();

    const dt = new Date(tr.startedAt || Date.now());
    const dateFmt = dt.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const totalMs = Math.max(0, (tr.updatedAt || Date.now()) - (tr.startedAt || Date.now()));
    const sideLabel = tr.playerSide === 'w' ? 'Weiß' : tr.playerSide === 'b' ? 'Schwarz' : 'Beide';

    el.trTitle.textContent = tr.site || 'Partie';
    el.trMeta.textContent = `${dateFmt} · Dauer ${formatDuration(totalMs)}`;

    el.trDetails.innerHTML = '';
    const chips = [`${tr.moves ? tr.moves.length : 0} Halbzüge`, `Seite: ${sideLabel}`, tr.resultStatus || 'Laufend'];
    if (tr.url) { try { chips.push(new URL(tr.url).hostname); } catch (_) {} }
    for (const c of chips) {
      const span = document.createElement('span');
      span.className = 'tr-chip';
      span.textContent = c;
      el.trDetails.appendChild(span);
    }

    const live = isLiveTranscript(tr);
    el.btnLoadTranscriptBoard.disabled = live;

    el.trMoves.innerHTML = '';
    const moves = tr.moves || [];
    if (moves.length === 0) {
      el.trMoves.innerHTML = '<div class="tr-empty">Noch keine Züge aufgezeichnet.</div>';
    } else {
      for (let i = 0; i < moves.length; i += 2) {
        const row = document.createElement('div');
        row.className = 'tr-row';
        const num = document.createElement('span');
        num.className = 'tr-num';
        num.textContent = `${Math.floor(i / 2) + 1}.`;
        row.appendChild(num);
        for (const [offset, m] of [[0, moves[i]], [1, moves[i + 1]]]) {
          if (!m) { row.appendChild(document.createElement('span')); continue; }
          const cell = document.createElement('button');
          cell.type = 'button';
          cell.className = 'tr-cell';
          const sec = m.elapsedMs != null ? `${(m.elapsedMs / 1000).toFixed(1)}s` : '';
          const sub = [sec, m.evalScore].filter(Boolean).join(' · ');
          cell.innerHTML = `<span class="tr-san">${escapeHtml(m.san)}</span><span class="tr-sub">${escapeHtml(sub)}</span>`;
          if (!live) {
            cell.title = `Stellung nach ${m.san} zeigen`;
            const ply = i + offset + 1;
            cell.addEventListener('click', () => {
              loadTranscriptAsManual(tr, ply);
            });
          }
          row.appendChild(cell);
        }
        el.trMoves.appendChild(row);
      }
    }
    el.transcriptModal.classList.remove('hidden');
  }

  function closeTranscriptViewer() {
    el.transcriptModal.classList.add('hidden');
  }

  function loadTranscriptAsManual(tr, ply = null) {
    if (isLiveTranscript(tr)) { showToast('Erst nach der Partie verfügbar'); return; }
    const fens = [tr.startFen || ChessCore.START_FEN, ...(tr.moves || []).map((m) => m.fen)];
    const board = createBoard('manual', fens[0]);
    board.history = fens;
    board.moves = [null, ...(tr.moves || []).map((m) => ({ san: m.san, uci: m.uci, color: m.color }))];
    board.idx = ply == null ? fens.length - 1 : Math.max(0, Math.min(ply, fens.length - 1));
    board.transcript = JSON.parse(JSON.stringify(tr));
    if (tr.orientation) orientation = tr.orientation;
    boards.manual = board;
    closeTranscriptViewer();
    closeAllPopovers();
    switchMode('manual', { force: true });
  }

  // --- Persistence ---
  function serializeBoard(b) {
    const cut = Math.max(0, b.history.length - MAX_PLIES);
    return {
      kind: b.kind,
      history: b.history.slice(cut),
      moves: b.moves.slice(cut),
      idx: Math.max(0, b.idx - cut),
      transcript: b.transcript,
      review: b.review,
      color: b.color,
      playOver: b.playOver,
      result: b.result,
    };
  }

  function reviveBoard(kind, data) {
    if (!data || !Array.isArray(data.history) || !data.history.length || !ChessCore.parseFen(data.history[0])) {
      return createBoard(kind);
    }
    const b = createBoard(kind, data.history[0]);
    b.history = data.history.filter((f) => !!ChessCore.parseFen(f));
    if (!b.history.length) return createBoard(kind);
    b.moves = Array.isArray(data.moves) && data.moves.length === b.history.length
      ? data.moves
      : rebuildMovesFromHistory(b.history);
    b.idx = Math.max(0, Math.min(data.idx | 0, b.history.length - 1));
    if (data.transcript && Array.isArray(data.transcript.moves)) b.transcript = data.transcript;
    b.review = data.review || null;
    b.color = data.color === 'b' ? 'b' : 'w';
    b.playOver = !!data.playOver;
    b.result = data.result || '';
    return b;
  }

  function saveSession() {
    storageSet({
      chessAssistantSessionV2: {
        mode: mode === 'editor' ? 'manual' : mode,
        orientation,
        boards: {
          auto: serializeBoard(boards.auto),
          manual: serializeBoard(boards.manual),
          play: serializeBoard(boards.play),
        },
        updatedAt: Date.now(),
      },
    });
  }

  function saveSettings() {
    storageSet({ chessAssistantSettingsV3: settings });
  }

  function saveGamesList() {
    storageSet({ chessAssistantSavedGamesV1: savedGames });
    renderSavedGamesList();
  }

  function saveLearnedProfiles() {
    storageSet({ savedSiteProfiles });
    renderLearnedProfilesSummary();
  }

  function loadAllPersisted(cb) {
    storageGet(
      ['chessAssistantSettingsV3', 'chessAssistantSettingsV2', 'chessAssistantSessionV2', 'chessAssistantSessionV1', 'chessAssistantSavedGamesV1', 'savedSiteProfiles'],
      (res) => {
        const s = res.chessAssistantSettingsV3 || res.chessAssistantSettingsV2;
        if (s) {
          const play = { ...settings.play, ...(s.play || {}) };
          Object.assign(settings, s);
          settings.play = play;
          delete settings.autoPlayOwn;
        }
        if (Array.isArray(res.chessAssistantSavedGamesV1)) savedGames = res.chessAssistantSavedGamesV1;
        if (res.savedSiteProfiles && typeof res.savedSiteProfiles === 'object') savedSiteProfiles = res.savedSiteProfiles;

        const sess = res.chessAssistantSessionV2;
        if (sess && sess.boards) {
          boards.auto = reviveBoard('auto', sess.boards.auto);
          boards.manual = reviveBoard('manual', sess.boards.manual);
          boards.play = reviveBoard('play', sess.boards.play);
          if (sess.orientation === 'white' || sess.orientation === 'black') orientation = sess.orientation;
          if (['auto', 'manual', 'play'].includes(sess.mode)) mode = sess.mode;
        } else if (res.chessAssistantSessionV1 && res.chessAssistantSessionV1.fen) {
          // Migrate the old single-board session into the "Analyse" board
          const old = res.chessAssistantSessionV1;
          const hist = Array.isArray(old.history) && old.history.length ? old.history : [old.fen];
          boards.manual = reviveBoard('manual', { history: hist, idx: old.historyIdx ?? hist.length - 1, transcript: old.transcript });
          if (old.orientation === 'white' || old.orientation === 'black') orientation = old.orientation;
        }
        B = boards[mode];
        syncSettingsUI();
        renderSavedGamesList();
        renderLearnedProfilesSummary();
        if (cb) cb();
      }
    );
  }

  function syncSettingsUI() {
    if (sideSelect) sideSelect.setValue(settings.playerSide || 'both');
    if (depthSelect) depthSelect.setValue(String(settings.depth));
    if (themeSelect) themeSelect.setValue(settings.theme === 'dark' ? 'dark' : 'light');
    el.chkOverlay.checked = !!settings.overlayEnabled;
    el.chkShowLines.checked = !!settings.showLines;
    el.chkAutoAnalyze.checked = !!settings.autoAnalyze;
    el.chkSound.checked = !!settings.sound;
    el.chkCoords.checked = !!settings.coords;
    el.chkPlayHints.checked = !!settings.play.hints;
    el.boardShell.classList.toggle('no-coords', !settings.coords);
    document.documentElement.setAttribute('data-theme', settings.theme === 'dark' ? 'dark' : 'light');
    renderPlaySettings();
  }

  function renderSavedGamesList() {
    el.savedGamesList.innerHTML = '';
    if (!savedGames.length) {
      el.savedGamesList.innerHTML = '<div class="saved-game-empty">Fertige Partien landen hier automatisch.</div>';
      return;
    }
    for (const g of savedGames) {
      const row = document.createElement('div');
      row.className = 'saved-game-row';

      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'saved-game-load';
      loadBtn.textContent = g.label;
      loadBtn.title = 'In „Analyse“ öffnen';
      loadBtn.addEventListener('click', () => loadSavedSlot(g));

      const viewBtn = document.createElement('button');
      viewBtn.type = 'button';
      viewBtn.className = 'saved-game-view';
      viewBtn.textContent = '≡';
      viewBtn.title = 'Transkript ansehen';
      viewBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (g.transcript) openTranscriptViewer(g.transcript);
        else loadSavedSlot(g);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'saved-game-del';
      delBtn.textContent = '×';
      delBtn.title = 'Löschen';
      delBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        savedGames = savedGames.filter((item) => item.id !== g.id);
        saveGamesList();
      });

      row.append(loadBtn, viewBtn, delBtn);
      el.savedGamesList.appendChild(row);
    }
  }

  function loadSavedSlot(g) {
    const hist = Array.isArray(g.history) && g.history.length ? g.history.slice() : [g.fen];
    const board = createBoard('manual', hist[0]);
    board.history = hist;
    board.moves = Array.isArray(g.moves) && g.moves.length === hist.length ? g.moves.slice() : rebuildMovesFromHistory(hist);
    board.idx = typeof g.historyIdx === 'number' ? Math.max(0, Math.min(g.historyIdx, hist.length - 1)) : hist.length - 1;
    if (g.transcript) board.transcript = JSON.parse(JSON.stringify(g.transcript));
    if (g.orientation) orientation = g.orientation;
    boards.manual = board;
    closeAllPopovers();
    closeTranscriptViewer();
    switchMode('manual', { force: true });
  }

  function renderLearnedProfilesSummary() {
    const count = Object.keys(savedSiteProfiles).length;
    el.learnedRow.classList.toggle('hidden', count === 0);
    el.learnedCountText.textContent = `Gelernte Seiten: ${count}`;
  }

  function updateLearnStrip() {
    const showCanvasRecal = pageDetected && mode === 'auto' && pageIsCanvas;
    const showSave = pageDetected && mode === 'auto' && pageLearnable && !!pageLearnedProfile;
    if (!showCanvasRecal && !showSave) {
      el.learnStrip.classList.add('hidden');
      return;
    }
    el.learnStrip.classList.remove('hidden');
    el.btnRecalibrate.classList.toggle('hidden', !showCanvasRecal);
    el.btnSaveProfile.classList.toggle('hidden', !showSave);
    el.learnText.textContent = showCanvasRecal && showSave
      ? 'Canvas-Brett erkannt'
      : showCanvasRecal
        ? 'Canvas-Brett wird verfolgt'
        : `Neue Seite erkannt (${pageLearnedProfile.protocol})`;
  }

  function updateStatusSub() {
    let text;
    if (mode === 'editor') text = 'Stellung aufbauen · Linksklick setzt, Rechtsklick löscht';
    else if (mode === 'auto') {
      if (!pageDetected) text = 'Kein Brett auf dieser Seite gefunden';
      else if (pageLive()) text = `${pageSite || 'Webseite'} · Live`;
      else text = `${pageSite || 'Webseite'} · ${engineStateText}`;
    } else if (mode === 'play') text = engineStateText;
    else text = `Freies Brett · ${engineStateText}`;
    el.statusSub.textContent = text;
  }

  // --- Stockfish 19 ---
  const engine = new StockfishController({
    onStatus(st) {
      engineStateText = st.state === 'ready' ? 'Stockfish 19 bereit' : st.state === 'error' ? 'Engine-Fehler' : 'Engine lädt…';
      el.engineDot.className = 'dot ' + (st.state === 'ready' ? 'ready' : st.state === 'error' ? 'error' : '');
      updateStatusSub();
    },
    onUpdate(update) {
      if (reviewRunning) return;
      if (update.fen !== currentFen()) return;

      // Stockfish searching for its own move in "Spielen": never shown to the user
      if (engineMoveReq && update.searchId === engineMoveReq.id) {
        if (update.done) {
          const chosen = pickPlayMove(update, engineMoveReq);
          scheduleEngineMove(chosen);
        }
        return;
      }
      if (!hintsAllowed()) return;

      currentAnalysis = update;
      el.engineDot.className = update.done ? 'dot ready' : 'dot thinking';
      engineStateText = update.done ? `Tiefe ${update.depth}` : `Tiefe ${update.depth}/${update.targetDepth}`;
      updateStatusSub();
      renderAnalysis();
      renderBoardArrows();
      pushPageOverlayArrows();
    },
    onError() {
      engineStateText = 'Engine-Fehler';
      updateStatusSub();
    },
  });

  function triggerAnalysis() {
    clearTimeout(engineMoveTimer);
    engineMoveReq = null;
    const fen = currentFen();
    el.fenInput.value = mode === 'auto' && pageLive() ? '' : fen;
    renderCards();

    if (reviewRunning) return;

    if (mode === 'editor') {
      engine.stop();
      clearAnalysisDisplay('Bearbeitung');
      return;
    }
    if (mode === 'play') {
      playTick();
      return;
    }
    if (mode === 'auto' && pageLive()) {
      engine.stop();
      clearAnalysisDisplay('');
      sendToPageTab({ type: 'CLEAR_OVERLAY' });
      updateStatusSub();
      return;
    }

    const status = ChessCore.getGameStatus(boardState);
    if (status.status === 'invalid' || status.over) {
      engine.stop();
      clearAnalysisDisplay(status.label);
      sendToPageTab({ type: 'CLEAR_OVERLAY' });
      return;
    }
    if (!settings.autoAnalyze) {
      engine.stop();
      clearAnalysisDisplay('pausiert');
      return;
    }

    currentAnalysis = null;
    if (lastValidBest && lastValidBest.fen !== fen) lastValidBest = null;
    renderBoardArrows();

    if (!isMyTurn()) {
      el.bestMoveSan.textContent = '…';
      el.bestMoveUci.textContent = 'Gegner am Zug';
      el.btnPlayBest.disabled = true;
      sendToPageTab({ type: 'CLEAR_OVERLAY' });
      engine.analyze(fen, { depth: Math.min(12, settings.depth), multiPv: 1 });
      return;
    }

    el.bestMoveSan.textContent = '…';
    el.bestMoveUci.textContent = 'berechne';
    el.btnPlayBest.disabled = !lastValidBest;
    engine.analyze(fen, { depth: settings.depth, multiPv: settings.showLines ? 3 : 1 });
  }

  function clearAnalysisDisplay(label) {
    currentAnalysis = null;
    lastValidBest = null;
    playHintText = '';
    el.bestMoveSan.textContent = '—';
    el.bestMoveUci.textContent = label || '';
    el.btnPlayBest.disabled = true;
    el.pvList.innerHTML = '';
    setEvalBar(null);
    renderBoardArrows();
  }

  function setEvalBar(line) {
    el.evalVBar.classList.toggle('flipped', orientation === 'black');
    if (!line) {
      el.evalVBar.classList.add('off');
      el.evalBarWhite.style.height = '50%';
      el.evalScore.textContent = '–';
      return;
    }
    el.evalVBar.classList.remove('off');
    el.evalBarWhite.style.height = `${evalToWhitePercent(line.scoreType, line.scoreWhite).toFixed(1)}%`;
    el.evalScore.textContent = formatEval(line.scoreType, line.scoreWhite);
  }

  function pushPageOverlayArrows() {
    if (
      !pageDetected ||
      mode !== 'auto' ||
      pageLive() ||
      !settings.overlayEnabled ||
      !isMyTurn() ||
      !currentAnalysis ||
      !currentAnalysis.lines.length ||
      B.idx !== B.history.length - 1
    ) {
      sendToPageTab({ type: 'CLEAR_OVERLAY' });
      return;
    }
    const maxArrows = settings.showLines ? 3 : 1;
    const moves = currentAnalysis.lines.slice(0, maxArrows).map((l, idx) => ({ uci: l.pv[0], rank: idx + 1 }));
    sendToPageTab({ type: 'UPDATE_OVERLAY', enabled: settings.overlayEnabled, moves });
  }

  // --- Play against Stockfish ---
  function computeThinkDelay() {
    const r = Math.random();
    switch (settings.play.delay) {
      case 'instant': return 0;
      case 'short': return 350 + r * 450;
      case 'slow': return 2500 + r * 3000;
      default: {
        const legal = ChessCore.generateLegalMoves(boardState).length;
        if (legal <= 1) return 350;
        const ply = B.idx;
        const base = ply < 10 ? 450 + r * 900 : 900 + r * 2300;
        const complexity = Math.max(0.6, Math.min(1.6, legal / 30));
        return base * complexity;
      }
    }
  }

  function setThinking(on) {
    el.thinkDots.classList.toggle('hidden', !on);
  }

  function pickPlayMove(update, req) {
    const lines = update.lines || [];
    if (lines.length <= 1) return update.bestMove || (lines[0] && lines[0].pv[0]) || null;

    // In the first 4 plies (opening), mix among nearly equal top lines so games have rich opening variety
    const topScore = lines[0].scoreType === 'mate' ? (lines[0].scoreRaw > 0 ? 9000 : -9000) : lines[0].scoreRaw;
    const temp = req.openingVariety ? 35 : (req.temp || 0);
    if (temp <= 0) return update.bestMove || lines[0].pv[0];

    const weights = lines.map((l) => {
      const sc = l.scoreType === 'mate' ? (l.scoreRaw > 0 ? 9000 : -9000) : l.scoreRaw;
      const diff = Math.max(-450, Math.min(0, sc - topScore));
      // Never deliberately drop mate-in-1 when opening variety is active
      if (req.openingVariety && diff < -65) return 0;
      return Math.exp(diff / temp);
    });
    const sum = weights.reduce((a, b) => a + b, 0);
    if (sum <= 0) return update.bestMove || lines[0].pv[0];
    let r = Math.random() * sum;
    for (let i = 0; i < lines.length; i++) {
      r -= weights[i];
      if (r <= 0 && lines[i].pv[0]) return lines[i].pv[0];
    }
    return update.bestMove || lines[0].pv[0];
  }

  function playTick() {
    clearTimeout(engineMoveTimer);
    engineMoveReq = null;
    const st = ChessCore.getGameStatus(boardState, B.history.slice(0, B.idx + 1));
    const atEnd = B.idx === B.history.length - 1;

    if (!B.playOver && st.over && atEnd) finishPlay(st);

    if (B.playOver || st.over || st.status === 'invalid') {
      engine.stop();
      setThinking(false);
      if (B.playOver) analyzeCurrent();
      else clearAnalysisDisplay(st.label);
      renderPlayCard();
      return;
    }
    if (!atEnd) {
      engine.stop();
      setThinking(false);
      clearAnalysisDisplay('');
      renderPlayCard();
      return;
    }

    if (boardState.turn !== B.color) {
      // Stockfish to move
      setThinking(true);
      clearAnalysisDisplay('');
      const lvl = LEVELS[settings.play.level] || LEVELS[5];
      const fen = currentFen();
      const openingVariety = B.idx < 4 && settings.play.level < 10;
      const multiPv = openingVariety ? Math.max(3, lvl.multiPv || 1) : (lvl.multiPv || 1);
      const id = engine.analyze(fen, {
        depth: lvl.depth,
        multiPv,
        skill: lvl.skill,
        elo: lvl.elo,
        movetime: lvl.movetime || 1500,
      });
      engineMoveReq = {
        id,
        fen,
        t0: Date.now(),
        delay: computeThinkDelay(),
        temp: lvl.temp || 0,
        openingVariety,
      };
    } else {
      setThinking(false);
      if (settings.play.hints || hintOnce) analyzeCurrent();
      else {
        engine.stop();
        clearAnalysisDisplay('');
      }
    }
    renderPlayCard();
  }

  function analyzeCurrent() {
    currentAnalysis = null;
    const st = ChessCore.getGameStatus(boardState);
    if (st.over || st.status === 'invalid') { clearAnalysisDisplay(st.label); return; }
    hintSearchId = engine.analyze(currentFen(), { depth: settings.depth, multiPv: settings.showLines ? 3 : 1 });
  }

  function scheduleEngineMove(uci) {
    const req = engineMoveReq;
    if (!req || !uci) return;
    const wait = Math.max(0, req.delay - (Date.now() - req.t0));
    clearTimeout(engineMoveTimer);
    engineMoveTimer = setTimeout(() => {
      if (mode !== 'play' || currentFen() !== req.fen || engineMoveReq !== req) return;
      engineMoveReq = null;
      setThinking(false);
      playUciMove(uci, { byEngine: true });
    }, wait);
  }

  function finishPlay(st, resignText = null) {
    B.playOver = true;
    if (resignText) B.result = resignText;
    else if (st.status === 'checkmate') B.result = st.winner === B.color ? 'Du hast gewonnen! Schachmatt.' : 'Stockfish gewinnt – Schachmatt.';
    else B.result = st.label;
    B.transcript.resultStatus = B.result;
    if (B.transcript.moves.length >= 2) archiveBoard(B);
    playSound('end');
  }

  function startNewPlayGame() {
    let color = settings.play.color;
    if (color === 'random') color = Math.random() < 0.5 ? 'w' : 'b';
    const board = createBoard('play');
    board.color = color;
    board.transcript.playerSide = color;
    if (boards.play.transcript.moves.length >= 2 && !boards.play.playOver) archiveBoard(boards.play);
    boards.play = board;
    B = board;
    orientation = color === 'w' ? 'white' : 'black';
    hintOnce = false;
    syncFromBoard();
    renderAll();
    saveSession();
    triggerAnalysis();
  }

  function renderPlaySettings() {
    const lvl = settings.play.level;
    el.levelRange.value = String(lvl);
    el.levelRange.style.setProperty('--fill', `${((lvl - 1) / 9) * 100}%`);
    el.levelValue.textContent = (LEVELS[lvl] || LEVELS[5]).eloLabel;
    el.oppLevelText.textContent = `Stufe ${lvl}`;
    for (const b of el.delaySeg.querySelectorAll('button')) b.classList.toggle('active', b.dataset.val === settings.play.delay);
    for (const b of el.colorSeg.querySelectorAll('button')) b.classList.toggle('active', b.dataset.val === settings.play.color);
  }

  function renderPlayCard() {
    if (mode !== 'play') return;
    const st = ChessCore.getGameStatus(boardState);
    const atEnd = B.idx === B.history.length - 1;
    let sub;
    if (B.playOver) sub = 'Partie beendet';
    else if (!atEnd) sub = 'Du schaust dir einen alten Zug an';
    else if (st.over) sub = st.label;
    else if (boardState.turn === B.color) {
      sub = st.status === 'check' ? 'Du stehst im Schach!' : 'Du bist am Zug';
      if (playHintText && hintsAllowed()) sub += ` · Tipp: ${playHintText}`;
    }
    else sub = 'Stockfish denkt nach…';
    el.oppStatus.textContent = sub;
    el.playResult.classList.toggle('hidden', !B.playOver);
    el.playResultText.textContent = B.result || 'Partie vorbei';
    el.btnResign.disabled = B.playOver || B.history.length < 2;
    el.btnHint.disabled = B.playOver || boardState.turn !== B.color || !atEnd;
    el.btnTakeback.disabled = B.history.length < 2;
  }

  // --- Modes ---
  function snapshotIntoBoard() {
    // Turn toggles and similar edits change boardState directly; keep the board in sync.
    if (mode === 'editor') return;
    const fen = currentFen();
    if (B.history[B.idx] !== fen && ChessCore.parseFen(fen)) B.history[B.idx] = fen;
  }

  function syncFromBoard() {
    const parsed = ChessCore.parseFen(B.history[B.idx]) || ChessCore.parseFen(ChessCore.START_FEN);
    boardState = parsed;
    const mv = B.moves[B.idx];
    lastMoveSquares = mv && mv.uci && mv.uci.length >= 4 ? [mv.uci.slice(0, 2), mv.uci.slice(2, 4)] : [];
    selectedSq = null;
    legalMovesForSelected = [];
  }

  function switchMode(newMode, { force = false } = {}) {
    if (newMode === mode && !force) return;
    cancelReview();
    clearTimeout(engineMoveTimer);
    engineMoveReq = null;
    hintOnce = false;
    setThinking(false);
    el.promoOverlay.classList.add('hidden');
    snapshotIntoBoard();

    const prevMode = mode;
    mode = newMode;
    if (newMode === 'editor') {
      // Edit a copy of whatever is on the board right now
      boardState = ChessCore.parseFen(currentFen()) || ChessCore.parseFen(ChessCore.START_FEN);
      if (prevMode === 'auto' && pageLive()) boardState = ChessCore.parseFen(ChessCore.START_FEN);
      lastMoveSquares = [];
      selectedSq = null;
      legalMovesForSelected = [];
    } else {
      B = boards[newMode];
      if (newMode === 'play') orientation = B.color === 'b' ? 'black' : 'white';
      syncFromBoard();
    }
    if (newMode !== 'auto') sendToPageTab({ type: 'CLEAR_OVERLAY' });
    if (newMode === 'auto') requestActiveBoardScan();

    renderAll();
    saveSession();
    triggerAnalysis();
  }

  function handleBoardStateMessage(msg) {
    if (!msg || msg.type !== 'BOARD_STATE') return;
    const wasInitialBoot = initialBootScan;
    initialBootScan = false;

    pageDetected = !!msg.detected;
    pageSite = msg.site || '';
    pageUrl = msg.url || pageUrl;
    pageIsCanvas = !!msg.isCanvas;
    pageGameEndedOnSite = !!msg.gameOverOnSite;
    pageLearnable = !!msg.learnable;
    pageLearnedProfile = msg.learnedProfile || null;
    if (Array.isArray(msg.candidates)) pageLastCandidates = msg.candidates;
    if (msg.fromSavedProfile && msg.learnedProfile && msg.learnedProfile.hostname) {
      savedSiteProfiles[msg.learnedProfile.hostname.toLowerCase()] = msg.learnedProfile;
      renderLearnedProfilesSummary();
    }

    if (pageDetected && msg.fen && ChessCore.parseFen(msg.fen)) {
      const isNewFen = msg.fen !== lastPageFen;
      lastPageFen = msg.fen;
      if (settings.playerSide === 'both' && msg.orientation && mode === 'auto') orientation = msg.orientation;

      if (isNewFen) applyPageFen(msg);

      if (mode !== 'auto' && (autoFellBack || (wasInitialBoot && mode === 'manual'))) {
        autoFellBack = false;
        switchMode('auto');
        return;
      }

      if (mode === 'auto') {
        B = boards.auto;
        syncFromBoard();
        if (msg.lastMove && B.idx === B.history.length - 1) lastMoveSquares = [msg.lastMove.from, msg.lastMove.to];
        renderAll();
        saveSession();
        if (isNewFen || !currentAnalysis) {
          if (isNewFen) playSoundForPly(B.idx);
          triggerAnalysis();
        } else {
          pushPageOverlayArrows();
        }
      }
    } else if (!pageDetected && mode === 'auto' && wasInitialBoot) {
      autoFellBack = true;
      switchMode('manual');
      return;
    }

    updateStatusSub();
    updateLearnStrip();
    renderCards();
  }

  /** Adds the page's new position (and the move(s) that led to it) to the "Seite" board. */
  function applyPageFen(msg) {
    let A = boards.auto;
    const fen = msg.fen;
    const targetBoardPart = fen.split(' ')[0];
    const isBackToStart = targetBoardPart === START_BOARD;
    const last = A.history[A.history.length - 1];

    // If user is scrubbing backward/forward on an analysis board, jump to existing ply instead of wiping history!
    const existingIdx = A.history.findIndex((h) => h.split(' ')[0] === targetBoardPart);
    if (existingIdx >= 0 && existingIdx < A.history.length - 1 && isAnalysisUrl(pageUrl)) {
      A.idx = existingIdx;
      return;
    }

    const recorded = Array.isArray(msg.recordedMoves) ? msg.recordedMoves : [];
    // If this update came from user's explicit Move Correction (replace wrong last move),
    // cleanly replace the last ply in A.history & transcript instead of resetting!
    if (recorded.length === 1 && recorded[0].corrected && recorded[0].replace && A.history.length >= 2) {
      const rm = recorded[0];
      A.history[A.history.length - 1] = rm.fen;
      A.moves[A.moves.length - 1] = { san: rm.san || rm.uci, uci: rm.uci || '', color: rm.color || 'w' };
      if (A.transcript && Array.isArray(A.transcript.moves) && A.transcript.moves.length >= 1) {
        A.transcript.moves.pop();
      }
      recordTranscriptMove(A, rm);
      A.idx = A.history.length - 1;
      return;
    }

    // Accept 1-ply OR 2-ply (instant bot reply!) continuation from last known position
    let connects = false;
    if (recorded.length && recorded[0].fen) {
      const prev = ChessCore.parseFen(last);
      const after = ChessCore.parseFen(recorded[0].fen);
      const tr = prev && after ? ChessCore.inferTransition(prev, after.grid) : null;
      connects = !!(tr && !tr.unchanged);
    } else if (last) {
      const prev = ChessCore.parseFen(last);
      const after = ChessCore.parseFen(fen);
      const tr = prev && after ? ChessCore.inferTransition(prev, after.grid) : null;
      if (tr && !tr.unchanged) {
        connects = true;
        if (tr.plies === 2 && tr.prevMove) {
          const mid = ChessCore.applyMoveRaw(prev, tr.prevMove);
          recorded.push({ san: ChessCore.moveToSan(prev, tr.prevMove), uci: tr.prevMove.uci, color: prev.turn, fen: ChessCore.buildFen(mid) });
        }
        if (tr.matchedMove) {
          recorded.push({ san: tr.san, uci: tr.matchedMove.uci, color: ChessCore.oppositeColor(tr.nextState.turn), fen });
        }
      }
    }

    if ((isBackToStart && A.history.length > 1) || (recorded.length && !connects && last.split(' ')[0] !== targetBoardPart)) {
      if (A.transcript.moves.length >= 2) archiveBoard(A);
      A = createBoard('auto', fen);
      A.transcript.url = pageUrl;
      boards.auto = A;
      return;
    }

    if (recorded.length) {
      for (const rm of recorded) {
        if (!rm.fen || A.history[A.history.length - 1] === rm.fen) continue;
        A.history.push(rm.fen);
        A.moves.push({ san: rm.san || rm.uci || '…', uci: rm.uci || '', color: rm.color || 'w' });
        recordTranscriptMove(A, rm);
      }
      const tail = A.history[A.history.length - 1];
      if (tail !== fen) {
        // Same pieces but different side-to-move/counters: keep the page's exact FEN
        if (tail.split(' ')[0] === fen.split(' ')[0]) A.history[A.history.length - 1] = fen;
        else { A.history.push(fen); A.moves.push({ san: '…', uci: '', color: 'w' }); }
      }
    } else if (last !== fen) {
      if (last.split(' ')[0] === fen.split(' ')[0]) {
        A.history[A.history.length - 1] = fen;
      } else {
        // Position jumped (e.g. opened mid-game): start a new record from here
        if (A.transcript.moves.length >= 2) archiveBoard(A);
        A = createBoard('auto', fen);
        A.transcript.url = pageUrl;
        boards.auto = A;
        return;
      }
    }
    if (A.history.length > MAX_PLIES) {
      const cut = A.history.length - MAX_PLIES;
      A.history = A.history.slice(cut);
      A.moves = A.moves.slice(cut);
      A.moves[0] = null;
    }
    A.idx = A.history.length - 1;
    if (A.transcript.moves.length === 0) {
      A.transcript.site = pageSite || 'Webseite';
      A.transcript.url = pageUrl || '';
    }
  }

  // --- Analysis rendering ---
  function renderAnalysis() {
    if (!currentAnalysis || !currentAnalysis.lines || !currentAnalysis.lines.length) return;
    const fen = currentAnalysis.fen;
    const top = currentAnalysis.lines[0];
    const evalText = formatEval(top.scoreType, top.scoreWhite);
    setEvalBar(top);

    if (mode === 'play' && !B.playOver && boardState.turn !== B.color) return;

    if (!isMyTurn() && mode !== 'play') {
      el.bestMoveSan.textContent = '—';
      el.bestMoveUci.textContent = 'Gegner am Zug';
      el.btnPlayBest.disabled = true;
      el.pvList.innerHTML = '';
      return;
    }

    const bestUci = currentAnalysis.bestMove || top.pv[0];
    if (bestUci) {
      const san = ChessCore.uciToSan(fen, bestUci);
      lastValidBest = { fen, uci: bestUci, san: san || bestUci, evalText };
      el.bestMoveSan.textContent = san || bestUci;
      el.bestMoveUci.textContent = `${bestUci.slice(0, 2)} → ${bestUci.slice(2, 4)}${bestUci[4] ? ' =' + bestUci[4].toUpperCase() : ''}`;
      el.btnPlayBest.disabled = false;
      if (mode === 'play') {
        playHintText = `${san || bestUci} (${evalText})`;
        renderPlayCard();
      }
    }

    el.pvList.classList.toggle('hidden', !settings.showLines || mode === 'play');
    if (!settings.showLines) { el.pvList.innerHTML = ''; return; }

    el.pvList.innerHTML = '';
    for (const line of currentAnalysis.lines.slice(0, 3)) {
      const row = document.createElement('div');
      row.className = 'pv-item';
      const sanList = ChessCore.pvUciToSanList(fen, line.pv, 6);
      const firstSan = sanList[0] || line.pv[0] || '';
      const restSan = sanList.slice(1).join(' ');
      row.innerHTML = `
        <span class="pv-rank r${line.multipv}">${line.multipv}</span>
        <span class="pv-eval">${escapeHtml(formatEval(line.scoreType, line.scoreWhite))}</span>
        <span class="pv-moves"><strong>${escapeHtml(firstSan)}</strong> ${escapeHtml(restSan)}</span>
      `;
      row.addEventListener('mouseenter', () => { hoveredPvRank = line.multipv; renderBoardArrows(); });
      row.addEventListener('mouseleave', () => { hoveredPvRank = null; renderBoardArrows(); });
      row.addEventListener('click', () => { if (line.pv[0]) playUciMove(line.pv[0]); });
      el.pvList.appendChild(row);
    }
  }

  function renderCards() {
    for (const t of el.modeTabs.querySelectorAll('.tab')) {
      t.classList.toggle('active', t.dataset.mode === mode);
      if (t.dataset.mode === 'auto') t.classList.toggle('has-board', pageDetected);
    }
    const live = mode === 'auto' && pageLive();
    el.analysisCard.classList.toggle('hidden', mode === 'play');
    el.playCard.classList.toggle('hidden', mode !== 'play');
    el.editorPalette.classList.toggle('hidden', mode !== 'editor');
    el.liveLock.classList.toggle('hidden', !live);
    el.moveTop.classList.toggle('hidden', live || mode === 'editor');
    el.pvList.classList.toggle('hidden', live || mode === 'editor' || !settings.showLines);
    el.btnToggleTurn.disabled = mode === 'play' || (live && !correctModeOpen);
    if (el.btnGuidedLearn) el.btnGuidedLearn.classList.toggle('hidden', mode !== 'auto');
    if (el.btnCorrectMove) el.btnCorrectMove.classList.toggle('hidden', !(mode === 'auto' && pageDetected));
    if (el.correctStrip) el.correctStrip.classList.toggle('hidden', !(mode === 'auto' && pageDetected && correctModeOpen));
    renderCorrectCandidates();

    const canReview = !live && mode !== 'editor' && !(mode === 'play' && !B.playOver);
    el.btnReview.classList.toggle('hidden', !canReview || reviewRunning);
    const validReview = reviewIsValid();
    el.btnReview.textContent = validReview ? 'Neu auswerten' : 'Partie auswerten';
    el.reviewBox.classList.toggle('hidden', mode === 'editor' || !(reviewRunning || (validReview && !live)));
    updateStatusSub();
    if (mode === 'play') renderPlayCard();
  }

  function renderAll() {
    renderCards();
    renderBoard();
    renderMovesList();
    renderReview();
    updateControls();
    updateLearnStrip();
  }

  // --- Board & arrows ---
  function currentPlyClass() {
    if (!reviewIsValid() || mode === 'editor') return null;
    return B.review.cls[B.idx] || null;
  }

  function renderBoard() {
    el.boardGrid.innerHTML = '';
    const checkKingPos = ChessCore.isInCheck(boardState.grid, boardState.turn)
      ? ChessCore.findKing(boardState.grid, boardState.turn)
      : null;
    const legalTargets = new Map();
    for (const mv of legalMovesForSelected) legalTargets.set(mv.to, mv);
    const markCls = currentPlyClass();
    const markSq = markCls && lastMoveSquares[1];

    for (let vr = 0; vr < 8; vr++) {
      for (let vc = 0; vc < 8; vc++) {
        const r = orientation === 'white' ? vr : 7 - vr;
        const c = orientation === 'white' ? vc : 7 - vc;
        const sq = ChessCore.rowColToSq(r, c);
        const isLight = (r + c) % 2 === 0;
        const piece = boardState.grid[r][c];

        const sqEl = document.createElement('div');
        sqEl.className = `sq ${isLight ? 'light' : 'dark'}`;
        sqEl.dataset.sq = sq;
        if (lastMoveSquares.includes(sq)) sqEl.classList.add('last-move');
        if (selectedSq === sq) sqEl.classList.add('selected');
        if (checkKingPos && checkKingPos[0] === r && checkKingPos[1] === c) sqEl.classList.add('in-check');
        if (legalTargets.has(sq)) sqEl.classList.add(piece ? 'legal-capture' : 'legal-dot');

        if (vc === 0) {
          const rankLbl = document.createElement('span');
          rankLbl.className = 'sq-coord-rank';
          rankLbl.textContent = String(8 - r);
          sqEl.appendChild(rankLbl);
        }
        if (vr === 7) {
          const fileLbl = document.createElement('span');
          fileLbl.className = 'sq-coord-file';
          fileLbl.textContent = ChessCore.FILES[c];
          sqEl.appendChild(fileLbl);
        }
        if (piece && PIECE_SVGS[piece]) {
          const pw = document.createElement('div');
          pw.className = 'piece-wrap';
          pw.innerHTML = PIECE_SVGS[piece];
          sqEl.appendChild(pw);
        }
        if (markSq === sq && CLS_INFO[markCls]) {
          const badge = document.createElement('span');
          badge.className = `sq-mark cls-${markCls}`;
          badge.textContent = CLS_INFO[markCls].sym;
          sqEl.appendChild(badge);
        }

        sqEl.addEventListener('pointerdown', (ev) => onSquarePointerDown(ev, sq));
        sqEl.addEventListener('contextmenu', (ev) => {
          if (mode === 'editor') {
            ev.preventDefault();
            eraseEditorSquare(sq);
          }
        });
        el.boardGrid.appendChild(sqEl);
      }
    }

    renderBoardArrows();
    renderMaterialBars();
    el.gameStatusLabel.textContent = ChessCore.getGameStatus(boardState, B.history.slice(0, B.idx + 1)).label;
    el.evalVBar.classList.toggle('flipped', orientation === 'black');
  }

  function renderMaterialBars() {
    if (!el.matTop || !el.matBottom) return;
    if (mode === 'editor') {
      el.matTop.classList.add('hidden');
      el.matBottom.classList.add('hidden');
      return;
    }
    const mat = ChessCore.getCapturedMaterial(boardState.grid);
    const hasAny = mat.byWhite.length > 0 || mat.byBlack.length > 0;
    el.matTop.classList.toggle('hidden', !hasAny);
    el.matBottom.classList.toggle('hidden', !hasAny);
    if (!hasAny) return;

    const fill = (container, pieces, adv) => {
      const icons = pieces.map((p) => `<span class="mat-piece">${PIECE_SVGS[p] || ''}</span>`).join('');
      const badge = adv > 0 ? `<span class="mat-adv">+${adv}</span>` : '';
      container.innerHTML = `<span class="mat-pieces">${icons}</span>${badge}`;
    };

    if (orientation === 'white') {
      fill(el.matTop, mat.byBlack, -mat.diff);
      fill(el.matBottom, mat.byWhite, mat.diff);
    } else {
      fill(el.matTop, mat.byWhite, mat.diff);
      fill(el.matBottom, mat.byBlack, -mat.diff);
    }
  }

  function sqToSvgCenter(sq) {
    const rc = ChessCore.sqToRowCol(sq);
    if (!rc) return null;
    const vr = orientation === 'white' ? rc[0] : 7 - rc[0];
    const vc = orientation === 'white' ? rc[1] : 7 - rc[1];
    return { x: vc * 100 + 50, y: vr * 100 + 50 };
  }

  function drawSvgArrow(svg, fromSq, toSq, color, opacity, width) {
    const p1 = sqToSvgCenter(fromSq), p2 = sqToSvgCenter(toSq);
    if (!p1 || !p2) return;
    const dx = p2.x - p1.x, dy = p2.y - p1.y, len = Math.hypot(dx, dy);
    if (len < 1) return;
    const ux = dx / len, uy = dy / len, px = -uy, py = ux;
    const sx = p1.x + ux * 16, sy = p1.y + uy * 16;
    const bx = p2.x - ux * 34, by = p2.y - uy * 34;
    const hw = width * 1.9, hs = width / 2;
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
    poly.setAttribute('stroke-opacity', String(Math.min(0.4, opacity)));
    poly.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(poly);
  }

  function renderBoardArrows() {
    while (el.boardArrows.firstChild) el.boardArrows.removeChild(el.boardArrows.firstChild);
    if (mode === 'editor' || !hintsAllowed() || !currentAnalysis || !currentAnalysis.lines.length) return;
    if (currentAnalysis.fen !== currentFen()) return;
    if (mode !== 'play' && !isMyTurn()) return;
    if (mode === 'play' && !B.playOver && boardState.turn !== B.color) return;

    const styles = [
      { color: '#C96442', opacity: 0.88, width: 16 },
      { color: '#5B7387', opacity: 0.56, width: 12 },
      { color: '#B5883E', opacity: 0.44, width: 10 },
    ];
    const maxLines = settings.showLines && mode !== 'play' ? 3 : 1;
    const lines = currentAnalysis.lines.slice(0, maxLines);

    if (hoveredPvRank) {
      const target = lines.find((l) => l.multipv === hoveredPvRank);
      if (target && target.pv[0] && target.pv[0].length >= 4) {
        const st = styles[target.multipv - 1] || styles[0];
        drawSvgArrow(el.boardArrows, target.pv[0].slice(0, 2), target.pv[0].slice(2, 4), st.color, 0.94, 17);
      }
      return;
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l.pv[0] || l.pv[0].length < 4) continue;
      const st = styles[i] || styles[0];
      drawSvgArrow(el.boardArrows, l.pv[0].slice(0, 2), l.pv[0].slice(2, 4), st.color, st.opacity, st.width);
    }
  }

  // --- Move list ---
  function renderMovesList() {
    const list = el.movesList;
    list.innerHTML = '';
    if (mode === 'editor') {
      list.innerHTML = '<div class="moves-empty">Im Aufbau-Modus gibt es keine Züge.</div>';
      return;
    }
    if (B.history.length <= 1) {
      list.innerHTML = `<div class="moves-empty">${mode === 'play' ? 'Mach deinen ersten Zug – oder starte ein neues Spiel.' : 'Noch keine Züge.'}</div>`;
      return;
    }
    const review = reviewIsValid() ? B.review : null;
    const startTurn = (ChessCore.parseFen(B.history[0]) || { turn: 'w' }).turn;
    const startNum = (ChessCore.parseFen(B.history[0]) || { fullmove: 1 }).fullmove || 1;
    let num = startNum;
    let col = startTurn === 'b' ? 1 : 0;

    const addNum = () => {
      const n = document.createElement('span');
      n.className = 'mv-num';
      n.textContent = `${num}.`;
      list.appendChild(n);
    };
    if (col === 1) {
      addNum();
      const filler = document.createElement('span');
      filler.className = 'mv-num';
      filler.textContent = '…';
      list.appendChild(filler);
    }
    let currentEl = null;
    for (let i = 1; i < B.history.length; i++) {
      const mv = B.moves[i] || { san: '…' };
      if (col === 0) addNum();
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mv' + (i === B.idx ? ' current' : '');
      const cls = review ? review.cls[i] : null;
      const tag = cls && cls !== 'good' ? `<span class="mv-tag cls-${cls}">${CLS_INFO[cls].sym}</span>` : '';
      btn.innerHTML = `<span>${escapeHtml(mv.san)}</span>${tag}`;
      if (cls) btn.title = CLS_INFO[cls].label;
      btn.addEventListener('click', () => goToPly(i));
      list.appendChild(btn);
      if (i === B.idx) currentEl = btn;
      col = 1 - col;
      if (col === 0) num++;
    }
    if (currentEl) {
      const top = currentEl.offsetTop - list.offsetTop;
      if (top < list.scrollTop || top > list.scrollTop + list.clientHeight - 24) list.scrollTop = Math.max(0, top - 40);
    } else if (B.idx === 0) {
      list.scrollTop = 0;
    }
  }

  function goToPly(i) {
    if (mode === 'editor') return;
    const target = Math.max(0, Math.min(i, B.history.length - 1));
    if (target === B.idx) return;
    snapshotIntoBoard();
    B.idx = target;
    syncFromBoard();
    renderAll();
    saveSession();
    playSoundForPly(target);
    if (!reviewRunning) triggerAnalysis();
  }

  function playSoundForPly(i) {
    const mv = B.moves[i];
    if (!mv) return;
    if (/#|\+/.test(mv.san || '')) playSound('check');
    else if (/x/.test(mv.san || '')) playSound('capture');
    else playSound('move');
  }

  // --- Game review ---
  function winPct(cp) {
    const c = Math.max(-1500, Math.min(1500, cp));
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * c)) - 1);
  }

  function lineToCp(line) {
    if (!line) return 0;
    if (line.scoreType === 'mate') {
      if (line.scoreWhite > 0) return 10000 - line.scoreWhite * 10;
      if (line.scoreWhite < 0) return -10000 - line.scoreWhite * 10;
      return 0;
    }
    return line.scoreWhite;
  }

  function reviewIsValid() {
    const r = B && B.review;
    if (!r || !Array.isArray(r.fens) || r.fens.length < 2) return false;
    if (r.fens.length > B.history.length) return false;
    for (let i = 0; i < r.fens.length; i++) if (r.fens[i] !== B.history[i]) return false;
    return true;
  }

  function cancelReview() {
    if (!reviewRunning) return;
    reviewToken++;
    reviewRunning = false;
    engine.stop();
    el.reviewProgress.classList.add('hidden');
  }

  async function runReview() {
    if (mode === 'auto' && pageLive()) { showToast('Erst nach der Partie verfügbar'); return; }
    if (mode === 'editor') return;
    snapshotIntoBoard();
    const board = B;
    const fens = board.history.slice();
    if (fens.length < 2) { showToast('Noch keine Züge zum Auswerten'); return; }

    clearTimeout(engineMoveTimer);
    engineMoveReq = null;
    const token = ++reviewToken;
    reviewRunning = true;
    engine.stop();
    el.reviewProgress.classList.remove('hidden');
    renderCards();

    const evals = [];
    const bests = [];
    for (let i = 0; i < fens.length; i++) {
      el.reviewFill.style.width = `${(i / fens.length) * 100}%`;
      el.reviewProgressText.textContent = `${i} / ${fens.length - 1}`;
      const state = ChessCore.parseFen(fens[i]);
      const st = state ? ChessCore.getGameStatus(state) : { over: false };
      if (st.over) {
        evals[i] = st.status === 'checkmate' ? (st.winner === 'w' ? 10000 : -10000) : 0;
        bests[i] = null;
        continue;
      }
      const res = await engine.evaluate(fens[i], { depth: REVIEW_DEPTH });
      if (token !== reviewToken) return;
      evals[i] = res && res.lines.length ? lineToCp(res.lines[0]) : (evals[i - 1] || 0);
      bests[i] = res ? res.bestMove : null;
    }
    if (token !== reviewToken) return;

    const cls = [null];
    const accs = { w: [], b: [] };
    const counts = { w: {}, b: {} };
    for (let i = 1; i < fens.length; i++) {
      const mv = board.moves[i];
      const prev = ChessCore.parseFen(fens[i - 1]);
      const mover = (mv && mv.color) || (prev ? prev.turn : 'w');
      const before = mover === 'w' ? winPct(evals[i - 1]) : 100 - winPct(evals[i - 1]);
      const after = mover === 'w' ? winPct(evals[i]) : 100 - winPct(evals[i]);
      const loss = Math.max(0, before - after);
      if (!mv || !mv.uci) { cls.push(null); continue; }
      let c;
      if (bests[i - 1] && mv.uci === bests[i - 1]) c = 'best';
      else if (loss < 10) c = 'good';
      else if (loss < 20) c = 'inaccuracy';
      else if (loss < 30) c = 'mistake';
      else c = 'blunder';
      cls.push(c);
      accs[mover].push(Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669)));
      counts[mover][c] = (counts[mover][c] || 0) + 1;
    }
    const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
    board.review = { fens, evals, best: bests, cls, acc: { w: avg(accs.w), b: avg(accs.b) }, counts };

    reviewRunning = false;
    el.reviewProgress.classList.add('hidden');
    el.reviewFill.style.width = '0%';
    saveSession();
    renderAll();
    triggerAnalysis();
  }

  function renderReview() {
    const valid = reviewIsValid() && !(mode === 'auto' && pageLive());
    const svg = el.evalGraph;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    el.reviewStats.innerHTML = '';
    el.evalGraph.classList.toggle('hidden', !valid);
    if (!valid) return;

    const r = B.review;
    const n = r.fens.length;
    const W = Math.max(120, Math.round(svg.clientWidth || 300));
    const H = 70;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const ns = 'http://www.w3.org/2000/svg';
    const xAt = (i) => (n <= 1 ? 0 : (i / (n - 1)) * W);
    const yAt = (cp) => H - (winPct(cp) / 100) * H;

    const pts = r.evals.map((cp, i) => `${xAt(i).toFixed(1)},${yAt(cp).toFixed(1)}`);
    const area = document.createElementNS(ns, 'polygon');
    area.setAttribute('points', `0,${H} ${pts.join(' ')} ${W},${H}`);
    area.setAttribute('fill', 'var(--eval-white)');
    svg.appendChild(area);

    const mid = document.createElementNS(ns, 'line');
    mid.setAttribute('x1', '0'); mid.setAttribute('x2', String(W));
    mid.setAttribute('y1', String(H / 2)); mid.setAttribute('y2', String(H / 2));
    mid.setAttribute('stroke', '#8C887F'); mid.setAttribute('stroke-dasharray', '3 3'); mid.setAttribute('stroke-width', '1');
    svg.appendChild(mid);

    if (B.idx < n) {
      const cur = document.createElementNS(ns, 'line');
      const x = xAt(B.idx);
      cur.setAttribute('x1', String(x)); cur.setAttribute('x2', String(x));
      cur.setAttribute('y1', '0'); cur.setAttribute('y2', String(H));
      cur.setAttribute('stroke', 'var(--accent)'); cur.setAttribute('stroke-width', '2');
      svg.appendChild(cur);
    }

    const colors = { inaccuracy: '#D7A43B', mistake: '#E07B39', blunder: '#CF4545' };
    for (let i = 1; i < n; i++) {
      const c = r.cls[i];
      if (!colors[c]) continue;
      const dot = document.createElementNS(ns, 'circle');
      dot.setAttribute('cx', String(xAt(i)));
      dot.setAttribute('cy', String(yAt(r.evals[i])));
      dot.setAttribute('r', c === 'blunder' ? '3.6' : '3');
      dot.setAttribute('fill', colors[c]);
      dot.setAttribute('stroke', '#fff');
      dot.setAttribute('stroke-width', '1');
      svg.appendChild(dot);
    }

    const accBox = (label, v) => {
      const d = document.createElement('div');
      d.className = 'acc-box';
      d.innerHTML = `<span>${label}</span><strong>${v == null ? '–' : Math.round(v) + '%'}</strong>`;
      return d;
    };
    el.reviewStats.append(accBox('Weiß', r.acc.w), accBox('Schwarz', r.acc.b));
    for (const key of ['blunder', 'mistake', 'inaccuracy']) {
      const total = (r.counts.w[key] || 0) + (r.counts.b[key] || 0);
      const chip = document.createElement('span');
      chip.className = `rs-chip cls-${key}`;
      chip.title = `Weiß ${r.counts.w[key] || 0} · Schwarz ${r.counts.b[key] || 0}`;
      chip.innerHTML = `<b>${CLS_INFO[key].sym}</b> ${total} ${CLS_INFO[key].label}`;
      el.reviewStats.appendChild(chip);
    }
  }

  // --- Interaction ---
  function onSquarePointerDown(ev, sq) {
    if (ev.button !== 0) return;
    ev.preventDefault();
    closeAllPopovers();

    if (mode === 'editor') {
      applyEditorTool(sq);
      return;
    }

    const rc = ChessCore.sqToRowCol(sq);
    const piece = rc ? boardState.grid[rc[0]][rc[1]] : null;

    if (selectedSq) {
      const matches = legalMovesForSelected.filter((m) => m.to === sq);
      if (matches.length > 0) {
        handleCandidateMoves(matches);
        return;
      }
    }

    if (piece && ChessCore.pieceColor(piece) === boardState.turn) {
      selectedSq = sq;
      legalMovesForSelected = ChessCore.generateLegalMoves(boardState, sq);
      renderBoard();
      startPointerDrag(ev, sq, piece);
    } else {
      if (piece && mode === 'manual') flashStatusMessage(`${boardState.turn === 'w' ? 'Weiß' : 'Schwarz'} ist am Zug`);
      selectedSq = null;
      legalMovesForSelected = [];
      renderBoard();
    }
  }

  function startPointerDrag(ev, fromSq, piece) {
    const startX = ev.clientX, startY = ev.clientY;
    let moved = false, ghost = null;

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      if (ghost) { ghost.remove(); ghost = null; }
    };
    const onMove = (mev) => {
      if (!moved && Math.hypot(mev.clientX - startX, mev.clientY - startY) < 6) return;
      if (!moved) {
        moved = true;
        ghost = document.createElement('div');
        ghost.className = 'drag-ghost';
        ghost.innerHTML = PIECE_SVGS[piece] || '';
        const size = el.boardGrid.getBoundingClientRect().width / 8;
        ghost.style.width = `${size}px`;
        ghost.style.height = `${size}px`;
        document.body.appendChild(ghost);
        const orig = el.boardGrid.querySelector(`[data-sq="${fromSq}"] .piece-wrap`);
        if (orig) orig.style.opacity = '0.25';
      }
      ghost.style.left = `${mev.clientX}px`;
      ghost.style.top = `${mev.clientY}px`;
    };
    const onUp = (uev) => {
      cleanup();
      if (moved) {
        const targetSq = squareFromClientPoint(uev.clientX, uev.clientY);
        if (targetSq && targetSq !== fromSq) {
          const matches = legalMovesForSelected.filter((m) => m.to === targetSq);
          if (matches.length > 0) {
            handleCandidateMoves(matches);
            return;
          }
        }
        renderBoard();
      }
    };
    const onCancel = () => { cleanup(); renderBoard(); };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  }

  function squareFromClientPoint(clientX, clientY) {
    const rect = el.boardGrid.getBoundingClientRect();
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
    const vc = Math.floor(((clientX - rect.left) / rect.width) * 8);
    const vr = Math.floor(((clientY - rect.top) / rect.height) * 8);
    if (vc < 0 || vc > 7 || vr < 0 || vr > 7) return null;
    return ChessCore.rowColToSq(orientation === 'white' ? vr : 7 - vr, orientation === 'white' ? vc : 7 - vc);
  }

  function handleCandidateMoves(matches) {
    if (matches.length > 1 && matches[0].promotion) {
      el.promoDialog.innerHTML = '';
      const isWhite = boardState.turn === 'w';
      for (const pr of ['q', 'r', 'b', 'n']) {
        const mv = matches.find((m) => m.promotion === pr);
        if (!mv) continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'promo-choice';
        btn.innerHTML = PIECE_SVGS[isWhite ? pr.toUpperCase() : pr];
        btn.addEventListener('click', () => {
          el.promoOverlay.classList.add('hidden');
          commitMove(mv);
        });
        el.promoDialog.appendChild(btn);
      }
      el.promoOverlay.classList.remove('hidden');
      return;
    }
    commitMove(matches[0]);
  }

  function commitMove(move, { byEngine = false } = {}) {
    if (!move || mode === 'editor') return;

    if (mode === 'auto') {
      // If Move Correction mode is open, dragging/clicking a move on the Side Panel board
      // actively teaches/corrects the page tracker instead of branching away!
      if (correctModeOpen && pageDetected) {
        sendCorrectionToPage(move.uci);
        return;
      }
      if (pageLive()) {
        showToast('Live-Partie: zieh auf der Webseite (oder nutze „Korrigieren“)');
        selectedSq = null;
        legalMovesForSelected = [];
        renderBoard();
        return;
      }
      // Branch off the page position into the free "Analyse" board
      const A = boards.auto;
      if (boards.manual.transcript.moves.length >= 2) archiveBoard(boards.manual);
      const board = createBoard('manual', A.history[0]);
      board.history = A.history.slice(0, A.idx + 1);
      board.moves = A.moves.slice(0, A.idx + 1);
      board.idx = board.history.length - 1;
      boards.manual = board;
      switchMode('manual');
      move = ChessCore.generateLegalMoves(boardState).find((m) => m.uci === move.uci);
      if (!move) return;
    }

    if (mode === 'play' && !byEngine) {
      if (B.playOver) { showToast('Partie ist vorbei – starte ein neues Spiel'); renderBoard(); return; }
      if (boardState.turn !== B.color) { showToast('Stockfish ist am Zug'); renderBoard(); return; }
    }

    const movingColor = boardState.turn;
    const san = ChessCore.moveToSan(boardState, move);
    const next = ChessCore.applyMoveRaw(boardState, move);
    const fen = ChessCore.buildFen(next);

    // Same move as the next one in the list? Just step forward.
    if (B.idx < B.history.length - 1 && B.moves[B.idx + 1] && B.moves[B.idx + 1].uci === move.uci) {
      goToPly(B.idx + 1);
      return;
    }

    B.history = B.history.slice(0, B.idx + 1);
    B.moves = B.moves.slice(0, B.idx + 1);
    B.history.push(fen);
    B.moves.push({ san, uci: move.uci, color: movingColor });
    B.idx = B.history.length - 1;
    if (mode === 'play') hintOnce = false;

    boardState = next;
    lastMoveSquares = [move.from, move.to];
    selectedSq = null;
    legalMovesForSelected = [];

    recordTranscriptMove(B, { san, uci: move.uci, color: movingColor, fen });
    playSoundForPly(B.idx);

    renderAll();
    saveSession();
    triggerAnalysis();
  }

  function playUciMove(uci, opts = {}) {
    if (!uci || uci.length < 4) return false;
    const norm = uci.trim().toLowerCase();
    const legal = ChessCore.generateLegalMoves(boardState);
    let mv = legal.find((m) => m.uci === norm);
    if (!mv) {
      const base = norm.slice(0, 4);
      mv = legal.find((m) => m.uci.slice(0, 4) === base && (!m.promotion || m.promotion === 'q'))
        || legal.find((m) => m.uci.slice(0, 4) === base);
    }
    if (mv) {
      commitMove(mv, opts);
      return true;
    }
    return false;
  }

  function resolveSanOrUciMove(state, inputText) {
    const raw = String(inputText || '').trim();
    if (!raw || !state) return null;
    const legal = ChessCore.generateLegalMoves(state);
    const low = raw.toLowerCase().replace(/[^a-h1-8qrbn]/g, '');
    if (low.length >= 4) {
      const byUci = legal.find((m) => m.uci === low) || legal.find((m) => m.uci.slice(0, 4) === low.slice(0, 4));
      if (byUci) return byUci;
    }
    const cleanSan = raw.replace(/[+#?!]/g, '');
    for (const mv of legal) {
      const san = ChessCore.moveToSan(state, mv, legal).replace(/[+#]/g, '');
      if (san.toLowerCase() === cleanSan.toLowerCase()) return mv;
    }
    return null;
  }

  function sendCorrectionToPage(uci) {
    if (!uci) return;
    sendToPageTab({
      type: 'CORRECT_LAST_MOVE',
      uci,
      replace: correctAction === 'replace',
    });
    correctModeOpen = false;
    if (el.correctMoveInput) el.correctMoveInput.value = '';
    showToast(correctAction === 'replace' ? 'Letzter Zug korrigiert ✓' : 'Zug nachgetragen ✓');
    renderCards();
  }

  function renderCorrectCandidates() {
    if (!el.correctCandidates || !correctModeOpen) return;
    const baseIdx = correctAction === 'replace' && B.history.length >= 2 ? B.history.length - 2 : B.history.length - 1;
    const baseState = ChessCore.parseFen(B.history[baseIdx]) || boardState;

    // Show Canvas ranked candidates when replacing, OR top plausible legal moves
    let list = [];
    if (correctAction === 'replace' && pageLastCandidates && pageLastCandidates.length) {
      list = pageLastCandidates.slice(0, 6);
    } else {
      const legal = ChessCore.generateLegalMoves(baseState);
      // Prioritize captures, checks & center moves for quick 1-click access
      const ranked = legal.map((mv) => {
        const san = ChessCore.moveToSan(baseState, mv, legal);
        const prio = (mv.captured ? 3 : 0) + (/[+#]/.test(san) ? 4 : 0) + (/^[de][45]$/.test(mv.to) ? 2 : 0);
        return { uci: mv.uci, san, prio };
      }).sort((a, b) => b.prio - a.prio);
      list = ranked.slice(0, 8);
    }

    el.correctCandidates.innerHTML = '';
    el.correctCandidates.classList.toggle('hidden', list.length === 0);
    for (const c of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cand-chip';
      btn.textContent = c.san || c.uci;
      btn.title = `${c.san} (${c.uci})`;
      btn.addEventListener('click', () => sendCorrectionToPage(c.uci));
      el.correctCandidates.appendChild(btn);
    }
  }

  // --- Editor ---
  function initEditorPalette() {
    const renderRow = (container, list) => {
      container.innerHTML = '';
      for (const p of list) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'palette-piece' + (editorTool === p ? ' active' : '');
        btn.dataset.tool = p;
        btn.innerHTML = PIECE_SVGS[p];
        btn.addEventListener('click', () => selectEditorTool(p));
        container.appendChild(btn);
      }
    };
    renderRow(el.paletteWhite, ['K', 'Q', 'R', 'B', 'N', 'P']);
    renderRow(el.paletteBlack, ['k', 'q', 'r', 'b', 'n', 'p']);
  }

  function selectEditorTool(tool) {
    editorTool = tool;
    document.querySelectorAll('.palette-piece').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
    el.toolErase.classList.toggle('active', tool === 'erase');
  }

  function eraseEditorSquare(sq) {
    const rc = ChessCore.sqToRowCol(sq);
    if (!rc) return;
    boardState.grid[rc[0]][rc[1]] = null;
    boardState.castling = ChessCore.inferCastlingFromGrid(boardState.grid);
    boardState.ep = null;
    renderBoard();
  }

  function applyEditorTool(sq) {
    const rc = ChessCore.sqToRowCol(sq);
    if (!rc) return;
    const [r, c] = rc;
    if (editorTool === 'erase') {
      boardState.grid[r][c] = null;
    } else {
      if (editorTool === 'K' || editorTool === 'k') {
        for (let rr = 0; rr < 8; rr++) {
          for (let cc = 0; cc < 8; cc++) if (boardState.grid[rr][cc] === editorTool) boardState.grid[rr][cc] = null;
        }
      }
      boardState.grid[r][c] = boardState.grid[r][c] === editorTool ? null : editorTool;
    }
    boardState.castling = ChessCore.inferCastlingFromGrid(boardState.grid);
    boardState.ep = null;
    renderBoard();
  }

  // --- Popovers ---
  function toggleMenu() {
    closeAllCustomSelects();
    const willOpen = el.popoverMenu.classList.contains('hidden');
    el.popoverMenu.classList.toggle('hidden', !willOpen);
    el.btnMenu.classList.toggle('open', willOpen);
    el.btnMenu.setAttribute('aria-expanded', String(willOpen));
  }

  function closeMenu() {
    if (!el.popoverMenu.classList.contains('hidden')) {
      el.popoverMenu.classList.add('hidden');
      el.btnMenu.classList.remove('open');
      el.btnMenu.setAttribute('aria-expanded', 'false');
    }
  }

  function closeAllPopovers() {
    closeAllCustomSelects();
    closeMenu();
  }

  function updateControls() {
    el.turnSwatch.className = 'turn-swatch ' + (boardState.turn === 'w' ? 'white' : 'black');
    const navOff = mode === 'editor';
    el.btnUndo.disabled = navOff || B.idx <= 0;
    el.btnFirst.disabled = navOff || B.idx <= 0;
    el.btnRedo.disabled = navOff || B.idx >= B.history.length - 1;
    el.btnLast.disabled = navOff || B.idx >= B.history.length - 1;
  }

  // --- Events ---
  function bindEvents() {
    for (const t of el.modeTabs.querySelectorAll('.tab')) {
      t.addEventListener('click', () => {
        autoFellBack = false;
        switchMode(t.dataset.mode);
      });
    }

    sideSelect = initCustomSelect(el.sideSelectEl, {
      onChange(val) {
        settings.playerSide = val;
        if (mode !== 'play') {
          if (val === 'w') orientation = 'white';
          else if (val === 'b') orientation = 'black';
        }
        saveSettings();
        saveSession();
        if (pageDetected) {
          sendToPageTab({ type: 'SET_ORIENTATION_OVERRIDE', orientation: val === 'w' ? 'white' : val === 'b' ? 'black' : null });
        }
        renderBoard();
        triggerAnalysis();
      },
    });

    depthSelect = initCustomSelect(el.depthSelectEl, {
      labelMap: { '12': 'Tiefe 12', '15': 'Tiefe 15', '18': 'Tiefe 18', '20': 'Tiefe 20' },
      onChange(val) {
        settings.depth = parseInt(val, 10) || 15;
        saveSettings();
        triggerAnalysis();
      },
    });

    themeSelect = initCustomSelect(el.themeSelectEl, {
      onChange(val) {
        settings.theme = val === 'dark' ? 'dark' : 'light';
        syncSettingsUI();
        saveSettings();
      },
    });

    el.btnMenu.addEventListener('click', (ev) => { ev.stopPropagation(); toggleMenu(); });

    document.addEventListener('click', (ev) => {
      for (const cs of allCustomSelects) if (!cs.rootEl.contains(ev.target)) cs.close();
      if (!el.popoverMenu.contains(ev.target) && !el.btnMenu.contains(ev.target)) closeMenu();
    });

    document.addEventListener('keydown', (ev) => {
      if (ev.target && (ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA')) {
        if (ev.key === 'Escape') ev.target.blur();
        return;
      }
      if (ev.key === 'Escape') { closeAllPopovers(); closeTranscriptViewer(); }
      else if (ev.key === 'ArrowLeft') { ev.preventDefault(); goToPly(B.idx - 1); }
      else if (ev.key === 'ArrowRight') { ev.preventDefault(); goToPly(B.idx + 1); }
      else if (ev.key === 'Home') { ev.preventDefault(); goToPly(0); }
      else if (ev.key === 'End') { ev.preventDefault(); goToPly(B.history.length - 1); }
      else if (ev.key === 'f' || ev.key === 'F') el.btnFlip.click();
    });

    el.btnPlayBest.addEventListener('click', () => {
      const fenNow = currentFen();
      const uci = (currentAnalysis && currentAnalysis.fen === fenNow && currentAnalysis.bestMove)
        || (lastValidBest && lastValidBest.fen === fenNow && lastValidBest.uci)
        || null;
      if (!uci || !playUciMove(uci)) {
        flashStatusMessage('Zug wird neu berechnet…');
        triggerAnalysis();
      }
    });

    el.btnToggleTurn.addEventListener('click', () => {
      if (mode === 'play' || (mode === 'auto' && pageLive())) return;
      boardState.turn = ChessCore.oppositeColor(boardState.turn);
      boardState.ep = null;
      if (mode === 'auto' && pageDetected) sendToPageTab({ type: 'SET_TURN_OVERRIDE', turn: boardState.turn });
      if (mode !== 'editor') B.history[B.idx] = currentFen();
      selectedSq = null;
      legalMovesForSelected = [];
      renderBoard();
      updateControls();
      saveSession();
      triggerAnalysis();
    });

    el.btnFlip.addEventListener('click', () => {
      orientation = orientation === 'white' ? 'black' : 'white';
      if (mode === 'auto' && pageDetected && pageIsCanvas) sendToPageTab({ type: 'SET_ORIENTATION_OVERRIDE', orientation });
      renderBoard();
      renderBoardArrows();
      saveSession();
    });

    el.btnFirst.addEventListener('click', () => goToPly(0));
    el.btnUndo.addEventListener('click', () => goToPly(B.idx - 1));
    el.btnRedo.addEventListener('click', () => goToPly(B.idx + 1));
    el.btnLast.addEventListener('click', () => goToPly(B.history.length - 1));

    // Review
    el.btnReview.addEventListener('click', () => runReview());
    el.btnPlayReview.addEventListener('click', () => runReview());
    el.btnReviewCancel.addEventListener('click', () => {
      cancelReview();
      renderAll();
      triggerAnalysis();
    });
    el.evalGraph.addEventListener('click', (ev) => {
      if (!reviewIsValid()) return;
      const rect = el.evalGraph.getBoundingClientRect();
      const n = B.review.fens.length;
      goToPly(Math.round(((ev.clientX - rect.left) / rect.width) * (n - 1)));
    });

    // Play mode
    el.levelRange.addEventListener('input', () => {
      settings.play.level = parseInt(el.levelRange.value, 10) || 5;
      renderPlaySettings();
    });
    el.levelRange.addEventListener('change', () => saveSettings());
    el.delaySeg.addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (!b) return;
      settings.play.delay = b.dataset.val;
      renderPlaySettings();
      saveSettings();
    });
    el.colorSeg.addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (!b) return;
      settings.play.color = b.dataset.val;
      renderPlaySettings();
      saveSettings();
      if (mode === 'play' && (B.history.length <= 1 || B.playOver)) startNewPlayGame();
      else showToast('Gilt ab dem nächsten Spiel');
    });
    el.btnNewGame.addEventListener('click', () => {
      if (mode !== 'play') switchMode('play');
      startNewPlayGame();
    });
    el.btnHint.addEventListener('click', () => {
      if (mode !== 'play' || B.playOver || boardState.turn !== B.color) return;
      hintOnce = true;
      analyzeCurrent();
      renderCards();
    });
    el.btnTakeback.addEventListener('click', () => {
      if (mode !== 'play' || B.history.length < 2) return;
      clearTimeout(engineMoveTimer);
      engineMoveReq = null;
      // Go back to the last position where it was your turn (before your last move)
      let i = Math.min(B.idx, B.history.length - 1) - 1;
      while (i > 0 && (ChessCore.parseFen(B.history[i]) || {}).turn !== B.color) i--;
      if (i < 0) i = 0;
      B.history = B.history.slice(0, i + 1);
      B.moves = B.moves.slice(0, i + 1);
      if (B.transcript && Array.isArray(B.transcript.moves)) {
        B.transcript.moves = B.transcript.moves.slice(0, i);
        B.transcript.finalFen = B.history[i];
      }
      B.idx = i;
      B.playOver = false;
      B.result = '';
      B.review = null;
      hintOnce = false;
      syncFromBoard();
      renderAll();
      saveSession();
      triggerAnalysis();
    });
    el.btnResign.addEventListener('click', () => {
      if (mode !== 'play' || B.playOver) return;
      clearTimeout(engineMoveTimer);
      engineMoveReq = null;
      setThinking(false);
      finishPlay(null, 'Aufgegeben – Stockfish gewinnt.');
      renderAll();
      saveSession();
      triggerAnalysis();
    });
    el.chkPlayHints.addEventListener('change', () => {
      settings.play.hints = el.chkPlayHints.checked;
      saveSettings();
      if (mode === 'play') triggerAnalysis();
    });

    // Transcripts & saved games
    el.btnViewCurrentTranscript.addEventListener('click', () => openTranscriptViewer(B.transcript));
    el.btnSaveGame.addEventListener('click', () => {
      if (mode === 'auto' && pageLive()) { showToast('Wird nach der Partie automatisch gespeichert'); return; }
      snapshotIntoBoard();
      B.transcript.updatedAt = Date.now();
      archiveBoard(B, true);
      el.btnSaveGame.textContent = 'Gespeichert ✓';
      setTimeout(() => { el.btnSaveGame.textContent = '+ Speichern'; }, 1000);
    });

    el.btnCloseTranscript.addEventListener('click', closeTranscriptViewer);
    el.transcriptModal.addEventListener('click', (ev) => { if (ev.target === el.transcriptModal) closeTranscriptViewer(); });
    el.btnCopyPgn.addEventListener('click', () => {
      if (!viewingTranscript) return;
      navigator.clipboard?.writeText(buildPgnFromTranscript(viewingTranscript)).catch(() => {});
      el.btnCopyPgn.textContent = 'Kopiert!';
      setTimeout(() => { el.btnCopyPgn.textContent = 'PGN kopieren'; }, 1000);
    });
    el.btnExportJson.addEventListener('click', () => {
      if (!viewingTranscript) return;
      const blob = new Blob([JSON.stringify(viewingTranscript, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chess-transcript-${viewingTranscript.id || Date.now()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    el.btnLoadTranscriptBoard.addEventListener('click', () => {
      if (viewingTranscript) loadTranscriptAsManual(viewingTranscript);
    });

    // Learned site profiles
    el.btnSaveProfile.addEventListener('click', () => {
      if (!pageLearnedProfile || !pageLearnedProfile.hostname) return;
      const hostKey = pageLearnedProfile.hostname.toLowerCase();
      savedSiteProfiles[hostKey] = { ...pageLearnedProfile, savedAt: Date.now() };
      pageLearnable = false;
      saveLearnedProfiles();
      sendToPageTab({ type: 'APPLY_SAVED_PROFILE', profile: savedSiteProfiles[hostKey] });
      updateLearnStrip();
    });
    el.btnRecalibrate.addEventListener('click', () => sendToPageTab({ type: 'RECALIBRATE_CANVAS', orientation }));
    el.btnClearProfiles.addEventListener('click', () => {
      savedSiteProfiles = {};
      saveLearnedProfiles();
      sendToPageTab({ type: 'APPLY_SAVED_PROFILE', profile: null });
    });

    el.btnRescan.addEventListener('click', () => {
      closeAllPopovers();
      switchMode('auto');
      requestActiveBoardScan();
    });

    const triggerGuidedLearn = () => {
      closeAllPopovers();
      switchMode('auto');
      const reqOrient = settings.playerSide === 'w' ? 'white' : settings.playerSide === 'b' ? 'black' : null;
      sendToPageTab({ type: 'START_GUIDED_LEARN', orientation: reqOrient });
      showToast('Klicke oder ziehe ein Rechteck über das Brett auf der Webseite');
    };
    if (el.btnGuidedLearn) el.btnGuidedLearn.addEventListener('click', triggerGuidedLearn);
    if (el.btnGuidedLearnMenu) el.btnGuidedLearnMenu.addEventListener('click', triggerGuidedLearn);

    const openCorrectDrawer = () => {
      closeAllPopovers();
      if (mode !== 'auto') switchMode('auto');
      if (!pageDetected) { showToast('Kein Brett auf der Webseite aktiv'); return; }
      correctModeOpen = !correctModeOpen;
      if (correctModeOpen && correctAction === 'replace' && B.history.length >= 2) {
        // Show previous position briefly if replacing last move
        boardState = ChessCore.parseFen(B.history[B.history.length - 2]) || boardState;
        renderBoard();
      } else {
        syncFromBoard();
        renderBoard();
      }
      renderCards();
    };
    if (el.btnCorrectMove) el.btnCorrectMove.addEventListener('click', openCorrectDrawer);
    if (el.btnToggleCorrectMenu) el.btnToggleCorrectMenu.addEventListener('click', openCorrectDrawer);
    if (el.btnCloseCorrect) {
      el.btnCloseCorrect.addEventListener('click', () => {
        correctModeOpen = false;
        syncFromBoard();
        renderAll();
      });
    }
    if (el.correctModeSeg) {
      el.correctModeSeg.addEventListener('click', (ev) => {
        const b = ev.target.closest('button');
        if (!b) return;
        correctAction = b.dataset.val;
        for (const btn of el.correctModeSeg.querySelectorAll('button')) {
          btn.classList.toggle('active', btn.dataset.val === correctAction);
        }
        if (correctAction === 'replace' && B.history.length >= 2) {
          boardState = ChessCore.parseFen(B.history[B.history.length - 2]) || boardState;
        } else {
          syncFromBoard();
        }
        renderBoard();
        renderCorrectCandidates();
      });
    }
    if (el.btnApplyCorrect) {
      el.btnApplyCorrect.addEventListener('click', () => {
        const baseIdx = correctAction === 'replace' && B.history.length >= 2 ? B.history.length - 2 : B.history.length - 1;
        const baseState = ChessCore.parseFen(B.history[baseIdx]) || boardState;
        const mv = resolveSanOrUciMove(baseState, el.correctMoveInput.value);
        if (!mv) {
          showToast('Ungültiger Zug für diese Stellung');
          return;
        }
        sendCorrectionToPage(mv.uci);
      });
    }
    if (el.correctMoveInput) {
      el.correctMoveInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') el.btnApplyCorrect.click();
      });
    }

    el.btnReset.addEventListener('click', () => {
      closeAllPopovers();
      if (mode === 'play') { startNewPlayGame(); return; }
      if (boards.manual.transcript.moves.length >= 2) archiveBoard(boards.manual);
      boards.manual = createBoard('manual');
      switchMode('manual', { force: true });
    });

    el.chkOverlay.addEventListener('change', () => {
      settings.overlayEnabled = el.chkOverlay.checked;
      saveSettings();
      pushPageOverlayArrows();
    });
    el.chkShowLines.addEventListener('change', () => {
      settings.showLines = el.chkShowLines.checked;
      saveSettings();
      triggerAnalysis();
    });
    el.chkAutoAnalyze.addEventListener('change', () => {
      settings.autoAnalyze = el.chkAutoAnalyze.checked;
      saveSettings();
      triggerAnalysis();
    });
    el.chkSound.addEventListener('change', () => {
      settings.sound = el.chkSound.checked;
      saveSettings();
      if (settings.sound) playSound('move');
    });
    el.chkCoords.addEventListener('change', () => {
      settings.coords = el.chkCoords.checked;
      syncSettingsUI();
      saveSettings();
    });

    el.btnLoadFen.addEventListener('click', () => {
      const parsed = ChessCore.parseFen(el.fenInput.value);
      if (!parsed) {
        el.fenInput.style.borderColor = 'var(--danger)';
        setTimeout(() => { el.fenInput.style.borderColor = ''; }, 900);
        return;
      }
      if (boards.manual.transcript.moves.length >= 2) archiveBoard(boards.manual);
      boards.manual = createBoard('manual', ChessCore.buildFen(parsed));
      closeAllPopovers();
      switchMode('manual', { force: true });
    });
    el.btnCopyFen.addEventListener('click', () => {
      if (mode === 'auto' && pageLive()) { showToast('Erst nach der Partie verfügbar'); return; }
      navigator.clipboard?.writeText(currentFen()).catch(() => {});
      el.btnCopyFen.textContent = 'OK ✓';
      setTimeout(() => { el.btnCopyFen.textContent = 'Kopieren'; }, 900);
    });

    // Editor
    el.toolErase.addEventListener('click', () => selectEditorTool('erase'));
    el.btnEditorClear.addEventListener('click', () => {
      boardState.grid = ChessCore.createEmptyGrid();
      boardState.castling = { K: false, Q: false, k: false, q: false };
      renderBoard();
    });
    el.btnEditorStart.addEventListener('click', () => {
      boardState = ChessCore.parseFen(ChessCore.START_FEN);
      renderBoard();
    });
    el.btnEditorDone.addEventListener('click', () => {
      const status = ChessCore.getGameStatus(boardState);
      if (status.status === 'invalid') { showToast('Jede Seite braucht genau einen König'); return; }
      const fen = currentFen();
      if (boards.manual.transcript.moves.length >= 2) archiveBoard(boards.manual);
      boards.manual = createBoard('manual', fen);
      switchMode('manual', { force: true });
    });

    window.addEventListener('resize', () => renderReview());

    if (isExtension && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg) => {
        if (msg && msg.type === 'BOARD_STATE') handleBoardStateMessage(msg);
      });
    } else {
      window.addEventListener('message', (ev) => {
        if (ev.data && ev.data.type === 'BOARD_STATE') handleBoardStateMessage(ev.data);
      });
    }
  }

  // --- Boot ---
  initEditorPalette();
  selectEditorTool('P');
  bindEvents();
  loadAllPersisted(() => {
    syncFromBoard();
    if (mode === 'play') orientation = B.color === 'b' ? 'black' : 'white';
    renderAll();
    engine.init();
    requestActiveBoardScan();
    setTimeout(() => {
      initialBootScan = false;
      if (!currentAnalysis && !engineMoveReq) triggerAnalysis();
    }, 500);
  });
})();
