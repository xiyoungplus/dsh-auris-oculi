/**
 * src/contracts/env.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */


/**
 * 子进程环境白名单（2026-12-10 安全加固）。
 *
 * 之前 pythonEnv() 用 Object.assign({}, process.env, …) 全量继承宿主环境：
 * 宿主里若带 API key 等敏感变量，会原样进入 Python 子进程及其依赖。
 * 现在只放「Python 运行必需项」+「插件自己的 XIYOUNG_* 命名空间」。
 *
 * 每一项的取舍：
 *   PATH                 ffmpeg / yt-dlp / python 自身靠它定位
 *   TEMP / TMP / TMPDIR  Python tempfile 的临时目录
 *   HOME / USERPROFILE   os.path.expanduser('~')，模型缓存落点
 *   APPDATA / LOCALAPPDATA  Windows 上 pip --user / 模型缓存的常见位置
 *   DSH_HOME             插件自己的数据目录（闸门锁、缓存），video_watch.py 会读
 *   SYSTEMROOT / WINDIR / COMSPEC  Windows 运行时基础
 *   PYTHONHOME / PYTHONPATH  自定义/独立 Python 运行时的定位
 *   PYTHONIOENCODING / PYTHONUNBUFFERED  由插件显式设置，保证子进程输出是 utf-8
 *
 * 注意：XIYOUNG_* 插件命名空间（如 XIYOUNG_YTDLP / XIYOUNG_FFMPEG /
 * XIYOUNG_SENSEVOICE_DIR / XIYOUNG_MODEL_MIRROR）不列在这里，
 * pythonEnv() 会单独整段透传，避免每加一个变量就改白名单。
 */
const PYTHON_ENV_WHITELIST = [
  'PATH', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA',
  'DSH_HOME',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'NUMBER_OF_PROCESSORS',
  'PYTHONHOME', 'PYTHONPATH',
]

export { PYTHON_ENV_WHITELIST }
