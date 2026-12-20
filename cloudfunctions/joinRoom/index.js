const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

async function resolveRoomDoc(roomId) {
  try {
    const docRes = await db.collection('rooms').doc(roomId).get()
    if (docRes.data) return docRes.data
  } catch (e) {}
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
  const userInfo = event.userInfo || {}
  const openid = cloud.getWXContext().OPENID
  const selfId = openid || event.selfId

  if (!roomId || !selfId) return { success: false, error: '参数缺失' }

  try {
    const room = await resolveRoomDoc(roomId)
    if (!room) throw new Error(`未找到房间: ${roomId}`)
    
    // 检查房间是否过期（2小时未活跃）
    const ROOM_EXPIRE_TIME = 2 * 60 * 60 * 1000
    const now = Date.now()
    const lastActive = room.lastActiveTime ? new Date(room.lastActiveTime).getTime() : 0
    if (lastActive && (now - lastActive) > ROOM_EXPIRE_TIME) {
      // 房间已过期，自动删除
      await db.collection('rooms').doc(room._id).remove()
      throw new Error('房间已过期，请创建新房间')
    }
    
    const docId = room._id
    const players = room.players || []
    const gamePlayers =
      room.game && Array.isArray(room.game.players) ? room.game.players : []
    const inGame = room.status === 'playing' || room.status === 'finished'

    const playerIndex = players.findIndex((p) => String(p.userId) === String(selfId))
    const gameIndex = gamePlayers.findIndex((p) => String(p.userId) === String(selfId))

    // 同步当前对局中的昵称/头像；若此前是因“离开”被标记出局，重连时恢复存活
    const buildGameSyncUpdates = () => {
      const updates = {}
      if (gameIndex > -1) {
        if (userInfo.nickName) {
          updates[`game.players.${gameIndex}.nickName`] = userInfo.nickName
        }
        if (userInfo.avatarUrl) {
          updates[`game.players.${gameIndex}.avatarUrl`] = userInfo.avatarUrl
        }
        if (gamePlayers[gameIndex].leftAt) {
          updates[`game.players.${gameIndex}.alive`] = true
          updates[`game.players.${gameIndex}.leftAt`] = _.remove()
        }
      }
      return updates
    }

    if (playerIndex > -1) {
      const updateKey = `players.${playerIndex}`
      const updateData = {
        [`${updateKey}.nickName`]: userInfo.nickName || players[playerIndex].nickName,
        [`${updateKey}.avatarUrl`]: userInfo.avatarUrl || players[playerIndex].avatarUrl,
        ...buildGameSyncUpdates(),
        lastActiveTime: db.serverDate()
      }
      // 等待阶段归位：玩家已在线返回房间，强制置为“已准备”，
      // 避免残留的未准备状态持续导致猫王无法开局。
      if (room.status === 'waiting' && players[playerIndex].ready !== true) {
        updateData[`${updateKey}.ready`] = true
      }
      return await db.collection('rooms').doc(docId).update({ data: updateData })
    }

    // 掉线重连：已被移出房间名单，但仍在当前对局中（游戏进行中/结算等待期），
    // 允许直接归位继续参与，无需等房间回到 waiting
    if (gameIndex > -1 && inGame) {
      return await db.collection('rooms').doc(docId).update({
        data: {
          players: _.push({
            userId: selfId,
            nickName:
              userInfo.nickName ||
              gamePlayers[gameIndex].nickName ||
              `流浪猫${Math.floor(100 + Math.random() * 900)}`,
            avatarUrl: userInfo.avatarUrl || gamePlayers[gameIndex].avatarUrl || '',
            ready: true,
            isOwner: false
          }),
          ...buildGameSyncUpdates(),
          lastActiveTime: db.serverDate()
        }
      })
    }

    if (room.status !== 'waiting') {
      throw new Error('游戏已开始或已结束')
    }

    if (players.length >= room.maxPlayers) {
      throw new Error('房间已满')
    }

    return await db.collection('rooms').doc(docId).update({
      data: {
        players: _.push({
          userId: selfId,
          nickName: userInfo.nickName || `流浪猫${Math.floor(100 + Math.random() * 900)}`,
          avatarUrl: userInfo.avatarUrl || '',
          ready: true, // 加入即准备
          isOwner: false
        }),
        lastActiveTime: db.serverDate()
      }
    })
  } catch (e) {
    return { success: false, error: e.message }
  }
}
