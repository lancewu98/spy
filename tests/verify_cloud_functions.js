/* Node.js 本地验证脚本：mock 微信云数据库，加载真实云函数源码跑状态机测试 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');

function clone(x) {
  return x === undefined ? undefined : JSON.parse(JSON.stringify(x));
}

const store = {
  rooms: {},
  presence: {},
  words: [
    { undercover: '苹果', civilian: '香蕉' },
    { undercover: '牛奶', civilian: '豆浆' },
    { undercover: '咖啡', civilian: '奶茶' }
  ]
};
const OP = {
  push: (v) => ({ __op: 'push', v }),
  set: (v) => ({ __op: 'set', v }),
  remove: () => ({ __op: 'remove' }),
  inc: (n) => ({ __op: 'inc', n }),
  gte: (v) => ({ __op: 'gte', v }),
  gt: (v) => ({ __op: 'gt', v }),
  lt: (v) => ({ __op: 'lt', v }),
  lte: (v) => ({ __op: 'lte', v }),
  neq: (v) => ({ __op: 'neq', v }),
  in: (v) => ({ __op: 'in', v }),
  exists: (v) => ({ __op: 'exists', v })
};

function getPath(obj, parts) {
  let cur = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function setPath(obj, parts, val) {
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] == null) cur[p] = {};
    cur = cur[p];
  }
  const last = parts[parts.length - 1];
  if (val && typeof val === 'object' && val.__op) {
    if (val.__op === 'push') {
      if (!Array.isArray(cur[last])) cur[last] = [];
      cur[last].push(clone(val.v));
    } else if (val.__op === 'set') {
      cur[last] = clone(val.v);
    } else if (val.__op === 'remove') {
      if (Array.isArray(cur)) cur.splice(Number(last), 1);
      else delete cur[last];
    } else if (val.__op === 'inc') {
      cur[last] = (cur[last] || 0) + val.n;
    }
    return;
  }
  cur[last] = clone(val);
}

function applyUpdate(doc, data) {
  Object.keys(data || {}).forEach((k) => {
    setPath(doc, k.split('.'), data[k]);
  });
}

function matchValue(actual, expected) {
  if (expected && typeof expected === 'object' && expected.__op) {
    switch (expected.__op) {
      case 'gte': return actual >= expected.v;
      case 'gt': return actual > expected.v;
      case 'lte': return actual <= expected.v;
      case 'lt': return actual < expected.v;
      case 'neq': return actual !== expected.v;
      case 'in': return Array.isArray(expected.v) && expected.v.includes(actual);
      case 'exists': return (actual !== undefined) === !!expected.v;
      default: return false;
    }
  }
  return actual === expected;
}

function matchDoc(doc, query) {
  return Object.keys(query || {}).every((key) => {
    const actual = key.includes('.') ? getPath(doc, key.split('.')) : doc[key];
    return matchValue(actual, query[key]);
  });
}

function docRef(name, id) {
  return {
    get() {
      const d = store[name] && store[name][id];
      if (!d) return Promise.reject(new Error(`document not exist ${name}/${id}`));
      return Promise.resolve({ data: clone(d) });
    },
    set(opt) {
      if (!store[name]) store[name] = {};
      const d = clone(opt.data);
      d._id = id;
      store[name][id] = d;
      return Promise.resolve({ stats: { updated: 1 } });
    },
    update(opt) {
      const d = store[name] && store[name][id];
      if (!d) return Promise.reject(new Error(`doc update missing ${name}/${id}`));
      applyUpdate(d, opt.data);
      return Promise.resolve({ stats: { updated: 1 } });
    },
    remove() {
      if (store[name]) delete store[name][id];
      return Promise.resolve({ stats: { removed: 1 } });
    }
  };
}

function queryRef(name, query) {
  let lim = null;
  const api = {
    limit(n) { lim = n; return api; },
    get() {
      const all = Object.keys(store[name] || {}).map((k) => clone(store[name][k]));
      let res = all.filter((d) => matchDoc(d, query || {}));
      if (lim != null) res = res.slice(0, lim);
      return Promise.resolve({ data: res });
    },
    update(opt) {
      let updated = 0;
      Object.keys(store[name] || {}).forEach((k) => {
        const d = store[name][k];
        if (matchDoc(d, query || {})) {
          applyUpdate(d, opt.data);
          updated++;
        }
      });
      return Promise.resolve({ stats: { updated } });
    },
    remove() {
      let removed = 0;
      Object.keys(store[name] || {}).forEach((k) => {
        if (matchDoc(store[name][k], query || {})) {
          delete store[name][k];
          removed++;
        }
      });
      return Promise.resolve({ stats: { removed } });
    }
  };
  return api;
}

function collection(name) {
  return {
    doc(id) { return docRef(name, id); },
    where(q) { return queryRef(name, q); },
    limit(n) { return queryRef(name, {}).limit(n); },
    get() { return queryRef(name, {}).get(); },
    add(opt) {
      if (!store[name]) store[name] = {};
      const id = `auto_${Object.keys(store[name]).length}_${Date.now()}`;
      store[name][id] = { ...clone(opt.data), _id: id };
      return Promise.resolve({ _id: id });
    }
  };
}

const sdk = {
  DYNAMIC_CURRENT_ENV: 'mock-env',
  init() {},
  getWXContext() { return { OPENID: sdk.__openid || '' }; },
  __openid: '',
  database() {
    return {
      command: OP,
      serverDate() { return new Date(); },
      collection,
      createCollection(name) {
        if (!store[name]) store[name] = {};
        return Promise.resolve({ errMsg: 'createCollection:ok' });
      }
    };
  }
};

function setUser(id) { sdk.__openid = id; }

const fnCache = {};
function loadFn(name) {
  if (fnCache[name]) return fnCache[name];
  const file = path.join(ROOT, 'cloudfunctions', name, 'index.js');
  const code = fs.readFileSync(file, 'utf8');
  const module = { exports: {} };
  const sandbox = {
    module,
    exports: module.exports,
    require(n) { if (n === 'wx-server-sdk') return sdk; return require(n); },
    console: { log() {}, warn() {}, error() {} },
    Date, Math, Promise, Number, String, Object, Array, JSON, parseInt, isNaN, Set, isFinite,
    setTimeout, clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: file });
  fnCache[name] = module.exports.main;
  return fnCache[name];
}

function getRoom(id) { return clone(store.rooms[id]); }
function aliveIds(room) { return room.game.players.filter((p) => p.alive).map((p) => p.userId); }

const T = {
  fns: {},
  reset() {
    store.rooms = {};
    store.presence = {};
    sdk.__openid = '';
  }
};

async function create4Room() {
  setUser('owner');
  const r1 = await loadFn('createRoom')({ maxPlayers: 4, userInfo: { nickName: '猫王', avatarUrl: 'a' } });
  assert(r1.success, 'createRoom');
  const roomId = r1.roomId;
  for (const u of ['p2', 'p3', 'p4']) {
    setUser(u);
    const jr = await loadFn('joinRoom')({ roomId, userInfo: { nickName: u, avatarUrl: 'a' } });
    assert(jr && jr.success !== false, 'join ' + u);
  }
  return roomId;
}

async function voteOut(roomId, getTarget) {
  const room0 = getRoom(roomId);
  const alive = aliveIds(room0);
  const target = getTarget(room0, alive);
  for (const u of alive) {
    setUser(u);
    const t = u === target ? alive.find((x) => x !== u) : target;
    const r = await loadFn('submitVote')({ roomId, targetId: t });
    assert(r.success !== false, `voteOut ${u}: ${JSON.stringify(r)}`);
  }
}

async function testFullFlowAndPlayAgain() {
  T.reset();
  const roomId = await create4Room();
  setUser('owner');
  const sg = await loadFn('startGame')({ roomId, revealRole: false });
  assert(sg.success, 'startGame');
  let room = getRoom(roomId);
  const firstShape = Object.keys(room.game).sort().join(',');
  assert(room.game.round === 1 && room.game.phase === 'describe', 'fresh game');
  assert(room.game.votingDeadlineAt === null && room.game.votingStartedAt === null, 'fresh timeout fields null');
  assert(room.game.votes && Object.keys(room.game.votes).length === 0, 'fresh votes');

  // 进入投票：应有超时截止时间
  setUser('owner');
  await loadFn('updateGamePhase')({ roomId, phase: 'voting_ready' });
  await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  room = getRoom(roomId);
  assert(room.game.phase === 'voting', 'voting');
  assert(typeof room.game.votingDeadlineAt === 'number' && room.game.votingDeadlineAt > Date.now(), 'deadline set');
  assert(room.game.votingDeadlineAt - room.game.votingStartedAt === 120 * 1000, 'deadline = 120s');

  // 同阶段重复请求应幂等（不重置票箱/截止时间），非法转换应被拒绝
  const deadlineBeforeIdem = room.game.votingDeadlineAt;
  const idem = await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  room = getRoom(roomId);
  assert(idem.success && idem.updated === 0 && room.game.votingDeadlineAt === deadlineBeforeIdem && room.game.rev === 0, 'idempotent voting phase: ' + JSON.stringify(idem));
  const badTrans = await loadFn('updateGamePhase')({ roomId, phase: 'voting_ready' });
  assert(badTrans.success === false && badTrans.error === 'invalid_phase', 'invalid phase transition rejected: ' + JSON.stringify(badTrans));

  // 阶段外/无效目标校验
  setUser('p2');
  const badTarget = await loadFn('submitVote')({ roomId, targetId: 'not_exist_user' });
  assert(badTarget.success === false && badTarget.error === 'invalid_target', 'invalid target rejected: ' + JSON.stringify(badTarget));

  // 第 1 轮淘汰：局数应保持在 1（不再提前自增），nextRound 后才是 2
  await voteOut(roomId, (r, alive) => alive.find((u) => {
    const gp = r.game.players.find((p) => p.userId === u);
    return gp.role === 'loyalist';
  }));
  room = getRoom(roomId);
  assert(room.status === 'playing' && room.game.phase === 'reveal', 'after vote reveal');
  assert(room.game.round === 1, 'round stays 1 in reveal, got ' + room.game.round);
  assert(room.game.votingDeadlineAt === null, 'deadline cleared on reveal');
  assert(Object.keys(room.game.votes).length === 0, 'votes cleared');

  setUser('owner');
  const nr = await loadFn('nextRound')({ roomId });
  assert(nr.success, 'nextRound');
  room = getRoom(roomId);
  assert(room.game.phase === 'describe' && room.game.round === 2, 'round becomes 2 after nextRound: ' + room.game.round);

  // 继续投票直到第一局结束（每轮局数只 +1）
  let guard = 0;
  while (room.status === 'playing' && guard++ < 10) {
    setUser('owner');
    await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
    room = getRoom(roomId);
    const expectRound = room.game.round;
    await voteOut(roomId, (r, alive) => alive.find((u) => {
      const gp = r.game.players.find((p) => p.userId === u);
      return gp.role === 'loyalist';
    }));
    room = getRoom(roomId);
    assert(room.game.round === expectRound, `round unchanged during reveal (${expectRound}), got ${room.game.round}`);
    if (room.status === 'playing') {
      setUser('owner');
      const n2 = await loadFn('nextRound')({ roomId });
      assert(n2.success, 'nextRound loop');
      room = getRoom(roomId);
      assert(room.game.round === expectRound + 1, 'round +1 on nextRound');
    }
  }
  room = getRoom(roomId);
  assert(room.status === 'finished' && room.lastResult && room.lastResult.players.length === 4, 'game1 finished');
  assert(room.game.round === 2, 'game1 ended at round 2 (2 loyalists eliminated), got ' + room.game.round);

  // 再来一局
  setUser('owner');
  const pa = await loadFn('playAgain')({ roomId });
  assert(pa.success, 'playAgain');
  room = getRoom(roomId);
  assert(room.status === 'waiting', 'waiting after playAgain');
  assert(room.players.every((p) => p.ready === true), 'all ready');
  assert(Object.keys(room.lastResult).length === 0, 'lastResult reset');
  assert(room.game.phase === null && room.game.players.length === 0 && Object.keys(room.game.votes).length === 0, 'game reset');
  assert(room.game.votingDeadlineAt === null && room.game.votingStartedAt === null && room.game.votingReadyAt === null && room.game.tieAdvanceNoticeAt === null, 'all timers reset');
  assert(room.game.rev === 0 && room.game.votingEpoch === 0 && room.game.round === 1, 'rev/epoch/round reset');

  // 新一局字段与首局完全一致
  setUser('owner');
  const sg2 = await loadFn('startGame')({ roomId, revealRole: false });
  assert(sg2.success, 'startGame 2');
  room = getRoom(roomId);
  const secondShape = Object.keys(room.game).sort().join(',');
  assert(firstShape === secondShape, 'game shape identical:\n' + firstShape + '\n' + secondShape);
  assert(room.status === 'playing' && room.game.round === 1 && room.game.phase === 'describe', 'game2 fresh');
  assert(room.game.votingDeadlineAt === null && room.game.votingStartedAt === null, 'game2 timers null');
  assert(room.game.votes && Object.keys(room.game.votes).length === 0 && room.game.isTieBreaker === false && room.game.tiePlayerIds.length === 0, 'game2 state clean');
  console.log('  [PASS] full flow + round numbering + playAgain reset/shape');

  // ===== 新一局中测试并发最后两票 =====
  setUser('owner');
  await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  room = getRoom(roomId);
  const alive = aliveIds(room); // 4 人，全部存活且新身份已分配（1 spy + 3 loyalist）
  const [a, b, c, d] = alive;
  // a、b 先投 c（2 票）
  setUser(a); await loadFn('submitVote')({ roomId, targetId: c });
  setUser(b); await loadFn('submitVote')({ roomId, targetId: c });
  // c、d 同时提交最后两票：c 投 d，d 投 c（Promise.all 并发）
  const before = getRoom(roomId);
  const revBefore = before.game.rev;
  setUser(c);
  const pC = loadFn('submitVote')({ roomId, targetId: d });
  setUser(d);
  const pD = loadFn('submitVote')({ roomId, targetId: c });
  const results = await Promise.all([pC, pD]);
  room = getRoom(roomId);
  assert(room.game.phase !== 'voting', 'concurrent final votes resolved: ' + JSON.stringify(results));
  assert(room.game.lastVotedPlayer && room.game.lastVotedPlayer.userId === c, 'target c eliminated');
  assert(room.game.lastVotedPlayer.votes === 3, 'all 4 votes counted (c got 3, d got 1), got ' + room.game.lastVotedPlayer.votes);
  assert(room.game.rev >= revBefore + 1, 'rev bumped');
  console.log('  [PASS] concurrent last-two-votes CAS (votes counted=' + room.game.lastVotedPlayer.votes + ')');
  return roomId;
}

async function testTieAndConcurrentTimeout() {
  T.reset();
  const roomId = await create4Room();
  setUser('owner');
  await loadFn('startGame')({ roomId, revealRole: false });
  await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  const room = getRoom(roomId);
  const alive = aliveIds(room);
  const [a, b, c, d] = alive;

  // 2-2 平票
  setUser(a); await loadFn('submitVote')({ roomId, targetId: c });
  setUser(b); await loadFn('submitVote')({ roomId, targetId: d });
  setUser(c); await loadFn('submitVote')({ roomId, targetId: d });
  setUser(d); await loadFn('submitVote')({ roomId, targetId: c });
  let r = getRoom(roomId);
  assert(r.game.phase === 'describe' && r.game.isTieBreaker === true && r.game.tiePlayerIds.length === 2, 'first tie');
  assert(r.game.round === 1, 'first tie keeps round');
  assert(r.game.votingDeadlineAt === null, 'deadline cleared on tie describe');

  // 平票再投：通知未超时 → not_timeout
  setUser('owner');
  await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  r = getRoom(roomId);
  assert(r.game.phase === 'voting' && r.game.isTieBreaker === true, 'tie revote');
  setUser('owner');
  const early = await loadFn('submitVote')({ roomId, timeout: true });
  assert(early.success === false && early.error === 'not_timeout', 'timeout rejected before deadline: ' + JSON.stringify(early));

  // 非候选人 c? 两位候选人投 a/b；这里让非候选人 a、b 各投一位候选人形成再次平票
  const tieIds = r.game.tiePlayerIds;
  const nonCands = alive.filter((u) => !tieIds.includes(u));
  assert(nonCands.length === 2, '2 non-candidates');
  setUser(nonCands[0]);
  await loadFn('submitVote')({ roomId, targetId: tieIds[0] });
  // 让另一名非候选人通过“超时”自动结算：仅 1 票 → 1-0 不是平票会淘汰？为测试“再次平票并发”，改用正常提交
  setUser(nonCands[1]);
  await loadFn('submitVote')({ roomId, targetId: tieIds[1] });
  r = getRoom(roomId);
  assert(r.game.phase === 'describe' && r.game.isTieBreaker === false && r.game.round === 2 && typeof r.game.tieAdvanceNoticeAt === 'number', 'second tie -> describe round 2: ' + JSON.stringify({ p: r.game.phase, round: r.game.round }));
  const notice1 = r.game.tieAdvanceNoticeAt;

  // 第三轮进入投票，测试超时且 0 票：触发 3 次并发超时 → 只生效一次，无人出局进入 reveal
  setUser('owner');
  await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  r = getRoom(roomId);
  assert(r.game.votingDeadlineAt > Date.now(), 'new deadline');
  // 把 deadline 改到过去，模拟超时
  store.rooms[roomId].game.votingDeadlineAt = Date.now() - 1000;
  setUser('p2');
  const timeoutResults = await Promise.all([
    loadFn('submitVote')({ roomId, timeout: true }),
    loadFn('submitVote')({ roomId, timeout: true }),
    loadFn('submitVote')({ roomId, timeout: true })
  ]);
  r = getRoom(roomId);
  assert(r.game.phase === 'reveal' && r.game.lastVotedPlayer === null, 'timeout no-votes -> reveal no elimination');
  assert(r.game.round === 2, 'timeout no-votes keeps round');
  assert(Object.keys(r.game.votes).length === 0, 'votes cleared');
  assert(r.game.votingDeadlineAt === null, 'deadline cleared');
  const successCount = timeoutResults.filter((x) => x && x.success === true).length;
  const invalidCount = timeoutResults.filter((x) => x && x.success === false && (x.error === 'invalid_phase' || x.error === 'conflict')).length;
  assert(successCount === 1 && invalidCount === 2, 'only one timeout applied: ' + JSON.stringify(timeoutResults));

  // 下一轮并测试超时 + 已有票：自动按当前票淘汰
  setUser('owner');
  const n3 = await loadFn('nextRound')({ roomId });
  assert(n3.success, 'nextRound after timeout reveal');
  r = getRoom(roomId);
  assert(r.game.round === 3 && r.game.phase === 'describe', 'round 3');
  setUser('owner');
  await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  r = getRoom(roomId);
  const aliveNow = aliveIds(r);
  // 一人投票后模拟超时
  const voter = aliveNow[0];
  let target = aliveNow[1];
  setUser(voter);
  const vr = await loadFn('submitVote')({ roomId, targetId: target });
  assert(vr.success !== false, 'single vote cast');
  store.rooms[roomId].game.votingDeadlineAt = Date.now() - 1;
  setUser('owner');
  const tRes = await Promise.all([
    loadFn('submitVote')({ roomId, timeout: true }),
    loadFn('submitVote')({ roomId, timeout: true })
  ]);
  r = getRoom(roomId);
  assert(r.game.phase === 'reveal' || r.status === 'finished', 'timeout with votes resolved');
  assert(r.game.lastVotedPlayer && r.game.lastVotedPlayer.userId === target && r.game.lastVotedPlayer.votes === 1, 'timeout tally applied: ' + JSON.stringify(r.game.lastVotedPlayer));
  assert(tRes.filter((x) => x && x.success === true).length === 1, 'only one timeout settlement applied');
  console.log('  [PASS] tie flow + timeout no-votes + timeout with votes + concurrent timeout idempotency');
}

async function testHeartbeatAndOffline() {
  T.reset();
  const roomId = await create4Room();
  setUser('p2');
  let res = await loadFn('heartbeat')({ roomId });
  assert(res.success && res.onlineUserIds.includes('p2'), 'heartbeat registers p2');
  setUser('p3');
  res = await loadFn('heartbeat')({ roomId });
  assert(res.onlineUserIds.includes('p2') && res.onlineUserIds.includes('p3'), 'both online');
  // 让 p2 心跳过期
  const p2DocId = `${roomId}_p2`;
  store.presence[p2DocId].updatedAt = Date.now() - 120 * 1000;
  setUser('p3');
  res = await loadFn('heartbeat')({ roomId });
  assert(!res.onlineUserIds.includes('p2') && res.onlineUserIds.includes('p3'), 'stale p2 offline: ' + JSON.stringify(res.onlineUserIds));
  // 自动建集合（清空 presence 集合模拟首次使用）
  T.reset();
  setUser('p2');
  res = await loadFn('heartbeat')({ roomId: '1234' });
  assert(res.success && res.onlineUserIds.includes('p2'), 'heartbeat works on fresh storage');
  console.log('  [PASS] heartbeat online/offline window + collection init');
}

async function testWaitingRoomOfflineRemoval() {
  T.reset();
  setUser('owner');
  const created = await loadFn('createRoom')({
    maxPlayers: 4,
    userInfo: { nickName: '猫王', avatarUrl: 'a' }
  });
  const roomId = created.roomId;
  setUser('p2');
  await loadFn('joinRoom')({ roomId, userInfo: { nickName: 'p2', avatarUrl: 'b' } });

  // 等待房两个玩家都上报 room 心跳
  setUser('owner');
  let res = await loadFn('heartbeat')({ roomId, mode: 'room' });
  setUser('p2');
  res = await loadFn('heartbeat')({ roomId, mode: 'room' });
  assert(res.onlineUserIds.includes('owner') && res.onlineUserIds.includes('p2'), 'room heartbeat both online');

  // p2 退出小程序：room 心跳过期只影响“在线名单”，不应改动等待房 players；
  // 玩家真正离场由房间页 onHide 的 leaveRoom 处理（见下方用例）
  store.presence[`${roomId}_p2`].updatedAt = Date.now() - 120 * 1000;
  setUser('owner');
  res = await loadFn('heartbeat')({ roomId, mode: 'room' });
  let room = getRoom(roomId);
  assert(res.success && !res.onlineUserIds.includes('p2') && res.onlineUserIds.includes('owner'), 'stale p2 no longer online');
  assert(room.players.length === 2, 'heartbeat must not mutate waiting players: ' + JSON.stringify(room.players));

  // 过期的是 game 模式心跳时，同样不影响等待房玩家名单
  T.reset();
  setUser('owner');
  const created2 = await loadFn('createRoom')({
    maxPlayers: 4,
    userInfo: { nickName: '猫王', avatarUrl: 'a' }
  });
  const roomId2 = created2.roomId;
  setUser('p2');
  await loadFn('joinRoom')({ roomId: roomId2, userInfo: { nickName: 'p2', avatarUrl: 'b' } });
  setUser('p2');
  await loadFn('heartbeat')({ roomId: roomId2, mode: 'game' });
  store.presence[`${roomId2}_p2`].updatedAt = Date.now() - 120 * 1000;
  setUser('owner');
  await loadFn('heartbeat')({ roomId: roomId2, mode: 'room' });
  room = getRoom(roomId2);
  assert(room.players.length === 2, 'stale game presence does not remove waiting player: ' + JSON.stringify(room.players));

  // 猫王退出等待房：owner 转移给剩余玩家，isOwner 同步，presence 清除
  setUser('owner');
  await loadFn('heartbeat')({ roomId: roomId2, mode: 'room' });
  setUser('p2');
  await loadFn('heartbeat')({ roomId: roomId2, mode: 'room' });
  setUser('owner');
  const lr = await loadFn('leaveRoom')({ roomId: roomId2, userId: 'owner', onlyWaiting: true });
  assert(lr.success, 'waiting owner leave');
  room = getRoom(roomId2);
  assert(room.players.length === 1 && String(room.ownerId) === 'p2' && room.players[0].isOwner === true, 'owner transferred on waiting exit');
  assert(!store.presence[`${roomId2}_owner`], 'leaver presence removed');

  // 开局瞬间竞态：onlyWaiting 请求在 playing 状态下不应把玩家判出局
  T.reset();
  const roomId3 = await create4Room();
  setUser('owner');
  await loadFn('startGame')({ roomId: roomId3, revealRole: false });
  setUser('p2');
  const skipped = await loadFn('leaveRoom')({ roomId: roomId3, userId: 'p2', onlyWaiting: true });
  assert(skipped.success && skipped.skipped === true, 'onlyWaiting skips playing room');
  room = getRoom(roomId3);
  const p2Game = room.game.players.find((p) => p.userId === 'p2');
  assert(p2Game.alive === true && !p2Game.leftAt && room.status === 'playing', 'playing player not marked left by waiting-room hide race');

  // 普通 leaveRoom（结算/返回大厅）仍能移除玩家
  setUser('p2');
  const realLeave = await loadFn('leaveRoom')({ roomId: roomId3, userId: 'p2' });
  assert(realLeave.success && !realLeave.skipped, 'normal leave still works');
  room = getRoom(roomId3);
  assert(room.game.players.find((p) => p.userId === 'p2').alive === false, 'normal leave marks out');

  console.log('  [PASS] heartbeat non-mutating (offline only affects online list) + leaveRoom owner transfer + onlyWaiting race guard');
}

async function testCancelConcurrentAndLegacyRev() {
  T.reset();
  const roomId = await create4Room();
  setUser('owner');
  await loadFn('startGame')({ roomId, revealRole: false });
  setUser('owner');
  await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  let room = getRoom(roomId);
  const [a, b, c, d] = aliveIds(room);

  // a 先投 c
  setUser(a);
  const first = await loadFn('submitVote')({ roomId, targetId: c });
  assert(first.success && first.pending, 'initial vote pending: ' + JSON.stringify(first));

  // 并发：a 撤回自己的票，同时 b 投 d
  setUser(a);
  const pCancel = loadFn('cancelVote')({ roomId, docId: roomId });
  setUser(b);
  const pVote = loadFn('submitVote')({ roomId, targetId: d });
  const [cr, vr] = await Promise.all([pCancel, pVote]);
  assert(cr.success, 'cancel success: ' + JSON.stringify(cr));
  assert(vr.success, 'concurrent vote success: ' + JSON.stringify(vr));
  room = getRoom(roomId);
  const votes = room.game.votes || {};
  assert(!Object.keys(votes).some((k) => String(k) === String(a)), 'cancelled vote not restored: ' + JSON.stringify(votes));
  assert(Object.keys(votes).some((k) => String(k) === String(b) && String(votes[k]) === String(d)), 'concurrent vote kept: ' + JSON.stringify(votes));
  assert(room.game.phase === 'voting', 'still voting after 2 votes');

  // 旧房间（无 game.rev 字段）并发首两票：exists(false) 条件保证不互相覆盖
  T.reset();
  const room2 = await create4Room();
  setUser('owner');
  await loadFn('startGame')({ roomId: room2, revealRole: false });
  setUser('owner');
  await loadFn('updateGamePhase')({ roomId: room2, phase: 'voting' });
  room = getRoom(room2);
  const [a2, b2, c2, d2] = aliveIds(room);
  delete store.rooms[room2].game.rev;
  setUser(a2);
  const p1 = loadFn('submitVote')({ roomId: room2, targetId: c2 });
  setUser(b2);
  const p2 = loadFn('submitVote')({ roomId: room2, targetId: d2 });
  const res2 = await Promise.all([p1, p2]);
  assert(res2.every((x) => x && x.success), 'legacy concurrent votes succeed: ' + JSON.stringify(res2));
  room = getRoom(room2);
  const votes2 = room.game.votes || {};
  assert(Object.keys(votes2).length === 2 && String(votes2[a2]) === String(c2) && String(votes2[b2]) === String(d2), 'legacy votes merged: ' + JSON.stringify(votes2));
  assert(room.game.rev === 2, 'legacy rev initialized and bumped: ' + room.game.rev);
  console.log('  [PASS] cancelVote CAS + legacy missing-rev concurrency');
}

async function testBoundaryLeaveReconnect() {
  T.reset();
  const roomId = await create4Room();
  setUser('owner');
  await loadFn('startGame')({ roomId, revealRole: false });
  let room = getRoom(roomId);
  // 灵珠离开再重连
  const loyalist = room.game.players.find((p) => p.role === 'loyalist').userId;
  setUser(loyalist);
  await loadFn('leaveRoom')({ roomId, userId: loyalist });
  room = getRoom(roomId);
  assert(room.status === 'playing', 'still playing after one loyalist left');
  const gp = room.game.players.find((p) => p.userId === loyalist);
  assert(gp.alive === false && typeof gp.leftAt === 'number', 'left flags set');
  setUser(loyalist);
  await loadFn('joinRoom')({ roomId, userInfo: { nickName: '重连者', avatarUrl: 'b' } });
  room = getRoom(roomId);
  const gp2 = room.game.players.find((p) => p.userId === loyalist);
  assert(gp2.alive === true && gp2.leftAt === undefined && gp2.nickName === '重连者', 'rejoin revives');

  // 猫王离开结算期转移 + lastResult.ownerId 同步
  setUser('owner');
  await loadFn('leaveRoom')({ roomId, userId: 'owner' });
  room = getRoom(roomId);
  assert(room.ownerId !== 'owner' && room.players.every((p) => String(p.userId) !== 'owner'), 'owner removed');
  if (room.lastResult) assert(room.lastResult.ownerId === room.ownerId, 'lastResult owner synced');
  console.log('  [PASS] leave/reconnect/owner transfer boundary');
}

// 等待房：心跳不得误踢在线玩家（含未准备者），以及 joinRoom 归位时 ready 自愈、startGame 兜底剔除脏条目
async function testWaitingDirtyPlayerCleanup() {
  // 1) joinRoom 等待房归位时自愈 ready
  T.reset();
  setUser('owner');
  const created = await loadFn('createRoom')({
    maxPlayers: 4,
    userInfo: { nickName: '猫王', avatarUrl: 'a' }
  });
  const roomId = created.roomId;
  setUser('p2');
  await loadFn('joinRoom')({ roomId, userInfo: { nickName: 'p2', avatarUrl: 'b' } });
  store.rooms[roomId].players[1].ready = false;
  setUser('p2');
  await loadFn('joinRoom')({ roomId, userInfo: { nickName: 'p2', avatarUrl: 'b' } });
  let room = getRoom(roomId);
  assert(room.players[1].ready === true, 'rejoin self-heals ready: ' + JSON.stringify(room.players));

  // 2) 等待房心跳不再按 ready 移人：在线但未准备的玩家必须保留在房间内，
  //    否则会在玩家刚进房/准备状态异常的瞬间把人踢出（导致进不来或猫王被弹回大厅）
  setUser('owner');
  await loadFn('heartbeat')({ roomId, mode: 'room' });
  setUser('p2');
  await loadFn('heartbeat')({ roomId, mode: 'room' });
  store.rooms[roomId].players[1].ready = false;
  setUser('owner');
  const hb = await loadFn('heartbeat')({ roomId, mode: 'room' });
  room = getRoom(roomId);
  assert(
    hb.success && room.players.length === 2,
    'heartbeat keeps online non-ready player: ' + JSON.stringify(room.players)
  );

  // 3) 缺 userId / 未准备的脏条目不会卡住开局：startGame 自动剔除后正常开局
  T.reset();
  setUser('owner');
  const c2 = await loadFn('createRoom')({
    maxPlayers: 4,
    userInfo: { nickName: '猫王', avatarUrl: 'a' }
  });
  const roomId2 = c2.roomId;
  setUser('p2');
  await loadFn('joinRoom')({ roomId: roomId2, userInfo: { nickName: 'p2', avatarUrl: 'b' } });
  // 注入幽灵条目：既缺 userId 又缺 ready
  store.rooms[roomId2].players.push({ nickName: '幽灵', avatarUrl: '' });
  setUser('owner');
  const sg = await loadFn('startGame')({ roomId: roomId2, revealRole: false });
  assert(sg.success, 'startGame survives dirty player: ' + JSON.stringify(sg));
  room = getRoom(roomId2);
  assert(
    room.status === 'playing' && room.game.players.length === 2,
    'dirty entry pruned before start: ' + JSON.stringify(room.players)
  );
  assert(
    room.players.every((p) => p.userId && p.ready === true),
    'players pruned to valid ready entries'
  );

  console.log('  [PASS] heartbeat keeps online non-ready player + rejoin ready self-heal + startGame dirty-entry backstop');
}


// 再来一局后的完整第二局：彻底清空旧状态、可开局、可投票/取消/平票重投/下一轮
async function testPlayAgainSecondGameFullFlow() {
  T.reset();
  const roomId = await create4Room();
  setUser('owner');
  await loadFn('startGame')({ roomId, revealRole: false });
  let room = getRoom(roomId);

  let guard = 0;
  while (room.status === 'playing' && guard++ < 10) {
    setUser('owner');
    await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
    await voteOut(roomId, (r, alive) => alive.find((u) => {
      const gp = r.game.players.find((p) => p.userId === u);
      return gp.role === 'loyalist';
    }));
    room = getRoom(roomId);
    if (room.status === 'playing') {
      setUser('owner');
      await loadFn('nextRound')({ roomId });
      room = getRoom(roomId);
    }
  }
  assert.strictEqual(room.status, 'finished', 'first game finished');

  // 注入重复玩家条目，验证 playAgain 会去重
  store.rooms[roomId].players.push({ ...room.players[1] });
  setUser('owner');
  const pa = await loadFn('playAgain')({ roomId });
  assert(pa.success, 'second playAgain success: ' + JSON.stringify(pa));
  room = getRoom(roomId);
  assert.strictEqual(room.status, 'waiting', 'back to waiting');
  assert.strictEqual(room.players.length, 4, 'players deduped on playAgain: ' + room.players.length);
  assert(room.players.every((p) => p.ready === true), 'all ready');
  assert(room.players.filter((p) => p.isOwner).length === 1 && String(room.ownerId) === 'owner', 'owner flags consistent');
  assert.deepStrictEqual(room.game.votes, {}, 'votes cleared');
  assert.strictEqual(room.game.lastVotedPlayer, null, 'lastVotedPlayer cleared');
  assert.strictEqual(room.game.phase, null, 'phase cleared');
  assert.strictEqual(room.game.isTieBreaker, false, 'tie flag cleared');
  assert.deepStrictEqual(room.game.tiePlayerIds, [], 'tie ids cleared');
  assert.strictEqual(room.game.votingDeadlineAt, null, 'deadline cleared');
  assert.strictEqual(room.game.votingStartedAt, null, 'started cleared');
  assert.strictEqual(room.game.votingReadyAt, null, 'readyAt cleared');
  assert.strictEqual(room.game.tieAdvanceNoticeAt, null, 'notice cleared');
  assert.strictEqual(room.game.rev, 0, 'rev cleared');
  assert.strictEqual(room.game.round, 1, 'round reset');
  assert.deepStrictEqual(room.lastResult, {}, 'lastResult cleared');

  // 第二局开局必须成功
  setUser('owner');
  const sg = await loadFn('startGame')({ roomId, revealRole: false });
  assert(sg.success, 'startGame after playAgain: ' + JSON.stringify(sg));
  room = getRoom(roomId);
  assert(room.status === 'playing' && room.game.round === 1 && room.game.phase === 'describe', 'second game starts clean');
  assert.deepStrictEqual(room.game.votes, {}, 'new game votes empty');
  assert.strictEqual(room.game.lastVotedPlayer, null, 'new game lastVotedPlayer empty');
  assert.strictEqual(room.game.isTieBreaker, false, 'new game not tie breaker');
  assert.deepStrictEqual(room.game.tiePlayerIds, [], 'new game tie ids empty');
  assert.strictEqual(room.game.votingDeadlineAt, null, 'new game deadline null');

  // 进入投票：不得带回上一局/上一轮票箱
  setUser('owner');
  await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  room = getRoom(roomId);
  assert.deepStrictEqual(room.game.votes, {}, 'votes empty on entering voting');
  assert.strictEqual(room.game.lastVotedPlayer, null, 'lastVotedPlayer cleared on voting');
  const alive = aliveIds(room);
  const [a, b, c, d] = alive;

  // 投票后取消：票被清除，可再次投票
  setUser(a);
  let r = await loadFn('submitVote')({ roomId, targetId: c });
  assert(r.success && r.pending, 'second game vote pending');
  setUser(a);
  let cr = await loadFn('cancelVote')({ roomId, docId: roomId });
  assert(cr.success && cr.removed !== false, 'cancel vote works in second game: ' + JSON.stringify(cr));
  room = getRoom(roomId);
  assert(!Object.keys(room.game.votes).some((k) => String(k) === String(a)), 'cancelled vote removed');

  // 重新投票并制造第一次平票
  setUser(a); await loadFn('submitVote')({ roomId, targetId: c });
  setUser(b); await loadFn('submitVote')({ roomId, targetId: c });
  setUser(c); await loadFn('submitVote')({ roomId, targetId: d });
  setUser(d); await loadFn('submitVote')({ roomId, targetId: d });
  room = getRoom(roomId);
  assert(room.game.phase === 'describe' && room.game.isTieBreaker === true, 'first tie in second game: ' + JSON.stringify(room.game));
  assert.strictEqual(room.game.tiePlayerIds.length, 2, 'two tie candidates');
  assert.deepStrictEqual(room.game.votes, {}, 'tie clears votes');

  // 平票再投：候选人不可投，非候选人投出再次平票
  setUser('owner');
  const tv = await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  assert(tv.success, 'tie re-vote starts: ' + JSON.stringify(tv));
  room = getRoom(roomId);
  assert.deepStrictEqual(room.game.votes, {}, 'tie re-vote votes empty');
  assert.strictEqual(room.game.lastVotedPlayer, null, 'tie re-vote no stale result');
  const tieIds = room.game.tiePlayerIds.map(String);
  const nonCands = alive.filter((u) => !tieIds.includes(String(u)));
  assert.strictEqual(nonCands.length, 2, 'two eligible non-candidates');
  setUser(nonCands[0]);
  const candVote = await loadFn('submitVote')({ roomId, targetId: tieIds[0] });
  assert(candVote.success === true, 'first non-candidate votes');
  setUser(nonCands[1]);
  const secondTie = await loadFn('submitVote')({ roomId, targetId: tieIds[1] });
  assert(secondTie.success && secondTie.tie === 'second', 'second tie resolves: ' + JSON.stringify(secondTie));
  room = getRoom(roomId);
  assert(room.game.phase === 'describe' && room.game.isTieBreaker === false, 'second tie back to describe');
  assert.strictEqual(room.game.round, 2, 'round increments after second tie');
  assert.deepStrictEqual(room.game.votes, {}, 'second tie clears votes');
  assert.deepStrictEqual(room.game.tiePlayerIds, [], 'second tie clears candidates');

  // 新一轮继续投票并正常进入揭晓/下一轮
  setUser('owner');
  await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  await voteOut(roomId, (rm, al) => al.find((u) => {
    const gp = rm.game.players.find((p) => p.userId === u);
    return gp.role === 'loyalist';
  }));
  room = getRoom(roomId);
  assert(room.game.phase === 'reveal', 'second game continues to reveal');
  assert.deepStrictEqual(room.game.votes, {}, 'reveal clears votes');
  if (room.status === 'playing') {
    setUser('owner');
    const nr = await loadFn('nextRound')({ roomId });
    assert(nr.success, 'nextRound after second game reveal');
  }
  console.log('  [PASS] playAgain second game full flow (clean state/start/cancel/tie/nextRound)');
}

// 全部存活玩家平票时没有可投票人：应自动进入下一轮发言而不是卡死
async function testAllAliveTieAutoAdvance() {
  T.reset();
  setUser('owner');
  const created = await loadFn('createRoom')({ maxPlayers: 2, userInfo: { nickName: '猫王', avatarUrl: 'a' } });
  const roomId = created.roomId;
  setUser('p2');
  await loadFn('joinRoom')({ roomId, userInfo: { nickName: 'p2', avatarUrl: 'b' } });
  setUser('owner');
  await loadFn('startGame')({ roomId, revealRole: false });
  setUser('owner');
  await loadFn('updateGamePhase')({ roomId, phase: 'voting' });

  setUser('owner');
  let r = await loadFn('submitVote')({ roomId, targetId: 'p2' });
  assert(r.success && r.pending, 'owner vote pending');
  setUser('p2');
  r = await loadFn('submitVote')({ roomId, targetId: 'owner' });
  assert(r.success && r.tie === 'second' && r.autoAdvanced, 'all-alive tie auto advances: ' + JSON.stringify(r));
  let room = getRoom(roomId);
  assert(room.status === 'playing' && room.game.phase === 'describe', 'still playing in describe');
  assert(room.game.isTieBreaker === false && room.game.tiePlayerIds.length === 0, 'tie state cleared');
  assert(room.game.round === 2 && typeof room.game.tieAdvanceNoticeAt === 'number', 'round advanced with notice');
  assert.deepStrictEqual(room.game.votes, {}, 'votes cleared after auto advance');

  // 即使通过 updateGamePhase 强行进入“全员候选人”的平票再投，也会自动兜底回下一轮
  store.rooms[roomId].game.isTieBreaker = true;
  store.rooms[roomId].game.tiePlayerIds = ['owner', 'p2'];
  store.rooms[roomId].game.phase = 'describe';
  store.rooms[roomId].game.round = 2;
  setUser('owner');
  const ph = await loadFn('updateGamePhase')({ roomId, phase: 'voting' });
  assert(ph.success && ph.autoAdvanced && ph.phase === 'describe', 'updateGamePhase guards all-alive tie: ' + JSON.stringify(ph));
  room = getRoom(roomId);
  assert(room.game.phase === 'describe' && room.game.isTieBreaker === false && room.game.round === 3, 'auto advanced round 3');
  console.log('  [PASS] all-alive tie auto advances without deadlock');
}

(async () => {
  console.log('Node', process.version, '- starting cloud function simulation...');
  await testFullFlowAndPlayAgain();
  await testTieAndConcurrentTimeout();
  await testHeartbeatAndOffline();
  await testWaitingRoomOfflineRemoval();
  await testWaitingDirtyPlayerCleanup();
  await testCancelConcurrentAndLegacyRev();
  await testBoundaryLeaveReconnect();
  await testPlayAgainSecondGameFullFlow();
  await testAllAliveTieAutoAdvance();
  console.log('ALL NODE SIMULATION TESTS PASSED');
})().catch((e) => {
  console.error('SIMULATION FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
