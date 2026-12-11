const socket = io();
const home = document.querySelector('#home');
const game = document.querySelector('#game');
const canvas = document.querySelector('#board');
const ctx = canvas.getContext('2d');
const homeError = document.querySelector('#home-error');
const toast = document.querySelector('#toast');
const effectsLayer = document.querySelector('#effects-layer');
const promotionDialog = document.querySelector('#promotion-dialog');
const resultDialog = document.querySelector('#result-dialog');

const FILES = 'abcdefgh';
const PIECE_FONT = '"Segoe UI Symbol", "Noto Sans Symbols 2", "Noto Sans Symbols", "DejaVu Sans", "Arial Unicode MS", serif';
// 统一使用实心字形，再用描边和填充区分黑白；︎ 防止部分系统把 ♟ 渲染成彩色 emoji。
const SOLID_GLYPHS = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
const OUTLINE_GLYPHS = { k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' };
const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const START_COUNTS = { p: 8, n: 2, b: 2, r: 2, q: 1 };
const RESULT_REASONS = {
  checkmate: '将杀', stalemate: '逼和（无子可动）', insufficient: '双方子力不足以将杀',
  threefold: '同一局面重复三次', fifty: '五十回合规则', agreed: '双方同意和棋', resign: '认输',
};
const ITEM_META = {
  egg: { icon: '🥚', name: '鸡蛋' },
  tomato: { icon: '🍅', name: '番茄' },
  flower: { icon: '🌹', name: '鲜花' },
  heart: { icon: '❤️', name: '爱心' },
  slipper: { icon: '🩴', name: '拖鞋' },
  bomb: { icon: '💣', name: '炸弹' },
};

let state = null;
let toastTimer;
let announcedGame = null;
let lastSeenGame = null;
let lastMoveKey = null;
let selected = null;
let pendingMove = null;
let pendingPromotion = null;
let activePointer = null;
let resizeFrame = 0;
let itemCooldownUntil = 0;
let effectsEnabled = true;
let soundEnabled = true;
let audioContext = null;

const glyph = (char) => `${char}︎`;
const colorName = (color) => (color === 'w' ? '白方' : '黑方');

document.querySelector('#create-room').addEventListener('click', () => {
  homeError.textContent = '';
  if (soundEnabled) primeAudio();
  socket.emit('createRoom');
});
document.querySelector('#join-room').addEventListener('click', joinRoom);
document.querySelector('#room-code-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') joinRoom();
});
document.querySelector('#room-code-input').addEventListener('input', (event) => {
  event.target.value = event.target.value.replace(/\D/g, '').slice(0, 4);
});
document.querySelector('#back-home').addEventListener('click', () => {
  game.hidden = true;
  home.hidden = false;
  state = null;
});
document.querySelector('#rematch').addEventListener('click', () => socket.emit('rematch'));
document.querySelector('#undo').addEventListener('click', () => socket.emit('requestUndo'));
document.querySelector('#offer-draw').addEventListener('click', () => socket.emit('offerDraw'));
document.querySelector('#propose-restart').addEventListener('click', () => socket.emit('proposeRestart'));
document.querySelector('#resign').addEventListener('click', () => {
  if (window.confirm('确定要认输吗？确认后对方将直接获胜。')) socket.emit('resign');
});
document.querySelector('#accept-action').addEventListener('click', () => socket.emit('respondToAction', { accept: true }));
document.querySelector('#decline-action').addEventListener('click', () => socket.emit('respondToAction', { accept: false }));
document.querySelectorAll('.promotion-button').forEach((button) => {
  button.addEventListener('click', () => {
    if (!pendingPromotion) return;
    const { from, to } = pendingPromotion;
    closePromotion();
    sendMove(from, to, button.dataset.piece);
  });
});
document.querySelector('#cancel-promotion').addEventListener('click', () => {
  closePromotion();
  drawBoard();
});
document.querySelector('#close-result').addEventListener('click', () => { resultDialog.hidden = true; });
document.querySelectorAll('.item-button').forEach((button) => {
  button.addEventListener('click', () => throwItem(button.dataset.item));
});
document.querySelector('#item-fold').addEventListener('click', (event) => {
  const toolbar = document.querySelector('#item-toolbar');
  const expanded = toolbar.classList.toggle('is-open');
  event.currentTarget.setAttribute('aria-expanded', String(expanded));
});
document.querySelector('#effects-toggle').addEventListener('click', (event) => {
  effectsEnabled = !effectsEnabled;
  event.currentTarget.setAttribute('aria-pressed', String(effectsEnabled));
});
document.querySelector('#sound-toggle').addEventListener('click', (event) => {
  soundEnabled = !soundEnabled;
  event.currentTarget.setAttribute('aria-pressed', String(soundEnabled));
  if (soundEnabled) primeAudio();
});
setInterval(updateItemButtons, 120);
canvas.addEventListener('pointerdown', onBoardPointerDown, { passive: false });
canvas.addEventListener('pointermove', onBoardPointerMove);
canvas.addEventListener('pointerup', onBoardPointerUp, { passive: false });
canvas.addEventListener('pointercancel', () => { activePointer = null; });
window.addEventListener('resize', scheduleDrawBoard);
if ('ResizeObserver' in window) new ResizeObserver(scheduleDrawBoard).observe(canvas.parentElement);

function joinRoom() {
  homeError.textContent = '';
  const code = document.querySelector('#room-code-input').value.trim();
  if (!/^\d{4}$/.test(code)) {
    homeError.textContent = '请输入 4 位数字房间码。';
    return;
  }
  if (soundEnabled) primeAudio();
  socket.emit('joinRoom', { code });
}

socket.on('roomState', (nextState) => {
  const gameKey = `${nextState.code}:${nextState.gameNumber}`;
  if (lastSeenGame !== gameKey) {
    // 新的一局：清掉上一局遗留的选择、弹窗。
    lastSeenGame = gameKey;
    resultDialog.hidden = true;
    closePromotion();
    selected = null;
    lastMoveKey = null;
  }
  state = nextState;
  pendingMove = null;
  if (selected && !legalTargetsFrom(selected).length) selected = null;
  if (pendingPromotion && !canPlay()) closePromotion();

  const moveKey = `${state.moveList.length}:${state.lastMove ? state.lastMove.from + state.lastMove.to : ''}`;
  if (lastMoveKey !== null && moveKey !== lastMoveKey && state.lastMove && soundEnabled) {
    playMoveSound(state.inCheck);
  }
  lastMoveKey = moveKey;

  home.hidden = true;
  game.hidden = false;
  homeError.textContent = '';
  renderState();

  if (state.gameOver && announcedGame !== gameKey) {
    announcedGame = gameKey;
    showResult();
  }
});

socket.on('gameError', (message) => {
  if (pendingMove) {
    pendingMove = null;
    drawBoard();
  }
  if (home.hidden) showToast(message);
  else homeError.textContent = message;
});
socket.on('gameNotice', showToast);
socket.on('itemThrown', onItemThrown);
socket.on('itemError', (message) => {
  updateItemButtons();
  showToast(message);
});

function renderState() {
  if (!state) return;
  document.querySelector('#room-code').textContent = state.code;
  document.querySelector('#player-color').textContent = `你执${colorName(state.playerColor)}`;
  const status = document.querySelector('#game-status');
  const turnLabel = document.querySelector('#turn-label');
  const sideHint = document.querySelector('#side-hint');
  const rematch = document.querySelector('#rematch');
  const activeGame = state.players === 2 && !state.gameOver;
  const requestPending = Boolean(state.pendingAction);
  const busy = requestPending || Boolean(pendingMove);

  document.querySelector('#player-count').textContent = state.players === 2 ? '双方已就位' : '等待对手';
  document.querySelector('#live-actions').hidden = !activeGame;
  document.querySelector('#undo').disabled = !state.canUndo || Boolean(pendingMove);
  document.querySelector('#offer-draw').disabled = !activeGame || busy;
  document.querySelector('#propose-restart').disabled = !activeGame || busy;
  document.querySelector('#resign').disabled = !activeGame || busy;
  rematch.hidden = !state.gameOver;
  rematch.disabled = state.rematchRequested;
  rematch.textContent = state.rematchRequested ? '已申请再来一局' : '再来一局';
  document.querySelector('#rematch-status').textContent = state.gameOver && state.rematchVotes > 0
    ? `已同意 ${state.rematchVotes}/2，等待对方` : '';

  updatePlayerCards();
  updateItemButtons();
  renderMoveList();

  const dialog = document.querySelector('#action-dialog');
  const incoming = state.pendingAction && !state.pendingAction.isRequester;
  dialog.hidden = !incoming;
  if (incoming) {
    const copy = {
      undo: ['对方请求悔棋', '是否同意撤销对方刚走的那一步？'],
      restart: ['对方提议重开', '是否同意清空棋盘、保持执棋颜色重新开始？'],
      draw: ['对方提议和棋', '同意后本局以和棋结束。'],
    }[state.pendingAction.type];
    document.querySelector('#dialog-title').textContent = copy[0];
    document.querySelector('#dialog-description').textContent = copy[1];
  }

  if (state.players < 2) {
    status.textContent = '等待对手加入'; status.className = 'status-pill waiting';
    turnLabel.textContent = '等待中';
    sideHint.textContent = '把房间码分享给朋友，对方加入后即可开始。';
  } else if (state.gameOver) {
    const { winner } = state.result;
    status.textContent = winner === null ? '本局和棋' : winner === state.playerColor ? '本局获胜' : '本局结束';
    status.className = 'status-pill active';
    turnLabel.textContent = winner === null ? '和棋' : winner === state.playerColor ? '你赢了' : '对手获胜';
    sideHint.textContent = `结束原因：${RESULT_REASONS[state.result.reason] || '—'}。双方都点击「再来一局」后，棋盘重置并交换黑白。`;
  } else if (requestPending) {
    status.textContent = '等待处理请求'; status.className = 'status-pill waiting';
    turnLabel.textContent = `${colorName(state.turn)}待走`;
    sideHint.textContent = state.pendingAction.isRequester
      ? '已发送请求，等待对手同意或拒绝；处理期间双方不能走棋。'
      : '对方的请求等待你处理；处理期间双方不能走棋。';
  } else {
    const isMyTurn = state.turn === state.playerColor;
    if (state.inCheck && isMyTurn) {
      status.textContent = '你被将军了！'; status.className = 'status-pill check';
    } else {
      status.textContent = isMyTurn ? '轮到你走棋' : '等待对手走棋';
      status.className = `status-pill ${isMyTurn ? 'active' : ''}`;
    }
    turnLabel.textContent = `${colorName(state.turn)}${isMyTurn ? '（你）' : '（对手）'}`;
    sideHint.textContent = isMyTurn
      ? (state.inCheck ? '必须先解除将军：移动王、吃掉攻击的棋子或挡住它。' : '点选己方棋子，绿点是可以走的格子。')
      : '对手思考中，轮到你时即可走棋。';
  }
  drawBoard();
}

function renderMoveList() {
  const list = document.querySelector('#move-list');
  const moves = state.moveList;
  list.textContent = '';
  for (let i = 0; i < moves.length; i += 2) {
    const li = document.createElement('li');
    const no = document.createElement('span');
    no.className = 'move-no';
    no.textContent = `${i / 2 + 1}.`;
    li.append(no);
    for (const index of [i, i + 1]) {
      const san = document.createElement('span');
      san.className = `move-san${index === moves.length - 1 ? ' latest' : ''}`;
      san.textContent = moves[index] || '';
      li.append(san);
    }
    list.append(li);
  }
  document.querySelector('#move-list-empty').hidden = moves.length > 0;
  list.scrollTop = list.scrollHeight;
}

/* ---------- 棋盘坐标 ---------- */

function boardMetrics() {
  const rect = canvas.getBoundingClientRect();
  const size = rect.width;
  return { rect, size, step: size / 8 };
}

// 执黑时把棋盘翻转，让自己的棋子始终在下方。
function squareAtDisplay(displayRow, displayCol) {
  const flip = state.playerColor === 'b';
  const row = flip ? 7 - displayRow : displayRow;
  const col = flip ? 7 - displayCol : displayCol;
  return { row, col, square: `${FILES[col]}${8 - row}` };
}

function displayOfSquare(square) {
  const col = FILES.indexOf(square[0]);
  const row = 8 - Number(square[1]);
  const flip = state.playerColor === 'b';
  return { displayRow: flip ? 7 - row : row, displayCol: flip ? 7 - col : col };
}

function pieceAt(square) {
  const col = FILES.indexOf(square[0]);
  const row = 8 - Number(square[1]);
  return state.board[row][col];
}

function legalTargetsFrom(square) {
  if (!state) return [];
  return state.legalMoves.filter((move) => move.from === square);
}

/* ---------- 绘制 ---------- */

function drawBoard() {
  if (!state || game.hidden) return;
  const { rect, size, step } = boardMetrics();
  if (!rect.width) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(size * dpr);
  canvas.height = Math.round(size * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const light = '#f1dfbd';
  const dark = '#b98c5e';
  for (let dr = 0; dr < 8; dr++) {
    for (let dc = 0; dc < 8; dc++) {
      ctx.fillStyle = (dr + dc) % 2 === 0 ? light : dark;
      ctx.fillRect(dc * step, dr * step, step, step);
    }
  }
  // 淡淡的木纹，与五子棋保持同一风格。
  ctx.save(); ctx.globalAlpha = .07; ctx.strokeStyle = '#fff4d9'; ctx.lineWidth = 1;
  for (let y = 10; y < size; y += 27) { ctx.beginPath(); ctx.moveTo(0, y); ctx.bezierCurveTo(size * .3, y - 5, size * .7, y + 6, size, y - 2); ctx.stroke(); }
  ctx.restore();

  const shade = (square, color) => {
    const { displayRow, displayCol } = displayOfSquare(square);
    ctx.fillStyle = color;
    ctx.fillRect(displayCol * step, displayRow * step, step, step);
  };
  if (state.lastMove) {
    shade(state.lastMove.from, 'rgba(214, 190, 64, .38)');
    shade(state.lastMove.to, 'rgba(214, 190, 64, .5)');
  }
  if (selected) shade(selected, 'rgba(67, 107, 83, .45)');
  if (pendingMove) {
    shade(pendingMove.from, 'rgba(67, 107, 83, .3)');
    shade(pendingMove.to, 'rgba(67, 107, 83, .3)');
  }
  if (state.checkSquare) {
    const { displayRow, displayCol } = displayOfSquare(state.checkSquare);
    const cx = displayCol * step + step / 2; const cy = displayRow * step + step / 2;
    const glow = ctx.createRadialGradient(cx, cy, step * .1, cx, cy, step * .72);
    glow.addColorStop(0, 'rgba(226, 52, 38, .95)');
    glow.addColorStop(.55, 'rgba(226, 52, 38, .45)');
    glow.addColorStop(1, 'rgba(226, 52, 38, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(displayCol * step, displayRow * step, step, step);
  }

  drawCoordinates(step, light, dark);

  for (let dr = 0; dr < 8; dr++) {
    for (let dc = 0; dc < 8; dc++) {
      const { row, col } = squareAtDisplay(dr, dc);
      const piece = state.board[row][col];
      if (piece) drawPiece(piece, dc * step + step / 2, dr * step + step / 2, step);
    }
  }

  // 可走位置：空格画小圆点，可吃子画圆环。
  if (selected) {
    const seen = new Set();
    for (const move of legalTargetsFrom(selected)) {
      if (seen.has(move.to)) continue;
      seen.add(move.to);
      const { displayRow, displayCol } = displayOfSquare(move.to);
      const cx = displayCol * step + step / 2; const cy = displayRow * step + step / 2;
      ctx.beginPath();
      if (pieceAt(move.to)) {
        ctx.arc(cx, cy, step * .44, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(51, 85, 63, .7)';
        ctx.lineWidth = step * .08;
        ctx.stroke();
      } else {
        ctx.arc(cx, cy, step * .15, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(51, 85, 63, .6)';
        ctx.fill();
      }
    }
  }
}

function drawCoordinates(step, light, dark) {
  ctx.save();
  ctx.font = `600 ${Math.max(9, step * .17)}px "DM Sans", sans-serif`;
  for (let i = 0; i < 8; i++) {
    const { square: fileSquare } = squareAtDisplay(7, i);
    ctx.fillStyle = (7 + i) % 2 === 0 ? dark : light;
    ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
    ctx.fillText(fileSquare[0], i * step + step - step * .06, 8 * step - step * .04);
    const { square: rankSquare } = squareAtDisplay(i, 0);
    ctx.fillStyle = i % 2 === 0 ? dark : light;
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText(rankSquare[1], step * .06, i * step + step * .05);
  }
  ctx.restore();
}

function drawPiece(piece, x, y, step) {
  ctx.save();
  ctx.font = `${step * .78}px ${PIECE_FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const char = glyph(SOLID_GLYPHS[piece.type]);
  const yOffset = step * .04;
  ctx.shadowColor = 'rgba(40, 30, 15, .35)';
  ctx.shadowBlur = step * .08;
  ctx.shadowOffsetY = step * .03;
  ctx.lineJoin = 'round';
  if (piece.color === 'w') {
    ctx.lineWidth = step * .07;
    ctx.strokeStyle = '#2a2925';
    ctx.strokeText(char, x, y + yOffset);
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = '#fffcf3';
    ctx.fillText(char, x, y + yOffset);
  } else {
    ctx.lineWidth = step * .045;
    ctx.strokeStyle = '#f6ead2';
    ctx.strokeText(char, x, y + yOffset);
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = '#1f201d';
    ctx.fillText(char, x, y + yOffset);
  }
  ctx.restore();
}

/* ---------- 交互 ---------- */

function canPlay() {
  return Boolean(state && state.players === 2 && !state.gameOver && !state.pendingAction
    && !pendingMove && state.turn === state.playerColor);
}

function onBoardPointerDown(event) {
  if (!canPlay() || pendingPromotion) return;
  activePointer = { id: event.pointerId, type: event.pointerType, x: event.clientX, y: event.clientY, maxDistance: 0 };
  try { canvas.setPointerCapture(event.pointerId); } catch { /* 某些浏览器不支持指针捕获 */ }
  event.preventDefault();
}

function onBoardPointerMove(event) {
  if (!activePointer || activePointer.id !== event.pointerId) return;
  activePointer.maxDistance = Math.max(activePointer.maxDistance,
    Math.hypot(event.clientX - activePointer.x, event.clientY - activePointer.y));
}

function onBoardPointerUp(event) {
  if (!activePointer || activePointer.id !== event.pointerId) return;
  const pointer = activePointer;
  activePointer = null;
  const distance = Math.max(pointer.maxDistance, Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y));
  if (distance > (pointer.type === 'touch' ? 14 : 8) || !canPlay()) return;

  const { rect, step } = boardMetrics();
  const dc = Math.floor((event.clientX - rect.left) / step);
  const dr = Math.floor((event.clientY - rect.top) / step);
  if (dr < 0 || dc < 0 || dr > 7 || dc > 7) return;
  onSquareTap(squareAtDisplay(dr, dc).square);
}

function onSquareTap(square) {
  if (selected) {
    const moves = legalTargetsFrom(selected).filter((move) => move.to === square);
    if (moves.length) {
      if (moves.some((move) => move.promotion)) openPromotion(selected, square);
      else sendMove(selected, square);
      return;
    }
  }
  const piece = pieceAt(square);
  if (piece && piece.color === state.playerColor) {
    if (selected === square) {
      selected = null;
    } else if (legalTargetsFrom(square).length) {
      selected = square;
    } else {
      selected = null;
      showToast('这枚棋子现在没有可走的位置。');
    }
  } else {
    selected = null;
  }
  drawBoard();
}

function sendMove(from, to, promotion) {
  if (!canPlay()) return;
  pendingMove = { from, to };
  selected = null;
  renderState();
  socket.emit('makeMove', { from, to, promotion });
}

function openPromotion(from, to) {
  pendingPromotion = { from, to };
  const glyphs = state.playerColor === 'w' ? OUTLINE_GLYPHS : SOLID_GLYPHS;
  document.querySelectorAll('.promotion-button').forEach((button) => {
    button.querySelector('.promo-glyph').textContent = glyph(glyphs[button.dataset.piece]);
  });
  promotionDialog.hidden = false;
}

function closePromotion() {
  pendingPromotion = null;
  promotionDialog.hidden = true;
}

function scheduleDrawBoard() {
  if (resizeFrame) return;
  resizeFrame = requestAnimationFrame(() => {
    resizeFrame = 0;
    drawBoard();
  });
}

/* ---------- 玩家信息、吃子、结果 ---------- */

function updatePlayerCards() {
  if (!state) return;
  const mine = state.playerColor;
  const theirs = mine === 'w' ? 'b' : 'w';
  const opponentPresent = state.players === 2;
  document.querySelector('#you-card-color').textContent = colorName(mine);
  document.querySelector('#opponent-card-color').textContent = opponentPresent ? colorName(theirs) : '等待加入';
  document.querySelector('#you-chip').className = `player-chip ${mine === 'b' ? 'black-chip' : 'white-chip'}`;
  document.querySelector('#opponent-chip').className = `player-chip ${!opponentPresent ? 'waiting-chip' : theirs === 'b' ? 'black-chip' : 'white-chip'}`;

  const counts = { w: {}, b: {} };
  const material = { w: 0, b: 0 };
  for (const row of state.board) {
    for (const piece of row) {
      if (!piece) continue;
      counts[piece.color][piece.type] = (counts[piece.color][piece.type] || 0) + 1;
      material[piece.color] += PIECE_VALUES[piece.type];
    }
  }
  // 某方吃掉的，是对方盘面上少掉的棋子。
  const capturedBy = (capturer) => {
    const victim = capturer === 'w' ? 'b' : 'w';
    const glyphs = victim === 'w' ? OUTLINE_GLYPHS : SOLID_GLYPHS;
    let text = '';
    for (const type of ['q', 'r', 'b', 'n', 'p']) {
      const missing = Math.max(0, START_COUNTS[type] - (counts[victim][type] || 0));
      text += glyph(glyphs[type]).repeat(missing);
    }
    return text;
  };
  const fill = (element, capturer) => {
    element.textContent = capturedBy(capturer);
    const lead = material[capturer] - material[capturer === 'w' ? 'b' : 'w'];
    if (lead > 0) {
      const badge = document.createElement('span');
      badge.className = 'material';
      badge.textContent = `+${lead}`;
      element.append(badge);
    }
  };
  fill(document.querySelector('#you-captured'), mine);
  fill(document.querySelector('#opponent-captured'), theirs);
}

function showResult() {
  const { winner, reason } = state.result;
  const won = winner === state.playerColor;
  let title; let description; let mark;
  if (winner === null) {
    title = '和棋'; mark = '🤝';
    description = `本局以和棋结束：${RESULT_REASONS[reason]}。`;
  } else if (won) {
    title = '恭喜你获胜！'; mark = '🏆';
    description = reason === 'resign' ? '对手认输了。' : '你将死了对手的王。';
  } else {
    title = '本局结束，再接再厉！'; mark = '♟︎';
    description = reason === 'resign' ? '你认输了。' : '你的王被将死了。';
  }
  document.querySelector('#result-title').textContent = title;
  document.querySelector('#result-description').textContent = description;
  document.querySelector('#result-mark').textContent = mark;
  resultDialog.hidden = false;
}

/* ---------- 道具（与五子棋版相同） ---------- */

function updateItemButtons() {
  const ready = Boolean(state && state.players === 2);
  const remaining = Math.max(0, itemCooldownUntil - Date.now());
  const seconds = Math.ceil(remaining / 1000);
  document.querySelectorAll('.item-button').forEach((button) => {
    button.disabled = !ready || remaining > 0;
    button.textContent = remaining > 0 ? `${button.dataset.label} ${seconds}s` : button.dataset.label;
  });
}

function throwItem(item) {
  if (!ITEM_META[item] || !state || state.players !== 2 || Date.now() < itemCooldownUntil) return;
  itemCooldownUntil = Date.now() + 2_000;
  updateItemButtons();
  socket.emit('throwItem', { item });
}

function onItemThrown(event) {
  const meta = ITEM_META[event.item];
  if (!meta || !state) return;
  const isSender = event.fromSocketId === socket.id;
  const senderIsMe = event.fromColor === state.playerColor;
  const fromCard = document.querySelector(senderIsMe ? '#you-card' : '#opponent-card');
  const toCard = document.querySelector(senderIsMe ? '#opponent-card' : '#you-card');
  const arrive = () => handleItemArrival(event, meta, isSender);
  if (!effectsEnabled) {
    arrive();
    return;
  }
  animateItemFlight(meta.icon, fromCard, toCard, event.item === 'slipper').then(arrive);
}

function animateItemFlight(icon, fromCard, toCard, spins) {
  if (!fromCard || !toCard) return Promise.resolve();
  const startRect = fromCard.getBoundingClientRect();
  const endRect = toCard.getBoundingClientRect();
  const startX = startRect.left + startRect.width / 2;
  const startY = startRect.top + startRect.height / 2;
  const endX = endRect.left + endRect.width / 2;
  const endY = endRect.top + endRect.height / 2;
  const projectile = document.createElement('div');
  projectile.className = 'item-flight';
  projectile.textContent = icon;
  projectile.style.left = `${startX}px`;
  projectile.style.top = `${startY}px`;
  effectsLayer.append(projectile);

  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      projectile.remove();
      resolve();
    };
    if (typeof projectile.animate === 'function') {
      const dx = endX - startX;
      const dy = endY - startY;
      const rotation = spins ? '900deg' : '360deg';
      const animation = projectile.animate([
        { transform: 'translate(-50%, -50%) scale(.65) rotate(0deg)' },
        { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(1.2) rotate(${rotation})` },
      ], { duration: 680, easing: 'cubic-bezier(.18,.72,.22,1)', fill: 'forwards' });
      animation.onfinish = finish;
    }
    setTimeout(finish, 900);
  });
}

function handleItemArrival(event, meta, isSender) {
  if (soundEnabled) playItemSound(event.item);
  if (isSender) {
    showToast('命中！');
    return;
  }
  showToast(`对手向你扔了一个${meta.name}`);
  if (!effectsEnabled) return;

  if (event.item === 'egg' || event.item === 'tomato') spawnSplatter(event.item);
  else if (event.item === 'flower') spawnPetalRain();
  else if (event.item === 'heart') spawnHeartRise();
  else if (event.item === 'slipper') shakeScreen(false);
  else if (event.item === 'bomb') {
    spawnBombFlash();
    shakeScreen(true);
  }
}

function spawnSplatter(kind) {
  const group = document.createElement('div');
  group.className = `effect-splat effect-${kind}`;
  group.style.left = `${18 + Math.random() * 64}%`;
  group.style.top = `${20 + Math.random() * 60}%`;
  const core = document.createElement('span');
  core.className = 'splat-core';
  group.append(core);
  for (let i = 0; i < 13; i++) {
    const bit = document.createElement('span');
    const angle = Math.random() * Math.PI * 2;
    const distance = 28 + Math.random() * 75;
    bit.className = 'splat-bit';
    bit.style.setProperty('--x', `${Math.cos(angle) * distance}px`);
    bit.style.setProperty('--y', `${Math.sin(angle) * distance}px`);
    bit.style.setProperty('--rot', `${Math.random() * 180}deg`);
    bit.style.setProperty('--size', `${7 + Math.random() * 13}px`);
    bit.style.setProperty('--delay', `${Math.random() * .1}s`);
    group.append(bit);
  }
  for (let i = 0; i < 5; i++) {
    const drip = document.createElement('span');
    drip.className = 'splat-drip';
    drip.style.setProperty('--left', `${28 + i * 11 + Math.random() * 5}%`);
    drip.style.setProperty('--width', `${9 + Math.random() * 10}px`);
    drip.style.setProperty('--height', `${22 + Math.random() * 25}px`);
    drip.style.setProperty('--delay', `${Math.random() * .2}s`);
    group.append(drip);
  }
  effectsLayer.append(group);
  setTimeout(() => group.remove(), 3_300);
}

function spawnPetalRain() {
  const group = document.createElement('div');
  group.className = 'screen-effect';
  const colors = ['#f28bac', '#ffc5d3', '#e8678c', '#fff0f4'];
  for (let i = 0; i < 28; i++) {
    const petal = document.createElement('span');
    petal.className = 'petal';
    petal.style.setProperty('--left', `${Math.random() * 100}%`);
    petal.style.setProperty('--drift', `${-70 + Math.random() * 140}px`);
    petal.style.setProperty('--spin', `${180 + Math.random() * 720}deg`);
    petal.style.setProperty('--delay', `${Math.random() * .7}s`);
    petal.style.setProperty('--petal-color', colors[Math.floor(Math.random() * colors.length)]);
    group.append(petal);
  }
  effectsLayer.append(group);
  setTimeout(() => group.remove(), 3_500);
}

function spawnHeartRise() {
  const group = document.createElement('div');
  group.className = 'screen-effect';
  for (let i = 0; i < 9; i++) {
    const heart = document.createElement('span');
    heart.className = 'floating-heart';
    heart.textContent = '❤️';
    heart.style.setProperty('--left', `${18 + Math.random() * 64}%`);
    heart.style.setProperty('--drift', `${-45 + Math.random() * 90}px`);
    heart.style.setProperty('--delay', `${Math.random() * .75}s`);
    heart.style.setProperty('--size', `${22 + Math.random() * 24}px`);
    group.append(heart);
  }
  effectsLayer.append(group);
  setTimeout(() => group.remove(), 3_500);
}

function spawnBombFlash() {
  const flash = document.createElement('div');
  flash.className = 'white-flash';
  effectsLayer.append(flash);
  setTimeout(() => flash.remove(), 600);
}

function shakeScreen(heavy) {
  const className = heavy ? 'hit-shake-heavy' : 'hit-shake';
  document.body.classList.remove('hit-shake', 'hit-shake-heavy');
  requestAnimationFrame(() => document.body.classList.add(className));
  setTimeout(() => document.body.classList.remove(className), heavy ? 560 : 280);
}

/* ---------- 音效 ---------- */

function primeAudio() {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return;
  try {
    if (!audioContext) audioContext = new AudioContextClass();
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
  } catch { /* Web Audio 不可用时只跳过音效 */ }
}

function playMoveSound(isCheck) {
  primeAudio();
  if (!audioContext) return;
  playNoise(.06, .09, 1800);
  playTone(isCheck ? 520 : 240, .09, 'triangle', .05);
  if (isCheck) setTimeout(() => playTone(700, .12, 'triangle', .04), 80);
}

function playItemSound(item) {
  primeAudio();
  if (!audioContext) return;
  if (item === 'flower' || item === 'heart') {
    const frequency = item === 'heart' ? 880 : 660;
    playTone(frequency, .22, 'sine', .07);
    if (item === 'heart') setTimeout(() => playTone(1175, .2, 'sine', .045), 90);
  } else if (item === 'bomb') {
    playNoise(.42, .18, 90);
    playTone(62, .4, 'sawtooth', .09);
  } else if (item === 'slipper') {
    playNoise(.13, .12, 220);
    playTone(155, .14, 'triangle', .045);
  } else {
    playNoise(item === 'egg' ? .17 : .12, .1, item === 'egg' ? 1200 : 520);
  }
}

function playTone(frequency, duration, type, volume) {
  if (!audioContext) return;
  const oscillator = audioContext.createOscillator();
  const gain = audioContext.createGain();
  const start = audioContext.currentTime;
  oscillator.type = type;
  oscillator.frequency.setValueAtTime(frequency, start);
  gain.gain.setValueAtTime(volume, start);
  gain.gain.exponentialRampToValueAtTime(.001, start + duration);
  oscillator.connect(gain);
  gain.connect(audioContext.destination);
  oscillator.start(start);
  oscillator.stop(start + duration);
}

function playNoise(duration, volume, highpass) {
  if (!audioContext) return;
  const sampleRate = audioContext.sampleRate;
  const buffer = audioContext.createBuffer(1, Math.ceil(sampleRate * duration), sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) samples[i] = (Math.random() * 2 - 1) * (1 - i / samples.length);
  const source = audioContext.createBufferSource();
  const filter = audioContext.createBiquadFilter();
  const gain = audioContext.createGain();
  const start = audioContext.currentTime;
  source.buffer = buffer;
  filter.type = 'highpass';
  filter.frequency.setValueAtTime(highpass, start);
  gain.gain.setValueAtTime(volume, start);
  gain.gain.exponentialRampToValueAtTime(.001, start + duration);
  source.connect(filter);
  filter.connect(gain);
  gain.connect(audioContext.destination);
  source.start(start);
  source.stop(start + duration);
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 2600);
}
