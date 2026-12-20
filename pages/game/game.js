const app = getApp();
const { resolveRoomDocId } = require("../../utils/roomDoc.js");
const { resolvePlayersAvatarUrls } = require("../../utils/avatars.js");

Page({
  data: {
    roomId: "",
    round: 1,
    word: "",
    phase: "describe", // 默认直接进入发言/检视页面
    showWord: false,
    votedPlayer: null,
    isOwner: false,
    hasVoted: false,
    myVoteTargetId: null,
    speakingPlayers: [], // 存储发言阶段的随机排序玩家
    isTieBreaker: false,
    tiePlayerIds: [],
    revealRole: false, // 是否显示身份
    countdownText: "05:00",
    countdownTotal: 300,
    showCountdown: false,
    selfRole: "",
    aliveCount: 0,
    tieDescribeHint: "",
    isTieCandidate: false,
    offlineMissingCount: 0,
    voteCountdownText: ""
  },

  async onLoad(options) {
    this._unloaded = false;
    this._onlineSet = null;
    // 1. 核心修复：必须先获取 OpenID，否则 handleGameUpdate 会因为没有 userId 而提前返回，导致页面空白
    await app.getOpenid();
    if (this._unloaded) return;

    // 进入页面即初始化本地投票状态，确保旧数据被覆盖
    this.setData({
      hasVoted: false,
      myVoteTargetId: null
    });
    this._cancelVotePending = false;
    this._suppressServerVoteUntil = 0;
    
    const roomId = options.roomId || app.globalData.currentRoomId;
    if (roomId) {
      this._lastPhase = undefined;
      this._lastVotingReadyAt = null;
      this._lastTieAdvanceNoticeAt = null;
      this._lastGameWordsChangedAt = undefined;
      this._lastGameId = undefined; // 重置 gameId
      this._lastRound = undefined;
      this._lastVotingEpoch = undefined;
      this.setData({ roomId });
      app.persistRoomId(roomId);
      this.startCloudWatch(roomId);
      this.startHeartbeat();
    } else {
      wx.showToast({ title: '房间信息缺失', icon: 'none' });
      setTimeout(() => wx.reLaunch({ url: '/pages/index/index' }), 1500);
    }
  },

  async startCloudWatch(id) {
    const roomId = String(id || this.data.roomId);
    if (!roomId || roomId === "undefined") return;

    const docId = await resolveRoomDocId(roomId);
    if (this._unloaded) return;
    if (!docId) {
      console.error("无法解析房间文档，游戏页监听失败:", roomId);
      wx.showToast({ title: "房间不存在或已失效", icon: "none" });
      return;
    }
    this._roomDocId = docId;

    const db = wx.cloud.database();
    console.log("监听对局 docId:", docId, "房号:", roomId);

    this.fetchGameOnce(docId);

    this.watcher = db.collection("rooms").doc(docId).watch({
      onChange: (snapshot) => {
        if (snapshot.docs && snapshot.docs.length > 0) {
          const room = snapshot.docs[0];
          console.log("房间数据更新:", room.roomId, "阶段:", room.game ? room.game.phase : "未知");
          this.handleGameUpdate(room);
        }
      },
      onError: (err) => {
        console.error("Game Watch 失败，仍依赖轮询同步", err);
      }
    });

    // 实时监听在部分机型/网络下不可靠，始终配合定时拉取，保证阶段与猫王操作一致
    this.ensureGamePolling(docId);
  },

  ensureGamePolling(docId) {
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
    this._pollDocId = docId;
    // 实时监听为主，轮询兜底；间隔拉大到 5s 以降低数据库读次数
    this.pollingTimer = setInterval(() => {
      this.fetchGameOnce(docId);
    }, 5000);
  },

  onUnload() {
    this._unloaded = true;
    this._onlineSet = null;
    this.stopCloudWatch();
    this.stopCountdown();
    this.stopVoteTimeoutWatch();
    app.stopHeartbeat();
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
    this._pollDocId = null;
    this._cancelVotePending = false;
    this._suppressServerVoteUntil = 0;
    // 注意：不在页面销毁时自动 leaveRoom，避免意外退出/页面被回收时把玩家踢出对局或判出局
  },

  onHide() {
    app.stopHeartbeat();
  },

  // 切回前台时补拉一次，避免后台期间监听断开造成画面停留在旧状态
  onShow() {
    if (this._roomDocId) {
      this.fetchGameOnce(this._roomDocId);
    }
    this.startHeartbeat();
  },

  startHeartbeat() {
    const roomId = this.data.roomId || app.globalData.currentRoomId;
    if (!roomId) return;
    app.startHeartbeat(roomId, (ids) => this.onOnlineUpdate(ids));
  },

  onOnlineUpdate(ids) {
    if (this._unloaded) return;
    this._onlineSet = new Set((ids || []).map(String));
    this.decorateMissingVoters();
  },

  decorateMissingVoters() {
    const list = this.data.missingVotePlayers || [];
    if (!list.length) {
      if (this.data.offlineMissingCount !== 0) {
        this.setData({ offlineMissingCount: 0 });
      }
      return;
    }
    let offlineMissingCount = 0;
    const decorated = list.map((p) => {
      const online = this._onlineSet ? this._onlineSet.has(String(p.id)) : true;
      if (!online) offlineMissingCount++;
      return { ...p, online };
    });
    this.setData({ missingVotePlayers: decorated, offlineMissingCount });
  },

  fetchGameOnce(docId) {
    const db = wx.cloud.database();
    db.collection("rooms")
      .doc(docId)
      .get()
      .then((res) => {
        if (!this._unloaded && res.data) this.handleGameUpdate(res.data);
      })
      .catch((e) => {
        console.warn("fetchGameOnce 失败，跳过 roomId 回退查询避免串到旧局文档", e);
      });
  },

  stopCloudWatch() {
    if (this.watcher) this.watcher.close();
  },

  async handleGameUpdate(room) {
    if (!room || this._unloaded) return;
    if (
      this._roomDocId &&
      room._id &&
      String(room._id) !== String(this._roomDocId)
    ) {
      // 仅处理当前监听的房间文档，避免重复 roomId 历史文档串数据
      return;
    }
    const game = room.game;

    let selfId = app.globalData.userId || wx.getStorageSync("userId");
    if (!selfId) {
      selfId = app.ensureUserId();
    }
    if (!selfId) {
      console.warn("handleGameUpdate: 无 userId");
      return;
    }

    // 再来一局/房间回到等待态：游戏页不再有效，统一回房间页等待开局
    if (room.status === "waiting") {
      if (!this.isTransitioning) {
        this.isTransitioning = true;
        this.stopCloudWatch();
        this.stopCountdown();
        this.stopVoteTimeoutWatch();
        app.stopHeartbeat();
        if (this.pollingTimer) {
          clearInterval(this.pollingTimer);
          this.pollingTimer = null;
        }
        app.persistRoomId(this.data.roomId);
        wx.reLaunch({ url: `/pages/room/room?roomId=${this.data.roomId}` });
      }
      return;
    }

    if (game && Array.isArray(game.players) && game.players.length > 0) {
      const prevPhase = this._lastPhase;

      // 投票/已投必须与云端 OPENID 一致；不要用昵称回退改 selfId，否则会串到他人投票态
      let selfPlayer = game.players.find(
        (p) => String(p.userId) === String(selfId)
      );
      if (!selfPlayer && app.globalData.userInfo) {
        selfPlayer = game.players.find(
          (p) => p.nickName === app.globalData.userInfo.nickName
        );
      }

      const isOwner =
        String(room.ownerId || "") === String(selfId || "") ||
        !!(selfPlayer && selfPlayer.isOwner);

      const alivePlayers = game.players.filter((p) => p.alive);
      const aliveCount = alivePlayers.length;

      const order = game.speakingOrder || game.players.map((p) => p.userId);
      let speakingPlayers = order
        .map((id) => game.players.find((p) => p.userId === id))
        .filter((p) => p && p.alive);

      const phase = game.phase || "describe";
      // 平票再发言时，只允许平票玩家出现在发言序列中
      if (
        phase === "describe" &&
        !!game.isTieBreaker &&
        (game.tiePlayerIds || []).length
      ) {
        const tieIdSet = new Set(
          (game.tiePlayerIds || []).map((id) => String(id))
        );
        speakingPlayers = speakingPlayers.filter((p) =>
          tieIdSet.has(String(p.userId))
        );
      }

      let voteTargets;
      if (phase === "voting" && game.isTieBreaker && (game.tiePlayerIds || []).length) {
        voteTargets = (game.tiePlayerIds || [])
          .map((id) => game.players.find((p) => String(p.userId) === String(id)))
          .filter((p) => p && p.alive)
          .map((p) => ({
            id: p.userId,
            nickName: p.nickName,
            avatarUrl: p.avatarUrl,
            alive: p.alive
          }));
      } else {
        voteTargets = alivePlayers.map((p) => ({
          id: p.userId,
          nickName: p.nickName,
          avatarUrl: p.avatarUrl,
          alive: p.alive
        }));
      }

      let serverVote = null;
      if (game.votes) {
        serverVote = game.votes[selfId];
        if (serverVote == null) {
          const k = Object.keys(game.votes).find((key) => String(key) === String(selfId));
          if (k != null) serverVote = game.votes[k];
        }
      }

      console.log("[VoteState] serverVote:", serverVote, "pending:", this._cancelVotePending, "suppressUntil:", this._suppressServerVoteUntil);

      // 如果当前正在“撤销投票”处理中，且服务器还没刷掉旧投票，则继续抑制
      if (this._cancelVotePending) {
        if (serverVote != null) {
          console.log("[VoteState] 正在抑制旧投票数据回流");
          serverVote = null;
        } else if (game.votes && typeof game.votes === "object") {
          // 只有当明确收到服务器更新且 votes 对象中确实没有我的数据时，才解除抑制
          console.log("[VoteState] 探测到服务端已同步清除，解除抑制状态");
          this._cancelVotePending = false;
          this._suppressServerVoteUntil = 0;
        }

        // 超时保底：如果 10s 后仍未同步成功，强制解除，防止状态卡死
        if (this._suppressServerVoteUntil && Date.now() > this._suppressServerVoteUntil) {
          console.log("[VoteState] 抑制超时，强制解除");
          this._cancelVotePending = false;
          this._suppressServerVoteUntil = 0;
        }
      }

      let hasVoted = serverVote != null && serverVote !== "";
      let myVoteTargetId = serverVote || null;
      const now = Date.now();
      if (phase === "voting" && this._suppressServerVoteUntil && now < this._suppressServerVoteUntil) {
        hasVoted = false;
        myVoteTargetId = null;
      }
      // 仅在同一局同一投票阶段内，保留本地未提交的临时选中；跨局/跨回合必须清空
      const gameWordsChangedAt = game.wordsChangedAt;
      const votingEpoch = game.votingEpoch;
      const gameId = game.gameId; // 获取 gameId
      const roundNum = Number(game.round || 1);
      const lastRoundNum =
        this._lastRound != null ? Number(this._lastRound) : null;

      // 如果已进入“新局/新回合”的投票阶段（gameId/wordsChangedAt/round 发生变化），即使服务端残留旧投票，也先以客户端新局为准
      const contextChanged =
        phase === "voting" &&
        ((gameId != null && this._lastGameId !== undefined && gameId !== this._lastGameId) ||
          (gameWordsChangedAt != null &&
            this._lastGameWordsChangedAt !== undefined &&
            gameWordsChangedAt !== this._lastGameWordsChangedAt) ||
          (lastRoundNum !== null &&
            !Number.isNaN(lastRoundNum) &&
            roundNum !== lastRoundNum) ||
          (votingEpoch != null &&
            this._lastVotingEpoch !== undefined &&
            Number(votingEpoch) !== Number(this._lastVotingEpoch)));

      if (contextChanged) {
        console.log("[VoteState] 检测到上下文变化（新局/新回合），重置投票状态");
        hasVoted = false;
        myVoteTargetId = null;
      }
      const sameVotingContext =
        phase === "voting" &&
        this._lastPhase === "voting" &&
        roundNum === Number(this._lastRound || 1) &&
        gameId === this._lastGameId && // 确保是同一局
        gameWordsChangedAt != null &&
        this._lastGameWordsChangedAt != null &&
        gameWordsChangedAt === this._lastGameWordsChangedAt &&
        !this._cancelVotePending; // 修复：撤回中不恢复临时选中
      if (sameVotingContext && !hasVoted && this.data.myVoteTargetId) {
        myVoteTargetId = this.data.myVoteTargetId;
      }

      const isTieCandidate =
        phase === "voting" &&
        !!game.isTieBreaker &&
        (game.tiePlayerIds || []).some((id) => String(id) === String(selfId));

      let tieDescribeHint = "";
      if (phase === "describe" && game.isTieBreaker && (game.tiePlayerIds || []).length) {
        const names = (game.tiePlayerIds || [])
          .map((id) => {
            const p = game.players.find((x) => String(x.userId) === String(id));
            return p ? p.nickName : "";
          })
          .filter(Boolean);
        tieDescribeHint = `平票玩家：${names.join("、")}，请按序重新发言一轮后再投票`;
      }

      // 投票页“未完成投票”提示：根据当前可投玩家集合，尚未投票者从列表中移除
      let missingVotePlayers = [];
      if (phase === "voting") {
        const votesObj = game.votes || {};
        const votedIds = new Set(Object.keys(votesObj).map((k) => String(k)));

        // 修正：如果本地正处于撤回中，强制将自己视为未投票
        if (this._cancelVotePending && selfId) {
          const sId = String(selfId);
          // 移除所有匹配 selfId 的 key（考虑模糊匹配逻辑）
          for (const key of Array.from(votedIds)) {
            if (String(key) === sId) {
              votedIds.delete(key);
            }
          }
        }

        let eligibleVoters = alivePlayers;
        if (game.isTieBreaker && (game.tiePlayerIds || []).length) {
          const tieIds = new Set((game.tiePlayerIds || []).map(String));
          eligibleVoters = alivePlayers.filter(
            (p) => !tieIds.has(String(p.userId))
          );
        }

        missingVotePlayers = eligibleVoters
          .filter((p) => !votedIds.has(String(p.userId)))
          .map((p) => ({ id: p.userId, nickName: p.nickName }));
      }

      let offlineMissingCount = 0;
      missingVotePlayers = missingVotePlayers.map((p) => {
        const online = this._onlineSet ? this._onlineSet.has(String(p.id)) : true;
        if (!online) offlineMissingCount++;
        return { ...p, online };
      });

      if (game.wordsChangedAt) {
        if (this.lastWordsChangedAt != null && game.wordsChangedAt !== this.lastWordsChangedAt) {
          wx.showModal({
            title: "换词提示",
            content: `玩家【${game.lastChanger || "某玩家"}】提议换词，身份与词语已重新分配！`,
            showCancel: false,
            success: () => {
              this.setData({ showWord: false });
            }
          });
        }
        this.lastWordsChangedAt = game.wordsChangedAt;
      } else {
        this.lastWordsChangedAt = null;
      }

      // 必须先同步阶段/猫王/投票态，再异步解析头像；否则大头像 Base64 会阻塞 setData，导致全员卡在发言局
      this.setData({
        round: game.round || 1,
        word: selfPlayer ? selfPlayer.word : "读取中...",
        isOwner,
        voteTargets,
        phase,
        hasVoted,
        myVoteTargetId,
        votedPlayer: game.lastVotedPlayer,
        speakingPlayers,
        selfId,
        isTieBreaker: !!game.isTieBreaker,
        tiePlayerIds: game.tiePlayerIds || [],
        revealRole: !!game.revealRole,
        selfRole: selfPlayer ? selfPlayer.role : "",
        aliveCount,
        tieDescribeHint,
        isTieCandidate,
        missingVotePlayers,
        offlineMissingCount
      });

      // 离开投票阶段时，清空本地已投态，避免"再来一局/下一回合"残留
      if (phase !== "voting") {
        this._cancelVotePending = false;
        this._suppressServerVoteUntil = 0;
        this.setData({
          hasVoted: false,
          myVoteTargetId: null
        });
      }

      if (
        game.tieAdvanceNoticeAt &&
        game.tieAdvanceNoticeAt !== this._lastTieAdvanceNoticeAt
      ) {
        this._lastTieAdvanceNoticeAt = game.tieAdvanceNoticeAt;
        wx.showModal({
          title: "再次平票",
          content: "本轮无人出局，进入新一轮发言",
          showCancel: false
        });
      }

      this.syncVotingReadyCountdown(phase, game, prevPhase);

      // 投票超时自动仲裁：本地倒计时归零后触发 submitVote(timeout)，服务端按截止时间校验
      if (
        phase === "voting" &&
        typeof game.votingDeadlineAt === "number" &&
        game.votingDeadlineAt > 0
      ) {
        this.ensureVoteTimeoutWatch(game.votingDeadlineAt);
      } else {
        this.stopVoteTimeoutWatch();
      }

      try {
        const sp = await resolvePlayersAvatarUrls(speakingPlayers);
        const vt = await resolvePlayersAvatarUrls(voteTargets);
        this.setData({ speakingPlayers: sp, voteTargets: vt });
      } catch (e) {
        console.warn("头像解析失败", e);
      }

      this._lastPhase = phase;
      this._lastRound = Number(game.round || 1);
      this._lastGameId = game.gameId; // 记录 gameId
      this._lastGameWordsChangedAt = game.wordsChangedAt;
      this._lastVotingEpoch = game.votingEpoch;

      if (room.status === "finished" && !this.isTransitioning) {
        this.isTransitioning = true;
        // 游戏结束，彻底清除投票相关状态，避免"再来一局"时残留
        this._cancelVotePending = false;
        this._suppressServerVoteUntil = 0;
        app.globalData.lastResult = room.lastResult
          ? { ...room.lastResult, ownerId: room.ownerId || room.lastResult.ownerId }
          : null;
        this.stopCloudWatch();
        if (this.pollingTimer) {
          clearInterval(this.pollingTimer);
          this.pollingTimer = null;
        }
        // 用 redirectTo 替换游戏页：结算后游戏页不再需要，避免返回键回到“已结束的旧牌局页”
        wx.redirectTo({ url: `/pages/result/result?roomId=${this.data.roomId}` });
      }
    } else {
      // 游戏被重置/尚未开局：回到对应页面，避免停留在空白游戏页
      if (!this.isTransitioning) {
        if (room.status === "finished") {
          this.isTransitioning = true;
          this.stopCloudWatch();
          app.globalData.lastResult = room.lastResult
            ? { ...room.lastResult, ownerId: room.ownerId || room.lastResult.ownerId }
            : null;
          wx.reLaunch({ url: `/pages/result/result?roomId=${this.data.roomId}` });
          return;
        }
        if (room.status === "waiting") {
          this.isTransitioning = true;
          this.stopCloudWatch();
          wx.reLaunch({ url: `/pages/room/room?roomId=${this.data.roomId}` });
          return;
        }
      }
      this._lastPhase = undefined;
      this._lastVotingReadyAt = null;
      this.stopCountdown();
      // 游戏数据被重置（如"再来一局"），清除所有投票相关状态
      this._cancelVotePending = false;
      this._suppressServerVoteUntil = 0;
      const isOwner = String(room.ownerId || "") === String(selfId || "");
      this.setData({
        isOwner,
        selfId,
        hasVoted: false,
        myVoteTargetId: null
      });
    }
  },

  syncVotingReadyCountdown(phase, game, prevPhase) {
    if (phase === "voting_ready") {
      const vrAt = game.votingReadyAt;
      if (vrAt != null && vrAt !== this._lastVotingReadyAt) {
        this._lastVotingReadyAt = vrAt;
        this._countdownVrAt = vrAt;
        // 始终从 05:00(300秒)开始显示，保持与猫王一致
        this.startCountdownWith(300);
      } else if (vrAt == null && prevPhase !== "voting_ready") {
        this.startCountdownWith(300);
      }
    } else {
      this._lastVotingReadyAt = null;
      this.stopCountdown();
    }
  },

  formatCountdown(totalSeconds) {
    const t = Math.max(0, Math.floor(totalSeconds));
    const min = Math.floor(t / 60);
    const sec = t % 60;
    return `${min.toString().padStart(2, "0")}:${sec.toString().padStart(2, "0")}`;
  },

  startCountdownWith(totalSeconds) {
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    const total = Math.max(0, Math.floor(totalSeconds));
    this.setData({
      showCountdown: true,
      countdownTotal: total,
      countdownText: this.formatCountdown(total)
    });
    this.countdownTimer = setInterval(() => {
      // 始终基于同一个 votingReadyAt 时间戳重算，避免不同终端的 setInterval 漂移
      if (this._countdownVrAt != null) {
        const elapsed = Math.floor((Date.now() - this._countdownVrAt) / 1000);
        const remaining = Math.max(0, 300 - elapsed);
        if (remaining <= 0) {
          this.stopCountdown();
          return;
        }
        this.setData({
          countdownTotal: remaining,
          countdownText: this.formatCountdown(remaining)
        });
        return;
      }

      // fallback：没有时间戳时才走本地递减逻辑
      if (this.data.countdownTotal <= 0) {
        this.stopCountdown();
        return;
      }
      const next = this.data.countdownTotal - 1;
      this.setData({
        countdownTotal: next,
        countdownText: this.formatCountdown(next)
      });
    }, 1000);
  },

  onToggleWord() {
    this.setData({ showWord: !this.data.showWord });
  },

  onSelectVote(e) {
    if (this.data.hasVoted || this.data.isTieCandidate || this._cancelVotePending) return;
    const targetId = e.currentTarget.dataset.id;

    if (this.data.isTieBreaker) {
      const ok = (this.data.tiePlayerIds || []).some((id) => String(id) === String(targetId));
      if (!ok) return;
    }

    this.setData({
      myVoteTargetId: targetId != null ? String(targetId) : null
    });
  },

  stopCountdown() {
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    this._countdownVrAt = null;
    this.setData({
      showCountdown: false,
      countdownTotal: 300,
      countdownText: "05:00"
    });
  },

  ensureVoteTimeoutWatch(deadline) {
    const d = Number(deadline) || 0;
    if (!d) {
      this.stopVoteTimeoutWatch();
      return;
    }
    if (this._voteDeadline === d && this._voteTimer) return;
    this.stopVoteTimeoutWatch();
    this._voteDeadline = d;
    const tick = () => {
      if (!this._voteDeadline) return;
      const remain = Math.max(0, Math.ceil((this._voteDeadline - Date.now()) / 1000));
      const text = this.formatCountdown(remain);
      if (this.data.voteCountdownText !== text) {
        this.setData({ voteCountdownText: text });
      }
      if (remain <= 0) {
        const now = Date.now();
        if (!this._lastTimeoutTryAt || now - this._lastTimeoutTryAt > 3000) {
          this._lastTimeoutTryAt = now;
          this.triggerVoteTimeout();
        }
      }
    };
    tick();
    this._voteTimer = setInterval(tick, 1000);
  },

  stopVoteTimeoutWatch() {
    if (this._voteTimer) {
      clearInterval(this._voteTimer);
      this._voteTimer = null;
    }
    this._voteDeadline = null;
    this._lastTimeoutTryAt = 0;
    if (this.data.voteCountdownText) {
      this.setData({ voteCountdownText: "" });
    }
  },

  async triggerVoteTimeout() {
    if (this._timeoutBusy) return;
    this._timeoutBusy = true;
    try {
      await wx.cloud.callFunction({
        name: "submitVote",
        data: { roomId: this.data.roomId, timeout: true }
      });
      if (this._roomDocId) this.fetchGameOnce(this._roomDocId);
    } catch (e) {
      console.warn("vote timeout auto settle failed", e);
    } finally {
      this._timeoutBusy = false;
    }
  },

  async onReadyToVote() {
    console.log('触发开启投票准备...');
    await this.updatePhase('voting_ready');
  },

  async onStartVote() {
    console.log('触发正式投票...');
    await this.updatePhase('voting');
  },

  async updatePhase(phase) {
    if (this._phaseBusy) return;
    this._phaseBusy = true;
    console.log("正在请求更新阶段:", phase, "房间ID:", this.data.roomId);
    // 猫王判定以云端为准；若本地 isOwner 尚未刷出，仍尝试调用（云函数校验 OPENID）
    wx.showLoading({ title: "处理中..." });
    try {
      await app.getOpenid();
      const res = await wx.cloud.callFunction({
        name: "updateGamePhase",
        data: { roomId: String(this.data.roomId), phase }
      });
      const r = res && res.result;
      if (r && r.success === false) {
        wx.showToast({ title: (r && r.message) || "仅猫王可操作", icon: "none" });
        if (r.error === "invalid_phase" && this._roomDocId) {
          this.fetchGameOnce(this._roomDocId);
        }
        return;
      }
      if (this._roomDocId) {
        this.fetchGameOnce(this._roomDocId);
      }
    } catch (e) {
      console.error("更新阶段请求失败:", e);
      wx.showToast({ title: "操作失败", icon: "none" });
    } finally {
      this._phaseBusy = false;
      wx.hideLoading();
    }
  },

  async onChangeWords() {
    wx.showModal({
      title: "提议换词",
      content: "确定要重新分配全员身份与词语吗？",
      success: async (res) => {
        if (res.confirm) {
          wx.showLoading({ title: '正在重新分配...' });
          try {
            const res = await wx.cloud.callFunction({
              name: 'changeWords',
              data: { 
                roomId: this.data.roomId,
                userId: app.globalData.userId
              }
            });
            const r = res && res.result;
            if (r && r.success === false) {
              wx.hideLoading();
              wx.showToast({ title: r.message || '操作失败', icon: 'none' });
              return;
            }
            wx.hideLoading();
            if (this._roomDocId) this.fetchGameOnce(this._roomDocId);
          } catch (e) {
            wx.hideLoading();
            console.error('Change words error:', e);
            wx.showToast({ title: '操作失败', icon: 'none' });
          }
        }
      }
    });
  },

  async onSubmitVote() {
    if (this.data.hasVoted || this.data.isTieCandidate || !this.data.myVoteTargetId || this._cancelVotePending) return;

    wx.showLoading({ title: "投票中..." });
    try {
      const res = await wx.cloud.callFunction({
        name: "submitVote",
        data: {
          roomId: this.data.roomId,
          targetId: this.data.myVoteTargetId
        }
      });
      wx.hideLoading();
      const r = res && res.result;
      if (r && r.success === false) {
        if (r.error === "invalid_phase" || r.error === "conflict") {
          if (this._roomDocId) this.fetchGameOnce(this._roomDocId);
          return;
        }
        wx.showToast({ title: (r && r.message) || "无法投票", icon: "none" });
        return;
      }
      this.setData({ hasVoted: true });
      if (this._roomDocId) this.fetchGameOnce(this._roomDocId);
    } catch (e) {
      wx.hideLoading();
      console.error("Submit vote error:", e);
      wx.showToast({ title: "提交失败", icon: "none" });
    }
  },

  async onNextRound() {
    if (!this.data.isOwner) return;
    if (this._nextRoundBusy) return;
    this._nextRoundBusy = true;
    wx.showLoading({ title: '开启下轮...' });
    try {
      const res = await wx.cloud.callFunction({
        name: 'nextRound',
        data: { roomId: this.data.roomId }
      });
      const r = res && res.result;
      if (r && r.success === false) {
        wx.showToast({ title: r.message || '操作失败', icon: 'none' });
        return;
      }
      if (this._roomDocId) this.fetchGameOnce(this._roomDocId);
    } catch (e) {
      wx.showToast({ title: '操作失败', icon: 'none' });
    } finally {
      wx.hideLoading();
      this._nextRoundBusy = false;
    }
  },

  // 猫王兜底：有人掉线未投票时，可按当前已投票直接结算，避免整局卡死
  onForceFinishVote() {
    if (!this.data.isOwner || this._forceVoteBusy) return;
    wx.showModal({
      title: "结束投票",
      content: "将跳过尚未投票的玩家，按当前已投票直接结算，确定吗？",
      success: async (r) => {
        if (!r.confirm) return;
        this._forceVoteBusy = true;
        wx.showLoading({ title: "结算中..." });
        try {
          await app.getOpenid();
          const res = await wx.cloud.callFunction({
            name: "submitVote",
            data: { roomId: this.data.roomId, force: true }
          });
          const rr = res && res.result;
          if (rr && rr.success === false) {
            wx.showToast({ title: rr.message || "无法结束投票", icon: "none" });
            return;
          }
          if (this._roomDocId) this.fetchGameOnce(this._roomDocId);
        } catch (e) {
          console.error("Force finish vote error:", e);
          wx.showToast({ title: "操作失败", icon: "none" });
        } finally {
          wx.hideLoading();
          this._forceVoteBusy = false;
        }
      }
    });
  },

  async onCancelVote() {
    if (!this.data.hasVoted) return;
    // 撤回后开启长时间抑制服务端旧快照回灌，直到探测到服务器 votes 已清空
    this._cancelVotePending = true;
    this._suppressServerVoteUntil = Date.now() + 10000; // 设一个较大上限 10s
    this.setData({ hasVoted: false, myVoteTargetId: null });

    wx.showLoading({ title: "撤销投票中..." });
    try {
      await app.getOpenid();
      const res = await wx.cloud.callFunction({
        name: "cancelVote",
        data: {
          roomId: this.data.roomId,
          docId: this._roomDocId || ""
        }
      });
      const r = res && res.result;
      if (r && r.success === false) {
        // 如果失败，要回滚抑制状态并刷新真实数据
        this._cancelVotePending = false;
        this._suppressServerVoteUntil = 0;
        const msg = String((r.message || r.msg) || "");
        if (this._roomDocId) this.fetchGameOnce(this._roomDocId);
        const title = msg && msg.indexOf("候选人无法撤回") !== -1 ? msg : "无法撤销";
        wx.showToast({ title, icon: "none" });
        return;
      }
      // 成功后立即补拉一次，由 handleGameUpdate 探测到 votes[selfId] === null 后清除 _cancelVotePending
      if (this._roomDocId) this.fetchGameOnce(this._roomDocId);
    } catch (e) {
      console.error("Cancel vote error:", e);
      this._cancelVotePending = false;
      this._suppressServerVoteUntil = 0;
      if (this._roomDocId) this.fetchGameOnce(this._roomDocId);
      wx.showToast({ title: "网络异常，请重试", icon: "none" });
    } finally {
      wx.hideLoading();
    }
  },
});

