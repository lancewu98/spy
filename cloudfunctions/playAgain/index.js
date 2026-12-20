const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const setVal = (v) => (typeof _.set === 'function' ? _.set(v) : v)

async function resolveRoomDoc(roomId) {
  try {
    const docRes = await db.collection('rooms').doc(roomId).get()
    if (docRes.data) return docRes.data
  } catch (e) {}
  let queryRes = await db.collection('rooms').where({ roomId: roomId }).get()
  if (!queryRes.data || queryRes.data.length === 0) {
    const numericId = parseInt(roomId, 10)
    if (!isNaN(numericId)) queryRes = await db.collection('rooms').where({ roomId: numericId }).get()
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
  const openid = cloud.getWXContext().OPENID
  if (!roomId) throw new Error('房间ID缺失')

  const room = await resolveRoomDoc(roomId)
  if (!room) throw new Error(`未找到房间: ${roomId}`)
  if (String(room.ownerId) !== String(openid)) return { success: false, error: 'only_owner', message: '仅猫王可重开' }
  if (room.status !== 'finished') return { success: false, error: 'invalid_status', message: '仅结算后可重开' }

  // 回到等待房：剔除脏条目（缺 userId）并按 userId 去重，所有人重置为“已准备”，
  // 保证猫王“再来一局”后全员直接处于可开局状态，且与首次进房表现一致。
  const seen = new Set()
  const resetPlayers = []
  ;(room.players || []).forEach((p) => {
    if (!p || !p.userId) return
    const uid = String(p.userId)
    if (seen.has(uid)) return
    seen.add(uid)
    resetPlayers.push({
      ...p,
      userId: p.userId,
      ready: true,
      isOwner: uid === String(room.ownerId)
    })
  })
  if (resetPlayers.length === 0) {
    return { success: false, error: 'no_players', message: '房间内没有玩家' }
  }
  const now = Date.now()
  await db.collection('rooms').doc(room._id).update({
    data: {
      status: 'waiting',
      // 彻底清空上一局残留的投票/阶段/平票/倒计时/淘汰结果等全部状态，
      // 字段与首次 createRoom + startGame 前置状态保持一致，避免下一局串入旧数据。
      game: setVal({
        gameId: `game_${now}`,
        round: 1,
        phase: null,
        players: [],
        votes: {},
        speakingOrder: [],
        isTieBreaker: false,
        tiePlayerIds: [],
        votingEpoch: 0,
        votingReadyAt: null,
        votingStartedAt: null,
        votingDeadlineAt: null,
        voteResetAt: null,
        lastVotedPlayer: null,
        tieAdvanceNoticeAt: null,
        rev: 0,
        revealRole: !!room.revealRole,
        revealOnElim: true,
        undercoverCount: 0,
        lastChanger: '',
        wordsChangedAt: now // 强制重置词组变更时间戳，确保客户端识别新局
      }),
      players: setVal(resetPlayers),
      lastResult: setVal({}),
      messages: setVal([]),
      lastActiveTime: db.serverDate()
    }
  })
  return { success: true }
}
