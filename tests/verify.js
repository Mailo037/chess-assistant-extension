const assert = require('assert');
const path = require('path');
const ChessCore = require('../extension/shared/chess.js');
const BoardParsers = require('../extension/content/parsers.js');
const { parseUciInfoLine, formatEval } = require('../extension/engine/uci-controller.js');

// 1. Perft test for chess move generation accuracy
function perft(state, depth) {
  if (depth === 0) return 1;
  const moves = ChessCore.generateLegalMoves(state);
  if (depth === 1) return moves.length;
  let nodes = 0;
  for (const mv of moves) {
    nodes += perft(ChessCore.applyMoveRaw(state, mv), depth - 1);
  }
  return nodes;
}

console.log('1) Testing ChessCore rules & perft...');
const start = ChessCore.parseFen(ChessCore.START_FEN);
assert.strictEqual(perft(start, 1), 20, 'Perft(1) should be 20');
assert.strictEqual(perft(start, 2), 400, 'Perft(2) should be 400');
assert.strictEqual(perft(start, 3), 8902, 'Perft(3) should be 8902');

// Kiwipete position (tests castling, en passant, promotions, pins)
const kiwipete = ChessCore.parseFen('r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1');
assert.strictEqual(perft(kiwipete, 1), 48, 'Kiwipete Perft(1) should be 48');
assert.strictEqual(perft(kiwipete, 2), 2039, 'Kiwipete Perft(2) should be 2039');

// SAN & transition tests
assert.strictEqual(ChessCore.uciToSan(ChessCore.START_FEN, 'g1f3'), 'Nf3');
assert.strictEqual(ChessCore.uciToSan(ChessCore.START_FEN, 'e2e4'), 'e4');
const afterE4 = ChessCore.applyMoveRaw(start, ChessCore.generateLegalMoves(start).find((m) => m.uci === 'e2e4'));
const tr = ChessCore.inferTransition(start, afterE4.grid);
assert.ok(tr && !tr.unchanged && tr.matchedMove.uci === 'e2e4' && tr.nextState.turn === 'b' && tr.nextState.ep === 'e3');

// 2-ply instant bot reply inference test (White e2e4 + instant Black e7e5 in one poll!)
const afterE4E5 = ChessCore.applyMoveRaw(afterE4, ChessCore.generateLegalMoves(afterE4).find((m) => m.uci === 'e7e5'));
const tr2 = ChessCore.inferTransition(start, afterE4E5.grid);
assert.ok(tr2 && !tr2.unchanged && tr2.plies === 2 && tr2.prevMove.uci === 'e2e4' && tr2.matchedMove.uci === 'e7e5' && tr2.nextState.turn === 'w', '2-ply instant bot reply must be captured accurately');

// Draw detection (insufficient material & 3-fold repetition) + captured material
const insuffState = ChessCore.parseFen('8/8/4k3/8/8/3B4/4K3/8 w - - 0 1');
assert.strictEqual(ChessCore.getGameStatus(insuffState).status, 'draw', 'K+B vs K should be draw');
const repFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
assert.strictEqual(ChessCore.getGameStatus(start, [repFen, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', repFen, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', repFen]).status, 'draw', '3-fold repetition should be draw');
const capMat = ChessCore.getCapturedMaterial(ChessCore.parseFen('rnb1kbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1').grid);
assert.strictEqual(capMat.diff, 9, 'Missing black queen should yield +9 white material lead');
assert.deepStrictEqual(capMat.byWhite, ['q']);
console.log('   PASS: ChessCore rules, perft, draws, material & 1-ply/2-ply transitions');

// 2. Test UCI parser
console.log('2) Testing UCI info parser...');
const infoW = parseUciInfoLine('info depth 16 seldepth 22 multipv 1 score cp 42 nodes 125000 nps 450000 pv e2e4 e7e5 g1f3', 'w');
assert.strictEqual(infoW.scoreWhite, 42);
assert.strictEqual(formatEval(infoW.scoreType, infoW.scoreWhite), '+0.4');
const infoB = parseUciInfoLine('info depth 14 multipv 1 score mate 2 nodes 5000 pv d8h4 g2g3 h4e4', 'b');
assert.strictEqual(infoB.scoreWhite, -2);
assert.strictEqual(formatEval(infoB.scoreType, infoB.scoreWhite), '-M2');
console.log('   PASS: UCI parser & side-to-move score normalization');

// 3. Test DOM parsers with minimal mock DOMs
console.log('3) Testing DOM parsers (Chess.com, Lichess, data-square)...');

function makeMockEl(tag, { className = '', attrs = {}, style = {}, children = [], textContent = '' } = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    className,
    style,
    textContent,
    children,
    parentElement: null,
    classList: {
      contains(c) { return className.split(/\s+/).includes(c); },
    },
    getAttribute(k) { return attrs[k] || null; },
    closest(sel) {
      if (sel === '.cg-wrap' && className.includes('cg-wrap')) return el;
      return el.parentElement ? el.parentElement.closest(sel) : null;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const parts = sel.split(',').map((s) => s.trim());
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (parts.some((p) => matchesSimple(ch, p))) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    contains(target) {
      if (this === target) return true;
      return (this.children || []).some((c) => c.contains(target));
    },
  };
  for (const ch of children) ch.parentElement = el;
  return el;
}

function matchesSimple(el, sel) {
  if (sel === '.piece') return el.classList.contains('piece');
  if (sel === '.highlight') return el.classList.contains('highlight');
  if (sel === 'wc-chess-board') return el.tagName === 'WC-CHESS-BOARD';
  if (sel === 'cg-board') return el.tagName === 'CG-BOARD';
  if (sel === 'piece') return el.tagName === 'PIECE';
  if (sel === 'square.last-move') return el.tagName === 'SQUARE' && el.classList.contains('last-move');
  if (sel === '[data-square]') return !!el.getAttribute('data-square');
  if (sel === '[data-piece]') return !!el.getAttribute('data-piece');
  return false;
}

// Chess.com fixture: White K on e1 (51), Black k on e8 (58), White Q on h5 (85) after Qh5 highlight
const chessComBoard = makeMockEl('wc-chess-board', {
  className: 'board',
  children: [
    makeMockEl('div', { className: 'highlight square-41' }),
    makeMockEl('div', { className: 'highlight square-85' }),
    makeMockEl('div', { className: 'piece wk square-51' }),
    makeMockEl('div', { className: 'piece bk square-58' }),
    makeMockEl('div', { className: 'piece wq square-85' }),
  ],
});
const chessComDoc = makeMockEl('document', { children: [chessComBoard] });
const ccRes = BoardParsers.detectBoard(chessComDoc, 'www.chess.com');
assert.ok(ccRes && ccRes.parserId === 'chesscom', 'Should detect Chess.com');
assert.strictEqual(ccRes.grid[7][4], 'K');
assert.strictEqual(ccRes.grid[0][4], 'k');
assert.strictEqual(ccRes.grid[3][7], 'Q');
assert.strictEqual(ccRes.turnHint, 'b', 'White moved Qh5, so Black should be to move');

// Lichess Chessground fixture (400x400 board -> 50px per square)
const cgBoard = makeMockEl('cg-board', {
  style: { width: '400px', height: '400px' },
  children: [
    makeMockEl('piece', { className: 'white king', style: { transform: 'translate(200px, 350px)' } }), // e1
    makeMockEl('piece', { className: 'black king', style: { transform: 'translate(200px, 0px)' } }),   // e8
    makeMockEl('piece', { className: 'white pawn', style: { transform: 'translate(200px, 200px)' } }), // e4
    makeMockEl('square', { className: 'last-move', style: { transform: 'translate(200px, 300px)' } }), // e2
    makeMockEl('square', { className: 'last-move', style: { transform: 'translate(200px, 200px)' } }), // e4
  ],
});
const cgWrap = makeMockEl('div', { className: 'cg-wrap orientation-white', children: [cgBoard] });
const lichessDoc = makeMockEl('document', { children: [cgWrap] });
const liRes = BoardParsers.detectBoard(lichessDoc, 'lichess.org');
assert.ok(liRes && liRes.parserId === 'chessground' && liRes.site === 'Lichess.org');
assert.strictEqual(liRes.grid[7][4], 'K');
assert.strictEqual(liRes.grid[0][4], 'k');
assert.strictEqual(liRes.grid[4][4], 'P');
assert.strictEqual(liRes.turnHint, 'b');

// Canvas diff legal-move matcher test (1-ply e2->e4 & 2-ply instant bot reply e2->e4 + e7->e5)
const fakeSigA = new Float32Array(64 * 4);
const fakeSigB = new Float32Array(64 * 4);
fakeSigB[(6 * 8 + 4) * 4] = 80;
fakeSigB[(4 * 8 + 4) * 4] = 75;
const canvasDiffs = BoardParsers.diffCanvasSignatures(fakeSigA, fakeSigB, 'white');
const matchedCanvasMove = BoardParsers.matchCanvasLegalMove(start, canvasDiffs);
assert.ok(matchedCanvasMove && matchedCanvasMove.uci === 'e2e4', 'Canvas diff matcher should detect e2e4');

const fakeSigC = new Float32Array(64 * 4);
fakeSigC[(6 * 8 + 4) * 4] = 80; // e2
fakeSigC[(4 * 8 + 4) * 4] = 75; // e4
fakeSigC[(1 * 8 + 4) * 4] = 82; // e7
fakeSigC[(3 * 8 + 4) * 4] = 78; // e5
const canvasDiffs2 = BoardParsers.diffCanvasSignatures(fakeSigA, fakeSigC, 'white');
const matchedCanvas2 = BoardParsers.matchCanvasLegalMove(start, canvasDiffs2);
assert.ok(matchedCanvas2 && matchedCanvas2.moves.length === 2 && matchedCanvas2.moves[0].uci === 'e2e4' && matchedCanvas2.moves[1].uci === 'e7e5', 'Canvas 2-ply instant bot reply must be detected');

// Highlight-resistant opponent reply test: e2 & e4 yellow highlights fade (high color delta, low texture delta),
// while opponent plays e7 -> e5 (real piece texture + color change)!
const sigAfterE4 = new Float32Array(64 * 4);
const sigAfterE5 = new Float32Array(64 * 4);
// Yellow highlight fades on e2 (6,4) & e4 (4,4) -> high RGB delta, almost zero texture delta
sigAfterE5[(6 * 8 + 4) * 4] = 65; sigAfterE5[(6 * 8 + 4) * 4 + 3] = 2;
sigAfterE5[(4 * 8 + 4) * 4] = 65; sigAfterE5[(4 * 8 + 4) * 4 + 3] = 2;
// Opponent actually plays e7 (1,4) -> e5 (3,4) -> piece leaves & arrives (texture + color change)
sigAfterE5[(1 * 8 + 4) * 4] = 48; sigAfterE5[(1 * 8 + 4) * 4 + 3] = 26;
sigAfterE5[(3 * 8 + 4) * 4] = 48; sigAfterE5[(3 * 8 + 4) * 4 + 3] = 26;
const hlDiffs = BoardParsers.diffCanvasSignatures(sigAfterE4, sigAfterE5, 'white');
const oppMatch = BoardParsers.matchCanvasLegalMove(afterE4, hlDiffs, { prevMoveSquares: ['e2', 'e4'], threshold: 22 });
assert.ok(oppMatch && oppMatch.uci === 'e7e5' && Array.isArray(oppMatch.candidates) && oppMatch.candidates.length >= 1, 'Must catch opponent e7e5 despite fading e2/e4 highlights and return candidates');

// Sprite-sheet fingerprint distinction test
const fp1 = BoardParsers.getElementPieceFingerprint({ tagName: 'DIV', className: 'spr', style: { backgroundImage: 'url(sheet.png)', backgroundPosition: '0px 0px' }, textContent: '' });
const fp2 = BoardParsers.getElementPieceFingerprint({ tagName: 'DIV', className: 'spr', style: { backgroundImage: 'url(sheet.png)', backgroundPosition: '-64px 0px' }, textContent: '' });
assert.ok(fp1 && fp2 && fp1 !== fp2, 'Sprite-sheet background-position fingerprints must be distinct');

// Piece code recognition for Wikimedia & reversed filenames
assert.strictEqual(BoardParsers.parsePieceCode('Chess_plt45.svg'), 'P');
assert.strictEqual(BoardParsers.parsePieceCode('Chess_kdt45.svg'), 'k');
assert.strictEqual(BoardParsers.parsePieceCode('/img/white_knight.png'), 'N');
assert.strictEqual(BoardParsers.parsePieceCode('qb.svg'), 'q');

// Universal mid-game turn detection tests
// a) Black king in check -> MUST be Black's turn
const blackInCheckGrid = ChessCore.parseFen('rnbqkbnr/ppppp1pp/5p2/7Q/4P3/8/PPPP1PPP/RNB1KBNR b KQkq - 1 2').grid;
assert.strictEqual(BoardParsers.inferTurnUniversal(null, blackInCheckGrid, null, 'white', null, []), 'b', 'Black king in check -> Black must move');
// b) Move-1 opening asymmetry (1. e4 played, Black untouched) -> Black to move
const after1e4Grid = ChessCore.parseFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1').grid;
assert.strictEqual(BoardParsers.inferTurnUniversal(null, after1e4Grid, null, 'white', null, []), 'b', '1. e4 played -> Black must move');
// c) Generic page turn text ("Schwarz am Zug")
const midGameGrid = ChessCore.parseFen('r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 2 2').grid;
const fakeTurnDoc = {
  querySelectorAll(sel) {
    if (sel.includes('turn')) return [{ getAttribute: () => null, textContent: 'Schwarz am Zug' }];
    return [];
  },
};
assert.strictEqual(BoardParsers.inferTurnUniversal(fakeTurnDoc, midGameGrid, null, 'white', null, []), 'b', 'Page text "Schwarz am Zug" -> Black must move');

// Orientation detection tests (SVG coords, King/Pawn endgame, Canvas luminance)
const fakeFlippedCoords = {
  parentElement: null,
  className: 'board',
  querySelectorAll(sel) {
    if (sel.includes('coordinates')) {
      return [
        { textContent: '1', getAttribute: (k) => k === 'y' ? '10' : null },
        { textContent: '8', getAttribute: (k) => k === 'y' ? '90' : null },
      ];
    }
    return [];
  },
};
assert.strictEqual(BoardParsers.detectOrientationFromCoords(fakeFlippedCoords, null), 'black', 'SVG coord y(1) < y(8) -> black orientation');

// Endgame orientation test: only Kings + 2 pawns, White King at visual top (row 0), Black King at visual bottom (row 7)
const flippedEndgameGrid = ChessCore.createEmptyGrid();
flippedEndgameGrid[0][3] = 'K';
flippedEndgameGrid[7][3] = 'k';
flippedEndgameGrid[1][4] = 'P';
flippedEndgameGrid[6][4] = 'p';
assert.strictEqual(BoardParsers.inferOrientationFromPieces(flippedEndgameGrid), 'black', 'King/pawn positions -> black orientation');

// Canvas luminance orientation test: bright pieces on top 2 ranks, dark pieces on bottom 2 ranks -> black at bottom
const sigBlackBottom = new Float32Array(64 * 4);
for (let vr = 0; vr < 2; vr++) for (let vc = 0; vc < 8; vc++) { const b = (vr * 8 + vc) * 4; sigBlackBottom[b] = 210; sigBlackBottom[b+1] = 205; sigBlackBottom[b+2] = 195; }
for (let vr = 6; vr < 8; vr++) for (let vc = 0; vc < 8; vc++) { const b = (vr * 8 + vc) * 4; sigBlackBottom[b] = 90; sigBlackBottom[b+1] = 85; sigBlackBottom[b+2] = 80; }
assert.strictEqual(BoardParsers.detectCanvasOrientationFromSig(sigBlackBottom), 'black', 'Bright top / dark bottom canvas -> black orientation');

console.log('   PASS: Chess.com, Lichess, Canvas Diff, Mid-Game Turn & Orientation parsers');

// 4. Test real Stockfish 19 lite-single WASM via Node!
console.log('4) Testing real Stockfish 19 WASM engine (Mate-in-1 check)...');
const sfFactory = require('stockfish');
const sfPath = path.join(__dirname, '..', 'extension', 'engine', 'stockfish-19-lite-single.js');

const sf = sfFactory(sfPath, (line) => {
  if (line === 'uciok') {
    sf.processCommand('setoption name MultiPV value 2');
    // Scholar's mate in 1: Qxf7# (h5f7)
    sf.processCommand('position fen r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4');
    sf.processCommand('go depth 8');
  } else if (line.startsWith('bestmove ')) {
    const best = line.split(/\s+/)[1];
    console.log('   Stockfish 19 bestmove:', best);
    assert.strictEqual(best, 'h5f7', 'Stockfish 19 must find Qxf7# (h5f7)');
    sf.terminate();
    console.log('   PASS: Stockfish 19 WASM verified! All tests passed.');
  }
});
sf.processCommand('uci');
