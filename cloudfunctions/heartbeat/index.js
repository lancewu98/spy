const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

// 心跳超过该窗口未更新即视为离线（客户端每 20s 上报一次）
// 窗口取 75s：即使连续漏报两次也不会误判离线，避免影响正常游戏流程
const ONLINE_WINDOW_MS = 75 * 1000
const PRESENCE_COLLECTION = 'presence'

function writePresence(docId, record) {
  return db.collection(PRESENCE_COLLECTION).doc(docId).set({ data: record })
}

// 说明：心跳只负责“上报在线状态 + 返回在线名单”，绝不改动 rooms 文档。
// 早期版本会在等待房心跳里按“离线/未准备”直接改写 players 数组，但那是
// 一次读-改-写（TOCTOU），会与 joinRoom 的 _.push 并发冲突，导致刚加入的玩家被
// 覆盖丢失（其他玩家进不来），也会在分享/切后台期间把玩家误移出房间。
// 玩家真正离场由房间页 onUnload 的 leaveRoom 处理（onHide 不离房），
// 残留脏条目则在 startGame 开局前兜底剔除，保证正常进入房间/开局的流程不受影响。
exports.main = async (event, context) => {
  const openid = cloud.getWXContext().OPENID || event.selfId
  const roomId = event.roomId ? String(event.roomId) : ''
  const mode = event.mode === 'room' ? 'room' : 'game'
  if (!openid || !roomId) {
    return { success: false, error: 'missing_params', onlineUserIds: [] }
  }

  const now = Date.now()
  const docId = `${roomId}_${openid}`
  const record = {
    roomId,
    userId: String(openid),
    mode,
    updatedAt: now
  }

  try {
    await writePresence(docId, record)
  } catch (e) {
    // 首次使用时集合可能尚未创建，自动创建后重试一次
    try {
      if (typeof db.createCollection === 'function') {
        await db.createCollection(PRESENCE_COLLECTION)
      }
      await writePresence(docId, record)
    } catch (e2) {
      console.warn('heartbeat 写入失败:', e2)
      return { success: false, error: e2.message || 'heartbeat_failed', onlineUserIds: [] }
    }
  }

  try {
    // 只按 roomId 等值查询，避免依赖 roomId + updatedAt 复合索引；时间窗口在内存中过滤
    const res = await db
      .collection(PRESENCE_COLLECTION)
      .where({ roomId })
      .limit(100)
      .get()
    const docs = res.data || []
    const cutoff = now - ONLINE_WINDOW_MS
    const onlineUserIds = []
    docs.forEach((d) => {
      if (!d || Number(d.updatedAt) < cutoff) return
      const uid = d.userId != null ? String(d.userId) : ''
      if (uid && !onlineUserIds.includes(uid)) onlineUserIds.push(uid)
    })

    return { success: true, onlineUserIds, serverNow: now }
  } catch (e) {
    console.warn('heartbeat 查询在线列表失败:', e)
    // 查询失败时让客户端保留上一次在线状态，避免把全员误判为离线
    return { success: false, error: 'query_failed', onlineUserIds: [] }
  }
}
