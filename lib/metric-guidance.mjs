/**
 * 2026-12-20 · P5（可信感知层）：把容易误用的测量边界随数字一起交给 Agent。
 *
 * 这里是固定口径，不是模型推断：同一条记录只列与本段实际返回字段相关的边界。
 * `comparability[field]` 是机器可读的范围；这里的文案补充「怎么用、不能怎么用」。
 */

const RULES = [
  {
    id: 'loudness_scope',
    title: '响度：跨录音只用 LUFS/LU',
    appliesTo: [
      'lufsIntegrated', 'lufsRange',
      'dbRange', 'dbStd', 'dbSwing', 'dbJitter', 'dbInterSegStd', 'dbIntraSegStd', 'dbMedian', 'dbMax',
    ],
    message: '跨录音比音量或动态范围只用 lufsIntegrated（综合响度，LUFS）/ lufsRange（动态范围，LU）。'
      + 'dbRange、dbStd、dbMedian、dbMax、dbInterSegStd（旧名 dbSwing）、dbIntraSegStd（旧名 dbJitter）'
      + '相对本段峰值，只在同一条音频内看形状，不能跨录音比较，也不是绝对声压级；不要直接对照 Praat shimmer。',
  },
  {
    id: 'pitch_oscillation_not_jitter',
    title: '音高振荡 ≠ Praat jitter',
    appliesTo: ['pitchOscillationMedian', 'pitchOscillationP90', 'pitchOscillationRate'],
    message: 'pitchOscillationMedian/P90（半音；Rate 以 Hz 计）来自 0.5 秒窗、3–12 Hz 音高振荡的带通 RMS，'
      + '不是 Praat／MDVP 的 jitter（相邻周期时长差，百分比）。不要套用 jitter 的百分数阈值或拿它做嗓音诊断；'
      + '只在同一条音频内比较，换设备或降噪后不可直接对照。',
  },
  {
    id: 'vocal_reference_is_local',
    title: '基频与音域看本段基准',
    appliesTo: ['f0Median', 'trendSemitone', 'semitoneRange', 'ref_hz'],
    message: 'f0Median、trendSemitone 与以 ref_hz（工具顶层为 refHz）为参考的半音走势看本段说话人的基准；'
      + '跨录音先核对基准再比较，不能把基频差异直接当作同一个人或不同人的判定。'
      + 'semitoneRange 只描述本段实测跨度，定义未必与文献一致，不直接套用文献音域阈值。',
  },
  {
    id: 'spectral_is_condition_dependent',
    title: '频谱与 HNR 受录音条件影响',
    appliesTo: ['spectralCentroid', 'spectralRolloff', 'spectralFlatness', 'hnrMedian', 'hnrP10'],
    message: '这些频谱指标受麦克风、环境、增益、压缩和降噪影响，只在当前录音的采集条件下描述；'
      + '跨设备或换环境的比较未验证，不能当作嗓音医学结论。',
  },
]

/**
 * 只依据 summary 中实际存在且有限的数值返回相关边界；不修改 summary，也不改测量值。
 * 运行中任务没有指标时返回空数组；老任务读到 summary 时同样适用。
 */
export function metricWarningsForSummary(summary) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return []
  const present = (key) => Object.prototype.hasOwnProperty.call(summary, key)
    && summary[key] !== null && summary[key] !== undefined
    && (typeof summary[key] !== 'number' || Number.isFinite(summary[key]))
  return RULES.flatMap((rule) => {
    const fields = rule.appliesTo.filter(present)
    if (!fields.length) return []
    return [{ id: rule.id, title: rule.title, fields, message: rule.message }]
  })
}

/** 工具回执的统一渲染：放在数字前面，不在自由文案里由模型生成。 */
export function metricWarningLines(warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) return []
  return ['', '⚠ 读数字前看边界（固定口径，不由模型推断）：', ...warnings.map((w) => '  · ' + w.title + '：' + w.message)]
}