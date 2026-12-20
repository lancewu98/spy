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
  const { revealRole } = event
  const openid = cloud.getWXContext().OPENID

  const room = await resolveRoomDoc(roomId)
  if (!room) throw new Error(`未找到房间: ${roomId}`)
  if (String(room.ownerId) !== String(openid)) {
    return { success: false, error: 'only_owner', message: '仅猫王可开局' }
  }
  if (room.status !== 'waiting') {
    return { success: false, error: 'invalid_status', message: '当前状态不可开局' }
  }

  const docId = room._id
  const rawPlayers = room.players || []
  // 等待阶段兜底：剔除缺 userId 的脏条目并按 userId 去重（多为并发写入产生的幽灵/重复记录），
  // 保证开局不会被这类条目卡住或产生重复玩家。真实玩家即便 ready 字段异常也照常参与，
  // 避免因为“未准备”而把在线玩家误踢出本局。
  const seenIds = new Set()
  const players = []
  rawPlayers.forEach((p) => {
    if (!p || !p.userId) return
    const uid = String(p.userId)
    if (seenIds.has(uid)) return
    seenIds.add(uid)
    players.push(p)
  })
  if (players.length === 0) {
    return { success: false, error: 'no_players', message: '房间内没有可开局的玩家' }
  }
  if (players.length !== rawPlayers.length) {
    await db.collection('rooms').doc(docId).update({
      data: { players, lastActiveTime: db.serverDate() }
    })
  }

  const { data: wordPairs } = await db.collection('words').limit(1000).get()
  if (!wordPairs || wordPairs.length === 0) throw new Error('云端词库尚未初始化，请联系房主先登录一次小程序')

  const playersCount = players.length
  const maxPlayers = room.maxPlayers || playersCount
  let undercoverCount = 1
  if (maxPlayers >= 6 && maxPlayers < 10) undercoverCount = 2
  else if (maxPlayers >= 10) undercoverCount = 3
  if (undercoverCount >= playersCount) undercoverCount = Math.max(1, Math.floor(playersCount / 2))

  const undercoverIndexes = []
  while (undercoverIndexes.length < undercoverCount) {
    const idx = Math.floor(Math.random() * playersCount)
    if (!undercoverIndexes.includes(idx)) undercoverIndexes.push(idx)
  }

  const pair = wordPairs[Math.floor(Math.random() * wordPairs.length)]
  const gamePlayers = players.map((p, index) => ({
    ...p,
    role: undercoverIndexes.includes(index) ? 'spy' : 'loyalist',
    word: undercoverIndexes.includes(index) ? pair.undercover : pair.civilian,
    alive: true
  }))

  const speakingOrder = gamePlayers.map((p) => p.userId).sort(() => Math.random() - 0.5)
  const now = Date.now()
  // 完整重置本局全部状态字段，保证“再来一局”后的首局与新建房间首局流程完全一致
  const game = {
    gameId: `g_${now}`,
    round: 1,
    phase: 'describe',
    players: gamePlayers,
    votes: {},
    speakingOrder,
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
    revealRole: !!revealRole,
    revealOnElim: true,
    undercoverCount,
    wordsChangedAt: now,
    lastChanger: '系统'
  }

  await db.collection('rooms').doc(docId).update({
    data: {
      status: 'playing',
      game: setVal(game),
      lastResult: setVal({}),
      lastActiveTime: db.serverDate()
    }
  })
  return { success: true }
}
