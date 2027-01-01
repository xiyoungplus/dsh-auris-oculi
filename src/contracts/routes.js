/**
 * HTTP 路由契约：页面/工具依赖的精确路径，一处定义、路由模块引用。
 *
 * 0.40.0 起前缀为 /auris-oculi；旧的 /xiyoungtools 前缀保留一个版本的兼容别名
 * （见 LEGACY_ROUTE_PREFIX 与 src/host/index.js 的 register），文档标注 deprecated。
 */
export const CANONICAL_ROUTE_PREFIX = '/auris-oculi'
/** 旧前缀：仅用于兼容别名注册与测试/文档，ROUTES 里不再出现。deprecated。 */
export const LEGACY_ROUTE_PREFIX = '/xiyoungtools'
export const ROUTES = {
  models: '/auris-oculi/models',
  config: '/auris-oculi/config',
  selfcheck: '/auris-oculi/_selfcheck',
  modelProbe: '/auris-oculi/model-probe',
  modelProbeCancel: '/auris-oculi/model-probe/cancel',
  health: '/auris-oculi/health',
  downloadModels: '/auris-oculi/download-models',
  installDeps: '/auris-oculi/install-deps',
  cancel: '/auris-oculi/cancel',
  job: '/auris-oculi/job',
  jobs: '/auris-oculi/jobs',
  report: '/auris-oculi/report',
  sheet: '/auris-oculi/sheet',
  file: '/auris-oculi/file',
  clip: '/auris-oculi/clip',
  clips: '/auris-oculi/clips',
  clipCancel: '/auris-oculi/clip-cancel',
  clipFile: '/auris-oculi/clip-file',
  clipPreview: '/auris-oculi/clip-preview',
  prosody: '/auris-oculi/prosody',
  prosodies: '/auris-oculi/prosodies',
  prosodyCurves: '/auris-oculi/prosody-curves',
  prosodyCancel: '/auris-oculi/prosody-cancel',
  labels: '/auris-oculi/labels',
  speakerCompare: '/auris-oculi/speaker-compare',
  labelFindSimilar: '/auris-oculi/label-find-similar',
  labelFromProsody: '/auris-oculi/label-from-prosody',
  labelDelete: '/auris-oculi/label-delete',
  prosodyAudio: '/auris-oculi/prosody-audio',
  cache: '/auris-oculi/cache',
  anchorsUse: '/auris-oculi/anchors-use',
  anchors: '/auris-oculi/anchors',
  cacheClean: '/auris-oculi/cache-clean',
  diarize: '/auris-oculi/diarize',
  diarizes: '/auris-oculi/diarizes',
  diarizeResult: '/auris-oculi/diarize-result',
  analyze: '/auris-oculi/analyze',
  analyzeResult: '/auris-oculi/analyze-result',
  analyzes: '/auris-oculi/analyzes',
}
