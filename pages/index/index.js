const app = getApp();

Page({
  data: {
    userInfo: { nickName: "", avatarUrl: "" },
    inputRoomId: "",
    playerCountRange: ["4人局", "5人局", "6人局", "7人局", "8人局", "9人局", "10人局"],
    playerCountIndex: 2, // 默认6人
    resumeRoomId: "",
    showProfileModal: false,
    editNickName: "",
    editAvatarUrl: "",
    defaultAvatar: ""
  },

  async onLoad(options) {
    this._unloaded = false;
    this._joiningFromShare = false;
    this._savingProfile = false;
    this.setData({ defaultAvatar: app.DEFAULT_AVATAR_URL || "" });

    // 从分享链接进入：记录待加入房间，身份就绪后自动加入
    if (options && options.roomId) {
      app.setPendingJoinRoomId(options.roomId);
    }

    // 直接以已有微信资料或匿名猫咪身份进入大厅
    this.refreshUserInfo();
    const profileReady = app.tryAcquireWechatProfile
      ? app.tryAcquireWechatProfile()
      : Promise.resolve(null);

    await app.getOpenid();
    if (this._unloaded) return;
    try {
      await profileReady;
    } catch (e) {}
    if (this._unloaded) return;
    this.refreshUserInfo();
    this.maybeAutoJoinFromShare();
  },

  onUnload() {
    this._unloaded = true;
  },

  onShow() {
    if (this._unloaded) return;
    this.refreshUserInfo();
    this.maybeAutoJoinFromShare();
  },

  // 分享链接自动入房（无已登记身份时使用匿名猫咪身份直接入房）
  async maybeAutoJoinFromShare() {
    if (this._unloaded || this._joiningFromShare) return;
    const pending = app.globalData.pendingJoinRoomId;
    const roomId = pending ? String(pending).trim() : "";
    if (!roomId) return;

    app.clearPendingJoinRoomId();
    this._joiningFromShare = true;
    wx.showLoading({ title: "进入房间..." });
    try {
      await app.joinCloudRoom(roomId);
    } finally {
      wx.hideLoading();
      this._joiningFromShare = false;
      if (!this._unloaded) {
        this.setData({
          resumeRoomId: wx.getStorageSync("currentRoomId") || ""
        });
      }
    }
  },

  async onResumeRoom() {
    if (this._joiningById) return;
    const roomId = String(this.data.resumeRoomId || "").trim();
    if (!roomId) return;
    this._joiningById = true;
    app.clearPendingJoinRoomId();
    wx.showLoading({ title: "返回牌局..." });
    try {
      const success = await app.joinCloudRoom(roomId);
      if (!success) {
        this.setData({
          resumeRoomId: wx.getStorageSync("currentRoomId") || ""
        });
      }
    } finally {
      wx.hideLoading();
      this._joiningById = false;
    }
  },

  refreshUserInfo() {
    const userInfo = app.ensureUserProfile
      ? app.ensureUserProfile()
      : app.globalData.userInfo || wx.getStorageSync("userInfo");
    if (!userInfo || !userInfo.nickName) return false;
    this.setData({ userInfo });
    return true;
  },

  onChangeProfile() {
    const userInfo = this.data.userInfo && this.data.userInfo.nickName
      ? this.data.userInfo
      : app.ensureUserProfile();
    this.setData({
      showProfileModal: true,
      editNickName: userInfo.nickName || "",
      editAvatarUrl: userInfo.avatarUrl || app.DEFAULT_AVATAR_URL || this.data.defaultAvatar || ""
    });
  },

  onCloseProfileModal() {
    if (this._savingProfile) return;
    this.setData({ showProfileModal: false });
  },

  onChooseAvatar(e) {
    const avatarUrl = e && e.detail && e.detail.avatarUrl;
    if (avatarUrl) this.setData({ editAvatarUrl: avatarUrl });
  },

  onNicknameInput(e) {
    this.setData({ editNickName: (e && e.detail && e.detail.value) || "" });
  },

  onNicknameBlur(e) {
    this.setData({ editNickName: (e && e.detail && e.detail.value) || "" });
  },

  async onSaveProfile() {
    if (this._savingProfile) return;
    const nickName = String(this.data.editNickName || "").trim();
    if (!nickName) {
      wx.showToast({ title: "请输入昵称", icon: "none" });
      return;
    }

    this._savingProfile = true;
    wx.showLoading({ title: "保存中..." });
    try {
      let avatarUrl =
        this.data.editAvatarUrl ||
        app.DEFAULT_AVATAR_URL ||
        this.data.defaultAvatar ||
        "";
      if (app.uploadAvatar) {
        try {
          avatarUrl = await app.uploadAvatar(avatarUrl);
        } catch (e) {
          console.error("头像处理失败", e);
        }
      }

      const userInfo = { nickName, avatarUrl };
      app.globalData.userInfo = userInfo;
      wx.setStorageSync("userInfo", userInfo);

      const selfId = await app.getOpenid();
      const roomId = app.globalData.currentRoomId || wx.getStorageSync("currentRoomId");
      if (roomId) {
        try {
          await wx.cloud.callFunction({
            name: "joinRoom",
            data: { roomId, userInfo, selfId }
          });
        } catch (e) {
          console.warn("同步房间资料失败", e);
        }
      }

      if (this._unloaded) return;
      this.setData({
        userInfo,
        showProfileModal: false
      });
      wx.showToast({ title: "已更新", icon: "none" });
    } finally {
      this._savingProfile = false;
      wx.hideLoading();
    }
  },

  onInputRoomId(e) {
    this.setData({ inputRoomId: e.detail.value });
  },

  onPlayerCountChange(e) {
    const index = parseInt(e.detail.value);
    const playerCount = index + 4;
    this.onCreateRoom(playerCount);
  },

  async onCreateRoom(maxPlayers) {
    app.ensureUserProfile && app.ensureUserProfile();
    app.clearPendingJoinRoomId();
    wx.showLoading({ title: '创建中...' });
    const room = await app.createCloudRoom(maxPlayers);
    wx.hideLoading();

    if (room) {
      wx.navigateTo({
        url: `/pages/room/room?roomId=${room.roomId}`
      });
    }
  },

  async onJoinById() {
    if (this._joiningById || this._joiningFromShare) return;
    app.ensureUserProfile && app.ensureUserProfile();
    const roomId = String(this.data.inputRoomId || "").trim();
    if (roomId.length !== 4) {
      wx.showToast({ title: "请输入4位房间号", icon: "none" });
      return;
    }

    this._joiningById = true;
    app.clearPendingJoinRoomId();
    wx.showLoading({ title: '加入中...' });
    try {
      await app.joinCloudRoom(roomId);
    } finally {
      wx.hideLoading();
      this._joiningById = false;
    }
  }
});
