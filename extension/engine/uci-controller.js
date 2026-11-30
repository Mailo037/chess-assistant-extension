/**
 * Stockfish 19 WASM UCI Controller for Chrome Extension MV3 Side Panel.
 * Uses stop -> isready -> readyok barrier to guarantee zero race conditions
 * when positions update rapidly.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.StockfishController = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function parseUciInfoLine(line, turn) {
    if (!line || !line.startsWith('info ')) return null;
    if (!line.includes(' pv ') || !line.includes(' score ')) return null;

    const tokens = line.trim().split(/\s+/);
    const info = {
      depth: 0,
      seldepth: 0,
      multipv: 1,
      scoreType: 'cp',
      scoreRaw: 0,      // side-to-move perspective
      scoreWhite: 0,    // normalized to White perspective (+ = White better)
      nodes: 0,
      nps: 0,
      pv: [],
    };

    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === 'depth' && tokens[i + 1]) {
        info.depth = parseInt(tokens[++i], 10) || 0;
      } else if (t === 'seldepth' && tokens[i + 1]) {
        info.seldepth = parseInt(tokens[++i], 10) || 0;
      } else if (t === 'multipv' && tokens[i + 1]) {
        info.multipv = parseInt(tokens[++i], 10) || 1;
      } else if (t === 'score' && tokens[i + 2]) {
        info.scoreType = tokens[++i]; // 'cp' or 'mate'
        info.scoreRaw = parseInt(tokens[++i], 10) || 0;
        // Skip optional lowerbound / upperbound flags
        if (tokens[i + 1] === 'lowerbound' || tokens[i + 1] === 'upperbound') {
          i++;
        }
      } else if (t === 'nodes' && tokens[i + 1]) {
        info.nodes = parseInt(tokens[++i], 10) || 0;
      } else if (t === 'nps' && tokens[i + 1]) {
        info.nps = parseInt(tokens[++i], 10) || 0;
      } else if (t === 'pv') {
        info.pv = tokens.slice(i + 1);
        break;
      }
    }

    if (info.pv.length === 0) return null;
    const sign = turn === 'b' ? -1 : 1;
    info.scoreWhite = info.scoreRaw * sign;
    return info;
  }

  function formatEval(scoreType, scoreWhite) {
    if (scoreType === 'mate') {
      if (scoreWhite === 0) return 'M0';
      return (scoreWhite > 0 ? '+M' : '-M') + Math.abs(scoreWhite);
    }
    const pawns = scoreWhite / 100;
    const sign = pawns > 0.05 ? '+' : '';
    return sign + pawns.toFixed(1);
  }

  /**
   * Maps evaluation to White bar percentage [3..97].
   */
  function evalToWhitePercent(scoreType, scoreWhite) {
    if (scoreType === 'mate') {
      return scoreWhite > 0 ? 98 : 2;
    }
    // Smooth logistic win-probability curve
    const clamped = Math.max(-1500, Math.min(1500, scoreWhite));
    const pct = 50 + 50 * (2 / (1 + Math.exp(-0.0038 * clamped)) - 1);
    return Math.max(3, Math.min(97, pct));
  }

  class StockfishController {
    constructor(options = {}) {
      this.onUpdate = options.onUpdate || (() => {});
      this.onBestMove = options.onBestMove || (() => {});
      this.onStatus = options.onStatus || (() => {});
      this.onError = options.onError || (() => {});

      this.worker = null;
      this.ready = false;
      this.initializing = false;
      this.searching = false;
      this.awaitingReadyForSearch = false;

      this.currentSearch = null;   // { id, fen, turn, depth, multiPv, lines: Map }
      this.pendingSearch = null;   // queued search waiting for readyok
      this.searchSeq = 0;
      this.currentMultiPv = 3;
      this.currentSkill = 20;
      this.currentLimitStrength = false;
      this.currentElo = 2850;
      this.waiters = new Map(); // searchId -> resolve (for evaluate())
      this.engineName = 'Stockfish 19';
    }

    init() {
      if (this.worker || this.initializing) return;
      this.initializing = true;
      this.onStatus({ state: 'loading', text: 'Stockfish 19 wird geladen...' });

      try {
        const hasExtRuntime = typeof chrome !== 'undefined' && !!(chrome.runtime && chrome.runtime.id && chrome.runtime.getURL);
        const jsUrl = hasExtRuntime
          ? chrome.runtime.getURL('engine/stockfish-19-lite-single.js')
          : new URL('../engine/stockfish-19-lite-single.js', window.location.href).href;
        const wasmUrl = hasExtRuntime
          ? chrome.runtime.getURL('engine/stockfish-19-lite-single.wasm')
          : new URL('../engine/stockfish-19-lite-single.wasm', window.location.href).href;

        this.worker = new Worker(`${jsUrl}#${encodeURIComponent(wasmUrl)}`);

        this.worker.onmessage = (ev) => {
          const line = typeof ev.data === 'string' ? ev.data.trim() : '';
          if (line) this._handleLine(line);
        };

        this.worker.onerror = (err) => {
          this.initializing = false;
          this.ready = false;
          const msg = err && err.message ? err.message : 'Stockfish Worker Fehler';
          this.onStatus({ state: 'error', text: msg });
          this.onError(msg);
        };

        this._send('uci');
      } catch (err) {
        this.initializing = false;
        const msg = err && err.message ? err.message : String(err);
        this.onStatus({ state: 'error', text: msg });
        this.onError(msg);
      }
    }

    _send(cmd) {
      if (this.worker) {
        this.worker.postMessage(cmd);
      }
    }

    _handleLine(line) {
      if (line.startsWith('id name ')) {
        this.engineName = line.slice(8).trim();
        return;
      }

      if (line === 'uciok') {
        this._send(`setoption name MultiPV value ${this.currentMultiPv}`);
        this._send('setoption name Hash value 32');
        this._send('isready');
        return;
      }

      if (line === 'readyok') {
        if (!this.ready) {
          this.ready = true;
          this.initializing = false;
          this.onStatus({ state: 'ready', text: `${this.engineName} bereit` });
        }

        if (this.pendingSearch) {
          const next = this.pendingSearch;
          this.pendingSearch = null;
          this.awaitingReadyForSearch = false;
          this._startSearchNow(next);
        } else {
          this.awaitingReadyForSearch = false;
        }
        return;
      }

      if (line.startsWith('info ')) {
        if (!this.searching || !this.currentSearch || this.awaitingReadyForSearch) return;
        const parsed = parseUciInfoLine(line, this.currentSearch.turn);
        if (!parsed) return;

        // Clear deeper/older multipv lines if depth reset? No, keep per-multipv latest.
        this.currentSearch.lines.set(parsed.multipv, parsed);
        this._emitUpdate(false);
        return;
      }

      if (line.startsWith('bestmove ')) {
        const parts = line.split(/\s+/);
        const bestMove = parts[1] && parts[1] !== '(none)' ? parts[1] : null;
        const ponder = parts[3] || null;
        const finished = this.currentSearch;
        this.searching = false;

        if (finished && this.waiters.has(finished.id)) {
          const resolve = this.waiters.get(finished.id);
          this.waiters.delete(finished.id);
          resolve({ fen: finished.fen, bestMove, lines: this._sortedLines(finished) });
        }

        if (finished && !this.pendingSearch && !this.awaitingReadyForSearch) {
          this._emitUpdate(true, bestMove, ponder);
          this.onBestMove({
            searchId: finished.id,
            fen: finished.fen,
            bestMove,
            ponder,
            lines: this._sortedLines(finished),
          });
        }
        return;
      }
    }

    _sortedLines(search) {
      return Array.from(search.lines.values()).sort((a, b) => a.multipv - b.multipv);
    }

    _emitUpdate(done, bestMove = null, ponder = null) {
      const s = this.currentSearch;
      if (!s) return;
      const lines = this._sortedLines(s);
      const top = lines[0] || null;
      this.onUpdate({
        searchId: s.id,
        fen: s.fen,
        turn: s.turn,
        done,
        depth: top ? top.depth : 0,
        targetDepth: s.depth,
        nps: top ? top.nps : 0,
        bestMove: bestMove || (top && top.pv[0]) || null,
        ponder,
        lines,
      });
    }

    _startSearchNow(req) {
      if (req.multiPv !== this.currentMultiPv) {
        this.currentMultiPv = req.multiPv;
        this._send(`setoption name MultiPV value ${this.currentMultiPv}`);
      }
      const useElo = req.elo != null && req.elo >= 1320 && req.elo <= 3190;
      if (useElo !== this.currentLimitStrength) {
        this.currentLimitStrength = useElo;
        this._send(`setoption name UCI_LimitStrength value ${useElo ? 'true' : 'false'}`);
      }
      if (useElo) {
        const clampedElo = Math.max(1320, Math.min(3190, req.elo | 0));
        if (clampedElo !== this.currentElo) {
          this.currentElo = clampedElo;
          this._send(`setoption name UCI_Elo value ${clampedElo}`);
        }
      } else {
        const skill = req.skill == null ? 20 : Math.max(0, Math.min(20, req.skill | 0));
        if (skill !== this.currentSkill) {
          this.currentSkill = skill;
          this._send(`setoption name Skill Level value ${skill}`);
        }
      }
      this.currentSearch = {
        id: req.id,
        fen: req.fen,
        turn: req.turn,
        depth: req.depth,
        multiPv: req.multiPv,
        lines: new Map(),
      };
      this.searching = true;
      this._send(`position fen ${req.fen}`);
      if (req.movetime && req.movetime > 0) {
        this._send(`go depth ${req.depth} movetime ${req.movetime}`);
      } else {
        this._send(`go depth ${req.depth}`);
      }
    }

    analyze(fen, { depth = 16, multiPv = 3, skill = 20, elo = null, movetime = 0 } = {}) {
      if (!fen) return;
      const parts = fen.trim().split(/\s+/);
      const turn = parts[1] === 'b' ? 'b' : 'w';
      const id = ++this.searchSeq;
      // A newer search replaces an older queued one: release its waiter.
      if (this.pendingSearch && this.waiters.has(this.pendingSearch.id)) {
        this.waiters.get(this.pendingSearch.id)(null);
        this.waiters.delete(this.pendingSearch.id);
      }
      const req = { id, fen: fen.trim(), turn, depth, multiPv, skill, elo, movetime };

      if (!this.worker) {
        this.pendingSearch = req;
        this.init();
        return id;
      }

      if (!this.ready) {
        this.pendingSearch = req;
        return id;
      }

      this.pendingSearch = req;
      if (this.searching) {
        this._send('stop');
      }
      if (!this.awaitingReadyForSearch) {
        this.awaitingReadyForSearch = true;
        this._send('isready');
      }
      return id;
    }

    /**
     * Full-strength evaluation of one position. Resolves with
     * { fen, bestMove, lines } or null when another search replaced it.
     */
    evaluate(fen, { depth = 12, multiPv = 1 } = {}) {
      return new Promise((resolve) => {
        const id = this.analyze(fen, { depth, multiPv, skill: 20 });
        this.waiters.set(id, resolve);
      });
    }

    stop() {
      if (this.pendingSearch && this.waiters.has(this.pendingSearch.id)) {
        this.waiters.get(this.pendingSearch.id)(null);
        this.waiters.delete(this.pendingSearch.id);
      }
      this.pendingSearch = null;
      if (this.worker && this.searching) {
        this._send('stop');
        this.searching = false;
      }
    }

    terminate() {
      if (this.worker) {
        this.worker.terminate();
        this.worker = null;
      }
      this.ready = false;
      this.searching = false;
      this.initializing = false;
    }
  }

  return {
    StockfishController,
    parseUciInfoLine,
    formatEval,
    evalToWhitePercent,
  };
});
