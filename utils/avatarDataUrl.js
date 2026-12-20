/**
 * 将本地临时图片转为压缩后的 Data URL，写入云数据库供所有玩家展示，
 * 不依赖云存储「他人可读」（适合免费版仅创建者可读云文件的场景）。
 */

function compressOnce(src) {
  return new Promise((resolve, reject) => {
    wx.compressImage({
      src,
      quality: 48,
      success: (res) => resolve(res.tempFilePath),
      fail: reject
    });
  });
}

function readBase64DataUrl(filePath) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath,
      encoding: "base64",
      success: (res) => {
        resolve("data:image/jpeg;base64," + res.data);
      },
      fail: reject
    });
  });
}

/**
 * @param {string} filePath 本地临时路径（含 wxfile://）
 * @returns {Promise<string>} data:image/jpeg;base64,...
 */
async function tempPathToDataUrl(filePath) {
  if (!filePath) return null;
  let path = filePath;
  try {
    path = await compressOnce(filePath);
  } catch (e) {
    console.warn("compressImage 跳过，使用原图", e);
  }
  let dataUrl = await readBase64DataUrl(path);
  // 单文档不宜过大，若仍过长再压一次
  if (dataUrl.length > 180000) {
    try {
      const p2 = await compressOnce(path);
      dataUrl = await readBase64DataUrl(p2);
    } catch (e) {
      console.warn("二次压缩失败", e);
    }
  }
  return dataUrl;
}

module.exports = {
  tempPathToDataUrl
};
