/**
 * Complete, self-contained FIDE Chess Rules & Utilities module.
 * Works in Browser (ES module / window global) and Node.js (CommonJS/ESM).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ChessCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const FILES = 'abcdefgh';
  const RANKS = '87654321'; // row 0 = rank 8, row 7 = rank 1

  const PIECE_TYPES = { p: 'p', n: 'n', b: 'b', r: 'r', q: 'q', k: 'k' };

  function sqToRowCol(sq) {
    if (!sq || sq.length !== 2) return null;
    const col = FILES.indexOf(sq[0]);
    const row = 8 - parseInt(sq[1], 10);
    if (col < 0 || col > 7 || isNaN(row) || row < 0 || row > 7) return null;
    return [row, col];
  }

  function rowColToSq(row, col) {
    if (row < 0 || row > 7 || col < 0 || col > 7) return null;
    return FILES[col] + (8 - row);
  }

  function isWhitePiece(ch) {
    return ch && ch >= 'A' && ch <= 'Z';
  }

  function isBlackPiece(ch) {
    return ch && ch >= 'a' && ch <= 'z';
  }

  function pieceColor(ch) {
    if (!ch) return null;
    return isWhitePiece(ch) ? 'w' : 'b';
  }

  function pieceType(ch) {
    return ch ? ch.toLowerCase() : null;
  }

  function oppositeColor(c) {
    return c === 'w' ? 'b' : 'w';
  }

  function createEmptyGrid() {
    return Array.from({ length: 8 }, () => Array(8).fill(null));
  }

  function cloneGrid(grid) {
    return grid.map((r) => r.slice());
  }

  function gridToBoardFen(grid) {
    const rows = [];
    for (let r = 0; r < 8; r++) {
      let empty = 0;
      let str = '';
      for (let c = 0; c < 8; c++) {
        const p = grid[r][c];
        if (!p) {
          empty++;
        } else {
          if (empty > 0) {
            str += empty;
            empty = 0;
          }
          str += p;
        }
      }
      if (empty > 0) str += empty;
      rows.push(str);
    }
    return rows.join('/');
  }

  function boardFenToGrid(boardFen) {
    const grid = createEmptyGrid();
    const rows = boardFen.split('/');
    if (rows.length !== 8) return null;
    for (let r = 0; r < 8; r++) {
      let c = 0;
      for (const ch of rows[r]) {
        if (ch >= '1' && ch <= '8') {
          c += parseInt(ch, 10);
        } else if ('pnbrqkPNBRQK'.includes(ch)) {
          if (c > 7) return null;
          grid[r][c++] = ch;
        } else {
          return null;
        }
      }
      if (c !== 8) return null;
    }
    return grid;
  }

  function parseFen(fen) {
    if (!fen || typeof fen !== 'string') return null;
    const parts = fen.trim().split(/\s+/);
    if (parts.length < 1) return null;
    const grid = boardFenToGrid(parts[0]);
    if (!grid) return null;
    const turn = parts[1] === 'b' ? 'b' : 'w';
    const castlingStr = parts[2] || '-';
    const castling = {
      K: castlingStr.includes('K'),
      Q: castlingStr.includes('Q'),
      k: castlingStr.includes('k'),
      q: castlingStr.includes('q'),
    };
    const ep = parts[3] && parts[3] !== '-' && sqToRowCol(parts[3]) ? parts[3] : null;
    const halfmove = parseInt(parts[4], 10) || 0;
    const fullmove = parseInt(parts[5], 10) || 1;
    return { grid, turn, castling, ep, halfmove, fullmove };
  }

  function buildFen(state) {
    const boardPart = gridToBoardFen(state.grid);
    let cStr = '';
    if (state.castling.K) cStr += 'K';
    if (state.castling.Q) cStr += 'Q';
    if (state.castling.k) cStr += 'k';
    if (state.castling.q) cStr += 'q';
    if (!cStr) cStr = '-';
    const ep = state.ep || '-';
    return `${boardPart} ${state.turn} ${cStr} ${ep} ${state.halfmove || 0} ${state.fullmove || 1}`;
  }

  function validateKingPresence(grid) {
    let wk = 0;
    let bk = 0;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (grid[r][c] === 'K') wk++;
        if (grid[r][c] === 'k') bk++;
      }
    }
    return wk === 1 && bk === 1;
  }

  function findKing(grid, color) {
    const target = color === 'w' ? 'K' : 'k';
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (grid[r][c] === target) return [r, c];
      }
    }
    return null;
  }

  function isSquareAttacked(grid, targetR, targetC, byColor) {
    const enemyPawn = byColor === 'w' ? 'P' : 'p';
    const enemyKnight = byColor === 'w' ? 'N' : 'n';
    const enemyBishop = byColor === 'w' ? 'B' : 'b';
    const enemyRook = byColor === 'w' ? 'R' : 'r';
    const enemyQueen = byColor === 'w' ? 'Q' : 'q';
    const enemyKing = byColor === 'w' ? 'K' : 'k';

    // Pawn attacks
    const pawnDir = byColor === 'w' ? 1 : -1;
    const pr = targetR + pawnDir;
    if (pr >= 0 && pr < 8) {
      if (targetC - 1 >= 0 && grid[pr][targetC - 1] === enemyPawn) return true;
      if (targetC + 1 < 8 && grid[pr][targetC + 1] === enemyPawn) return true;
    }

    // Knight attacks
    const knightD = [
      [-2, -1], [-2, 1], [-1, -2], [-1, 2],
      [1, -2], [1, 2], [2, -1], [2, 1],
    ];
    for (const [dr, dc] of knightD) {
      const nr = targetR + dr;
      const nc = targetC + dc;
      if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && grid[nr][nc] === enemyKnight) {
        return true;
      }
    }

    // King attacks
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const nr = targetR + dr;
        const nc = targetC + dc;
        if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && grid[nr][nc] === enemyKing) {
          return true;
        }
      }
    }

    // Sliding straight (Rook / Queen)
    const rookDirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
    for (const [dr, dc] of rookDirs) {
      let nr = targetR + dr;
      let nc = targetC + dc;
      while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
        const p = grid[nr][nc];
        if (p) {
          if (p === enemyRook || p === enemyQueen) return true;
          break;
        }
        nr += dr;
        nc += dc;
      }
    }

    // Sliding diagonal (Bishop / Queen)
    const bishopDirs = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
    for (const [dr, dc] of bishopDirs) {
      let nr = targetR + dr;
      let nc = targetC + dc;
      while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
        const p = grid[nr][nc];
        if (p) {
          if (p === enemyBishop || p === enemyQueen) return true;
          break;
        }
        nr += dr;
        nc += dc;
      }
    }

    return false;
  }

  function isInCheck(grid, color) {
    const kPos = findKing(grid, color);
    if (!kPos) return false;
    return isSquareAttacked(grid, kPos[0], kPos[1], oppositeColor(color));
  }

  function applyMoveRaw(state, move) {
    const grid = cloneGrid(state.grid);
    const castling = { ...state.castling };
    const color = state.turn;
    const [fr, fc] = move.fromRC;
    const [tr, tc] = move.toRC;
    const movingPiece = grid[fr][fc];
    const targetPiece = grid[tr][tc];
    const pType = pieceType(movingPiece);

    grid[fr][fc] = null;

    // En passant capture
    if (move.enPassant) {
      const capRow = color === 'w' ? tr + 1 : tr - 1;
      grid[capRow][tc] = null;
    }

    // Promotion
    if (move.promotion) {
      grid[tr][tc] = color === 'w' ? move.promotion.toUpperCase() : move.promotion.toLowerCase();
    } else {
      grid[tr][tc] = movingPiece;
    }

    // Castling rook move
    if (move.castle === 'K') {
      grid[7][7] = null;
      grid[7][5] = 'R';
    } else if (move.castle === 'Q') {
      grid[7][0] = null;
      grid[7][3] = 'R';
    } else if (move.castle === 'k') {
      grid[0][7] = null;
      grid[0][5] = 'r';
    } else if (move.castle === 'q') {
      grid[0][0] = null;
      grid[0][3] = 'r';
    }

    // Update castling rights
    if (movingPiece === 'K') { castling.K = false; castling.Q = false; }
    if (movingPiece === 'k') { castling.k = false; castling.q = false; }
    if (fr === 7 && fc === 7 || tr === 7 && tc === 7) castling.K = false;
    if (fr === 7 && fc === 0 || tr === 7 && tc === 0) castling.Q = false;
    if (fr === 0 && fc === 7 || tr === 0 && tc === 7) castling.k = false;
    if (fr === 0 && fc === 0 || tr === 0 && tc === 0) castling.q = false;

    // En passant target
    let ep = null;
    if (pType === 'p' && Math.abs(tr - fr) === 2) {
      ep = rowColToSq((fr + tr) / 2, fc);
    }

    const halfmove = (pType === 'p' || targetPiece || move.enPassant) ? 0 : (state.halfmove + 1);
    const fullmove = color === 'b' ? state.fullmove + 1 : state.fullmove;

    return {
      grid,
      turn: oppositeColor(color),
      castling,
      ep,
      halfmove,
      fullmove,
    };
  }

  function generateLegalMoves(state, fromSqFilter = null) {
    const moves = [];
    const { grid, turn, castling, ep } = state;
    const enemy = oppositeColor(turn);
    const filterRC = fromSqFilter ? sqToRowCol(fromSqFilter) : null;

    const pushIfLegal = (move) => {
      const next = applyMoveRaw(state, move);
      if (!isInCheck(next.grid, turn)) {
        moves.push(move);
      }
    };

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (filterRC && (filterRC[0] !== r || filterRC[1] !== c)) continue;
        const p = grid[r][c];
        if (!p || pieceColor(p) !== turn) continue;
        const type = pieceType(p);
        const from = rowColToSq(r, c);

        if (type === 'p') {
          const dir = turn === 'w' ? -1 : 1;
          const startRow = turn === 'w' ? 6 : 1;
          const promoRow = turn === 'w' ? 0 : 7;

          // Single push
          const r1 = r + dir;
          if (r1 >= 0 && r1 < 8 && !grid[r1][c]) {
            const to = rowColToSq(r1, c);
            if (r1 === promoRow) {
              for (const pr of ['q', 'r', 'b', 'n']) {
                pushIfLegal({ from, to, fromRC: [r, c], toRC: [r1, c], piece: p, promotion: pr, uci: from + to + pr });
              }
            } else {
              pushIfLegal({ from, to, fromRC: [r, c], toRC: [r1, c], piece: p, uci: from + to });
              // Double push
              const r2 = r + dir * 2;
              if (r === startRow && !grid[r2][c]) {
                const to2 = rowColToSq(r2, c);
                pushIfLegal({ from, to: to2, fromRC: [r, c], toRC: [r2, c], piece: p, uci: from + to2 });
              }
            }
          }

          // Captures & En Passant
          for (const dc of [-1, 1]) {
            const nc = c + dc;
            if (nc < 0 || nc > 7 || r1 < 0 || r1 > 7) continue;
            const target = grid[r1][nc];
            const to = rowColToSq(r1, nc);
            if (target && pieceColor(target) === enemy) {
              if (r1 === promoRow) {
                for (const pr of ['q', 'r', 'b', 'n']) {
                  pushIfLegal({ from, to, fromRC: [r, c], toRC: [r1, nc], piece: p, captured: target, promotion: pr, uci: from + to + pr });
                }
              } else {
                pushIfLegal({ from, to, fromRC: [r, c], toRC: [r1, nc], piece: p, captured: target, uci: from + to });
              }
            } else if (ep && to === ep) {
              const epCapPiece = grid[r][nc];
              if (epCapPiece && pieceColor(epCapPiece) === enemy && pieceType(epCapPiece) === 'p') {
                pushIfLegal({ from, to, fromRC: [r, c], toRC: [r1, nc], piece: p, captured: epCapPiece, enPassant: true, uci: from + to });
              }
            }
          }
        } else if (type === 'n') {
          const deltas = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
          for (const [dr, dc] of deltas) {
            const nr = r + dr;
            const nc = c + dc;
            if (nr < 0 || nr > 7 || nc < 0 || nc > 7) continue;
            const target = grid[nr][nc];
            if (!target || pieceColor(target) === enemy) {
              const to = rowColToSq(nr, nc);
              pushIfLegal({ from, to, fromRC: [r, c], toRC: [nr, nc], piece: p, captured: target || null, uci: from + to });
            }
          }
        } else if (type === 'b' || type === 'r' || type === 'q') {
          const dirs = [];
          if (type === 'b' || type === 'q') dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1]);
          if (type === 'r' || type === 'q') dirs.push([-1, 0], [1, 0], [0, -1], [0, 1]);
          for (const [dr, dc] of dirs) {
            let nr = r + dr;
            let nc = c + dc;
            while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
              const target = grid[nr][nc];
              const to = rowColToSq(nr, nc);
              if (!target) {
                pushIfLegal({ from, to, fromRC: [r, c], toRC: [nr, nc], piece: p, uci: from + to });
              } else {
                if (pieceColor(target) === enemy) {
                  pushIfLegal({ from, to, fromRC: [r, c], toRC: [nr, nc], piece: p, captured: target, uci: from + to });
                }
                break;
              }
              nr += dr;
              nc += dc;
            }
          }
        } else if (type === 'k') {
          for (let dr = -1; dr <= 1; dr++) {
            for (let dc = -1; dc <= 1; dc++) {
              if (dr === 0 && dc === 0) continue;
              const nr = r + dr;
              const nc = c + dc;
              if (nr < 0 || nr > 7 || nc < 0 || nc > 7) continue;
              const target = grid[nr][nc];
              if (!target || pieceColor(target) === enemy) {
                const to = rowColToSq(nr, nc);
                pushIfLegal({ from, to, fromRC: [r, c], toRC: [nr, nc], piece: p, captured: target || null, uci: from + to });
              }
            }
          }

          // Castling
          if (!isSquareAttacked(grid, r, c, enemy)) {
            if (turn === 'w' && r === 7 && c === 4) {
              if (castling.K && grid[7][7] === 'R' && !grid[7][5] && !grid[7][6] &&
                  !isSquareAttacked(grid, 7, 5, enemy) && !isSquareAttacked(grid, 7, 6, enemy)) {
                pushIfLegal({ from: 'e1', to: 'g1', fromRC: [7, 4], toRC: [7, 6], piece: p, castle: 'K', uci: 'e1g1' });
              }
              if (castling.Q && grid[7][0] === 'R' && !grid[7][1] && !grid[7][2] && !grid[7][3] &&
                  !isSquareAttacked(grid, 7, 3, enemy) && !isSquareAttacked(grid, 7, 2, enemy)) {
                pushIfLegal({ from: 'e1', to: 'c1', fromRC: [7, 4], toRC: [7, 2], piece: p, castle: 'Q', uci: 'e1c1' });
              }
            } else if (turn === 'b' && r === 0 && c === 4) {
              if (castling.k && grid[0][7] === 'r' && !grid[0][5] && !grid[0][6] &&
                  !isSquareAttacked(grid, 0, 5, enemy) && !isSquareAttacked(grid, 0, 6, enemy)) {
                pushIfLegal({ from: 'e8', to: 'g8', fromRC: [0, 4], toRC: [0, 6], piece: p, castle: 'k', uci: 'e8g8' });
              }
              if (castling.q && grid[0][0] === 'r' && !grid[0][1] && !grid[0][2] && !grid[0][3] &&
                  !isSquareAttacked(grid, 0, 3, enemy) && !isSquareAttacked(grid, 0, 2, enemy)) {
                pushIfLegal({ from: 'e8', to: 'c8', fromRC: [0, 4], toRC: [0, 2], piece: p, castle: 'q', uci: 'e8c8' });
              }
            }
          }
        }
      }
    }
    return moves;
  }

  function moveToSan(state, move, allLegalMoves = null) {
    if (!move) return '';
    let san = '';
    if (move.castle === 'K' || move.castle === 'k') {
      san = 'O-O';
    } else if (move.castle === 'Q' || move.castle === 'q') {
      san = 'O-O-O';
    } else {
      const pType = pieceType(move.piece);
      if (pType === 'p') {
        if (move.captured || move.enPassant) {
          san += move.from[0] + 'x';
        }
        san += move.to;
        if (move.promotion) {
          san += '=' + move.promotion.toUpperCase();
        }
      } else {
        san += pType.toUpperCase();
        const legal = allLegalMoves || generateLegalMoves(state);
        const ambiguous = legal.filter(
          (m) => m.to === move.to && m.piece === move.piece && m.from !== move.from
        );
        if (ambiguous.length > 0) {
          const sameFile = ambiguous.some((m) => m.from[0] === move.from[0]);
          const sameRank = ambiguous.some((m) => m.from[1] === move.from[1]);
          if (!sameFile) {
            san += move.from[0];
          } else if (!sameRank) {
            san += move.from[1];
          } else {
            san += move.from;
          }
        }
        if (move.captured) san += 'x';
        san += move.to;
      }
    }

    const next = applyMoveRaw(state, move);
    if (isInCheck(next.grid, next.turn)) {
      const replies = generateLegalMoves(next);
      san += replies.length === 0 ? '#' : '+';
    }
    return san;
  }

  function uciToSan(fen, uci) {
    const state = parseFen(fen);
    if (!state || !uci || uci.length < 4) return uci || '';
    const legal = generateLegalMoves(state);
    const move = legal.find((m) => m.uci === uci.toLowerCase());
    if (!move) return uci;
    return moveToSan(state, move, legal);
  }

  function pvUciToSanList(fen, pvMoves, maxMoves = 6) {
    let state = parseFen(fen);
    if (!state || !Array.isArray(pvMoves)) return [];
    const out = [];
    for (let i = 0; i < Math.min(pvMoves.length, maxMoves); i++) {
      const uci = pvMoves[i];
      const legal = generateLegalMoves(state);
      const move = legal.find((m) => m.uci === uci.toLowerCase());
      if (!move) break;
      out.push(moveToSan(state, move, legal));
      state = applyMoveRaw(state, move);
    }
    return out;
  }

  function isInsufficientMaterial(grid) {
    const pieces = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = grid[r][c];
        if (!p || p === 'K' || p === 'k') continue;
        pieces.push({ p, type: p.toLowerCase(), color: pieceColor(p), sqColor: (r + c) % 2 });
      }
    }
    if (pieces.length === 0) return true; // K vs K
    if (pieces.length === 1 && (pieces[0].type === 'b' || pieces[0].type === 'n')) return true; // K+B/N vs K
    if (
      pieces.length === 2 &&
      pieces[0].type === 'b' &&
      pieces[1].type === 'b' &&
      pieces[0].color !== pieces[1].color &&
      pieces[0].sqColor === pieces[1].sqColor
    ) {
      return true; // K+B vs K+B same color bishops
    }
    return false;
  }

  function getGameStatus(state, historyFens = null) {
    if (!validateKingPresence(state.grid)) {
      return { over: false, status: 'invalid', label: 'Ungültige Stellung (König fehlt)' };
    }
    const legal = generateLegalMoves(state);
    const inCheck = isInCheck(state.grid, state.turn);
    if (legal.length === 0) {
      if (inCheck) {
        const winner = state.turn === 'w' ? 'Schwarz' : 'Weiß';
        return { over: true, status: 'checkmate', winner: oppositeColor(state.turn), label: `Schachmatt · ${winner} gewinnt` };
      }
      return { over: true, status: 'stalemate', label: 'Patt · Remis' };
    }
    if (isInsufficientMaterial(state.grid)) {
      return { over: true, status: 'draw', label: 'Remis · Ungenügendes Material' };
    }
    if (state.halfmove >= 100) {
      return { over: true, status: 'draw', label: 'Remis (50-Züge-Regel)' };
    }
    if (Array.isArray(historyFens) && historyFens.length >= 5) {
      const curKey = buildFen(state).split(' ').slice(0, 4).join(' ');
      let reps = 0;
      for (const hf of historyFens) {
        if (typeof hf === 'string' && hf.split(' ').slice(0, 4).join(' ') === curKey) reps++;
      }
      if (reps >= 3) {
        return { over: true, status: 'draw', label: 'Remis · Zugwiederholung' };
      }
    }
    if (inCheck) {
      return { over: false, status: 'check', label: `${state.turn === 'w' ? 'Weiß' : 'Schwarz'} im Schach` };
    }
    return { over: false, status: 'playing', label: `${state.turn === 'w' ? 'Weiß' : 'Schwarz'} am Zug` };
  }

  function getCapturedMaterial(grid) {
    const startCounts = { P: 8, N: 2, B: 2, R: 2, Q: 1, p: 8, n: 2, b: 2, r: 2, q: 1 };
    const values = { p: 1, n: 3, b: 3, r: 5, q: 9 };
    const cur = { P: 0, N: 0, B: 0, R: 0, Q: 0, p: 0, n: 0, b: 0, r: 0, q: 0 };
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const ch = grid[r][c];
        if (ch && cur[ch] !== undefined) cur[ch]++;
      }
    }
    // Pieces captured BY White (missing Black pieces) and BY Black (missing White pieces)
    const byWhite = [];
    const byBlack = [];
    let wMat = 0, bMat = 0;
    for (const t of ['q', 'r', 'b', 'n', 'p']) {
      const up = t.toUpperCase();
      wMat += cur[up] * values[t];
      bMat += cur[t] * values[t];
      const missB = Math.max(0, startCounts[t] - cur[t]);
      const missW = Math.max(0, startCounts[up] - cur[up]);
      for (let i = 0; i < missB; i++) byWhite.push(t);
      for (let i = 0; i < missW; i++) byBlack.push(up);
    }
    return { byWhite, byBlack, diff: wMat - bMat };
  }

  function inferCastlingFromGrid(grid) {
    return {
      K: grid[7][4] === 'K' && grid[7][7] === 'R',
      Q: grid[7][4] === 'K' && grid[7][0] === 'R',
      k: grid[0][4] === 'k' && grid[0][7] === 'r',
      q: grid[0][4] === 'k' && grid[0][0] === 'r',
    };
  }

  /**
   * Compare two 8x8 grids to detect if a 1-ply OR 2-ply (e.g. player + instant bot reply)
   * legal move sequence transitioned prevState -> nextGrid.
   * Returns { unchanged, matchedMove, san, nextState, plies } or null if position jumped/reset.
   */
  function inferTransition(prevState, nextGrid) {
    if (!prevState || !nextGrid) return null;
    const targetBoardFen = gridToBoardFen(nextGrid);
    if (gridToBoardFen(prevState.grid) === targetBoardFen) {
      return { unchanged: true, nextState: prevState };
    }

    // 1-ply search: expected turn first, then opposite turn (self-heals initial turn mismatch)
    for (const tryTurn of [prevState.turn, oppositeColor(prevState.turn)]) {
      const candidateState = tryTurn === prevState.turn ? prevState : { ...prevState, turn: tryTurn, ep: null };
      const legal = generateLegalMoves(candidateState);
      for (const mv of legal) {
        const after = applyMoveRaw(candidateState, mv);
        if (gridToBoardFen(after.grid) === targetBoardFen) {
          return {
            unchanged: false,
            plies: 1,
            matchedMove: mv,
            san: moveToSan(candidateState, mv, legal),
            nextState: after,
          };
        }
      }
    }

    // 2-ply search (catches instant bot replies that happen faster than one DOM/Canvas poll!)
    // Prune first-ply moves to squares that actually changed between prevState.grid and nextGrid.
    const changedFrom = new Set();
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (prevState.grid[r][c] !== nextGrid[r][c]) {
          changedFrom.add(rowColToSq(r, c));
        }
      }
    }

    if (changedFrom.size >= 2 && changedFrom.size <= 8) {
      for (const tryTurn of [prevState.turn, oppositeColor(prevState.turn)]) {
        const baseState = tryTurn === prevState.turn ? prevState : { ...prevState, turn: tryTurn, ep: null };
        const legal1 = generateLegalMoves(baseState).filter((m) => changedFrom.has(m.from));
        for (const mv1 of legal1) {
          const mid = applyMoveRaw(baseState, mv1);
          const legal2 = generateLegalMoves(mid);
          for (const mv2 of legal2) {
            const after2 = applyMoveRaw(mid, mv2);
            if (gridToBoardFen(after2.grid) === targetBoardFen) {
              return {
                unchanged: false,
                plies: 2,
                matchedMove: mv2,
                prevMove: mv1,
                san: moveToSan(mid, mv2, legal2),
                nextState: after2,
              };
            }
          }
        }
      }
    }

    return null;
  }

  return {
    START_FEN,
    FILES,
    RANKS,
    sqToRowCol,
    rowColToSq,
    isWhitePiece,
    isBlackPiece,
    pieceColor,
    pieceType,
    oppositeColor,
    createEmptyGrid,
    cloneGrid,
    gridToBoardFen,
    boardFenToGrid,
    parseFen,
    buildFen,
    validateKingPresence,
    findKing,
    isSquareAttacked,
    isInCheck,
    applyMoveRaw,
    generateLegalMoves,
    moveToSan,
    uciToSan,
    pvUciToSanList,
    isInsufficientMaterial,
    getGameStatus,
    getCapturedMaterial,
    inferCastlingFromGrid,
    inferTransition,
  };
});
