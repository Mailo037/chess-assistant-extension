/**
 * Multi-Site DOM & Canvas Chess Board Parsers + Auto-Discovery Engine.
 * Strictly read-only inspection across:
 *   Tier 0: User-confirmed Saved Site Profiles (learned protocols)
 *   Tier 1: Built-in exact parsers:
 *     - Chess.com & ChessKid (wc-chess-board, chess-board, .board)
 *     - Lichess.org, PyChess, Chessable, Listudy & Chessground (cg-board)
 *     - ChessTempo (ct-board)
 *     - cm-chessboard SVG
 *     - [data-square] (Chessboard.js, React-Chessboard, 365Chess, 2700Chess,
 *       ChessGames, NextChessMove, Immortal.game, ChessArena, Chess.org, etc.)
 *     - 8x8 HTML <table> boards (PlayOK, ICC, Wikipedia, classic servers)
 *     - 64-square CSS Grid / Flex boards (PaperGames, BuddyBoardGames, React/Vue apps)
 *   Tier 2: Auto-Discovery (learnable & saveable):
 *     - DOM Spatial Heuristic (finds unknown square piece containers)
 *     - HTML5 <canvas> Checkerboard Detector & Legal-Move Diff Tracker
 *       (e.g. Master Chess Multiplayer on chessmultiplayer.com / GameDistribution)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shared/chess.js'));
  } else {
    root.BoardParsers = factory(root.ChessCore);
  }
})(typeof self !== 'undefined' ? self : this, function (ChessCore) {
  'use strict';

  const ROLE_MAP = {
    pawn: 'p', p: 'p', bauer: 'p',
    knight: 'n', n: 'n', springer: 'n', horse: 'n',
    bishop: 'b', b: 'b', laeufer: 'b',
    rook: 'r', r: 'r', turm: 'r', castle: 'r',
    queen: 'q', q: 'q', dame: 'q',
    king: 'k', k: 'k', koenig: 'k',
  };

  const UNICODE_PIECE_MAP = {
    '♔': 'K', '♕': 'Q', '♖': 'R', '♗': 'B', '♘': 'N', '♙': 'P',
    '♚': 'k', '♛': 'q', '♜': 'r', '♝': 'b', '♞': 'n', '♟': 'p',
  };

  function toFenChar(color, role) {
    const r = ROLE_MAP[String(role || '').toLowerCase()];
    if (!r) return null;
    const c = String(color || '').toLowerCase();
    return (c === 'w' || c === 'white' || c === 'l' || c === 'light') ? r.toUpperCase() : r.toLowerCase();
  }

  function parsePieceCode(code) {
    if (!code) return null;
    const str = String(code).trim();
    if (UNICODE_PIECE_MAP[str]) return UNICODE_PIECE_MAP[str];

    // Exact 2-char code like wP, bK, wp, bk
    let m = str.match(/^([wb])([pnbrqk])$/i);
    if (m) return toFenChar(m[1], m[2]);

    // Wikimedia / Wikipedia style: Chess_plt45.svg (p=piece, l=light / d=dark)
    m = str.match(/chess_([pnbrqk])([ld])t?\d*/i);
    if (m) return toFenChar(m[2], m[1]);

    // Full words: white-pawn, black_queen, whiteKnight, blackKing
    m = str.match(/(white|black)[-_ ]?(pawn|knight|bishop|rook|queen|king)/i);
    if (m) return toFenChar(m[1], m[2]);

    // Reversed words: pawn_white, king-black
    m = str.match(/(pawn|knight|bishop|rook|queen|king)[-_ ]?(white|black)/i);
    if (m) return toFenChar(m[2], m[1]);

    // Filename / URL segment: /wP.svg, /bk.png, piece-wn.webp
    m = str.match(/(?:^|[/_-])([wb])([pnbrqk])(?:\.(?:svg|png|webp|gif|jpg)|$)/i);
    if (m) return toFenChar(m[1], m[2]);

    // Reversed 2-char filename: /pw.png, /kb.svg
    m = str.match(/(?:^|[/_-])([pnbrqk])([wb])(?:\.(?:svg|png|webp|gif|jpg)|$)/i);
    if (m) return toFenChar(m[2], m[1]);

    return null;
  }

  /**
   * Computes a deterministic visual/DOM fingerprint for a piece element so the
   * Guided Learning Mode can learn completely obfuscated sites (sprite sheets,
   * hashed class names, inline SVG paths, data-URIs).
   */
  function getElementPieceFingerprint(el) {
    if (!el) return null;
    const parts = [];
    if (el.tagName) parts.push(el.tagName.toLowerCase());
    const src = el.getAttribute && (el.getAttribute('src') || el.getAttribute('href') || el.getAttribute('xlink:href'));
    if (src) parts.push('src:' + src.slice(0, 120));
    const dp = el.getAttribute && (el.getAttribute('data-piece') || el.getAttribute('data-role') || el.getAttribute('alt'));
    if (dp) parts.push('dp:' + dp);
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).filter((c) => c && !/^(square-|sq-|selected|active|hover|dragging|last|highlight|anim)/i.test(c)).sort().join('.')
      : '';
    if (cls) parts.push('cls:' + cls);
    if (typeof window !== 'undefined' && window.getComputedStyle) {
      try {
        const cs = window.getComputedStyle(el);
        if (cs.backgroundImage && cs.backgroundImage !== 'none') {
          parts.push('bg:' + cs.backgroundImage.slice(0, 90) + '@' + (cs.backgroundPosition || ''));
        }
      } catch (_) {}
    } else if (el.style && el.style.backgroundImage && el.style.backgroundImage !== 'none') {
      parts.push('bg:' + el.style.backgroundImage.slice(0, 90) + '@' + (el.style.backgroundPosition || ''));
    }
    if (el.tagName && el.tagName.toLowerCase() === 'svg') {
      const pathD = Array.from(el.querySelectorAll('path, circle, polygon')).slice(0, 3)
        .map((n) => (n.getAttribute('d') || n.getAttribute('points') || '').slice(0, 24)).join('|');
      if (pathD) parts.push('svg:' + pathD);
    }
    const txt = (el.textContent || '').trim();
    if (txt.length === 1) parts.push('txt:' + txt);
    return parts.length > 1 ? parts.join(';') : null;
  }

  /**
   * Learns a piece fingerprintMap ({ fingerprint -> 'P'|'k'|... }) from a user-selected
   * DOM board container currently displaying the starting chess position.
   */
  function learnDomFingerprintsFromStart(boardEl, orientation = 'white') {
    if (!boardEl || !boardEl.querySelectorAll) return null;
    const startGrid = ChessCore.parseFen(ChessCore.START_FEN).grid;
    const fingerprintMap = {};
    const candidates = boardEl.querySelectorAll('img, svg, use, [data-piece], [class*="piece"], div, span');
    const br = boardEl.getBoundingClientRect ? boardEl.getBoundingClientRect() : null;
    if (!br || br.width < 120 || br.height < 120) return null;
    const sqW = br.width / 8;
    const sqH = br.height / 8;

    for (const el of candidates) {
      if (el === boardEl || !el.getBoundingClientRect) continue;
      const r = el.getBoundingClientRect();
      // Must be roughly piece-sized (between 30% and 125% of one square)
      if (r.width < sqW * 0.28 || r.width > sqW * 1.25 || r.height < sqH * 0.28 || r.height > sqH * 1.25) continue;
      const rc = getRectRelativeSquare(el, boardEl, orientation);
      if (!rc) continue;
      const expectedPiece = startGrid[rc[0]][rc[1]];
      if (!expectedPiece) continue;
      const fp = getElementPieceFingerprint(el);
      if (fp && !fingerprintMap[fp]) {
        fingerprintMap[fp] = expectedPiece;
      }
    }

    // Need at least 6 distinct piece types learned (e.g. w/b pawns + majors) to be valid
    const distinctPieces = new Set(Object.values(fingerprintMap));
    return distinctPieces.size >= 6 ? fingerprintMap : null;
  }

  /**
   * Parses a board using a user-learned fingerprintMap (works even on completely
   * obfuscated sites, sprite sheets, and custom SVGs!).
   */
  function parseWithLearnedFingerprints(doc, hostname, savedProfile) {
    if (!doc || !savedProfile || !savedProfile.fingerprintMap) return null;
    const board = savedProfile.selector ? doc.querySelector(savedProfile.selector) : null;
    if (!board || !board.getBoundingClientRect) return null;
    const br = board.getBoundingClientRect();
    if (br.width < 120 || br.height < 120) return null;
    const sqW = br.width / 8;
    const sqH = br.height / 8;

    const orientation = detectOrientationFromCoords(board, doc) || savedProfile.orientation || 'white';
    const grid = ChessCore.createEmptyGrid();
    const fpMap = savedProfile.fingerprintMap;
    let parsedCount = 0;

    for (const el of board.querySelectorAll('img, svg, use, [data-piece], div, span')) {
      if (el === board || !el.getBoundingClientRect) continue;
      const r = el.getBoundingClientRect();
      if (r.width < sqW * 0.28 || r.width > sqW * 1.25 || r.height < sqH * 0.28 || r.height > sqH * 1.25) continue;
      const fp = getElementPieceFingerprint(el);
      const fenChar = fp && fpMap[fp];
      if (!fenChar) continue;
      const rc = getRectRelativeSquare(el, board, orientation);
      if (rc) {
        grid[rc[0]][rc[1]] = fenChar;
        parsedCount++;
      }
    }

    if (parsedCount < 2) return null;
    const host = (hostname || '').replace(/^www\./, '') || 'Gelerntes Brett';
    return {
      site: host,
      parserId: 'learned-dom',
      tier: 1,
      fromSavedProfile: true,
      learnable: false,
      boardElement: board,
      grid,
      orientation,
      turnHint: null,
      lastMoveSquares: [],
    };
  }

  function extractPieceFromElement(el) {
    if (!el) return null;
    // Direct attributes
    const attrs = ['data-piece', 'data-role', 'alt', 'title', 'aria-label', 'src', 'href', 'xlink:href'];
    for (const a of attrs) {
      const v = el.getAttribute && el.getAttribute(a);
      if (v) {
        const ch = parsePieceCode(v);
        if (ch) return ch;
      }
    }
    // Class name tokens
    const cls = typeof el.className === 'string' ? el.className : (el.getAttribute && el.getAttribute('class')) || '';
    if (cls) {
      const ch = parsePieceCode(cls);
      if (ch) return ch;
      const mColor = cls.match(/\b(white|black)\b/i);
      const mRole = cls.match(/\b(pawn|knight|bishop|rook|queen|king)\b/i);
      if (mColor && mRole) return toFenChar(mColor[1], mRole[1]);
      const mShort = cls.match(/\b([wb][pnbrqk])\b/);
      if (mShort) return parsePieceCode(mShort[1]);
    }
    // Inline or computed background-image
    if (el.style && el.style.backgroundImage && el.style.backgroundImage !== 'none') {
      const ch = parsePieceCode(el.style.backgroundImage);
      if (ch) return ch;
    } else if (typeof window !== 'undefined' && window.getComputedStyle && el.nodeType === 1) {
      try {
        const bg = window.getComputedStyle(el).backgroundImage;
        if (bg && bg !== 'none' && bg.includes('url(')) {
          const ch = parsePieceCode(bg);
          if (ch) return ch;
        }
      } catch (_) {}
    }
    // Single Unicode character
    const txt = (el.textContent || '').trim();
    if (txt.length === 1 && UNICODE_PIECE_MAP[txt]) {
      return UNICODE_PIECE_MAP[txt];
    }
    return null;
  }

  function buildCssSelector(el) {
    if (!el || !el.tagName) return '';
    if (el.id) return '#' + el.id.replace(/([^\w-])/g, '\\$1');
    const tag = el.tagName.toLowerCase();
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).filter((c) => c && !/\d{4,}|active|hover|focus|flipped/.test(c)).slice(0, 2)
      : [];
    return cls.length ? `${tag}.${cls.join('.')}` : tag;
  }

  function countPieces(grid) {
    let n = 0;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (grid[r][c]) n++;
      }
    }
    return n;
  }

  function parseTranslateCoords(styleTransform, boardW, boardH) {
    if (!styleTransform) return null;
    const m = styleTransform.match(/translate(?:3d)?\(\s*([-\d.]+)(px|%)\s*,\s*([-\d.]+)(px|%)/i);
    if (!m) return null;
    const x = parseFloat(m[1]);
    const y = parseFloat(m[3]);
    if (m[2] === '%') {
      return { colVis: Math.round(x / 100), rowVis: Math.round(y / 100) };
    }
    if (!boardW || !boardH) return null;
    return {
      colVis: Math.round((x / boardW) * 8),
      rowVis: Math.round((y / boardH) * 8),
    };
  }

  function getRectRelativeSquare(el, boardEl, orientation) {
    if (!el || !boardEl || !el.getBoundingClientRect || !boardEl.getBoundingClientRect) return null;
    const br = boardEl.getBoundingClientRect();
    if (!br || br.width < 40 || br.height < 40) return null;
    const er = el.getBoundingClientRect();
    if (!er || er.width === 0) return null;
    const cx = er.left + er.width / 2 - br.left;
    const cy = er.top + er.height / 2 - br.top;
    const colVis = Math.floor((cx / br.width) * 8);
    const rowVis = Math.floor((cy / br.height) * 8);
    if (colVis < 0 || colVis > 7 || rowVis < 0 || rowVis > 7) return null;
    return [orientation === 'black' ? 7 - rowVis : rowVis, orientation === 'black' ? 7 - colVis : colVis];
  }

  function visualToBoardRC(rowVis, colVis, orientation) {
    if (rowVis < 0 || rowVis > 7 || colVis < 0 || colVis > 7) return null;
    return [orientation === 'black' ? 7 - rowVis : rowVis, orientation === 'black' ? 7 - colVis : colVis];
  }

  /**
   * Robust piece-based orientation inference (works in opening, midgame, and endgame!).
   * Assumes `grid` was read in visual top-to-bottom (row 0 = top, row 7 = bottom) order.
   */
  function inferOrientationFromPieces(grid) {
    let wRowSum = 0, wCnt = 0, bRowSum = 0, bCnt = 0;
    let wPawnSum = 0, wPawnCnt = 0, bPawnSum = 0, bPawnCnt = 0;
    let wKingRow = -1, bKingRow = -1;

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = grid[r][c];
        if (!p) continue;
        if (p === 'K') wKingRow = r;
        if (p === 'k') bKingRow = r;
        if (p === 'P') { wPawnSum += r; wPawnCnt++; }
        if (p === 'p') { bPawnSum += r; bPawnCnt++; }
        if (ChessCore.isWhitePiece(p)) { wRowSum += r; wCnt++; }
        else { bRowSum += r; bCnt++; }
      }
    }

    // Signal 1: Kings on opposite halves of the board (extremely reliable across opening & midgame)
    if (wKingRow >= 0 && bKingRow >= 0) {
      if (wKingRow <= 2 && bKingRow >= 5) return 'black';
      if (bKingRow <= 2 && wKingRow >= 5) return 'white';
    }

    // Signal 2: Pawn mass centroids (pawns advance forward, rarely cross completely)
    if (wPawnCnt >= 2 && bPawnCnt >= 2) {
      const wPAvg = wPawnSum / wPawnCnt;
      const bPAvg = bPawnSum / bPawnCnt;
      if (wPAvg < bPAvg - 0.8) return 'black';
      if (bPAvg < wPAvg - 0.8) return 'white';
    }

    // Signal 3: Overall piece centroid
    if (wCnt >= 2 && bCnt >= 2) {
      const wAvg = wRowSum / wCnt;
      const bAvg = bRowSum / bCnt;
      if (wAvg < bAvg - 1.0) return 'black';
      if (bAvg < wAvg - 1.0) return 'white';
    }

    return 'white';
  }

  /**
   * Detects board orientation from visible coordinate labels ('1' vs '8', 'a' vs 'h')
   * inside or right around a board container (works on Chess.com SVG coords, Lichess <coords>,
   * ChessTempo, React-Chessboard, HTML tables, etc.).
   * Returns 'white' | 'black' | null if inconclusive.
   */
  function detectOrientationFromCoords(boardEl, doc) {
    const scope = (boardEl && boardEl.parentElement) || boardEl || doc;
    if (!scope || !scope.querySelectorAll) return null;

    // Explicit Chessground / data-orientation classes
    if (boardEl) {
      const cls = typeof boardEl.className === 'string' ? boardEl.className : '';
      if (/\b(flipped|orientation-black|ct-board-flipped|board-flipped)\b/i.test(cls)) return 'black';
      const dataOrient = boardEl.getAttribute && (boardEl.getAttribute('data-orientation') || boardEl.getAttribute('orientation'));
      if (dataOrient) {
        if (dataOrient.toLowerCase().startsWith('b')) return 'black';
        if (dataOrient.toLowerCase().startsWith('w')) return 'white';
      }
      const cgWrap = boardEl.closest && boardEl.closest('.cg-wrap, .flipped, [data-orientation]');
      if (cgWrap) {
        if (cgWrap.classList && (cgWrap.classList.contains('orientation-black') || cgWrap.classList.contains('flipped'))) return 'black';
        const d2 = cgWrap.getAttribute && cgWrap.getAttribute('data-orientation');
        if (d2 && d2.toLowerCase().startsWith('b')) return 'black';
      }
    }

    if (scope.querySelector && scope.querySelector('coords.ranks.black, coords.files.black')) {
      return 'black';
    }

    // Inspect coordinate label text positions ('1' vs '8' vertically, 'a' vs 'h' horizontally)
    const coordEls = scope.querySelectorAll('svg.coordinates text, coords coord, .coordinate-light, .coordinate-dark, .notation-322f9, [class*="coord"] text, [class*="coord"] span, [class*="rank"], [class*="file"]');
    let r1El = null, r8El = null, faEl = null, fhEl = null;
    const rankOrder = [];
    const fileOrder = [];

    for (const ce of coordEls) {
      const t = (ce.textContent || '').trim().toLowerCase();
      if (t === '1') { r1El = ce; rankOrder.push('1'); }
      else if (t === '8') { r8El = ce; rankOrder.push('8'); }
      else if (t === 'a') { faEl = ce; fileOrder.push('a'); }
      else if (t === 'h') { fhEl = ce; fileOrder.push('h'); }
    }

    // Bounding-rect comparison (most accurate when layout is available)
    if (r1El && r8El && r1El.getBoundingClientRect && r8El.getBoundingClientRect) {
      const b1 = r1El.getBoundingClientRect();
      const b8 = r8El.getBoundingClientRect();
      if (b1.height > 0 && b8.height > 0 && Math.abs(b1.top - b8.top) > 10) {
        return b1.top < b8.top ? 'black' : 'white';
      }
    }
    if (faEl && fhEl && faEl.getBoundingClientRect && fhEl.getBoundingClientRect) {
      const ba = faEl.getBoundingClientRect();
      const bh = fhEl.getBoundingClientRect();
      if (ba.width > 0 && bh.width > 0 && Math.abs(ba.left - bh.left) > 10) {
        return bh.left < ba.left ? 'black' : 'white';
      }
    }

    // SVG y-attribute comparison (works even without layout / in unit tests!)
    if (r1El && r8El && r1El.getAttribute && r8El.getAttribute) {
      const y1 = parseFloat(r1El.getAttribute('y'));
      const y8 = parseFloat(r8El.getAttribute('y'));
      if (!isNaN(y1) && !isNaN(y8) && Math.abs(y1 - y8) > 1) {
        return y1 < y8 ? 'black' : 'white';
      }
    }

    // DOM order fallback for rank lists (first label in top-to-bottom list)
    if (rankOrder.length >= 2 && rankOrder[0] !== rankOrder[rankOrder.length - 1]) {
      return rankOrder[0] === '1' ? 'black' : 'white';
    }
    if (fileOrder.length >= 2 && fileOrder[0] !== fileOrder[fileOrder.length - 1]) {
      return fileOrder[0] === 'h' ? 'black' : 'white';
    }

    return null;
  }

  /**
   * Auto-detects player color (white vs black at bottom) on HTML5 <canvas> chessboards
   * by comparing average luminance of top 2 ranks (rows 0-1) vs bottom 2 ranks (rows 6-7).
   * Because light & dark squares balance symmetrically in both bands, brighter pieces = White!
   */
  function detectCanvasOrientationFromSig(sig) {
    if (!sig || sig.length !== 256) return null;
    let topLum = 0, botLum = 0;
    for (let vr = 0; vr < 2; vr++) {
      for (let vc = 0; vc < 8; vc++) {
        const b = (vr * 8 + vc) * 4;
        topLum += sig[b] * 0.3 + sig[b + 1] * 0.59 + sig[b + 2] * 0.11;
      }
    }
    for (let vr = 6; vr < 8; vr++) {
      for (let vc = 0; vc < 8; vc++) {
        const b = (vr * 8 + vc) * 4;
        botLum += sig[b] * 0.3 + sig[b + 1] * 0.59 + sig[b + 2] * 0.11;
      }
    }
    topLum /= 16;
    botLum /= 16;
    if (topLum > botLum + 5) return 'black';
    if (botLum > topLum + 5) return 'white';
    return null;
  }

  function flipGrid180(grid) {
    const out = ChessCore.createEmptyGrid();
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        out[7 - r][7 - c] = grid[r][c];
      }
    }
    return out;
  }

  /**
   * Universal Multi-Signal Mid-Game Turn Detector.
   * Works even when the extension is opened mid-game on any supported or auto-discovered site!
   * Priority order:
   *   1. Start position -> 'w'
   *   2. Mathematical check state (if exactly one king is in check, that side MUST move!)
   *   3. Site-specific hint (active clock / site move-list / site last-move highlight)
   *   4. Generic last-move highlight square inspection on the board
   *   5. Generic page turn-text / ARIA / data-turn indicators ("Black to move", "Schwarz am Zug", etc.)
   *   6. Generic PGN / move-list ply counter
   *   7. Move-1 opening asymmetry (all Black pieces untouched while White moved -> 'b')
   */
  function inferTurnUniversal(doc, grid, boardEl, orientation, siteTurnHint = null, lastMoveSquares = []) {
    if (!grid) return siteTurnHint || 'w';

    const boardFen = ChessCore.gridToBoardFen(grid);
    // 1. Exact starting position is always White to move
    if (boardFen === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR') {
      return 'w';
    }

    // 2. Mathematical certainty: if exactly one king is currently in check, that side MUST be to move!
    const wInCheck = ChessCore.isInCheck(grid, 'w');
    const bInCheck = ChessCore.isInCheck(grid, 'b');
    if (wInCheck && !bInCheck) return 'w';
    if (bInCheck && !wInCheck) return 'b';

    // 3. Site-specific parser hint (active clock / site highlight / site ply count)
    if (siteTurnHint === 'w' || siteTurnHint === 'b') {
      return siteTurnHint;
    }

    // 4. Generic last-move highlight inspection inside boardEl
    if (lastMoveSquares && lastMoveSquares.length >= 1) {
      let occupiedColors = new Set();
      for (const sq of lastMoveSquares) {
        const rc = ChessCore.sqToRowCol(sq);
        const p = rc ? grid[rc[0]][rc[1]] : null;
        if (p) occupiedColors.add(ChessCore.pieceColor(p));
      }
      if (occupiedColors.size === 1) {
        return ChessCore.oppositeColor(Array.from(occupiedColors)[0]);
      }
    }

    if (boardEl && boardEl.querySelectorAll) {
      const hlEls = boardEl.querySelectorAll('[class*="last-move"], [class*="lastmove"], [class*="last_move"], [data-last-move="true"]');
      if (hlEls.length >= 1 && hlEls.length <= 4) {
        const colors = new Set();
        for (const hl of hlEls) {
          let rc = null;
          const ds = hl.getAttribute && hl.getAttribute('data-square');
          if (ds) rc = ChessCore.sqToRowCol(ds.toLowerCase());
          if (!rc) rc = getRectRelativeSquare(hl, boardEl, orientation || 'white');
          const p = rc ? grid[rc[0]][rc[1]] : null;
          if (p) colors.add(ChessCore.pieceColor(p));
        }
        if (colors.size === 1) {
          return ChessCore.oppositeColor(Array.from(colors)[0]);
        }
      }
    }

    // 5. Generic page turn indicators (text, data-turn, active turn badges)
    if (doc && doc.querySelectorAll) {
      const turnNodes = doc.querySelectorAll(
        '[data-turn], [class*="turn"], [class*="status"], [class*="to-move"], [id*="turn"], [id*="status"]'
      );
      for (const node of turnNodes) {
        const dt = node.getAttribute && node.getAttribute('data-turn');
        if (dt) {
          const low = dt.toLowerCase();
          if (low === 'w' || low === 'white') return 'w';
          if (low === 'b' || low === 'black') return 'b';
        }
        const txt = (node.textContent || '').trim();
        if (txt.length > 0 && txt.length < 80) {
          if (/\b(black\s+to\s+move|black'?s?\s+turn|schwarz\s+am\s+zug|schwarz\s+zieht)\b/i.test(txt)) return 'b';
          if (/\b(white\s+to\s+move|white'?s?\s+turn|weiß\s+am\s+zug|weiss\s+am\s+zug|weiß\s+zieht)\b/i.test(txt)) return 'w';
        }
      }

      // 6. Generic PGN / move-list ply counter
      const moveContainers = doc.querySelectorAll('.moves, .move-list, .pgn, [class*="movelist"], [class*="notation"]');
      for (const mc of moveContainers) {
        const txt = (mc.textContent || '').trim();
        if (!txt || txt.length > 5000) continue;
        // Count algebraic chess moves like "e4", "Nf3", "O-O", "Qxf7+"
        const moveTokens = txt.match(/\b(?:O-O-O|O-O|[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?)\b/g);
        if (moveTokens && moveTokens.length >= 1) {
          return moveTokens.length % 2 === 0 ? 'w' : 'b';
        }
      }
    }

    // 7. Opening asymmetry: if Black's starting 2 ranks are 100% untouched while White moved -> Black to move!
    const startGrid = ChessCore.parseFen(ChessCore.START_FEN).grid;
    let blackUntouched = true;
    let whiteUntouched = true;
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 8; c++) {
        if (grid[r][c] !== startGrid[r][c]) blackUntouched = false;
      }
    }
    for (let r = 6; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (grid[r][c] !== startGrid[r][c]) whiteUntouched = false;
      }
    }
    if (blackUntouched && !whiteUntouched) return 'b';

    return 'w';
  }

  // =========================================================================
  // TIER 1: Built-In Exact Parsers
  // =========================================================================

  function queryBoardPieces(board, selector) {
    if (!board) return [];
    const direct = board.querySelectorAll ? Array.from(board.querySelectorAll(selector)) : [];
    if (direct.length > 0) return direct;
    if (board.shadowRoot && board.shadowRoot.querySelectorAll) {
      return Array.from(board.shadowRoot.querySelectorAll(selector));
    }
    return [];
  }

  /**
   * Detects if a chess website is showing a Game Over banner/modal (resignation, timeout,
   * draw agreement, checkmate) so post-game analysis unlocks immediately after game end.
   */
  function detectSiteGameOver(doc, hostname = '') {
    if (!doc || !doc.querySelector) return false;
    const host = (hostname || '').toLowerCase();

    if (host.includes('chess.com')) {
      if (doc.querySelector('.game-over-modal-content, .game-over-header-component, .modal-game-over-component, [data-cy="game-over-modal"]')) {
        return true;
      }
      const resEl = doc.querySelector('.result-row, .game-result-component');
      if (resEl && /\b(1-0|0-1|1\/2-1\/2|½-½)\b/.test(resEl.textContent || '')) return true;
    }

    if (host.includes('lichess.org')) {
      const resEl = doc.querySelector('.rcontrols .result-wrap .result, .game__meta .status, .result-wrap .status');
      if (resEl) {
        const txt = (resEl.textContent || '').trim();
        if (/\b(1-0|0-1|½-½|checkmate|resigned|time\s*out|stalemate|draw|aborted|aufgegeben|schachmatt|patt|remis|zeit\s*abgelaufen)\b/i.test(txt)) {
          return true;
        }
      }
    }

    // Generic game-over modal/status indicators
    const generic = doc.querySelectorAll('[class*="game-over"], [class*="gameover"], [class*="game-result"], [data-game-over="true"]');
    for (const el of generic) {
      if (el.getBoundingClientRect) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
      }
      const txt = (el.textContent || '').trim();
      if (txt.length > 0 && txt.length < 180 && /\b(wins|won|gewinnt|gewonnen|draw|remis|checkmate|schachmatt|resign|aufgegeben|rematch|new\s*game|neues\s*spiel|1-0|0-1|½-½)\b/i.test(txt)) {
        return true;
      }
    }
    return false;
  }

  /** 1) Chess.com & ChessKid */
  function parseChessCom(doc, hostname) {
    const board = doc.querySelector('wc-chess-board, chess-board, .board-layout-chessboard .board, div.board');
    if (!board) return null;
    const pieces = queryBoardPieces(board, '.piece');
    if (!pieces || pieces.length === 0) return null;

    const grid = ChessCore.createEmptyGrid();
    const orientation = detectOrientationFromCoords(board, doc) || (board.classList.contains('flipped') ? 'black' : 'white');
    let parsedCount = 0;

    for (const el of pieces) {
      if (el.classList.contains('dragging')) continue;
      const cls = el.className || '';
      const pieceMatch = cls.match(/\b([wb][pnbrqk])\b/);
      const fenChar = pieceMatch ? parsePieceCode(pieceMatch[1]) : extractPieceFromElement(el);
      if (!fenChar) continue;

      let rc = null;
      const sqNumMatch = cls.match(/\bsquare-(\d)(\d)\b/);
      if (sqNumMatch) {
        const fileIdx = parseInt(sqNumMatch[1], 10) - 1;
        const row = 8 - parseInt(sqNumMatch[2], 10);
        if (fileIdx >= 0 && fileIdx <= 7 && row >= 0 && row <= 7) rc = [row, fileIdx];
      }
      if (!rc) {
        const sqAlgMatch = cls.match(/\bsquare-([a-h][1-8])\b/i);
        if (sqAlgMatch) rc = ChessCore.sqToRowCol(sqAlgMatch[1].toLowerCase());
      }
      if (!rc && el.getAttribute) {
        const ds = el.getAttribute('data-square');
        if (ds) rc = ChessCore.sqToRowCol(ds.toLowerCase());
      }
      if (!rc) rc = getRectRelativeSquare(el, board, orientation);
      if (rc) {
        grid[rc[0]][rc[1]] = fenChar;
        parsedCount++;
      }
    }
    if (parsedCount < 2) return null;

    const lastMoveSquares = [];
    for (const hl of board.querySelectorAll('.highlight')) {
      const m = (hl.className || '').match(/\bsquare-(\d)(\d)\b/);
      if (m) {
        const sq = ChessCore.rowColToSq(8 - parseInt(m[2], 10), parseInt(m[1], 10) - 1);
        if (sq && !lastMoveSquares.includes(sq)) lastMoveSquares.push(sq);
      }
    }

    let turnHint = null;
    const bottomActive = doc.querySelector('.clock-bottom.clock-player-turn, .player-bottom .clock-player-turn');
    const topActive = doc.querySelector('.clock-top.clock-player-turn, .player-top .clock-player-turn');
    if (bottomActive && !topActive) turnHint = orientation === 'white' ? 'w' : 'b';
    else if (topActive && !bottomActive) turnHint = orientation === 'white' ? 'b' : 'w';

    if (!turnHint && lastMoveSquares.length >= 2) {
      for (const sq of lastMoveSquares) {
        const rc = ChessCore.sqToRowCol(sq);
        const p = rc ? grid[rc[0]][rc[1]] : null;
        if (p) turnHint = ChessCore.oppositeColor(ChessCore.pieceColor(p));
      }
    }
    if (!turnHint) {
      const plies = doc.querySelectorAll('.main-line-ply, .node-highlight-content, .move-text-component');
      if (plies.length > 0) turnHint = plies.length % 2 === 0 ? 'w' : 'b';
    }

    const host = (hostname || '').toLowerCase();
    return {
      site: host.includes('chesskid') ? 'ChessKid' : 'Chess.com',
      parserId: 'chesscom',
      tier: 1,
      boardElement: board,
      grid,
      orientation,
      turnHint,
      lastMoveSquares: lastMoveSquares.slice(0, 2),
    };
  }

  /** 2) Lichess.org, PyChess, Chessable, Listudy & Chessground */
  function parseChessground(doc, hostname) {
    const cgBoard = doc.querySelector('cg-board');
    if (!cgBoard) return null;
    const wrap = cgBoard.closest('.cg-wrap') || cgBoard.parentElement;
    const orientation = detectOrientationFromCoords(cgBoard, doc) ||
      (wrap && wrap.classList.contains('orientation-black') ? 'black' : 'white');
    const pieces = cgBoard.querySelectorAll('piece');
    if (!pieces || pieces.length === 0) return null;

    const rect = cgBoard.getBoundingClientRect ? cgBoard.getBoundingClientRect() : { width: 0, height: 0 };
    const boardW = rect.width || parseFloat(cgBoard.style?.width) || (wrap && wrap.getBoundingClientRect ? wrap.getBoundingClientRect().width : 0) || 400;
    const boardH = rect.height || parseFloat(cgBoard.style?.height) || boardW;

    const grid = ChessCore.createEmptyGrid();
    let parsedCount = 0;

    for (const el of pieces) {
      const cls = el.className || '';
      if (cls.includes('ghost') || cls.includes('dragging')) continue;
      const colorMatch = cls.match(/\b(white|black)\b/i);
      const roleMatch = cls.match(/\b(pawn|knight|bishop|rook|queen|king)\b/i);
      if (!colorMatch || !roleMatch) continue;
      const fenChar = toFenChar(colorMatch[1], roleMatch[1]);
      if (!fenChar) continue;

      let rc = null;
      const tr = parseTranslateCoords(el.style ? el.style.transform : '', boardW, boardH);
      if (tr) rc = visualToBoardRC(tr.rowVis, tr.colVis, orientation);
      if (!rc) rc = getRectRelativeSquare(el, cgBoard, orientation);
      if (rc) {
        grid[rc[0]][rc[1]] = fenChar;
        parsedCount++;
      }
    }
    if (parsedCount < 2) return null;

    const lastMoveSquares = [];
    for (const sqEl of cgBoard.querySelectorAll('square.last-move')) {
      let rc = null;
      const tr = parseTranslateCoords(sqEl.style ? sqEl.style.transform : '', boardW, boardH);
      if (tr) rc = visualToBoardRC(tr.rowVis, tr.colVis, orientation);
      if (!rc) rc = getRectRelativeSquare(sqEl, cgBoard, orientation);
      if (rc) {
        const sq = ChessCore.rowColToSq(rc[0], rc[1]);
        if (sq && !lastMoveSquares.includes(sq)) lastMoveSquares.push(sq);
      }
    }

    let turnHint = null;
    const bottomRunning = doc.querySelector('.rclock-bottom.running');
    const topRunning = doc.querySelector('.rclock-top.running');
    if (bottomRunning && !topRunning) turnHint = orientation === 'white' ? 'w' : 'b';
    else if (topRunning && !bottomRunning) turnHint = orientation === 'white' ? 'b' : 'w';

    if (!turnHint && lastMoveSquares.length >= 2) {
      for (const sq of lastMoveSquares) {
        const rc = ChessCore.sqToRowCol(sq);
        const p = rc ? grid[rc[0]][rc[1]] : null;
        if (p) { turnHint = ChessCore.oppositeColor(ChessCore.pieceColor(p)); break; }
      }
    }
    if (!turnHint) {
      const plies = doc.querySelectorAll('l4x kwdb, rm6 kwdb');
      if (plies.length > 0) {
        const active = doc.querySelector('l4x kwdb.a1t, rm6 kwdb.a1t');
        if (active) {
          const idx = Array.from(plies).indexOf(active);
          if (idx >= 0) turnHint = (idx + 1) % 2 === 0 ? 'w' : 'b';
        } else {
          turnHint = plies.length % 2 === 0 ? 'w' : 'b';
        }
      }
    }

    const host = (hostname || '').toLowerCase();
    let siteName = 'Chessground';
    if (host.includes('lichess.org')) siteName = 'Lichess.org';
    else if (host.includes('pychess.org')) siteName = 'PyChess';
    else if (host.includes('chessable.com')) siteName = 'Chessable';
    else if (host.includes('listudy.org')) siteName = 'Listudy';

    return {
      site: siteName,
      parserId: 'chessground',
      tier: 1,
      boardElement: cgBoard,
      grid,
      orientation,
      turnHint,
      lastMoveSquares: lastMoveSquares.slice(0, 2),
    };
  }

  /** 3) ChessTempo */
  function parseChessTempo(doc) {
    const board = doc.querySelector('.ct-board-squares, .ct-board, #chessboard.ct-board-container');
    if (!board) return null;
    const pieces = board.querySelectorAll('.ct-piece, img[class*="ct-piece"]');
    if (!pieces || pieces.length === 0) return null;

    const orientation = board.classList.contains('ct-board-flipped') || !!doc.querySelector('.ct-board-flipped')
      ? 'black' : 'white';
    const grid = ChessCore.createEmptyGrid();
    let parsedCount = 0;

    for (const el of pieces) {
      let fenChar = extractPieceFromElement(el);
      if (!fenChar) {
        const m = (el.className || '').match(/ct-piece-([wb][pnbrqk])/i);
        if (m) fenChar = parsePieceCode(m[1]);
      }
      if (!fenChar) continue;
      let rc = null;
      const ds = el.getAttribute('data-square') || (el.parentElement && el.parentElement.getAttribute('data-square'));
      if (ds) rc = ChessCore.sqToRowCol(ds.toLowerCase());
      if (!rc) rc = getRectRelativeSquare(el, board, orientation);
      if (rc) { grid[rc[0]][rc[1]] = fenChar; parsedCount++; }
    }
    if (parsedCount < 2) return null;

    return {
      site: 'ChessTempo',
      parserId: 'chesstempo',
      tier: 1,
      boardElement: board,
      grid,
      orientation,
      turnHint: null,
      lastMoveSquares: [],
    };
  }

  /** 4) cm-chessboard SVG */
  function parseCmChessboard(doc) {
    const svg = doc.querySelector('svg.cm-chessboard');
    if (!svg) return null;
    const pieces = svg.querySelectorAll('use.piece[data-piece][data-square], [data-piece][data-square]');
    if (!pieces || pieces.length === 0) return null;

    const grid = ChessCore.createEmptyGrid();
    let parsedCount = 0;
    for (const el of pieces) {
      const fenChar = parsePieceCode(el.getAttribute('data-piece'));
      const rc = ChessCore.sqToRowCol((el.getAttribute('data-square') || '').toLowerCase());
      if (fenChar && rc) { grid[rc[0]][rc[1]] = fenChar; parsedCount++; }
    }
    if (parsedCount < 2) return null;

    let orientation = 'white';
    const firstSq = svg.querySelector('.square[data-square]');
    if (firstSq && firstSq.getAttribute('data-square') === 'h1') orientation = 'black';

    return {
      site: 'cm-chessboard',
      parserId: 'cm-chessboard',
      tier: 1,
      boardElement: svg,
      grid,
      orientation,
      turnHint: null,
      lastMoveSquares: [],
    };
  }

  /** 5) Generic [data-square="a1".."h8"] (Chessboard.js, React-Chessboard, 365Chess, 2700Chess, ChessGames, Immortal, ChessArena, etc.) */
  function parseDataSquareBoard(doc, hostname) {
    const squares = doc.querySelectorAll('[data-square]');
    if (!squares || squares.length < 32) return null;

    let sqA1 = null, sqA8 = null;
    const grid = ChessCore.createEmptyGrid();
    let parsedCount = 0;

    for (const sqEl of squares) {
      const sqName = (sqEl.getAttribute('data-square') || '').toLowerCase();
      const rc = ChessCore.sqToRowCol(sqName);
      if (!rc) continue;
      if (sqName === 'a1') sqA1 = sqEl;
      if (sqName === 'a8') sqA8 = sqEl;

      let fenChar = null;
      const pieceEl = sqEl.querySelector('[data-piece], img, svg, use, .piece');
      if (pieceEl) fenChar = extractPieceFromElement(pieceEl);
      if (!fenChar) fenChar = extractPieceFromElement(sqEl);
      if (fenChar) { grid[rc[0]][rc[1]] = fenChar; parsedCount++; }
    }
    if (parsedCount < 2) return null;

    let boardEl = null;
    if (sqA1 && sqA8) {
      let cur = sqA1.parentElement;
      while (cur && cur !== doc.body) {
        if (cur.contains(sqA8)) { boardEl = cur; break; }
        cur = cur.parentElement;
      }
    }

    let orientation = 'white';
    if (sqA1 && sqA8 && sqA1.getBoundingClientRect && sqA8.getBoundingClientRect) {
      const r1 = sqA1.getBoundingClientRect();
      const r8 = sqA8.getBoundingClientRect();
      if (r1.height > 0 && r8.height > 0 && r1.top < r8.top) orientation = 'black';
    }

    const host = (hostname || '').replace(/^www\./, '') || 'Web-Brett';
    return {
      site: host,
      parserId: 'data-square',
      tier: 1,
      boardElement: boardEl,
      grid,
      orientation,
      turnHint: null,
      lastMoveSquares: [],
    };
  }

  /** 6) HTML <table> 8x8 Chessboard (PlayOK, ICC, Wikipedia, classic servers) */
  function parseTableBoard(doc, hostname) {
    const tables = doc.querySelectorAll('table');
    for (const table of tables) {
      const rows = Array.from(table.querySelectorAll('tr')).filter((tr) => tr.querySelectorAll('td, th').length >= 8);
      if (rows.length < 8 || rows.length > 10) continue;

      // Pick the 8 core board rows (ignoring optional coordinate border rows)
      const boardRows = rows.length === 8 ? rows : rows.slice(rows.length === 10 ? 1 : 0, rows.length === 10 ? 9 : 8);
      if (boardRows.length !== 8) continue;

      let grid = ChessCore.createEmptyGrid();
      let parsedCount = 0;

      for (let r = 0; r < 8; r++) {
        const cells = Array.from(boardRows[r].querySelectorAll('td, th'));
        const offset = cells.length === 10 ? 1 : (cells.length === 9 ? 1 : 0);
        if (cells.length < 8) { parsedCount = 0; break; }
        for (let c = 0; c < 8; c++) {
          const cell = cells[c + offset];
          if (!cell) continue;
          const childPiece = cell.querySelector('img, svg, span, div');
          const fenChar = extractPieceFromElement(childPiece) || extractPieceFromElement(cell);
          if (fenChar) { grid[r][c] = fenChar; parsedCount++; }
        }
      }

      if (parsedCount >= 4 && ChessCore.validateKingPresence(grid)) {
        const orientation = detectOrientationFromCoords(table, doc) || inferOrientationFromPieces(grid);
        if (orientation === 'black') grid = flipGrid180(grid);
        const host = (hostname || '').replace(/^www\./, '') || 'Tabellen-Brett';
        return {
          site: host,
          parserId: 'table-grid',
          tier: 1,
          learnable: true,
          learnedProfile: {
            protocol: 'table-grid',
            selector: buildCssSelector(table),
            orientation,
          },
          boardElement: table,
          grid,
          orientation,
          turnHint: null,
          lastMoveSquares: [],
        };
      }
    }
    return null;
  }

  /** 7) 64-Square CSS Grid / Flex Chessboard (PaperGames, BuddyBoardGames, React/Vue apps) */
  function parse64GridBoard(doc, hostname) {
    if (!doc.querySelectorAll) return null;
    const candidates = doc.querySelectorAll('div, section, main, [role="grid"]');
    for (const box of candidates) {
      const directKids = box.children;
      if (!directKids || directKids.length !== 64) continue;
      if (box.getBoundingClientRect) {
        const br = box.getBoundingClientRect();
        if (br.width < 160 || br.height < 160) continue;
        const ratio = br.width / br.height;
        if (ratio < 0.78 || ratio > 1.28) continue;
      }

      let grid = ChessCore.createEmptyGrid();
      let parsedCount = 0;
      for (let i = 0; i < 64; i++) {
        const cell = directKids[i];
        const pieceEl = cell.querySelector('img, svg, use, .piece, [data-piece]') || cell;
        const ch = extractPieceFromElement(pieceEl) || extractPieceFromElement(cell);
        if (ch) {
          grid[Math.floor(i / 8)][i % 8] = ch;
          parsedCount++;
        }
      }

      if (parsedCount >= 4 && ChessCore.validateKingPresence(grid)) {
        const orientation = detectOrientationFromCoords(box, doc) || inferOrientationFromPieces(grid);
        if (orientation === 'black') grid = flipGrid180(grid);
        const host = (hostname || '').replace(/^www\./, '') || 'Grid-Brett';
        return {
          site: host,
          parserId: 'css-grid',
          tier: 1,
          learnable: true,
          learnedProfile: {
            protocol: 'css-grid',
            selector: buildCssSelector(box),
            orientation,
          },
          boardElement: box,
          grid,
          orientation,
          turnHint: null,
          lastMoveSquares: [],
        };
      }
    }
    return null;
  }

  // =========================================================================
  // TIER 2: Auto-Discovery (DOM Spatial Heuristic + HTML5 Canvas Diff-Tracker)
  // =========================================================================

  /** 2A) DOM Spatial Heuristic: discovers arbitrary square containers holding pieces */
  function parseDomHeuristic(doc, hostname, forcedSelector = null) {
    if (!doc.querySelectorAll) return null;
    const boxes = forcedSelector
      ? Array.from(doc.querySelectorAll(forcedSelector))
      : Array.from(doc.querySelectorAll('div, section, svg')).slice(0, 350);

    for (const box of boxes) {
      if (!box.getBoundingClientRect) continue;
      const br = box.getBoundingClientRect();
      if (br.width < 180 || br.height < 180) continue;
      const ratio = br.width / br.height;
      if (ratio < 0.78 || ratio > 1.28) continue;

      const pieceEls = box.querySelectorAll('img, use, [data-piece], [class*="piece"], [class*="pawn"], [class*="king"]');
      if (pieceEls.length < 4 || pieceEls.length > 64) continue;

      let grid = ChessCore.createEmptyGrid();
      let parsedCount = 0;
      for (const pe of pieceEls) {
        const ch = extractPieceFromElement(pe);
        if (!ch) continue;
        const rc = getRectRelativeSquare(pe, box, 'white');
        if (rc) { grid[rc[0]][rc[1]] = ch; parsedCount++; }
      }

      if (parsedCount >= 4 && ChessCore.validateKingPresence(grid)) {
        const orientation = detectOrientationFromCoords(box, doc) || inferOrientationFromPieces(grid);
        if (orientation === 'black') grid = flipGrid180(grid);
        const host = (hostname || '').replace(/^www\./, '') || 'Auto-Brett';
        return {
          site: host,
          parserId: 'dom-heuristic',
          tier: 2,
          learnable: true,
          learnedProfile: {
            protocol: 'dom-heuristic',
            selector: buildCssSelector(box),
            orientation,
          },
          boardElement: box,
          grid,
          orientation,
          turnHint: null,
          lastMoveSquares: [],
        };
      }
    }
    return null;
  }

  /**
   * 2B) HTML5 <canvas> Checkerboard Auto-Detector & Legal-Move Diff Tracker
   * Uses 8x8 checkerboard periodicity scoring to isolate the exact chessboard box
   * even when surrounded by frames, timers, side panels, and buttons.
   */
  function scoreCheckerboardRegion(lum, sw, sh, rx, ry, rSide) {
    const cellW = rSide / 8;
    const cellH = rSide / 8;
    if (cellW < 4) return -1e9;

    // Sample outer-corner mean luminance of each of the 64 squares (avoids center pieces!)
    const cellLum = new Float32Array(64);
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const x1 = Math.min(sw - 1, Math.max(0, Math.round(rx + (c + 0.14) * cellW)));
        const y1 = Math.min(sh - 1, Math.max(0, Math.round(ry + (r + 0.14) * cellH)));
        const x2 = Math.min(sw - 1, Math.max(0, Math.round(rx + (c + 0.86) * cellW)));
        const y2 = Math.min(sh - 1, Math.max(0, Math.round(ry + (r + 0.86) * cellH)));
        cellLum[r * 8 + c] = (lum[y1 * sw + x1] + lum[y1 * sw + x2] + lum[y2 * sw + x1] + lum[y2 * sw + x2]) * 0.25;
      }
    }

    let adjDiff = 0, diagDiff = 0, adjCnt = 0, diagCnt = 0;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const v = cellLum[r * 8 + c];
        if (c < 7) { adjDiff += Math.abs(v - cellLum[r * 8 + c + 1]); adjCnt++; }
        if (r < 7) { adjDiff += Math.abs(v - cellLum[(r + 1) * 8 + c]); adjCnt++; }
        if (r < 7 && c < 7) { diagDiff += Math.abs(v - cellLum[(r + 1) * 8 + c + 1]); diagCnt++; }
      }
    }
    const meanAdj = adjDiff / Math.max(1, adjCnt);
    const meanDiag = diagDiff / Math.max(1, diagCnt);
    // True checkerboard has high adjacent light/dark contrast AND low diagonal variance
    return meanAdj - meanDiag * 1.45;
  }

  function estimateCanvasBoardBounds(canvas) {
    const cw = canvas.width || 600;
    const ch = canvas.height || 600;
    const minDim = Math.min(cw, ch);
    const defaultBounds = {
      x: ((cw - minDim * 0.84) / 2) / cw,
      y: ((ch - minDim * 0.84) / 2) / ch,
      w: (minDim * 0.84) / cw,
      h: (minDim * 0.84) / ch,
    };

    try {
      const scale = Math.min(1, 200 / Math.max(cw, ch));
      const sw = Math.max(64, Math.round(cw * scale));
      const sh = Math.max(64, Math.round(ch * scale));
      const off = document.createElement('canvas');
      off.width = sw;
      off.height = sh;
      const ctx = off.getContext('2d', { willReadFrequently: true });
      if (!ctx) return defaultBounds;
      ctx.drawImage(canvas, 0, 0, sw, sh);
      const img = ctx.getImageData(0, 0, sw, sh).data;

      const lum = new Float32Array(sw * sh);
      for (let i = 0, p = 0; i < img.length; i += 4, p++) {
        lum[p] = img[i] * 0.3 + img[i + 1] * 0.59 + img[i + 2] * 0.11;
      }

      // Coarse-to-fine search for the best 8x8 square checkerboard region
      const minSide = Math.min(sw, sh) * 0.45;
      const maxSide = Math.min(sw, sh) * 0.99;
      let bestScore = 10; // require real checkerboard alternation
      let best = null;

      for (let sideFrac = 0.52; sideFrac <= 0.98; sideFrac += 0.06) {
        const side = Math.min(sw, sh) * sideFrac;
        const maxX = Math.max(0, sw - side);
        const maxY = Math.max(0, sh - side);
        const stepX = Math.max(3, maxX / 8);
        const stepY = Math.max(3, maxY / 8);
        for (let y = 0; y <= maxY + 0.5; y += stepY) {
          for (let x = 0; x <= maxX + 0.5; x += stepX) {
            const sc = scoreCheckerboardRegion(lum, sw, sh, x, y, side);
            if (sc > bestScore) {
              bestScore = sc;
              best = { x, y, side };
            }
          }
        }
      }

      // Fine local refinement around best match
      if (best) {
        let cur = { ...best };
        for (const delta of [4, 2, 1]) {
          let improved = true;
          let guard = 0;
          while (improved && guard++ < 12) {
            improved = false;
            const tries = [
              { x: cur.x - delta, y: cur.y, side: cur.side },
              { x: cur.x + delta, y: cur.y, side: cur.side },
              { x: cur.x, y: cur.y - delta, side: cur.side },
              { x: cur.x, y: cur.y + delta, side: cur.side },
              { x: cur.x, y: cur.y, side: cur.side - delta },
              { x: cur.x, y: cur.y, side: cur.side + delta },
            ];
            for (const t of tries) {
              if (t.x < 0 || t.y < 0 || t.side < minSide || t.side > maxSide) continue;
              if (t.x + t.side > sw || t.y + t.side > sh) continue;
              const sc = scoreCheckerboardRegion(lum, sw, sh, t.x, t.y, t.side);
              if (sc > bestScore + 0.15) {
                bestScore = sc;
                cur = t;
                improved = true;
              }
            }
          }
        }
        return {
          x: cur.x / sw,
          y: cur.y / sh,
          w: cur.side / sw,
          h: cur.side / sh,
        };
      }
    } catch (_) {
      // SecurityError on CORS-tainted canvas -> fallback
    }
    return defaultBounds;
  }

  function sampleCanvas64(canvas, boundsRatio) {
    try {
      const off = document.createElement('canvas');
      off.width = 160;
      off.height = 160;
      const ctx = off.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;

      const sx = boundsRatio.x * canvas.width;
      const sy = boundsRatio.y * canvas.height;
      const sw = boundsRatio.w * canvas.width;
      const sh = boundsRatio.h * canvas.height;
      ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, 160, 160);
      const data = ctx.getImageData(0, 0, 160, 160).data;

      // 64 cells, each 20x20 px -> sample center 12x12 px (avoid grid borders)
      const sig = new Float32Array(64 * 4);
      for (let vr = 0; vr < 8; vr++) {
        for (let vc = 0; vc < 8; vc++) {
          let rSum = 0, gSum = 0, bSum = 0, lumSq = 0, lumSum = 0, cnt = 0;
          const x0 = vc * 20 + 4;
          const y0 = vr * 20 + 4;
          for (let py = y0; py < y0 + 12; py++) {
            for (let px = x0; px < x0 + 12; px++) {
              const i = (py * 160 + px) * 4;
              const r = data[i], g = data[i + 1], b = data[i + 2];
              const lum = r * 0.3 + g * 0.59 + b * 0.11;
              rSum += r; gSum += g; bSum += b;
              lumSum += lum; lumSq += lum * lum;
              cnt++;
            }
          }
          const base = (vr * 8 + vc) * 4;
          const meanLum = lumSum / cnt;
          const stdLum = Math.sqrt(Math.max(0, lumSq / cnt - meanLum * meanLum));
          sig[base] = rSum / cnt;
          sig[base + 1] = gSum / cnt;
          sig[base + 2] = bSum / cnt;
          sig[base + 3] = stdLum;
        }
      }
      return sig;
    } catch (_) {
      return null;
    }
  }

  /**
   * Highlight-resistant full-board move scorer for HTML5 <canvas> games.
   * Handles:
   *  - Fading last-move highlights from previous move (down-weights prevFrom/prevTo!)
   *  - Both 1-ply AND 2-ply (player + instant bot reply!) transitions
   *  - Self-healing opposite-turn fallback
   *  - Returns ranked `candidates` so the user can correct an ambiguous move in 1 click!
   */
  function diffCanvasSignatures(sigA, sigB, orientation = 'white') {
    if (!sigA || !sigB || sigA.length !== 256 || sigB.length !== 256) return [];
    const diffs = [];
    for (let vr = 0; vr < 8; vr++) {
      for (let vc = 0; vc < 8; vc++) {
        const base = (vr * 8 + vc) * 4;
        const colorDelta =
          Math.abs(sigA[base] - sigB[base]) +
          Math.abs(sigA[base + 1] - sigB[base + 1]) +
          Math.abs(sigA[base + 2] - sigB[base + 2]);
        const textureDelta = Math.abs(sigA[base + 3] - sigB[base + 3]);
        // Pieces alter inner square texture/variance much more than flat square highlights
        const delta = colorDelta + textureDelta * 2.2;
        const r = orientation === 'black' ? 7 - vr : vr;
        const c = orientation === 'black' ? 7 - vc : vc;
        diffs.push({ sq: ChessCore.rowColToSq(r, c), delta, colorDelta, textureDelta });
      }
    }
    diffs.sort((a, b) => b.delta - a.delta);
    return diffs;
  }

  function matchCanvasLegalMove(state, diffs, options = {}) {
    if (!state || !diffs || diffs.length < 4) return null;
    const minThresh = options.threshold || 22;
    if (diffs[0].delta < minThresh || diffs[1].delta < minThresh * 0.8) return null;

    const prevHighlight = new Set(options.prevMoveSquares || []);
    const bySq = new Map();
    let totalDelta = 0;
    for (const d of diffs) {
      // Slightly attenuate previous move highlight-fade squares so they don't mask opponent replies
      const eff = prevHighlight.has(d.sq)
        ? (d.textureDelta > 10 ? d.delta * 0.9 : d.delta * 0.45)
        : d.delta;
      bySq.set(d.sq, { ...d, eff });
      totalDelta += eff;
    }

    const getEff = (sq) => (bySq.get(sq)?.eff || 0);
    const getTex = (sq) => (bySq.get(sq)?.textureDelta || 0);

    const scoreSinglePlyMoves = (st) => {
      const legal = ChessCore.generateLegalMoves(st);
      const scored = [];
      for (const mv of legal) {
        const involved = [mv.from, mv.to];
        if (mv.castle === 'K') involved.push('h1', 'f1');
        else if (mv.castle === 'Q') involved.push('a1', 'd1');
        else if (mv.castle === 'k') involved.push('h8', 'f8');
        else if (mv.castle === 'q') involved.push('a8', 'd8');
        else if (mv.enPassant) {
          const epCapSq = mv.to[0] + mv.from[1];
          involved.push(epCapSq);
        }

        const invSum = involved.reduce((acc, s) => acc + getEff(s), 0);
        const minSq = Math.min(...involved.map((s) => getEff(s)));
        if (minSq < minThresh * 0.55) continue;

        const avgInv = invSum / involved.length;
        const restDelta = Math.max(0, totalDelta - invSum) / Math.max(1, 64 - involved.length);
        const texBonus = (getTex(mv.from) + getTex(mv.to)) * 0.35;
        const score = avgInv * 1.1 + minSq * 0.5 + texBonus - restDelta * 1.8;
        scored.push({ mv, score, san: ChessCore.moveToSan(st, mv, legal) });
      }
      scored.sort((a, b) => b.score - a.score);
      // Deduplicate pawn promotions to prefer Queen first
      const seen = new Set();
      const deduped = [];
      for (const item of scored) {
        const key = item.mv.from + item.mv.to;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
      }
      return deduped;
    };

    const single = scoreSinglePlyMoves(state);
    const best1 = single[0] || null;

    // Also evaluate 2-ply (player + instant bot reply) when 3+ squares changed strongly
    let best2 = null;
    const activeSquares = new Set(diffs.slice(0, 7).filter((d) => d.delta > minThresh * 0.7).map((d) => d.sq));
    if (activeSquares.size >= 3) {
      const legal1 = ChessCore.generateLegalMoves(state).filter((m) => activeSquares.has(m.from) && activeSquares.has(m.to));
      for (const m1 of legal1) {
        const mid = ChessCore.applyMoveRaw(state, m1);
        const legal2 = ChessCore.generateLegalMoves(mid).filter((m) => activeSquares.has(m.from) && activeSquares.has(m.to));
        for (const m2 of legal2) {
          const union = Array.from(new Set([m1.from, m1.to, m2.from, m2.to]));
          const minSq = Math.min(...union.map((s) => getEff(s)));
          if (minSq < minThresh * 0.6) continue;
          const invSum = union.reduce((acc, s) => acc + getEff(s), 0);
          const avgInv = invSum / union.length;
          const restDelta = Math.max(0, totalDelta - invSum) / Math.max(1, 64 - union.length);
          const sc = avgInv * 1.15 + minSq * 0.45 - restDelta * 1.9;
          if (!best2 || sc > best2.score) {
            best2 = { m1, m2, score: sc, mid };
          }
        }
      }
    }

    // Prefer 2-ply if 4 distinct squares clearly moved AND 2-ply beats 1-ply
    if (best2 && (!best1 || (diffs[3].delta > minThresh * 0.8 && best2.score > best1.score * 0.96))) {
      const nextState = ChessCore.applyMoveRaw(best2.mid, best2.m2);
      return {
        moves: [best2.m1, best2.m2],
        nextState,
        uci: best2.m2.uci,
        from: best2.m2.from,
        to: best2.m2.to,
        confidence: Math.min(0.99, best2.score / 120),
        candidates: single.slice(0, 5).map((c) => ({ uci: c.mv.uci, san: c.san, score: Math.round(c.score) })),
      };
    }

    if (best1 && best1.score >= minThresh * 0.95) {
      return {
        moves: [best1.mv],
        nextState: ChessCore.applyMoveRaw(state, best1.mv),
        uci: best1.mv.uci,
        from: best1.mv.from,
        to: best1.mv.to,
        confidence: Math.min(0.99, best1.score / 120),
        candidates: single.slice(0, 5).map((c) => ({ uci: c.mv.uci, san: c.san, score: Math.round(c.score) })),
      };
    }

    // Self-heal: check opposite turn 1-ply if turn was out of sync
    const oppState = { ...state, turn: ChessCore.oppositeColor(state.turn), ep: null };
    const oppSingle = scoreSinglePlyMoves(oppState);
    if (oppSingle[0] && oppSingle[0].score >= minThresh * 1.1) {
      const mvOpp = oppSingle[0].mv;
      return {
        moves: [mvOpp],
        nextState: ChessCore.applyMoveRaw(oppState, mvOpp),
        uci: mvOpp.uci,
        from: mvOpp.from,
        to: mvOpp.to,
        confidence: Math.min(0.95, oppSingle[0].score / 130),
        candidates: oppSingle.slice(0, 5).map((c) => ({ uci: c.mv.uci, san: c.san, score: Math.round(c.score) })),
      };
    }

    return null;
  }

  function detectCanvasBoard(doc, hostname, savedProfile = null) {
    if (!doc.querySelectorAll) return null;
    const selector = (savedProfile && savedProfile.protocol === 'canvas-diff' && savedProfile.selector) || 'canvas';
    const canvases = Array.from(doc.querySelectorAll(selector));
    if (canvases.length === 0) return null;

    let bestCanvas = null;
    let bestArea = 0;
    for (const cv of canvases) {
      if (!cv.getBoundingClientRect) continue;
      const r = cv.getBoundingClientRect();
      if (r.width < 220 || r.height < 220) continue;
      const area = r.width * r.height;
      if (area > bestArea) { bestArea = area; bestCanvas = cv; }
    }
    if (!bestCanvas) return null;

    // Only activate canvas auto-discovery on chess-like pages OR saved canvas profiles
    const host = (hostname || '').toLowerCase();
    const title = (doc.title || '').toLowerCase();
    const isChessContext = !!(savedProfile && savedProfile.protocol === 'canvas-diff') ||
      /chess|schach|gamedistribution|chessmultiplayer/.test(host + ' ' + title);
    if (!isChessContext) return null;

    const boundsRatio = (savedProfile && savedProfile.boundsRatio) || estimateCanvasBoardBounds(bestCanvas);
    // Auto-detect whether White or Black pieces sit at the bottom of the canvas!
    const initSig = sampleCanvas64(bestCanvas, boundsRatio);
    const detectedOrient = detectCanvasOrientationFromSig(initSig);
    const orientation = detectedOrient || (savedProfile && savedProfile.orientation) || 'white';

    return {
      site: host.includes('gamedistribution') || host.includes('chessmultiplayer')
        ? 'ChessMultiplayer (Canvas)'
        : (host.replace(/^www\./, '') || 'Canvas-Brett'),
      parserId: 'canvas-diff',
      tier: 2,
      isCanvas: true,
      learnable: true,
      learnedProfile: {
        protocol: 'canvas-diff',
        selector: buildCssSelector(bestCanvas),
        boundsRatio,
        orientation,
      },
      boardElement: bestCanvas,
      boundsRatio,
      orientation,
    };
  }

  /**
   * Master detection entry point with Tier-0 Saved Profile -> Tier-1 Exact -> Tier-2 Auto-Discovery.
   */
  function detectBoard(doc, hostname = '', savedProfile = null) {
    if (!doc) return null;
    const host = (hostname || (doc.location && doc.location.hostname) || '').toLowerCase();

    // Tier 0: Try user's previously confirmed learned protocol first
    const finalize = (res) => {
      if (!res) return null;
      if (res.grid) {
        res.turnHint = inferTurnUniversal(
          doc,
          res.grid,
          res.boardElement,
          res.orientation,
          res.turnHint,
          res.lastMoveSquares
        );
      }
      res.gameOverOnSite = detectSiteGameOver(doc, host);
      return res;
    };

    if (savedProfile && savedProfile.protocol) {
      let res = null;
      if (savedProfile.protocol === 'learned-dom') res = parseWithLearnedFingerprints(doc, host, savedProfile);
      else if (savedProfile.protocol === 'dom-heuristic') res = parseDomHeuristic(doc, host, savedProfile.selector);
      else if (savedProfile.protocol === 'table-grid') res = parseTableBoard(doc, host);
      else if (savedProfile.protocol === 'css-grid') res = parse64GridBoard(doc, host);
      else if (savedProfile.protocol === 'canvas-diff') res = detectCanvasBoard(doc, host, savedProfile);
      if (res) {
        res.fromSavedProfile = true;
        res.learnable = false;
        return finalize(res);
      }
    }

    // Tier 1: Domain-prioritized built-in parsers
    if (host.includes('chess.com') || host.includes('chesskid.com')) {
      const r = parseChessCom(doc, host);
      if (r) return finalize(r);
    }
    if (host.includes('lichess.org') || host.includes('pychess.org') || host.includes('chessable.com') || host.includes('listudy.org')) {
      const r = parseChessground(doc, host);
      if (r) return finalize(r);
    }
    if (host.includes('chesstempo.com')) {
      const r = parseChessTempo(doc);
      if (r) return finalize(r);
    }

    // Tier 1 generic cascade
    const tier1 =
      parseChessCom(doc, host) ||
      parseChessground(doc, host) ||
      parseChessTempo(doc) ||
      parseCmChessboard(doc) ||
      parseDataSquareBoard(doc, host) ||
      parseTableBoard(doc, host) ||
      parse64GridBoard(doc, host);
    if (tier1) return finalize(tier1);

    // Tier 2: Auto-Discovery (DOM Spatial Heuristic, then HTML5 Canvas Diff-Tracker)
    return finalize(parseDomHeuristic(doc, host) || detectCanvasBoard(doc, host, savedProfile) || null);
  }

  return {
    detectBoard,
    parseChessCom,
    parseChessground,
    parseChessTempo,
    parseCmChessboard,
    parseDataSquareBoard,
    parseTableBoard,
    parse64GridBoard,
    parseDomHeuristic,
    learnDomFingerprintsFromStart,
    parseWithLearnedFingerprints,
    getElementPieceFingerprint,
    detectCanvasBoard,
    detectOrientationFromCoords,
    detectCanvasOrientationFromSig,
    detectSiteGameOver,
    inferOrientationFromPieces,
    sampleCanvas64,
    diffCanvasSignatures,
    matchCanvasLegalMove,
    inferTurnUniversal,
    parsePieceCode,
    countPieces,
  };
});
