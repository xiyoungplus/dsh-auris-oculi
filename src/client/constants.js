// 面板标识与 localStorage 键。
// 这些键**故意保留旧前缀**：用户已经存了模型名、clip 参数，改键名等于清空配置。
module.exports = function createConstants() {
  const PANEL_ID = 'dsh-auris-oculi'
  // localStorage 的键**故意保留旧前缀**：用户已经存了模型名、clip 参数，
  // 改键名等于把他们的配置清空。这些键不出现在任何对外接口里。
  //
  // 2026-12-09：「发起分析」撤掉后 URL_KEY（xiyoungtools:url）没有任何引用了，
  // 已删。旧用户 localStorage 里那个键留着不用，不影响任何东西。
  const MODEL_KEY = 'xiyoungtools:model'

  const CLIP_SOURCE_KEY = 'xiyoungtools:clip-source'
  const CLIP_START_KEY = 'xiyoungtools:clip-start'
  const CLIP_LEN_KEY = 'xiyoungtools:clip-length'

  const PROSODY_SOURCE_KEY = 'xiyoungtools:prosody-source'

  return {
    PANEL_ID,
    MODEL_KEY,
    CLIP_SOURCE_KEY,
    CLIP_START_KEY,
    CLIP_LEN_KEY,
    PROSODY_SOURCE_KEY
  }
}
