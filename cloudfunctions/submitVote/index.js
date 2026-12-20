const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const setVal = (v) => (typeof _.set === 'function' ? _.set(v) : v)

const MAX_CAS_RETRIES = 12

function normalizeId(id) {
  return id != null ? String(id) : ''
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sanitizeVotes(votesObj, eligibleVoterSet, allowedTargetSet) {
  const out = {}
  Object.keys(votesObj || {}).forEach((k) => {
    const voter = normalizeId(k)
    const target = normalizeId(votesObj[k])
    if (!eligibleVoterSet.has(voter)) return
    if (!target) return
    if (allowedTargetSet && !allowedTargetSet.has(target)) return
    out[voter] = target
  })
  return out
}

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

/**
 * 乐观锁更新：仅当房间仍处于 playing/voting 且投票轮次（votingEpoch）与本地读取一致、
 * game.rev 未被其他请求推进时才写入，写入成功同时把 game.rev +1。
 * 用于解决“最后两票并发提交”和“多端同时触发超时结算”导致的状态互相覆盖/重复结算。
 */
async function casUpdateVoting(docId, game, data) {
  const where = {
    _id: docId,
    status: 'playing',
    'game.phase': 'voting'
  }
  if (typeof game.rev === 'number') {
    where['game.rev'] = game.rev
  } else {
    // 兼容上线前已处于 voting 的旧房间（无 rev 字段）：用 exists(false) 保证首个并发请求也能串行化
    where['game.rev'] = _.exists(false)
  }
  if (game.votingEpoch != null) {
    where['game.votingEpoch'] = game.votingEpoch
  }
  const updateData = {}
  Object.keys(data || {}).forEach((k) => {
    const v = data[k]
    // 云端 update 会把普通对象按点路径展开：对 votes/lastVotedPlayer/lastResult 等
    // 必须使用 _.set 整体替换，否则旧键删不掉，且 lastVotedPlayer 为 null 时会报错
    updateData[k] = v && typeof v === 'object' ? setVal(v) : v
  })
  updateData['game.rev'] = (Number(game.rev) || 0) + 1
  updateData.lastActiveTime = db.serverDate()
  const res = await db.collection('rooms').where(where).update({ data: updateData })
  if (res && res.stats && res.stats.updated === 1) return true
  // 冲突时短暂退避，降低多人同时提交时的重试碰撞
  await sleep(20 + Math.floor(Math.random() * 40))
  return false
}

exports.main = async (event, context) => {
  const roomId = event.roomId ? String(event.roomId) : ''
  const force = !!event.force // 猫王“结束投票”：不写入新票，按当前有效票直接结算
  const timeout = !!event.timeout // 投票超时自动仲裁：任何在线端都可触发，服务端校验截止时间
  const { targetId } = event
  const voterId = cloud.getWXContext().OPENID || event.selfId
  const voterNorm = normalizeId(voterId)
  const targetNorm = normalizeId(targetId)

  if (!roomId) {
    return { success: false, error: 'invalid_params', message: '房间号缺失' }
  }
  if (!force && !timeout && !voterNorm) {
    return { success: false, error: 'invalid_user', message: '用户信息缺失' }
  }

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const room = await resolveRoomDoc(roomId)
    if (!room) throw new Error(`未找到房间: ${roomId}`)
    const docId = room._id
    const game = room.game || {}

    // 仅投票阶段可提交/结算，避免阶段切换瞬间的迟到请求污染下一阶段数据
    if (room.status !== 'playing' || game.phase !== 'voting') {
      return { success: false, error: 'invalid_phase', message: '当前不在投票阶段' }
    }

    if (force && String(room.ownerId || '') !== String(voterNorm || '')) {
      return { success: false, error: 'only_owner', message: '仅猫王可结束投票' }
    }

    if (timeout) {
      const deadline = Number(game.votingDeadlineAt || 0)
      if (!deadline || Date.now() < deadline) {
        return { success: false, error: 'not_timeout', message: '投票尚未超时' }
      }
    }

    const tieIds = (game.tiePlayerIds || []).map(normalizeId)
    const isTieBreaker = !!game.isTieBreaker && tieIds.length > 0

    const alivePlayers = (game.players || []).filter((p) => p.alive)
    const eligibleVoters = isTieBreaker
      ? alivePlayers.filter((p) => !tieIds.includes(normalizeId(p.userId)))
      : alivePlayers
    const eligibleIdSet = new Set(eligibleVoters.map((p) => normalizeId(p.userId)))
    const allowedTargetSet = isTieBreaker
      ? new Set(tieIds)
      : new Set(alivePlayers.map((p) => normalizeId(p.userId)))

    // 服务器侧硬清理：每次提交投票前先清除历史脏票/无效票
    const votes = { ...sanitizeVotes(game.votes || {}, eligibleIdSet, allowedTargetSet) }

    if (!force && !timeout) {
      if (!eligibleIdSet.has(voterNorm)) {
        return { success: false, error: 'not_eligible', message: '你当前没有投票资格' }
      }
      if (isTieBreaker && tieIds.includes(voterNorm)) {
        return { success: false, error: 'candidate_cannot_vote', message: '候选人不可参与投票' }
      }
      if (!allowedTargetSet.has(targetNorm)) {
        return {
          success: false,
          error: 'invalid_target',
          message: isTieBreaker ? '仅可投票平票候选人' : '仅可投票存活玩家'
        }
      }
      votes[voterNorm] = targetNorm
    }

    const voteEntries = Object.entries(votes).filter(
      ([vid, tid]) =>
        eligibleIdSet.has(normalizeId(vid)) &&
        allowedTargetSet.has(normalizeId(tid))
    )

    if (force && voteEntries.length === 0) {
      return { success: false, error: 'no_votes', message: '尚无有效投票，无法结束' }
    }

    if (!force && !timeout && voteEntries.length < eligibleIdSet.size) {
      const ok = await casUpdateVoting(docId, game, { 'game.votes': votes })
      if (ok) return { success: true, pending: true }
      continue // 并发冲突（例如最后两票同时提交），重新读取后重试
    }

    // 超时且无人投票：不做淘汰，进入揭晓阶段由猫王继续下一局
    if (timeout && voteEntries.length === 0) {
      const ok = await casUpdateVoting(docId, game, {
        'game.phase': 'reveal',
        'game.votes': {},
        'game.lastVotedPlayer': null,
        'game.isTieBreaker': false,
        'game.tiePlayerIds': [],
        'game.votingDeadlineAt': null
      })
      if (ok) return { success: true, timeout: true, noVotes: true }
      continue
    }

    const voteStats = {}
    voteEntries.forEach(([vid, tid]) => {
      const t = normalizeId(tid)
      voteStats[t] = (voteStats[t] || 0) + 1
    })

    let maxVotes = 0
    let candidates = []
    Object.keys(voteStats).forEach((id) => {
      if (voteStats[id] > maxVotes) {
        maxVotes = voteStats[id]
        candidates = [id]
      } else if (voteStats[id] === maxVotes) {
        candidates.push(id)
      }
    })

    if (candidates.length > 1) {
      if (!isTieBreaker) {
        const aliveNow = (game.players || []).filter((p) => p.alive)
        const nonCandidateAlive = aliveNow.filter(
          (p) => !candidates.includes(normalizeId(p.userId))
        )
        // 全部存活玩家都平票时没有任何非候选人可投票，平票再投无法进行；
        // 直接视为“再次平票”无人出局，进入下一轮发言，避免流程卡死。
        if (nonCandidateAlive.length === 0) {
          const aliveIds = aliveNow.map((p) => p.userId)
          const newOrder = [...aliveIds].sort(() => Math.random() - 0.5)
          const ok = await casUpdateVoting(docId, game, {
            'game.phase': 'describe',
            'game.isTieBreaker': false,
            'game.tiePlayerIds': [],
            'game.votes': {},
            'game.lastVotedPlayer': null,
            'game.speakingOrder': newOrder,
            'game.round': Number(game.round || 1) + 1,
            'game.tieAdvanceNoticeAt': Date.now(),
            'game.votingDeadlineAt': null
          })
          if (ok) return { success: true, tie: 'second', autoAdvanced: true }
          continue
        }
      }
      if (isTieBreaker) {
        const aliveIds = (game.players || []).filter((p) => p.alive).map((p) => p.userId)
        const newOrder = [...aliveIds].sort(() => Math.random() - 0.5)
        const ok = await casUpdateVoting(docId, game, {
          'game.phase': 'describe',
          'game.isTieBreaker': false,
          'game.tiePlayerIds': [],
          'game.votes': {},
          'game.lastVotedPlayer': null,
          'game.speakingOrder': newOrder,
          'game.round': Number(game.round || 1) + 1,
          'game.tieAdvanceNoticeAt': Date.now(),
          'game.votingDeadlineAt': null
        })
        if (ok) return { success: true, tie: 'second' }
        continue
      }

      const tiePlayerIds = candidates.map((cid) => {
        const pl = (game.players || []).find((p) => normalizeId(p.userId) === cid)
        return pl ? pl.userId : cid
      })
      const ok = await casUpdateVoting(docId, game, {
        'game.phase': 'describe',
        'game.isTieBreaker': true,
        'game.tiePlayerIds': tiePlayerIds,
        'game.speakingOrder': [...tiePlayerIds].sort(() => Math.random() - 0.5),
        'game.votes': {},
        'game.votingDeadlineAt': null
      })
      if (ok) return { success: true, tie: 'first' }
      continue
    }

    const candNorm = candidates[0]
    const target = (game.players || []).find((p) => normalizeId(p.userId) === candNorm)
    if (!target) throw new Error('目标玩家不存在')

    const nextPlayers = (game.players || []).map((p) =>
      normalizeId(p.userId) === candNorm ? { ...p, alive: false } : p
    )
    const lastVotedPlayer = {
      userId: target.userId,
      nickName: target.nickName,
      role: target.role,
      votes: maxVotes,
      isTie: false
    }

    const alive = nextPlayers.filter((p) => p.alive)
    const aliveUC = alive.filter((p) => p.role === 'spy')
    const aliveCV = alive.filter((p) => p.role === 'loyalist')
    let winner = null
    let reason = null
    if (aliveUC.length === 0) {
      winner = 'civilians'
      reason = 'all_undercover_found'
    } else if (aliveUC.length >= aliveCV.length) {
      winner = 'undercover'
      reason = 'undercover_not_found'
    } else if (alive.length === 2) {
      winner = aliveUC.length > 0 ? 'undercover' : 'civilians'
      reason = 'only_two_players'
    }

    const updateBase = {
      'game.phase': 'reveal',
      'game.players': nextPlayers,
      'game.lastVotedPlayer': lastVotedPlayer,
      'game.isTieBreaker': false,
      'game.tiePlayerIds': [],
      'game.votes': {},
      'game.votingDeadlineAt': null
    }

    if (winner) {
      const ok = await casUpdateVoting(docId, game, {
        ...updateBase,
        status: 'finished',
        lastResult: {
          winner,
          reason,
          ownerId: room.ownerId,
          players: nextPlayers.map((p) => ({
            userId: p.userId,
            nickName: p.nickName,
            role: p.role,
            word: p.word,
            alive: p.alive,
            avatarUrl: p.avatarUrl
          }))
        }
      })
      if (ok) return { success: true, finished: true }
      continue
    }

    // 普通淘汰不再自增 round，由 nextRound 统一 +1，修复局数跳号
    const ok = await casUpdateVoting(docId, game, updateBase)
    if (ok) return { success: true }
  }

  return { success: false, error: 'conflict', message: '操作冲突，请重试' }
}
