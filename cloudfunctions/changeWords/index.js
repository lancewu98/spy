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
  if (queryRes.data && queryRes.data.length > 0) return queryRes.data[0]
  return null
}

exports.main = async (event, context) => {
  const roomId = event.roomId ? String(event.roomId) : ''
  const openid = cloud.getWXContext().OPENID

  const room = await resolveRoomDoc(roomId)
  if (!room) throw new Error(`未找到房间: ${roomId}`)
  if (room.status !== 'playing' || !room.game) {
    return { success: false, error: 'invalid_status', message: '当前状态不可换词' }
  }
  if (room.game.phase !== 'describe') {
    return { success: false, error: 'invalid_phase', message: '仅发言阶段可换词' }
  }
  // 平票再发言阶段不允许换词（避免规则被绕过）
  if (room.game.isTieBreaker) {
    return { success: false, error: 'invalid_phase', message: '平票再投阶段不可换词' }
  }

  const { data: wordPairs } = await db.collection('words').limit(1000).get()
  if (!wordPairs || wordPairs.length === 0) throw new Error('云端词库尚未初始化')

  const players = room.game.players || []
  const alivePlayers = players.filter((p) => p.alive)
  const callerPlayer = players.find((p) => String(p.userId) === String(openid))
  if (!callerPlayer) {
    return { success: false, error: 'not_in_room', message: '你不在本房间中' }
  }
  if (!callerPlayer.alive) {
    return { success: false, error: 'dead_player', message: '出局玩家不可换词' }
  }
  const count = alivePlayers.length
  let undercoverCount = 1
  if (count >= 6 && count < 10) undercoverCount = 2
  else if (count >= 10) undercoverCount = 3
  if (undercoverCount >= count) undercoverCount = Math.max(1, Math.floor(count / 2))

  const undercoverIndexes = []
  while (undercoverIndexes.length < undercoverCount) {
    const idx = Math.floor(Math.random() * count)
    if (!undercoverIndexes.includes(idx)) undercoverIndexes.push(idx)
  }

  const pair = wordPairs[Math.floor(Math.random() * wordPairs.length)]
  const aliveIdToRole = {}
  alivePlayers.forEach((p, i) => {
    aliveIdToRole[String(p.userId)] = undercoverIndexes.includes(i) ? 'spy' : 'loyalist'
  })

  const nextPlayers = players.map((p) => {
    if (!p.alive) return p
    const role = aliveIdToRole[String(p.userId)] || 'loyalist'
    return {
      ...p,
      role,
      word: role === 'spy' ? pair.undercover : pair.civilian
    }
  })

  const speakingOrder = alivePlayers.map((p) => p.userId).sort(() => Math.random() - 0.5)

  await db.collection('rooms').doc(room._id).update({
    data: {
      'game.players': setVal(nextPlayers),
      'game.speakingOrder': setVal(speakingOrder),
      'game.wordsChangedAt': Date.now(),
      'game.lastChanger': callerPlayer.nickName || '某玩家',
      lastActiveTime: db.serverDate()
    }
  })

  return { success: true }
}
