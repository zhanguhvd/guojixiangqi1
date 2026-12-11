const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { Chess } = require('chess.js');

const PORT = Number(process.env.PORT) || 3000;
const ITEM_TYPES = new Set(['egg', 'tomato', 'flower', 'heart', 'slipper', 'bomb']);
const PROMOTION_PIECES = new Set(['q', 'r', 'b', 'n']);
const app = express();
const server = http.createServer(app);
const io = new Server(server);
const rooms = new Map();

app.use(express.static(path.join(__dirname, 'public')));

/**
 * 根据当前局面判断对局是否结束。
 * 返回 null 表示继续；否则返回 { winner: 'w' | 'b' | null, reason }。
 * 保持为独立函数，便于单独测试。
 */
function evaluateGameEnd(game) {
  if (game.isCheckmate()) {
    // 被将死的是当前轮到走棋的一方。
    return { winner: game.turn() === 'w' ? 'b' : 'w', reason: 'checkmate' };
  }
  if (game.isStalemate()) return { winner: null, reason: 'stalemate' };
  if (game.isInsufficientMaterial()) return { winner: null, reason: 'insufficient' };
  if (game.isThreefoldRepetition()) return { winner: null, reason: 'threefold' };
  if (game.isDrawByFiftyMoves()) return { winner: null, reason: 'fifty' };
  return null;
}

function makeRoomCode() {
  let code;
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

function getPlayer(room, socketId) {
  return room.players.find((player) => player.socketId === socketId);
}

function resetGame(room) {
  room.game = new Chess();
  room.history = [];
  room.result = null;
  room.pendingAction = null;
  room.rematchVotes.clear();
  room.gameNumber += 1;
}

function findKingSquare(game, color) {
  for (const row of game.board()) {
    for (const piece of row) {
      if (piece && piece.type === 'k' && piece.color === color) return piece.square;
    }
  }
  return null;
}

function publicState(room, player) {
  const { game } = room;
  const lastMove = room.history[room.history.length - 1] || null;
  const pending = room.pendingAction;
  const active = room.players.length === 2 && !room.result;
  const myTurn = active && !pending && game.turn() === player.color;
  return {
    code: room.code,
    board: game.board().map((row) => row.map((piece) => (piece ? { type: piece.type, color: piece.color } : null))),
    turn: game.turn(),
    playerColor: player.color,
    players: room.players.length,
    gameOver: Boolean(room.result),
    result: room.result,
    inCheck: game.inCheck(),
    checkSquare: game.inCheck() ? findKingSquare(game, game.turn()) : null,
    lastMove: lastMove ? { from: lastMove.from, to: lastMove.to } : null,
    // 只把合法走法发给当前该走的一方，客户端用来高亮，最终仍由服务器校验。
    legalMoves: myTurn
      ? game.moves({ verbose: true }).map((move) => ({ from: move.from, to: move.to, promotion: move.promotion || null }))
      : [],
    moveList: room.history.map((move) => move.san),
    canUndo: Boolean(active && !pending && lastMove && lastMove.playerId === player.socketId),
    pendingAction: pending ? {
      type: pending.type,
      isRequester: pending.requesterId === player.socketId,
    } : null,
    gameNumber: room.gameNumber,
    rematchRequested: room.rematchVotes.has(player.socketId),
    rematchVotes: room.rematchVotes.size,
  };
}

function broadcastRoom(room) {
  for (const player of room.players) {
    io.to(player.socketId).emit('roomState', publicState(room, player));
  }
}

function sendError(socket, message) {
  socket.emit('gameError', message);
}

function requireActiveRoom(socket, actionLabel) {
  const room = rooms.get(socket.data.roomCode);
  const player = room && getPlayer(room, socket.id);
  if (!room || !player) {
    sendError(socket, '请先创建或加入房间。');
    return null;
  }
  if (room.players.length < 2) {
    sendError(socket, `等待对手加入后才能${actionLabel}。`);
    return null;
  }
  return { room, player };
}

io.on('connection', (socket) => {
  socket.on('createRoom', () => {
    leaveCurrentRoom(socket);
    const code = makeRoomCode();
    const room = {
      code,
      game: new Chess(),
      players: [{ socketId: socket.id, color: 'w' }],
      history: [],
      result: null,
      pendingAction: null,
      gameNumber: 1,
      rematchVotes: new Set(),
    };
    rooms.set(code, room);
    socket.data.roomCode = code;
    socket.join(code);
    broadcastRoom(room);
  });

  socket.on('joinRoom', ({ code } = {}) => {
    const normalizedCode = String(code || '').trim();
    const room = rooms.get(normalizedCode);
    if (!/^\d{4}$/.test(normalizedCode) || !room) {
      return sendError(socket, '房间码无效，请检查后重试。');
    }
    if (room.players.length >= 2) return sendError(socket, '这个房间已经满员了。');
    if (room.players.some((player) => player.socketId === socket.id)) return broadcastRoom(room);
    leaveCurrentRoom(socket);
    // 加入者拿到房间里空出来的那个颜色，避免出现双方同色。
    const takenColor = room.players[0]?.color;
    room.players.push({ socketId: socket.id, color: takenColor === 'w' ? 'b' : 'w' });
    socket.data.roomCode = room.code;
    socket.join(room.code);
    broadcastRoom(room);
  });

  socket.on('makeMove', ({ from, to, promotion } = {}) => {
    const ctx = requireActiveRoom(socket, '开始');
    if (!ctx) return;
    const { room, player } = ctx;
    if (room.result) return sendError(socket, '本局已经结束，请开始新一局。');
    if (room.pendingAction) return sendError(socket, '等待对方处理请求期间不能走棋。');
    if (room.game.turn() !== player.color) return sendError(socket, '还没有轮到你走棋。');
    const squarePattern = /^[a-h][1-8]$/;
    if (typeof from !== 'string' || typeof to !== 'string' || !squarePattern.test(from) || !squarePattern.test(to)) {
      return sendError(socket, '走法无效。');
    }
    const promo = PROMOTION_PIECES.has(promotion) ? promotion : undefined;

    let move;
    try {
      move = room.game.move({ from, to, promotion: promo });
    } catch {
      move = null;
    }
    if (!move) return sendError(socket, '这一步不符合规则。');

    room.history.push({ from: move.from, to: move.to, san: move.san, color: move.color, playerId: socket.id });
    room.result = evaluateGameEnd(room.game);
    broadcastRoom(room);
  });

  socket.on('requestUndo', () => {
    const ctx = requireActiveRoom(socket, '请求悔棋');
    if (!ctx) return;
    const { room } = ctx;
    const lastMove = room.history[room.history.length - 1];
    if (room.result) return sendError(socket, '对局结束后不能悔棋。');
    if (room.pendingAction) return sendError(socket, '当前已有待处理请求。');
    if (!lastMove || lastMove.playerId !== socket.id) return sendError(socket, '只能在对方走棋前悔掉自己刚走的那一步。');
    room.pendingAction = { type: 'undo', requesterId: socket.id };
    broadcastRoom(room);
  });

  for (const [eventName, type, label] of [['proposeRestart', 'restart', '提议重开'], ['offerDraw', 'draw', '提议和棋']]) {
    socket.on(eventName, () => {
      const ctx = requireActiveRoom(socket, label);
      if (!ctx) return;
      const { room } = ctx;
      if (room.result) return sendError(socket, '对局结束后请使用「再来一局」。');
      if (room.pendingAction) return sendError(socket, '当前已有待处理请求。');
      room.pendingAction = { type, requesterId: socket.id };
      broadcastRoom(room);
    });
  }

  socket.on('respondToAction', ({ accept } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    const player = room && getPlayer(room, socket.id);
    const pending = room && room.pendingAction;
    if (!room || !player || !pending) return sendError(socket, '当前没有待处理请求。');
    if (pending.requesterId === socket.id) return sendError(socket, '不能处理自己发出的请求。');

    room.pendingAction = null;
    if (accept === true) {
      if (pending.type === 'undo') {
        const lastMove = room.history[room.history.length - 1];
        // 再次校验历史归属，确保请求期间棋局状态只能由服务器决定。
        if (lastMove && lastMove.playerId === pending.requesterId && !room.result) {
          room.game.undo();
          room.history.pop();
        }
      } else if (pending.type === 'restart') {
        resetGame(room);
      } else if (pending.type === 'draw') {
        room.result = { winner: null, reason: 'agreed' };
      }
    } else {
      const messages = { undo: '对方拒绝了悔棋', restart: '对方拒绝了重开提议', draw: '对方拒绝了和棋提议' };
      io.to(pending.requesterId).emit('gameNotice', messages[pending.type]);
    }
    broadcastRoom(room);
  });

  socket.on('resign', () => {
    const ctx = requireActiveRoom(socket, '认输');
    if (!ctx) return;
    const { room, player } = ctx;
    if (room.result) return sendError(socket, '本局已经结束。');
    if (room.pendingAction) return sendError(socket, '请先处理当前待处理请求。');
    room.result = { winner: player.color === 'w' ? 'b' : 'w', reason: 'resign' };
    broadcastRoom(room);
  });

  socket.on('throwItem', ({ item } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    const player = room && getPlayer(room, socket.id);
    if (!room || !player || room.players.length !== 2) {
      return socket.emit('itemError', '房间双方都在时才能扔道具。');
    }
    if (!ITEM_TYPES.has(item)) return socket.emit('itemError', '这个道具无效。');

    const now = Date.now();
    const throwTimes = (socket.data.itemThrowTimes || []).filter((time) => now - time < 10_000);
    if (now - (socket.data.lastItemThrowAt || 0) < 2_000) {
      socket.data.itemThrowTimes = throwTimes;
      return socket.emit('itemError', '道具冷却中，请稍后再扔。');
    }
    if (throwTimes.length >= 5) {
      socket.data.itemThrowTimes = throwTimes;
      return socket.emit('itemError', '扔得太频繁了，请稍后再试。');
    }

    throwTimes.push(now);
    socket.data.itemThrowTimes = throwTimes;
    socket.data.lastItemThrowAt = now;
    const event = { item, fromColor: player.color, fromSocketId: socket.id };
    // 道具消息只转发给房间双方，不触碰棋局状态。
    socket.emit('itemThrown', event);
    socket.to(room.code).emit('itemThrown', event);
  });

  socket.on('rematch', () => {
    const room = rooms.get(socket.data.roomCode);
    const player = room && getPlayer(room, socket.id);
    if (!room || !player) return sendError(socket, '请先创建或加入房间。');
    if (!room.result) return sendError(socket, '本局结束后才能申请再来一局。');
    room.rematchVotes.add(socket.id);
    if (room.rematchVotes.size === 2 && room.players.length === 2) {
      room.players = room.players.map((participant) => ({
        ...participant,
        color: participant.color === 'w' ? 'b' : 'w',
      }));
      resetGame(room);
    }
    broadcastRoom(room);
  });

  socket.on('disconnect', () => leaveCurrentRoom(socket));
});

function leaveCurrentRoom(socket) {
  const oldCode = socket.data.roomCode;
  if (!oldCode) return;
  const oldRoom = rooms.get(oldCode);
  socket.leave(oldCode);
  if (oldRoom) {
    oldRoom.players = oldRoom.players.filter((player) => player.socketId !== socket.id);
    oldRoom.rematchVotes.delete(socket.id);
    oldRoom.pendingAction = null;
    if (oldRoom.players.length === 0) rooms.delete(oldCode);
    else broadcastRoom(oldRoom);
  }
  delete socket.data.roomCode;
}

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`国际象棋服务器已启动：http://localhost:${PORT}`);
  });
}

module.exports = { evaluateGameEnd, server };
