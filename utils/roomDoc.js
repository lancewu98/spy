/**
 * 解析 rooms 集合中文档的真实 _id，用于 .doc().watch() / .get()。
 * 若仅用 6 位房号监听，而数据库 _id 与 roomId 字段不一致时，其他端会永远收不到变更。
 */
function resolveRoomDocId(roomId) {
  const db = wx.cloud.database();
  const rid = String(roomId || "").trim();
  if (!rid || rid === "undefined") {
    return Promise.resolve(null);
  }

  return db
    .collection("rooms")
    .doc(rid)
    .get()
    .then((res) => (res.data ? res.data._id : null))
    .catch(() => {
      const pickBestDocId = (docs) => {
        if (!docs || !docs.length) return null;
        // 优先选择“当前局”那条：尽量用 wordsChangedAt（每局都会重发词）作为时间优先级；
        // 若没有该字段，则退化为 status bonus。
        let best = null;
        let bestScore = -Infinity;
        docs.forEach((d) => {
          const wordsAt =
            d && d.game && typeof d.game.wordsChangedAt === "number"
              ? d.game.wordsChangedAt
              : 0;
          const statusBonus = d && d.status === "playing" ? 1e15 : 0;
          const score = statusBonus + wordsAt;
          if (score > bestScore) {
            bestScore = score;
            best = d;
          }
        });
        return best && best._id ? best._id : null;
      };

      return db
        .collection("rooms")
        .where({ roomId: rid })
        .get()
        .then((res) => {
          const bestId = pickBestDocId(res.data);
          if (bestId) return bestId;
          const n = parseInt(rid, 10);
          if (!isNaN(n)) {
            return db
              .collection("rooms")
              .where({ roomId: n })
              .get()
              .then((r2) => pickBestDocId(r2.data));
          }
          return null;
        });
    });
}

module.exports = { resolveRoomDocId };
