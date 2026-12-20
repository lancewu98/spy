/**
 * 将云存储 fileID（cloud://）转为临时 HTTPS，便于 <image> 在各端展示；
 * 其它 URL 原样返回。
 */
function resolveCloudFileUrls(urlList) {
  const unique = [...new Set((urlList || []).filter(Boolean).map(String))];
  const cloudIds = unique.filter((u) => u.startsWith("cloud://"));
  if (!cloudIds.length) {
    return Promise.resolve({});
  }
  return wx.cloud
    .getTempFileURL({ fileList: cloudIds })
    .then((res) => {
      const map = {};
      (res.fileList || []).forEach((f) => {
        if (f.fileID) {
          map[f.fileID] = f.tempFileURL || f.fileID;
        }
      });
      return map;
    })
    .catch(() => ({}));
}

function pickUrl(u) {
  if (!u) return "";
  const s = String(u);
  // Data URL / 公网 URL 已可直接展示，无需再解析
  if (s.startsWith("data:image")) return s;
  if (s.startsWith("http://") || s.startsWith("https://")) return s;
  if (s.startsWith("cloud://")) return s;
  if (s.startsWith("wxfile://")) return s;
  if (s.includes("/tmp/")) return s;
  return s;
}

/**
 * 为玩家列表解析头像展示 URL（写回 avatarUrl 供界面使用）
 */
async function resolvePlayersAvatarUrls(players) {
  if (!players || !players.length) return players || [];
  const urls = players.map((p) => pickUrl(p.avatarUrl));
  // 仅 cloud:// 需换临时链；data URL / https 已可直接显示
  const map = await resolveCloudFileUrls(urls);
  return players.map((p) => {
    const raw = pickUrl(p.avatarUrl);
    const resolved = map[raw] || raw;
    return { ...p, avatarUrl: resolved };
  });
}

module.exports = {
  resolveCloudFileUrls,
  resolvePlayersAvatarUrls
};
