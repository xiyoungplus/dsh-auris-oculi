/**
 * src/contracts/probe.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */


const PROBE_PROMPT = '这张图由 4 个画面拼成（2×2，每格左上角有时间戳）。'
  + '请按左上、右上、左下、右下分别描述每格的颜色和文字。'

// 「明确拒答」的措辞。命中任意一条就判 refused。
const PROBE_REFUSAL = [
  '无法查看', '无法读取', '无法解析', '视觉分析被跳过', '纯文本模型',
  '无法获取图片', '没有实际视觉信息', '无法读取或解析', '无法直接解析',
  '无法直接读取', '不支持图片', 'not a multimodal', 'cannot view',
]

// 分格词。命中 2 个以上（或编号 3 段以上）说明真的分开了四格。
const PROBE_SEG_WORDS = ['左上', '右上', '左下', '右下', '第一格', '第二格', '第三格', '第四格']

export { PROBE_PROMPT, PROBE_REFUSAL, PROBE_SEG_WORDS }
