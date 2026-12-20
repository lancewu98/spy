const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const ROOM_EXPIRE_TIME = 2 * 60 * 60 * 1000
const MAX_GENERATE_TRIES = 20

function expireAt(room) {
  const lastActive = room && room.lastActiveTime ? new Date(room.lastActiveTime).getTime() : 0
  return !lastActive || (Date.now() - lastActive) > ROOM_EXPIRE_TIME
}

// 检查房号是否已被活跃房间占用；顺手清理已过期房间
async function isRoomIdTaken(roomId) {
  let taken = false

  try {
    const docRes = await db.collection('rooms').doc(roomId).get()
    if (docRes && docRes.data) {
      if (expireAt(docRes.data)) {
        await db.collection('rooms').doc(roomId).remove()
      } else {
        taken = true
      }
    }
  } catch (e) {}

  try {
    const { data } = await db.collection('rooms').where({ roomId }).get()
    for (const room of data || []) {
      if (expireAt(room)) {
        try {
          await db.collection('rooms').doc(room._id).remove()
        } catch (e) {}
      } else {
        taken = true
      }
    }
  } catch (e) {
    console.warn('查询房号冲突失败，按可用处理:', e)
  }

  return taken
}

exports.main = async (event, context) => {
  const openid = cloud.getWXContext().OPENID
  const { maxPlayers, userInfo } = event

  // 生成不与活跃房间冲突的 4 位房号，避免覆盖仍有人的房间
  let roomId = ''
  for (let i = 0; i < MAX_GENERATE_TRIES; i++) {
    const candidate = Math.floor(1000 + Math.random() * 9000).toString()
    if (!(await isRoomIdTaken(candidate))) {
      roomId = candidate
      break
    }
  }
  if (!roomId) return { success: false, error: '房间号分配失败，请重试' }

  const room = {
    roomId,
    ownerId: openid,
    maxPlayers,
    status: 'waiting',
    players: [
      {
        userId: openid,
        nickName: userInfo.nickName,
        avatarUrl: userInfo.avatarUrl,
        ready: true,
        isOwner: true
      }
    ],
    game: {},
    messages: [],
    createTime: db.serverDate(),
    lastActiveTime: db.serverDate(),
    revealRole: false,
    revealOnElim: true,
    lastResult: {}
  }

  try {
    // 房号已确保空闲，这里用 set 覆盖同 _id 的历史残留文档
    await db.collection('rooms').doc(roomId).set({ data: room })
    return { success: true, roomId, room: { ...room, _id: roomId } }
  } catch (e) {
    return { success: false, error: e.message }
  }
}
