const wordPairs = require("./data/words.js");
const { tempPathToDataUrl } = require("./utils/avatarDataUrl.js");
const { resolveRoomDocId } = require("./utils/roomDoc.js");

const DEFAULT_AVATAR_URL =
  "https://mmbiz.qpic.cn/mmbiz/icTdbqWNOwNRna42FI242Lcia07jQodd2FJGIYQfG0LAJGFxM4FbnQP6yfMxBgJ0F3YRqJCJ1aPAK2dQagdusBZg/0";

// 微信默认匿名头像/昵称不算有效资料
function isValidNickName(nickName) {
  const name = String(nickName || '').trim();
  return !!name && name !== '神秘玩家' && name !== '微信用户';
}

function isAnonymousProfile(userInfo) {
  return !!(
    userInfo &&
    typeof userInfo.nickName === 'string' &&
    userInfo.nickName.startsWith('流浪猫') &&
    (!userInfo.avatarUrl || userInfo.avatarUrl === DEFAULT_AVATAR_URL)
  );
}

function normalizeShareRoomId(raw) {
  if (raw == null) return "";
  let value = String(raw).trim();
  try {
    value = decodeURIComponent(value);
  } catch (e) {}
  return value.trim();
}

App({
  globalData: {
    userInfo: null,
    userId: null,
    currentRoomId: null,
    pendingJoinRoomId: null,
    lastResult: null
  },

  DEFAULT_AVATAR_URL,

  async onLaunch(options) {
    // 尝试从本地缓存加载用户信息和 ID
    this.globalData.userInfo = wx.getStorageSync('userInfo') || null;
    this.globalData.userId = wx.getStorageSync('userId') || null;
    // 冷启动时 globalData 会被重置，用本地缓存兜底恢复上次所在房间
    this.globalData.currentRoomId = wx.getStorageSync('currentRoomId') || null;
    this.globalData.pendingJoinRoomId = null;
    // 无已保存资料时直接生成匿名身份进入大厅，玩家可在大厅自行更换头像与昵称
    this.ensureUserProfile();
    // 最佳努力尝试直接读取微信头像昵称；需要授权或无法获取时保持匿名身份，不阻塞进入大厅
    this.tryAcquireWechatProfile();

    if (!wx.cloud) {
      console.error('请使用 2.2.3 或以上的基础库以使用云能力');
    } else {
      wx.cloud.init({
        env: 'cloud1-8g83xm2mebee039e', // 【重要】请在此处填写你的云开发环境 ID
        traceUser: true,
      });
      this.db = wx.cloud.database();
      this.getOpenid();
      this.initWordsToCloud(); // 检查并初始化云端词库
    }
    
    // 处理通过转发链接进入的情况：记录待加入房间，由大厅在身份就绪后自动加入
    const launchRoomId = normalizeShareRoomId(options && options.query && options.query.roomId);
    if (launchRoomId) {
      this.setPendingJoinRoomId(launchRoomId);
    }
  },

  onShow(options) {
    const roomId = normalizeShareRoomId(options && options.query && options.query.roomId);
    if (!roomId) return;

    // 仅当入口页（或页面尚未创建）时才接管分享参数；
    // 避免从后台切回牌局页时被旧的入口 query 再次标记，导致回大厅后误自动入房
    let route = '';
    try {
      const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
      if (pages && pages.length) {
        route = pages[pages.length - 1].route || '';
      }
    } catch (e) {}
    if (!route || route === 'pages/index/index') {
      this.setPendingJoinRoomId(roomId);
    }
  },

  // 返回可用身份：优先本地已保存资料，否则生成匿名猫咪身份并落盘
  ensureUserProfile() {
    let userInfo = this.globalData.userInfo || wx.getStorageSync('userInfo');
    if (!userInfo || !isValidNickName(userInfo.nickName)) {
      userInfo = {
        nickName: `流浪猫${Math.floor(100 + Math.random() * 900)}`,
        avatarUrl: DEFAULT_AVATAR_URL
      };
      this.globalData.userInfo = userInfo;
      wx.setStorageSync('userInfo', userInfo);
      return userInfo;
    }
    let changed = false;
    if (!userInfo.avatarUrl) {
      userInfo.avatarUrl = DEFAULT_AVATAR_URL;
      changed = true;
    }
    this.globalData.userInfo = userInfo;
    if (changed) wx.setStorageSync('userInfo', userInfo);
    return userInfo;
  },

  // 最佳努力直接获取微信头像昵称；需用户授权/无法获取时返回当前匿名身份
  tryAcquireWechatProfile() {
    const current = this.ensureUserProfile();
    if (this._wechatProfilePromise) return this._wechatProfilePromise;
    if (!isAnonymousProfile(current) || typeof wx.getUserProfile !== 'function') {
      this._wechatProfilePromise = Promise.resolve(current);
      return this._wechatProfilePromise;
    }
    this._wechatProfilePromise = new Promise((resolve) => {
      let finished = false;
      let timer = null;
      const done = (profile) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        resolve(profile || this.ensureUserProfile());
      };
      timer = setTimeout(() => done(null), 1500);
      try {
        wx.getUserProfile({
          desc: '用于展示房间内的头像和昵称',
          success: (res) => {
            const info = res && res.userInfo;
            if (!info || !isValidNickName(info.nickName) || !info.avatarUrl) {
              done(null);
              return;
            }
            const profile = {
              nickName: String(info.nickName).trim(),
              avatarUrl: info.avatarUrl
            };
            this.globalData.userInfo = profile;
            wx.setStorageSync('userInfo', profile);
            done(profile);
          },
          fail: () => done(null)
        });
      } catch (e) {
        done(null);
      }
    });
    return this._wechatProfilePromise;
  },

  // 记录分享链接带来的待加入房间（内存标记 + 持久化当前房间）
  setPendingJoinRoomId(roomId) {
    const rid = normalizeShareRoomId(roomId);
    this.globalData.pendingJoinRoomId = rid || null;
    if (rid) this.persistRoomId(rid);
    return rid;
  },

  clearPendingJoinRoomId() {
    this.globalData.pendingJoinRoomId = null;
  },

  // 记录/清除当前房间（内存 + 本地缓存，保证小程序被杀后仍能恢复）
  persistRoomId(roomId) {
    const rid = roomId ? String(roomId) : "";
    this.globalData.currentRoomId = rid || null;
    if (rid) {
      wx.setStorageSync("currentRoomId", rid);
    } else {
      wx.removeStorageSync("currentRoomId");
    }
  },

  clearRoomId() {
    this.persistRoomId(null);
  },

  // 房间/对局页心跳：定时上报在线状态，并接收当前在线玩家列表（供离线提示/投票仲裁使用）
  // options.mode: "room" 表示等待房间页，"game" 表示对局页；心跳只读在线状态，不会移除房间内玩家
  startHeartbeat(roomId, onUpdate, options) {
    const rid = roomId ? String(roomId) : "";
    if (!rid) return;
    this.stopHeartbeat();
    this._heartbeatRoomId = rid;
    this._heartbeatCb = typeof onUpdate === "function" ? onUpdate : null;
    const mode = options && options.mode === "room" ? "room" : "game";
    const tick = async () => {
      const target = this._heartbeatRoomId;
      if (!target) return;
      try {
        const res = await wx.cloud.callFunction({
          name: "heartbeat",
          data: { roomId: target, mode }
        });
        const r = res && res.result;
        if (
          r &&
          r.success !== false &&
          Array.isArray(r.onlineUserIds) &&
          this._heartbeatRoomId === target &&
          this._heartbeatCb
        ) {
          this._heartbeatCb(r.onlineUserIds);
        }
      } catch (e) {
        console.warn("heartbeat failed", e);
      }
    };
    tick();
    // 每 20s 上报一次，兼顾在线状态及时性与云函数调用量
    this._heartbeatTimer = setInterval(tick, 20000);
  },

  stopHeartbeat() {
    this._heartbeatRoomId = null;
    this._heartbeatCb = null;
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  },

  async initWordsToCloud() {
    try {
      const { total } = await this.db.collection('words').count();
      if (total === 0) {
        console.log('云端词库为空，正在同步本地词库...');
        const batchSize = 20;
        for (let i = 0; i < wordPairs.length; i += batchSize) {
          const batch = wordPairs.slice(i, i + batchSize);
          const promises = batch.map(data => this.db.collection('words').add({ data }));
          await Promise.all(promises);
        }
        console.log('同步成功，共导入', wordPairs.length, '组词汇');
      }
    } catch (e) {
      console.warn('词库检查跳过（集合可能不存在）:', e.errMsg);
    }
  },

  async getOpenid() {
    // 1. 如果 globalData 已有真实 OpenID，直接返回
    if (this.globalData.userId && this.globalData.userId.startsWith('o')) {
      return this.globalData.userId;
    }

    // 2. 只有在没有真实 OpenID 时，才从云函数获取
    if (this.getOpenidPromise) return this.getOpenidPromise;

    this.getOpenidPromise = (async () => {
      try {
        const res = await wx.cloud.callFunction({ name: 'login' });
        if (res && res.result && res.result.openid) {
          const openid = res.result.openid;
          this.globalData.userId = openid;
          wx.setStorageSync('userId', openid);
          return openid;
        }
        throw new Error('Empty openid');
      } catch (e) {
        console.error('云函数获取真实 OpenID 失败:', e);
        // 只有获取不到真实 ID 时才使用本地缓存
        const cachedId = wx.getStorageSync('userId');
        if (cachedId) {
          this.globalData.userId = cachedId;
          return cachedId;
        }
        return this.ensureUserId(); // 最后兜底
      } finally {
        this.getOpenidPromise = null;
      }
    })();

    return this.getOpenidPromise;
  },

  ensureUserId() {
    if (this.globalData.userId) return this.globalData.userId;
    const cachedId = wx.getStorageSync('userId');
    if (cachedId) {
      this.globalData.userId = cachedId;
      return cachedId;
    }
    const fakeId = `u_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`;
    this.globalData.userId = fakeId;
    wx.setStorageSync('userId', fakeId);
    return fakeId;
  },

  /**
   * 将头像转为「所有人都能通过房间数据看到」的形式：
   * - 公网 https：原样（需在后台配置 downloadFile 域名）
   * - data:image：原样
   * - cloud://：仅本机可下载，下载后压成 Data URL（避免依赖他人读云存储）
   * - 本地临时路径：压成 Data URL 写入数据库（免费版云存储不可互读时的推荐做法）
   */
  async uploadAvatar(avatarUrl) {
    if (!avatarUrl) return null;

    if (avatarUrl.startsWith("data:image")) {
      return avatarUrl;
    }

    if (avatarUrl.startsWith("http://") || avatarUrl.startsWith("https://")) {
      return avatarUrl;
    }

    if (avatarUrl.startsWith("cloud://")) {
      try {
        const down = await wx.cloud.downloadFile({ fileID: avatarUrl });
        if (down.tempFilePath) {
          return await tempPathToDataUrl(down.tempFilePath);
        }
      } catch (e) {
        console.warn("云存储头像转 Data URL 失败（可重新选择头像）", e);
      }
      return avatarUrl;
    }

    const isLocal =
      avatarUrl.includes("/tmp/") ||
      avatarUrl.startsWith("wxfile://") ||
      (!avatarUrl.startsWith("http") && !avatarUrl.startsWith("cloud://"));

    if (isLocal) {
      try {
        return await tempPathToDataUrl(avatarUrl);
      } catch (e) {
        console.error("头像转 Data URL 失败", e);
        return avatarUrl;
      }
    }

    return avatarUrl;
  },

  // 云开发版创建房间
  async createCloudRoom(maxPlayers) {
    const selfId = await this.getOpenid(); // 确保先获取真实 ID
    let userInfo = this.ensureUserProfile();

    // 创建房间前：头像转为 Data URL 或保留公网 HTTPS（不依赖云存储互读）
    userInfo.avatarUrl = await this.uploadAvatar(userInfo.avatarUrl);
    this.globalData.userInfo = userInfo;
    wx.setStorageSync('userInfo', userInfo);

    try {
      // 核心修复：使用云函数创建房间，确保 admin 权限，解决非管理员创建房间的权限问题
      const res = await wx.cloud.callFunction({
        name: 'createRoom',
        data: { maxPlayers, userInfo, selfId }
      });

      if (res && res.result && res.result.success) {
        this.persistRoomId(res.result.roomId);
        return res.result.room;
      }
      throw new Error(res.result.error || '创建失败');
    } catch (e) {
      console.error('创建房间失败', e);
      wx.showToast({ title: e.message || '创建失败，请重试', icon: 'none' });
      return null;
    }
  },

  // 云开发版加入房间（同时也是“断线重连”的入口）
  // options.skipWaitingNav: 已在等待房页面内（如从后台返回自动归位）时不再新开房间页
  async joinCloudRoom(roomId, options) {
    const selfId = await this.getOpenid(); // 确保先获取真实 ID
    const skipWaitingNav = !!(options && options.skipWaitingNav);

    // 没有历史资料时直接使用匿名猫咪身份加入，不再强制跳转登录页
    let userInfo = this.ensureUserProfile();

    // 加入房间前：同上，保证写入数据库的头像他人可见
    userInfo.avatarUrl = await this.uploadAvatar(userInfo.avatarUrl);
    this.globalData.userInfo = userInfo;
    wx.setStorageSync('userInfo', userInfo);

    try {
      // 始终先解析到当前生效文档，避免历史重复 roomId 文档串局
      const docId = await resolveRoomDocId(roomId);
      let room = null;
      if (docId) {
        const r = await this.db.collection('rooms').doc(docId).get();
        room = r && r.data ? r.data : null;
      }

      if (!room) {
        this.clearRoomId(); // 清除失效的房间 ID
        throw new Error('房间不存在');
      }

      const players = room.players || [];
      const isInPlayerList = players.some(
        (p) => String(p.userId) === String(selfId)
      );
      // 断线重连：即使已被移出 players，只要仍在当前对局的 game.players 中，
      // 游戏进行中/刚结束都允许回到牌桌
      const inCurrentGame = !!(
        room.game &&
        Array.isArray(room.game.players) &&
        room.game.players.some((p) => String(p.userId) === String(selfId))
      );
      const isAlreadyIn = isInPlayerList || inCurrentGame;

      // 只有全新玩家才检查状态和人数限制
      if (!isAlreadyIn) {
        if (room.status !== 'waiting') {
          this.clearRoomId(); // 房间不可加入，清除缓存
          throw new Error('游戏已开始或已结束');
        }
        if (players.length >= room.maxPlayers) {
          this.clearRoomId(); // 房间已满，清除缓存
          throw new Error('房间已满');
        }
      }

      // 调用 joinRoom 云函数：新玩家加入 / 老玩家更新资料 / 掉线玩家归位
      const joinRes = await wx.cloud.callFunction({
        name: 'joinRoom',
        data: { roomId: roomId, userInfo, selfId }
      });
      const jr = joinRes && joinRes.result;
      if (jr && jr.success === false) {
        throw new Error(jr.error || '加入失败');
      }

      this.persistRoomId(roomId);

      if (room.status === 'playing') {
        wx.reLaunch({ url: `/pages/game/game?roomId=${roomId}` });
        return { success: true, redirected: true };
      } else if (room.status === 'finished') {
        // 一局结束、猫王尚未点“再来一局”：回到结算页，猫王才能继续开局
        this.globalData.lastResult = room.lastResult
          ? { ...room.lastResult, ownerId: room.ownerId || room.lastResult.ownerId }
          : null;
        wx.reLaunch({ url: `/pages/result/result?roomId=${roomId}` });
        return { success: true, redirected: true };
      } else {
        if (!skipWaitingNav) {
          wx.navigateTo({ url: `/pages/room/room?roomId=${roomId}` });
        }
      }
      return { success: true, redirected: false };
    } catch (e) {
      wx.hideLoading();
      console.error('Join room failed', e);
      // 如果房间不存在或不可加入，清除缓存
      if (e.message.includes('不存在') || e.message.includes('结束') || e.message.includes('满')) {
        this.clearRoomId();
      }
      wx.showToast({ title: e.message || '加入失败', icon: 'none' });
      return false;
    }
  },
});

