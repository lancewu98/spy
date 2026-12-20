const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const setVal = (v) => (typeof _.set === 'function' ? _.set(v) : v)

// 投票阶段超时时间：超时后任意在线端触发 submitVote(timeout) 即可按当前有效票自动仲裁
const VOTE_TIMEOUT_MS = 120 * 1000

async function resolveRoomDoc(roomId) {
  try {
    const docRes = await db.collection('rooms').doc(roomId).get()
    if (docRes.data) return docRes.data
  } catch (e) {
    // ignore
  }
  let queryRes = await db.collection('rooms').where({ roomId: roomId }).get()
  if (!queryRes.data || queryRes.data.length === 0) {
    const numericId = parseInt(roomId, 10)
    if (!isNaN(numericId)) {
      queryRes = await db.collection('rooms').where({ roomId: numericId }).get()
    }
  }
  if (queryRes.data && queryRes.data.length > 0) {
    let best = null
    let bestScore = -Infinity
    queryRes.data.forEach((d) => {
      const wordsAt =
        d && d.game && typeof d.game.wordsChangedAt === 'number'
          ? d.game.wordsChangedAt
          : 0
      const statusBonus = d && d.status === 'playing' ? 1e15 : 0
      const score = statusBonus + wordsAt
      if (score > bestScore) {
        bestScore = score
        best = d
      }
    })
    return best
  }
  return null
}

exports.main = async (event, context) => {
  const roomId = event.roomId ? String(event.roomId) : ''
  const { phase } = event
  const openid = cloud.getWXContext().OPENID

  console.log('云函数 updateGamePhase 触发:', { roomId, phase, openid })

  const room = await resolveRoomDoc(roomId)
  if (!room) {
    throw new Error(`未找到房间: ${roomId}`)
  }

  const docId = room._id
  const ownerId = room.ownerId
  if (String(ownerId || '') !== String(openid || '')) {
    console.warn('非猫王尝试改阶段:', { ownerId, openid })
    return { success: false, error: 'only_owner', message: '仅猫王可操作' }
  }

  if (room.status !== 'playing' || !room.game) {
    return { success: false, error: 'invalid_status', message: '当前状态不可操作' }
  }
  if (phase !== 'voting_ready' && phase !== 'voting') {
    return { success: false, error: 'invalid_phase', message: '不支持的阶段' }
  }

  const currentPhase = room.game.phase
  // 幂等：重复点击同一阶段不重置倒计时/票箱
  if (currentPhase === phase) {
    return { success: true, updated: 0, docId, phase }
  }
  if (phase === 'voting_ready' && currentPhase !== 'describe') {
    return { success: false, error: 'invalid_phase', message: '仅发言阶段可进入准备投票' }
  }
  if (phase === 'voting' && currentPhase !== 'describe' && currentPhase !== 'voting_ready') {
    return { success: false, error: 'invalid_phase', message: '当前阶段不可进入投票' }
  }

  // 平票再投兜底：若存活玩家全部都是平票候选人（没有任何有资格投票的人），
  // 继续进入投票只会卡死；直接按“再次平票”处理，无人出局并进入下一轮发言。
  if (phase === 'voting' && room.game.isTieBreaker) {
    const tieIdSet = new Set((room.game.tiePlayerIds || []).map((id) => String(id)))
    const alivePlayers = (room.game.players || []).filter((p) => p.alive)
    const eligibleVoters = alivePlayers.filter((p) => !tieIdSet.has(String(p.userId)))
    if (tieIdSet.size > 0 && eligibleVoters.length === 0) {
      const aliveIds = alivePlayers.map((p) => p.userId)
      const newOrder = [...aliveIds].sort(() => Math.random() - 0.5)
      await db.collection('rooms').doc(docId).update({
        data: {
          'game.phase': 'describe',
          'game.isTieBreaker': false,
          'game.tiePlayerIds': setVal([]),
          'game.votes': setVal({}),
          'game.lastVotedPlayer': null,
          'game.speakingOrder': setVal(newOrder),
          'game.round': Number(room.game.round || 1) + 1,
          'game.tieAdvanceNoticeAt': Date.now(),
          'game.votingDeadlineAt': null,
          'game.votingReadyAt': null,
          lastActiveTime: db.serverDate()
        }
      })
      return { success: true, updated: 1, docId, phase: 'describe', autoAdvanced: true }
    }
  }

  const updateData = { 'game.phase': phase }

  // 准备投票阶段开始时间戳，供全员本地对齐 5 分钟讨论倒计时
  if (phase === 'voting_ready') {
    updateData['game.votingReadyAt'] = Date.now()
    updateData['game.tieAdvanceNoticeAt'] = null
  }

  if (phase === 'voting') {
    // 服务器侧硬清理：每次进入投票阶段都清空旧票/上一轮淘汰结果，并写入超时截止时间
    // 注意必须用 _.set 整体替换 votes，普通对象更新会被云端按路径展开，无法删除旧票键
    const now = Date.now()
    updateData['game.votes'] = setVal({})
    updateData['game.lastVotedPlayer'] = null
    updateData['game.votingEpoch'] = now
    updateData['game.voteResetAt'] = now
    updateData['game.votingStartedAt'] = now
    updateData['game.votingDeadlineAt'] = now + VOTE_TIMEOUT_MS
    updateData['game.tieAdvanceNoticeAt'] = null
    updateData['game.rev'] = 0
  } else {
    // 离开投票阶段即清空截止时间
    updateData['game.votingDeadlineAt'] = null
  }

  // 修复：进入揭晓阶段或一局结束时，确保投票记录被彻底清空（备份已存在 lastVotedPlayer 中）
  if (phase === 'reveal') {
    updateData['game.votes'] = {}
  }

  console.log('正在执行数据库更新:', { docId, updateData })

  updateData.lastActiveTime = db.serverDate()

  const result = await db.collection('rooms').doc(docId).update({
    data: updateData
  })

  return {
    success: true,
    updated: result.stats.updated,
    docId,
    phase
  }
}
