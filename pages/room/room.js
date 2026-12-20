const app = getApp();
const { resolveRoomDocId } = require("../../utils/roomDoc.js");
const { resolvePlayersAvatarUrls } = require("../../utils/avatars.js");

Page({
  data: {
    roomId: "",
    players: [],
    isOwner: false,
    undercoverCount: 1,
    maxPlayers: 6,
    seats: [],
    revealRole: false // 默认暗牌模式
  },

  async onLoad(options) {
    this._unloaded = false;
    this._roomStatus = "";
    // 关键：确保 userId 已就绪
    await app.getOpenid();
    if (this._unloaded) return;

    const roomId = options.roomId;
    if (roomId) {
      this.setData({ roomId });
      app.persistRoomId(roomId);
      this.startCloudWatch(roomId);
      this.startRoomHeartbeat();
    }
  },

  // 从分享面板/后台切回前台：继续保持在当前房间，只恢复心跳并补拉一次最新房间数据
  onShow() {
    if (this._unloaded) return;
    this.startRoomHeartbeat();
    if (this._roomDocId) {
      this.fetchRoomOnce(this._roomDocId);
    }
  },

  // 分享面板、切到微信聊天或切后台都会触发 onHide：
  // 这里绝不能离房/清缓存，否则房主会被移除、空房间被删除，导致邀请失效且返回时被弹回大厅。
  // 真正的离房只在页面卸载（返回大厅/退出房间）时处理。
  onHide() {
    if (this._unloaded) return;
    this.stopRoomHeartbeat();
  },

  startRoomHeartbeat() {
    const roomId = this.data.roomId || app.globalData.currentRoomId;
    if (!roomId) return;
    app.startHeartbeat(roomId, null, { mode: "room" });
  },

  stopRoomHeartbeat() {
    app.stopHeartbeat();
  },

  async leaveRoom() {
    const { roomId } = this.data;
    const userId = app.globalData.userId || wx.getStorageSync('userId');
    if (!roomId || !userId) return;

    app.clearRoomId(); // 先清缓存，避免返回大厅瞬间仍显示“返回上一局”
    try {
      await wx.cloud.callFunction({
        name: 'leaveRoom',
        data: { roomId, userId, onlyWaiting: true }
      });
    } catch (e) {
      console.error('Leave room failed', e);
    }
  },

  async startCloudWatch(id) {
    const roomId = String(id || this.data.roomId);
    if (!roomId || roomId === "undefined") return;

    const docId = await resolveRoomDocId(roomId);
    if (this._unloaded) return;
    if (!docId) {
      console.error("无法解析房间文档，监听失败:", roomId);
      wx.showToast({ title: "房间不存在或已失效", icon: "none" });
      return;
    }
    this._roomDocId = docId;

    const db = wx.cloud.database();
    console.log("监听房间 docId:", docId, "房号:", roomId);

    this.fetchRoomOnce(docId);

    this.watcher = db.collection("rooms").doc(docId).watch({
      onChange: (snapshot) => {
        if (this._unloaded || this.isTransitioning) return;
        if (snapshot.docs && snapshot.docs.length > 0) {
          this.handleRoomUpdate(snapshot.docs[0]);
        } else {
          // 房间已被解散/过期：返回大厅，避免停留在失效房间页
          this.isTransitioning = true;
          this.stopCloudWatch();
          this.stopRoomHeartbeat();
          wx.showToast({ title: "房间已解散", icon: "none" });
          wx.reLaunch({ url: "/pages/index/index" });
        }
      },
      onError: (err) => {
        console.error("Room Watch 实时监听失败，切换到轮询模式", err);
        this.startPolling(docId);
      }
    });
  },

  startPolling(roomId) {
    if (this.pollingTimer) return;
    this.pollingTimer = setInterval(() => {
      this.fetchRoomOnce(roomId);
    }, 5000);
  },

  onUnload() {
    this._unloaded = true;
    this.stopCloudWatch();
    this.stopRoomHeartbeat();
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
    if (!this.isTransitioning) {
      this.leaveRoom();
    }
  },

  fetchRoomOnce(docId) {
    const db = wx.cloud.database();
    db.collection("rooms")
      .doc(docId)
      .get()
      .then((res) => {
        if (!this._unloaded && res.data) this.handleRoomUpdate(res.data);
      })
      .catch(() => {
        db.collection("rooms")
          .where({ roomId: String(this.data.roomId) })
          .get()
          .then((res) => {
            if (!this._unloaded && res.data && res.data.length > 0) {
              this.handleRoomUpdate(res.data[0]);
            }
          });
      });
  },

  stopCloudWatch() {
    if (this.watcher) {
      this.watcher.close();
    }
  },

  async handleRoomUpdate(room) {
    if (this._unloaded || !room) return;
    this._roomStatus = room.status || "waiting";
    // 如果游戏已经开始，自动跳转
    if (room.status === "playing") {
      this.isTransitioning = true; // 标记正在跳转，不要删除房间
      this.stopCloudWatch();
      wx.reLaunch({
        url: `/pages/game/game?roomId=${this.data.roomId}`
      });
      return;
    }

    // 一局刚结束（如猫王误入房间页/玩家重连到房间页）：去结算页，猫王才能点“再来一局”
    if (room.status === "finished") {
      this.isTransitioning = true;
      this.stopCloudWatch();
      if (this.pollingTimer) {
        clearInterval(this.pollingTimer);
        this.pollingTimer = null;
      }
      app.globalData.lastResult = room.lastResult
        ? { ...room.lastResult, ownerId: room.ownerId || room.lastResult.ownerId }
        : null;
      app.persistRoomId(this.data.roomId);
      wx.reLaunch({
        url: `/pages/result/result?roomId=${this.data.roomId}`
      });
      return;
    }

    let selfId = app.globalData.userId;
    if (!selfId) {
      selfId = wx.getStorageSync('userId');
      if (selfId) app.globalData.userId = selfId;
    }

    let players = (room.players || []).map((p) => ({
      id: p.userId,
      nickName: p.nickName,
      avatarUrl: p.avatarUrl,
      isOwner: room.ownerId === p.userId, // 严格依赖数据库的 ownerId
      ready: p.ready
    }));
    try {
      players = await resolvePlayersAvatarUrls(players);
    } catch (e) {
      console.warn("头像解析失败", e);
    }
    
    const selfPlayer = players.find((p) => p.id === selfId);
    // 猫王判定：ID 匹配 OR 玩家身上标记为 isOwner
    const isOwner = (room.ownerId === selfId) || (selfPlayer && selfPlayer.isOwner);

    // 生成座位图数据
    const maxPlayers = room.maxPlayers || 6;
    const seats = [];
    for (let i = 0; i < maxPlayers; i++) {
      seats.push({
        player: players[i] || null
      });
    }

    this.setData({
      players,
      isOwner,
      maxPlayers,
      seats,
      revealRole: !!room.revealRole
    });
    
    this.computeUndercoverCount(maxPlayers);
  },

  computeUndercoverCount(countOverride) {
    const count = countOverride || this.data.maxPlayers;
    let undercoverCount = 1;
    if (count >= 6 && count < 10) undercoverCount = 2;
    else if (count >= 10) undercoverCount = 3;
    this.setData({ undercoverCount });
  },

  async onStartGame() {
    const { roomId, revealRole } = this.data;
    // 取消准备逻辑校验，直接开启
    wx.showLoading({ title: '开启中...' });
    try {
      const res = await wx.cloud.callFunction({
        name: 'startGame',
        data: { roomId, revealRole }
      });
      const r = res && res.result;
      if (r && r.success === false) {
        wx.hideLoading();
        wx.showToast({ title: r.message || '开启失败', icon: 'none' });
        return;
      }
      wx.hideLoading();
    } catch (e) {
      wx.hideLoading();
      console.error('Start game error:', e);
      wx.showToast({ title: '开启失败', icon: 'none' });
    }
  },

  async onToggleRevealMode() {
    if (!this.data.isOwner) return;
    const newMode = !this.data.revealRole;
    
    wx.showLoading({ title: '修改中...' });
    try {
      const res = await wx.cloud.callFunction({
        name: 'updateRoomMode',
        data: { 
          roomId: this.data.roomId,
          revealRole: newMode 
        }
      });
      const r = res && res.result;
      if (r && r.success === false) {
        wx.hideLoading();
        wx.showToast({ title: r.msg || '修改失败', icon: 'none' });
        return;
      }
      wx.hideLoading();
    } catch (e) {
      wx.hideLoading();
      console.error('Update mode error', e);
    }
  },

  onShareAppMessage() {
    return {
      title: `快来加入我的【谁是坏坏】房间：${this.data.roomId}`,
      path: `/pages/index/index?roomId=${this.data.roomId}`,
      imageUrl: "/assets/share-cover.png" // 如果有的话
    };
  }
});
