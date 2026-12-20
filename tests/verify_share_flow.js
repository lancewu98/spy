const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

function makeEnv(storage = {}) {
  const calls = { reLaunch: [], navigateTo: [], navigateBack: [], showLoading: 0, hideLoading: 0, toast: [], cloud: [] };
  const wx = {
    getStorageSync(k) { return storage[k] !== undefined ? storage[k] : ''; },
    setStorageSync(k, v) { storage[k] = v; },
    removeStorageSync(k) { delete storage[k]; },
    cloud: {
      init() {},
      database() { return {}; },
      callFunction(opt) { calls.cloud.push({ name: opt.name, data: opt.data }); return Promise.resolve({ result: {} }); }
    },
    reLaunch(o) { calls.reLaunch.push(o.url); },
    navigateTo(o) { calls.navigateTo.push(o.url); },
    navigateBack() { calls.navigateBack.push(true); },
    showLoading() { calls.showLoading++; },
    hideLoading() { calls.hideLoading++; },
    showToast(o) { calls.toast.push(o.title); },
    getFileSystemManager() { return {}; }
  };
  const ctx = {
    wx, console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, Promise, JSON, Object, Array, String, Number, parseInt, isNaN, decodeURIComponent, encodeURIComponent,
    getCurrentPages: () => ctx.__pages,
    require: (p) => require(require('path').resolve(ROOT, p)),
    __pages: []
  };
  vm.createContext(ctx);
  return { ctx, calls, storage, wx };
}

function loadApp(env) {
  let appObj = null;
  env.ctx.App = (cfg) => { appObj = cfg; };
  vm.runInContext(fs.readFileSync(ROOT + '/app.js', 'utf8'), env.ctx, { filename: 'app.js' });
  appObj.getOpenid = async () => 'oUser';
  appObj.initWordsToCloud = async () => {};
  return appObj;
}

function loadPage(env, rel, app) {
  let pageObj = null;
  env.ctx.Page = (cfg) => { pageObj = cfg; };
  env.ctx.getApp = () => app;
  vm.runInContext('(function(){\n' + fs.readFileSync(ROOT + '/' + rel, 'utf8') + '\n})()', env.ctx, { filename: rel });
  pageObj.data = JSON.parse(JSON.stringify(pageObj.data || {}));
  pageObj.setData = function (patch) { Object.assign(this.data, patch); };
  return pageObj;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

(async () => {
  // 0) 登录页已移除，大厅为启动首页
  {
    const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
    assert.strictEqual(appJson.pages[0], 'pages/index/index');
    assert(!appJson.pages.some((p) => p.includes('login')), 'no login page in app.json');
    assert(!fs.existsSync(path.join(ROOT, 'pages/login/login.js')), 'login page removed');
    console.log('  [PASS] login page removed, index is launch page');
  }

  // 1) App 冷启动记录分享房间
  {
    const env = makeEnv();
    const app = loadApp(env);
    env.ctx.__pages = [];
    await app.onLaunch({ query: { roomId: '1234' }, scene: 1007 });
    assert.strictEqual(app.globalData.pendingJoinRoomId, '1234');
    assert.strictEqual(env.storage.currentRoomId, '1234');
    // onShow 紧随 onLaunch 不应破坏 pending
    app.onShow({ query: { roomId: '1234' } });
    assert.strictEqual(app.globalData.pendingJoinRoomId, '1234');
    // 切回牌局页时旧 query 不应重新标记 pending
    app.clearPendingJoinRoomId();
    env.ctx.__pages = [{ route: 'pages/room/room' }];
    app.onShow({ query: { roomId: '1234' } });
    assert.strictEqual(app.globalData.pendingJoinRoomId, null);
    // 停在大厅页时收到分享参数应接管
    env.ctx.__pages = [{ route: 'pages/index/index' }];
    app.onShow({ query: { roomId: '5678' } });
    assert.strictEqual(app.globalData.pendingJoinRoomId, '5678');
    console.log('  [PASS] app launch/onShow pending room capture');
  }

  // 2) 已登记身份：点击分享链接自动进入房间（只调用一次）
  {
    const env = makeEnv({ userInfo: { nickName: '老王', avatarUrl: 'a' } });
    const app = loadApp(env);
    env.ctx.__pages = [{ route: 'pages/index/index' }];
    await app.onLaunch({ query: { roomId: '2468' } });
    const joined = [];
    app.joinCloudRoom = async (rid) => { joined.push(rid); return true; };
    const index = loadPage(env, 'pages/index/index.js', app);
    // 模拟 onLoad 后立即 onShow（小程序真实生命周期）
    const pLoad = index.onLoad({ roomId: '2468' });
    index.onShow();
    await pLoad; await flush();
    assert.deepStrictEqual(joined, ['2468']);
    assert.strictEqual(app.globalData.pendingJoinRoomId, null);
    assert.strictEqual(env.calls.reLaunch.length, 0);
    console.log('  [PASS] registered user share link auto-joins room directly');
  }

  // 3) 未登记身份：不再跳登录页，直接以匿名身份进入大厅并自动加入分享房间
  {
    const env = makeEnv({});
    const app = loadApp(env);
    env.ctx.__pages = [{ route: 'pages/index/index' }];
    await app.onLaunch({ query: { roomId: '1357' } });
    const joined = [];
    app.joinCloudRoom = async (rid) => { joined.push(rid); return true; };
    const index = loadPage(env, 'pages/index/index.js', app);
    const pLoad = index.onLoad({ roomId: '1357' });
    index.onShow();
    await pLoad; await flush();
    assert.deepStrictEqual(joined, ['1357']);
    assert.strictEqual(app.globalData.pendingJoinRoomId, null);
    assert.strictEqual(env.calls.reLaunch.length, 0, 'no redirect to login');
    assert.ok(env.storage.userInfo && env.storage.userInfo.nickName.startsWith('流浪猫'));
    assert.strictEqual(index.data.userInfo.nickName, env.storage.userInfo.nickName);
    console.log('  [PASS] unregistered user enters lobby anonymously and joins share room directly');
  }

  // 4) 大厅顶部点击头像/昵称：弹窗保存资料、持久化并同步当前房间
  {
    const env = makeEnv({});
    const app = loadApp(env);
    await app.onLaunch({});
    app.uploadAvatar = async (u) => u;
    app.globalData.currentRoomId = '8642';
    env.storage.currentRoomId = '8642';
    const index = loadPage(env, 'pages/index/index.js', app);
    await index.onLoad({});
    assert.strictEqual(index.data.userInfo.nickName.startsWith('流浪猫'), true);
    index.onChangeProfile();
    assert.strictEqual(index.data.showProfileModal, true);
    index.onChooseAvatar({ detail: { avatarUrl: '/tmp/avatar.png' } });
    index.onNicknameInput({ detail: { value: '新玩家' } });
    await index.onSaveProfile();
    assert.strictEqual(index.data.showProfileModal, false);
    assert.strictEqual(index.data.userInfo.nickName, '新玩家');
    assert.strictEqual(env.storage.userInfo.nickName, '新玩家');
    assert.strictEqual(env.storage.userInfo.avatarUrl, '/tmp/avatar.png');
    const joinCall = env.calls.cloud.find((c) => c.name === 'joinRoom');
    assert.ok(joinCall, 'profile change syncs joinRoom');
    assert.strictEqual(joinCall.data.roomId, '8642');
    assert.strictEqual(joinCall.data.userInfo.nickName, '新玩家');
    console.log('  [PASS] lobby profile modal edits avatar/nickname and syncs room');
  }

  // 5) 可直接取得微信头像昵称时：直接使用微信资料进入大厅
  {
    const env = makeEnv({});
    env.wx.getUserProfile = (opts) => {
      opts.success({ userInfo: { nickName: '微信昵称', avatarUrl: 'https://wx.example/avatar.png' } });
    };
    const app = loadApp(env);
    await app.onLaunch({});
    await app.tryAcquireWechatProfile();
    assert.strictEqual(app.globalData.userInfo.nickName, '微信昵称');
    assert.strictEqual(app.globalData.userInfo.avatarUrl, 'https://wx.example/avatar.png');
    assert.strictEqual(env.storage.userInfo.nickName, '微信昵称');
    const index = loadPage(env, 'pages/index/index.js', app);
    await index.onLoad({});
    assert.strictEqual(index.data.userInfo.nickName, '微信昵称');
    console.log('  [PASS] direct WeChat profile used when available');
  }

  // 6) 需要授权/拒绝授权或仅返回默认“微信用户”时：匿名进入大厅，可手动更换
  {
    const env = makeEnv({});
    env.wx.getUserProfile = (opts) => {
      opts.success({ userInfo: { nickName: '微信用户', avatarUrl: 'https://wx.example/default.png' } });
    };
    const app = loadApp(env);
    await app.onLaunch({});
    await app.tryAcquireWechatProfile();
    assert.ok(app.globalData.userInfo.nickName.startsWith('流浪猫'));
    assert.strictEqual(env.calls.reLaunch.length, 0);
    const index = loadPage(env, 'pages/index/index.js', app);
    await index.onLoad({});
    assert.ok(index.data.userInfo.nickName.startsWith('流浪猫'));
    assert.strictEqual(index.data.showProfileModal, false);
    index.onChangeProfile();
    assert.strictEqual(index.data.showProfileModal, true);
    console.log('  [PASS] auth required/default WeChat user falls back to anonymous lobby');
  }

  // 7) 授权失败时：匿名进入大厅
  {
    const env = makeEnv({ userInfo: { nickName: '微信用户', avatarUrl: '' } });
    env.wx.getUserProfile = (opts) => opts.fail({ errMsg: 'getUserProfile:fail auth deny' });
    const app = loadApp(env);
    await app.onLaunch({});
    await app.tryAcquireWechatProfile();
    assert.ok(app.globalData.userInfo.nickName.startsWith('流浪猫'));
    assert.ok(env.storage.userInfo.nickName.startsWith('流浪猫'));
    console.log('  [PASS] denied auth falls back to anonymous profile');
  }

  console.log('ALL SHARE FLOW CHECKS PASSED');
})().catch((e) => { console.error(e); process.exit(1); });
