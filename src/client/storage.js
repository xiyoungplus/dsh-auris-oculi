// localStorage 读写：存储不可用时静默降级（隐私模式 / 配额满）。
module.exports = function createStorage() {
  function readStorage(key, fallback) {
    try {
      return window.localStorage.getItem(key) || fallback
    } catch {
      return fallback
    }
  }

  function writeStorage(key, value) {
    try {
      window.localStorage.setItem(key, value)
    } catch {
      /* storage is optional */
    }
  }

  return { readStorage, writeStorage }
}
