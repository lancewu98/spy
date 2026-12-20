const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const setVal = (v) => (typeof _.set === 'function' ? _.set(v) : v)

const MAX_CAS_RETRIES = 8

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function resolveRoomDoc(roomId, clientDocId) {
  if (clientDocId) {
    try {
      const byId = await db.collection('rooms').doc(clientDocId).get()
      if (byId.data) return byId.data
    } catch (e) {}
  }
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

function normalizeId(id) {
  return id != null ? String(id) : ''
}

exports.main = async (event, context) => {
  try {
    const roomId = event.roomId ? String(event.roomId) : ''
    const clientDocId = event.docId ? String(event.docId) : ''
    const openid = cloud.getWXContext().OPENID
    const voterNorm = normalizeId(openid || event.selfId)

    if (!roomId || !voterNorm) {
      return { success: false, message: '参数缺失' }
    }

    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      const room = await resolveRoomDoc(roomId, clientDocId)
      if (!room) return { success: false, message: `未找到房间: ${roomId}` }

      if (room.status !== 'playing' || !room.game || room.game.phase !== 'voting') {
        return { success: false, message: '当前不在投票阶段' }
      }

      const docId = room._id || clientDocId || roomId
      const game = room.game || {}
      // 投票资格以 game.players 为准；同时兼容 room.players，
      // 避免重连/再来一局后玩家名单短暂不同步导致撤销投票被误判为“非房间成员”而无反应
      const inRoom = (room.players || []).some(
        (p) => normalizeId(p.userId) === voterNorm
      )
      const inGame = (game.players || []).some(
        (p) => normalizeId(p.userId) === voterNorm
      )
      if (!inRoom && !inGame) {
        return { success: false, message: '非房间成员不可操作' }
      }
      const tieIds = (game.tiePlayerIds || []).map(normalizeId)
      const isTieBreaker = !!game.isTieBreaker && tieIds.length > 0

      if (isTieBreaker && tieIds.includes(voterNorm)) {
        return { success: false, message: '候选人无法撤回投票' }
      }

      // 与 submitVote 共用 game.rev 乐观锁：读取最新票箱后移除自己的票，
      // 仅当版本/阶段/投票轮次未变化时写回并推进 rev，避免并发提交把已撤回的票覆盖回来
      const votes = { ...(game.votes || {}) }
      let removed = false
      Object.keys(votes).forEach((key) => {
        if (normalizeId(key) === voterNorm) {
          delete votes[key]
          removed = true
        }
      })

      const where = {
        _id: docId,
        status: 'playing',
        'game.phase': 'voting'
      }
      where['game.rev'] = typeof game.rev === 'number' ? game.rev : _.exists(false)
      if (game.votingEpoch != null) {
        where['game.votingEpoch'] = game.votingEpoch
      }

      const res = await db.collection('rooms').where(where).update({
        data: {
          'game.votes': setVal(votes),
          'game.rev': (Number(game.rev) || 0) + 1,
          lastActiveTime: db.serverDate()
        }
      })

      if (res && res.stats && res.stats.updated === 1) {
        return { success: true, removed }
      }

      // 与提交投票并发冲突，短暂退避后基于新快照重试
      await sleep(20 + Math.floor(Math.random() * 40))
    }

    return { success: false, message: '操作冲突，请重试' }
  } catch (e) {
    console.error('cancelVote', e)
    return { success: false, message: e.message || '取消失败' }
  }
}
