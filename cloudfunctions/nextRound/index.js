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
  let queryRes = await db.collection('rooms').where({ roomId: String(roomId) }).get()
  if (!queryRes.data || queryRes.data.length === 0) {
    const n = parseInt(roomId, 10)
    if (!isNaN(n)) queryRes = await db.collection('rooms').where({ roomId: n }).get()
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
  const room = await resolveRoomDoc(roomId)
  if (!room) throw new Error(`未找到房间: ${roomId}`)
  if (String(room.ownerId) !== String(openid)) return { success: false, error: 'only_owner', message: '仅猫王可开启下一轮' }
  if (room.status !== 'playing' || !room.game) return { success: false, error: 'invalid_status', message: '当前状态不可操作' }
  if (room.game.phase !== 'reveal') return { success: false, error: 'invalid_phase', message: '仅揭晓阶段可开启下一轮' }

  const aliveIds = room.game.players.filter((p) => p.alive).map((p) => p.userId)
  const newSpeakingOrder = aliveIds.sort(() => Math.random() - 0.5)
  const currentRound = Number(room.game.round || 1)

  await db.collection('rooms').doc(room._id).update({
    data: {
      'game.phase': 'describe',
      'game.votes': setVal({}), // 必须整体替换，否则云端按路径更新无法清空旧票
      'game.lastVotedPlayer': null,
      'game.speakingOrder': setVal(newSpeakingOrder),
      'game.isTieBreaker': false,
      'game.tiePlayerIds': setVal([]),
      'game.tieAdvanceNoticeAt': null,
      'game.votingDeadlineAt': null,
      'game.round': currentRound + 1,
      'game.votingEpoch': Date.now(),
      lastActiveTime: db.serverDate()
    }
  })
  return { success: true }
}
