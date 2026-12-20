const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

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
  if (queryRes.data && queryRes.data.length > 0) return queryRes.data[0]
  return null
}

exports.main = async (event, context) => {
  const roomId = event.roomId ? String(event.roomId) : ''
  const { revealRole } = event
  const openid = cloud.getWXContext().OPENID

  try {
    const room = await resolveRoomDoc(roomId)
    if (!room) return { success: false, msg: '房间不存在' }
    if (String(room.ownerId) !== String(openid)) return { success: false, msg: 'Only owner can update mode' }

    const updateData = { lastActiveTime: db.serverDate() }
    if (revealRole !== undefined) updateData.revealRole = !!revealRole
    // revealOnElim 已固定为 true，不再允许修改
    if (Object.keys(updateData).length === 1) return { success: true }

    await db.collection('rooms').doc(room._id).update({ data: updateData })
    return { success: true }
  } catch (e) {
    return { success: false, msg: e.message }
  }
}
