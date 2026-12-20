/* Node.js 本地验证：等待房间隐藏/分享不离房、回到前台保持原房间、真正退出页面才离房、对局中不误退 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');

function clone(x) {
  return x === undefined ? undefined : JSON.parse(JSON.stringify(x));
}

function makeEnv(room) {
  const storage = { currentRoomId: '1234', userId: 'u1' };
  const calls = {
    cloud: [],
    reLaunch: [],
    navigateTo: [],
    toast: [],
    heartbeats: [],
    stopHeartbeat: 0,
    persist: [],
    clear: 0,
    joins: []
  };
  const state = { room: clone(room), joinResult: true };

  const wx = {
    getStorageSync(k) { return storage[k] !== undefined ? storage[k] : ''; },
    setStorageSync(k, v) { storage[k] = v; },
    removeStorageSync(k) { delete storage[k]; },
    showToast(o) { calls.toast.push(o.title); },
    showLoading() {},
    hideLoading() {},
    reLaunch(o) { calls.reLaunch.push(o.url); },
    navigateTo(o) { calls.navigateTo.push(o.url); },
    cloud: {
      init() {},
      database() {
        return {
          collection() {
            return {
              doc() {
                return {
                  get: async () => ({ data: clone(state.room) }),
                  watch: () => ({ close() {} })
                };
              },
              where() {
                return { get: async () => ({ data: [] }) };
              }
            };
          }
        };
      },
      async callFunction(opt) {
        const data = opt && opt.data ? clone(opt.data) : {};
        calls.cloud.push({ name: opt.name, data });
        if (opt.name === 'leaveRoom' || opt.name === 'joinRoom') {
          return { result: { success: true } };
        }
        return { result: { success: true, onlineUserIds: [] } };
      }
    }
  };

  const app = {
    globalData: { userId: 'u1', currentRoomId: '1234', userInfo: { nickName: '甲', avatarUrl: 'a' } },
    async getOpenid() { return 'u1'; },
    persistRoomId(rid) {
      calls.persist.push(rid);
      storage.currentRoomId = rid || '';
      app.globalData.currentRoomId = rid || null;
    },
    clearRoomId() {
      calls.clear++;
      storage.currentRoomId = '';
      app.globalData.currentRoomId = null;
    },
    startHeartbeat(roomId, cb, options) {
      calls.heartbeats.push({ roomId, options: clone(options) });
    },
    stopHeartbeat() { calls.stopHeartbeat++; },
    async joinCloudRoom(roomId, options) {
      calls.joins.push({ roomId, options: clone(options) });
      if (state.joinResult) {
        storage.currentRoomId = roomId;
        app.globalData.currentRoomId = roomId;
      }
      return state.joinResult;
    }
  };

  const ctx = {
    wx,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date, Math, Promise, JSON, Object, Array, String, Number, parseInt, isNaN,
    getApp: () => app,
    require(p) {
      if (p.includes('roomDoc')) {
        return { resolveRoomDocId: async (id) => `doc_${id}` };
      }
      if (p.includes('avatars')) {
        return { resolvePlayersAvatarUrls: async (players) => players };
      }
      return require(p);
    }
  };
  vm.createContext(ctx);
  return { wx, app, calls, state, storage, ctx };
}

function loadRoomPage(env) {
  let page = null;
  env.ctx.Page = (cfg) => { page = cfg; };
  const code = fs.readFileSync(path.join(ROOT, 'pages/room/room.js'), 'utf8');
  vm.runInContext('(function(){\n' + code + '\n})()', env.ctx, { filename: 'room.js' });
  page.data = clone(page.data);
  page.setData = function (patch) {
    Object.keys(patch || {}).forEach((k) => { this.data[k] = patch[k]; });
  };
  return page;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function waitingRoom() {
  return {
    _id: '1234',
    roomId: '1234',
    ownerId: 'u1',
    maxPlayers: 4,
    status: 'waiting',
    players: [
      { userId: 'u1', nickName: '甲', avatarUrl: 'a', isOwner: true, ready: true },
      { userId: 'u2', nickName: '乙', avatarUrl: 'b', isOwner: false, ready: true }
    ],
    revealRole: false
  };
}

(async () => {
  // 1) 等待房隐藏（切后台）不离房、不清缓存；回到前台仍在原房间并恢复心跳
  {
    const env = makeEnv(waitingRoom());
    const page = loadRoomPage(env);
    await page.onLoad({ roomId: '1234' });
    await page.handleRoomUpdate(waitingRoom());
    await flush();
    const hbCountBefore = env.calls.heartbeats.length;
    assert(hbCountBefore >= 1 && env.calls.heartbeats[0].options.mode === 'room', 'room heartbeat mode=room');
    assert(page._roomStatus === 'waiting', 'room status tracked');

    page.onHide();
    await flush();
    const leaveCalls = env.calls.cloud.filter((c) => c.name === 'leaveRoom');
    assert.strictEqual(leaveCalls.length, 0, 'onHide must not call leaveRoom');
    assert.strictEqual(env.storage.currentRoomId, '1234', 'room id kept while away');
    assert.strictEqual(env.calls.clear, 0, 'room cache not cleared on hide');
    assert(env.calls.stopHeartbeat >= 1, 'heartbeat stopped while hidden');

    page.onShow();
    await flush();
    await flush();
    assert.strictEqual(env.calls.joins.length, 0, 'onShow stays in current room without rejoin');
    assert.strictEqual(env.calls.navigateTo.length, 0, 'no duplicate navigation');
    assert.strictEqual(env.calls.reLaunch.length, 0, 'no bounce back to lobby');
    assert(env.calls.heartbeats.length > hbCountBefore, 'heartbeat restarted on show');
    assert.strictEqual(env.calls.heartbeats[env.calls.heartbeats.length - 1].options.mode, 'room');
    assert.strictEqual(env.storage.currentRoomId, '1234', 'still in same room after show');

    // 真正返回大厅（页面卸载）时才离房
    page.onUnload();
    await flush();
    assert.strictEqual(env.calls.cloud.filter((c) => c.name === 'leaveRoom').length, 1, 'unload leaves room once');
    assert.strictEqual(env.calls.cloud[0].data.onlyWaiting, true, 'room page leave marked onlyWaiting');
    assert.strictEqual(env.storage.currentRoomId, '', 'cache cleared on real exit');
    console.log('  [PASS] waiting room hide keeps player in room + show resumes heartbeat + unload leaves');
  }

  // 1b) 隐藏后直接卸载页面（退出小程序）只离房一次
  {
    const env = makeEnv(waitingRoom());
    const page = loadRoomPage(env);
    await page.onLoad({ roomId: '1234' });
    await page.handleRoomUpdate(waitingRoom());
    await flush();
    page.onHide();
    await flush();
    page.onUnload();
    await flush();
    assert.strictEqual(env.calls.cloud.filter((c) => c.name === 'leaveRoom').length, 1, 'hide + unload only leaves once');
    console.log('  [PASS] hide then unload leaves exactly once');
  }

  // 2) 点击“邀请咪友”触发分享 + 隐藏/返回：全程不离房、不弹回大厅、房主身份保留
  {
    const env = makeEnv(waitingRoom());
    const page = loadRoomPage(env);
    await page.onLoad({ roomId: '1234' });
    await page.handleRoomUpdate(waitingRoom());
    await flush();
    page.onShareAppMessage();
    page.onHide();
    await flush();
    assert.strictEqual(env.calls.cloud.filter((c) => c.name === 'leaveRoom').length, 0, 'share hide does not leave');
    assert.strictEqual(env.storage.currentRoomId, '1234', 'room id kept during share');
    page.onShow();
    await flush();
    await flush();
    assert.strictEqual(env.calls.joins.length, 0, 'returns from share stays in room');
    assert.strictEqual(env.calls.reLaunch.length, 0, 'share never bounces to lobby');
    assert.strictEqual(env.calls.cloud.filter((c) => c.name === 'leaveRoom').length, 0);
    assert.strictEqual(env.storage.currentRoomId, '1234');
    console.log('  [PASS] invite/share keeps host in room and never bounces to lobby');
  }

  // 2b) 分享后真正从页面返回大厅（卸载）才离房
  {
    const env = makeEnv(waitingRoom());
    const page = loadRoomPage(env);
    await page.onLoad({ roomId: '1234' });
    await page.handleRoomUpdate(waitingRoom());
    await flush();
    page.onShareAppMessage();
    page.onHide();
    page.onUnload();
    await flush();
    assert.strictEqual(env.calls.cloud.filter((c) => c.name === 'leaveRoom').length, 1, 'unload after share still leaves');
    console.log('  [PASS] share window still leaves when page actually unloads');
  }

  // 3) 对局中隐藏/切后台不触发离房（避免把对局玩家判出局）
  {
    const playing = {
      ...waitingRoom(),
      status: 'playing',
      game: { phase: 'describe', players: waitingRoom().players.map((p) => ({ ...p, alive: true })) }
    };
    const env = makeEnv(playing);
    const page = loadRoomPage(env);
    await page.onLoad({ roomId: '1234' });
    await page.handleRoomUpdate(playing);
    await flush();
    assert.strictEqual(page.isTransitioning, true, 'redirected to game');
    page.onHide();
    await flush();
    assert.strictEqual(env.calls.cloud.filter((c) => c.name === 'leaveRoom').length, 0, 'playing hide never leaves');
    page.onUnload();
    await flush();
    assert.strictEqual(env.calls.cloud.filter((c) => c.name === 'leaveRoom').length, 0, 'transition unload never leaves');
    console.log('  [PASS] playing room hide/unload during transition does not call leaveRoom');
  }

  // 4) 隐藏期间对局开始：回到前台补拉房间数据后自动进入对局页
  {
    const env = makeEnv(waitingRoom());
    const page = loadRoomPage(env);
    await page.onLoad({ roomId: '1234' });
    await page.handleRoomUpdate(waitingRoom());
    await flush();
    page.onHide();
    await flush();
    env.state.room = {
      ...waitingRoom(),
      status: 'playing',
      game: { phase: 'describe', players: waitingRoom().players.map((p) => ({ ...p, alive: true })) }
    };
    page.onShow();
    await flush();
    await flush();
    assert(env.calls.reLaunch.includes('/pages/game/game?roomId=1234'), 'show refresh transitions to game');
    assert.strictEqual(page.isTransitioning, true, 'transition marked');
    console.log('  [PASS] show refresh during started game transitions to game page');
  }

  console.log('ALL ROOM EXIT CHECKS PASSED');
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
