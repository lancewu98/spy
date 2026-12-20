const app = getApp();
const { resolvePlayersAvatarUrls } = require("../../utils/avatars.js");
const { resolveRoomDocId } = require("../../utils/roomDoc.js");

Page({
  data: {
    winner: "civilians",
    players: [],
    isOwner: false
  },

  async onLoad(options) {
    this._unloaded = false;
    const roomId =
      (options && options.roomId) ||
      app.globalData.currentRoomId ||
      wx.getStorageSync("currentRoomId") ||
      "";
    this._roomId = roomId ? String(roomId) : "";
    if (this._roomId) {
      app.persistRoomId(this._roomId);
    }

    let result = app.globalData.lastResult;
    // 冷启动/重新进入时内存里的 lastResult 会丢失，从房间文档补全
    if (!result || !result.players) {
      result = await this.loadResultFromRoom();
    }

    if (result) {
      app.globalData.lastResult = result;
      let players = result.players || [];
      try {
        players = await resolvePlayersAvatarUrls(players);
      } catch (e) {
        console.warn("结算页头像解析失败", e);
      }

      // 判断当前用户是否为猫王
      const selfId = app.globalData.userId || wx.getStorageSync("userId");
      const isOwner =
        !!(result.ownerId && selfId && String(result.ownerId) === String(selfId));

      this.setData({
        winner: result.winner,
        players,
        isOwner
      });
      this._resultLoaded = true;

      // 所有人始终监听房间：
      // 1) 猫王点“再来一局”后（waiting）自动回房间页；
      // 2) 原猫王离开导致猫王变更时，新猫王能立刻看到“再来一局”按钮
      this.startRoomWatch();
    } else {
      wx.showToast({ title: "对局信息已失效", icon: "none" });
      setTimeout(() => {
        wx.reLaunch({ url: "/pages/index/index" });
      }, 1200);
    }
  },

  // 切回前台时补拉一次，避免后台期间错过“再来一局”的监听事件
  onShow() {
    if (this._resultLoaded) {
      this.refreshRoomState();
    }
  },

  async loadResultFromRoom() {
    if (!this._roomId) return null;
    try {
      const docId = await resolveRoomDocId(this._roomId);
      if (!docId) return null;
      const res = await wx.cloud.database().collection("rooms").doc(docId).get();
      const room = res && res.data;
      if (!room || !room.lastResult || !room.lastResult.players || !room.lastResult.players.length) {
        return null;
      }
      return {
        ...room.lastResult,
        ownerId: room.ownerId || room.lastResult.ownerId
      };
    } catch (e) {
      console.warn("从房间文档读取结算信息失败", e);
      return null;
    }
  },

  async refreshRoomState() {
    if (this._leaving) return;
    const roomId = this._roomId || app.globalData.currentRoomId;
    if (!roomId) return;
    try {
      const docId = await resolveRoomDocId(roomId);
      if (!docId) {
        this.backToIndexIfActive();
        return;
      }
      const res = await wx.cloud.database().collection("rooms").doc(docId).get();
      if (!res || !res.data) {
        this.backToIndexIfActive();
        return;
      }
      this.handleRoomChange(res.data, roomId);
    } catch (e) {
      console.warn("刷新房间状态失败", e);
    }
  },

  backToIndexIfActive() {
    if (this._leaving || this._playingAgainBusy || this._unloaded) return;
    this._leaving = true;
    this.stopRoomWatch();
    app.clearRoomId();
    wx.reLaunch({ url: "/pages/index/index" });
  },

  // 结算页统一的房间状态处理（监听 / onShow 补拉共用）
  handleRoomChange(room, roomId) {
    if (this._leaving || this._unloaded || !room) return;

    // 猫王变更（原猫王离开）时同步按钮权限
    const selfId = app.globalData.userId || wx.getStorageSync("userId");
    const ownerNow = !!(room.ownerId && selfId && String(room.ownerId) === String(selfId));
    if (ownerNow !== this.data.isOwner) {
      this.setData({ isOwner: ownerNow });
    }

    // 自己点“再来一局”的请求进行中，由按钮回调统一跳转
    if (this._playingAgainBusy) return;

    // 猫王点击了"再来一局"（或房间重新回到等待态）→ 回房间页等待开局
    if (room.status === "waiting") {
      this._leaving = true;
      this.stopRoomWatch();
      app.persistRoomId(roomId);
      wx.reLaunch({ url: `/pages/room/room?roomId=${roomId}` });
      return;
    }

    // 极端情况：新一局已经开始 → 直接回牌局
    if (room.status === "playing") {
      this._leaving = true;
      this.stopRoomWatch();
      app.persistRoomId(roomId);
      wx.reLaunch({ url: `/pages/game/game?roomId=${roomId}` });
    }
  },

  startRoomWatch() {
    const roomId = this._roomId || app.globalData.currentRoomId;
    if (!roomId) return;

    resolveRoomDocId(roomId).then(docId => {
      if (!docId || this._unloaded) return;

      const db = wx.cloud.database();
      this._roomWatcher = db.collection("rooms").doc(docId).watch({
        onChange: (snapshot) => {
          if (this._leaving) return;
          if (!snapshot.docs || snapshot.docs.length === 0) {
            this.backToIndexIfActive();
            return;
          }
          this.handleRoomChange(snapshot.docs[0], roomId);
        },
        onError: (err) => {
          console.error("Result room watch error:", err);
        }
      });
    }).catch((e) => {
      console.warn("结算页监听解析房间失败", e);
    });
  },

  stopRoomWatch() {
    if (this._roomWatcher) {
      this._roomWatcher.close();
      this._roomWatcher = null;
    }
  },

  onUnload() {
    this._unloaded = true;
    this.stopRoomWatch();
  },

  async onPlayAgain() {
    if (this._playingAgainBusy) return;
    const roomId =
      this._roomId || app.globalData.currentRoomId || wx.getStorageSync("currentRoomId");
    if (!roomId) {
      wx.reLaunch({ url: "/pages/index/index" });
      return;
    }

    this._playingAgainBusy = true;
    wx.showLoading({ title: '重置中...' });
    try {
      const res = await wx.cloud.callFunction({
        name: 'playAgain',
        data: { roomId }
      });
      const r = res && res.result;
      if (r && r.success === false) {
        wx.showToast({ title: r.message || '重置失败', icon: 'none' });
        return;
      }
      // 猫王点击成功后，跳转到房间页面等待开局
      this._leaving = true;
      app.globalData.lastResult = null; // 清掉上一局结算缓存，避免影响下一局
      app.persistRoomId(roomId);
      wx.reLaunch({
        url: `/pages/room/room?roomId=${roomId}`
      });
    } catch (e) {
      wx.showToast({ title: '重置失败', icon: 'none' });
    } finally {
      wx.hideLoading();
      this._playingAgainBusy = false;
    }
  },

  async leaveRoom() {
    const roomId = this._roomId || app.globalData.currentRoomId;
    const userId = app.globalData.userId || wx.getStorageSync('userId');
    if (!roomId || !userId) return;
    try {
      await wx.cloud.callFunction({
        name: 'leaveRoom',
        data: { roomId, userId }
      });
    } catch (e) {
      console.error('Leave room failed', e);
    }
  },

  // 返回大厅视为离开本局（避免成为下一局的“幽灵玩家”），之后可凭房号重新加入
  async onBackHome() {
    if (this._leaving) return;
    this._leaving = true;
    app.clearRoomId(); // 先清缓存，回到大厅不再显示“返回上一局”
    wx.showLoading({ title: '离开中...' });
    try {
      await this.leaveRoom();
    } finally {
      wx.hideLoading();
    }
    wx.reLaunch({
      url: "/pages/index/index"
    });
  }
});
