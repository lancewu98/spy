const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const setVal = (v) => (typeof _.set === 'function' ? _.set(v) : v)

function buildResultFromGame(game, winner, reason, ownerId) {
  return {
    winner,
    reason,
    ownerId,
    players: (game.players || []).map((p) => ({
      userId: p.userId,
      nickName: p.nickName,
      role: p.role,
      word: p.word,
      alive: p.alive,
      avatarUrl: p.avatarUrl
    }))
  }
}

function judgeWinner(game) {
  const alive = (game.players || []).filter((p) => p.alive)
  const aliveUC = alive.filter((p) => p.role === 'spy')
  const aliveCV = alive.filter((p) => p.role === 'loyalist')
  if (aliveUC.length === 0) return { winner: 'civilians', reason: 'all_undercover_found' }
  if (aliveUC.length >= aliveCV.length) return { winner: 'undercover', reason: 'undercover_not_found' }
  if (alive.length === 2) return { winner: aliveUC.length > 0 ? 'undercover' : 'civilians', reason: 'only_two_players' }
  return null
}

async function resolveRoomDoc(roomId) {
  try {
    const docRes = await db.collection('rooms').doc(roomId).get()
    if (docRes.data) return docRes.data
  } catch (e) {}
  let queryRes = await db.collection('rooms').where({ roomId: roomId }).get()
  if (!queryRes.data || queryRes.data.length === 0) {
    const n = parseInt(roomId, 10)
    if (!isNaN(n)) queryRes = await db.collection('rooms').where({ roomId: n }).get()
  }
  if (queryRes.data && queryRes.data.length > 0) return queryRes.data[0]
  return null
}

async function removePresence(roomId, userId) {
  try {
    await db.collection('presence').doc(`${roomId}_${userId}`).remove()
  } catch (e) {}
}

exports.main = async (event, context) => {
  const roomId = event.roomId ? String(event.roomId) : ''
  const callerId = cloud.getWXContext().OPENID || event.userId
  if (!roomId || !callerId) return { success: false, msg: 'Missing parameters' }

  try {
    const room = await resolveRoomDoc(roomId)
    if (!room) {
      await removePresence(roomId, callerId)
      return { success: true, msg: 'Room already gone' }
    }
    // 等待房页退出只允许移除等待中的玩家，避免与开局瞬间竞态把对局玩家误判出局
    if (event.onlyWaiting && room.status !== 'waiting') {
      return { success: true, skipped: true, msg: 'Room is not waiting' }
    }

    const docId = room._id
    const updatedPlayers = (room.players || []).filter((p) => String(p.userId) !== String(callerId))

    if (updatedPlayers.length === 0) {
      await db.collection('rooms').doc(docId).remove()
      await removePresence(roomId, callerId)
      return { success: true, msg: 'Room deleted' }
    }

    let newOwnerId = room.ownerId
    const ownerLeft = String(room.ownerId) === String(callerId)
    if (ownerLeft) {
      newOwnerId = updatedPlayers[0].userId
      updatedPlayers.forEach((p, i) => { p.isOwner = i === 0 })
    }

    const updateData = { players: setVal(updatedPlayers), ownerId: newOwnerId, lastActiveTime: db.serverDate() }

    // 结算页期间猫王离开：同步结算数据里的猫王，保证新猫王在各端都能看到“再来一局”
    if (ownerLeft && room.lastResult) {
      updateData['lastResult.ownerId'] = newOwnerId
    }

    if (room.status === 'playing' && room.game && Array.isArray(room.game.players)) {
      const leftAt = Date.now()
      const gamePlayers = room.game.players.map((p) =>
        String(p.userId) === String(callerId) ? { ...p, alive: false, leftAt } : p
      )
      updateData['game.players'] = setVal(gamePlayers)

      const nextGame = { ...room.game, players: gamePlayers }
      const judged = judgeWinner(nextGame)
      if (judged) {
        updateData.status = 'finished'
        updateData.lastResult = buildResultFromGame(nextGame, judged.winner, judged.reason, newOwnerId)
      }
    }

    await db.collection('rooms').doc(docId).update({ data: updateData })
    await removePresence(roomId, callerId)
    return { success: true, msg: 'Player removed' }
  } catch (e) {
    return { success: false, msg: e.message }
  }
}
