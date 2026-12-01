# 声音研究第二阶段 · 可行性探针结果

> 2026-12-01 探针 1–7。全部在真实测试数据上运行，结论只针对现有数据。

## 目标

1. 谁说了哪句话（ASR 分句 × 说话人嵌入）
2. 有说话时的背景声检测
3. 无说话时的背景声识别

## 结论速览

| 方向 | 可行性 | 证据 |
|---|---|---|
| 3 无说话背景识别 | **可做** | white/car/cafe 用 spectral_features 4 维，held-out 切片 9/9 全对（ratio ≤ 0.08），rain 正确归入宽带噪声 |
| 2 说话时背景 | **有路径**：用语音停顿时隙（silence 帧）测背景 | 混合段 silence 帧特征 centroid 155 / rolloff 125 / hnr 7.6 ≈ 纯 car（66–112 / 47–63 / 9–10） |
| 1 谁说了哪句 | **缺真值数据**，机制可行待验证 | stt-test 与 chandou-speech 相似度 0.978，疑似同一人，无法当两个说话人 |

## 探针明细

### Probe 1：三类噪声可分性
- white/car/cafe 各 30s，`spectral_features` 4 维（centroid/rolloff/flatness/hnr）中位数
- car centroid 111.8 / cafe 2761 / white 5623，多数跨类差 > 5× IQR
- 结论：频谱形状能区分这三类噪声

### Probe 2：说话 + 噪声混合（-18dB car）
- 混合后整段频谱与纯人声几乎相同（centroid 2375 vs 2377，hnr 1.3 vs 1.4）
- 结论：说话时背景被完全掩盖，整段频谱无法看出背景

### Probe 3：说话人身份
- stt-test 与 chandou-speech 跨文件相似度 0.978（同人阈值 0.55）
- 自身半段相似度 0.877 / 0.901
- 结论：两条疑似同一人，不能当「两个不同说话人」的真值

### Probe 4：10 秒切片最近原型分类
- 90/90 全对
- 注意：原型与切片同源，不是泛化验证

### Probe 5：泛化与 novelty
- cafe 类内距离 p50=1014 极大，单原型不可靠
- rain（未见过的噪声）会被「自信地」归入 cafe 或 white
- 结论：需要诚实性规则，不能裸分类

### Probe 6：多切片原型 + ratio 拒绝
- 原型取 3 个切片的特征中位数，held-out（30–60s 切片）9/9 全对，ratio ≤ 0.08
- rain 到 white 距离 ratio 0.32 —— 语义上正确：rain 和 white 都是宽带稳态噪声
- 结论：类别应命名为语义类（宽带噪声 / 低频机械 / 人声嘈杂），rain 归宽带噪声是对的

### Probe 7：混合段的清音帧与静音帧
- 清音帧（辅音/擦音）里背景仍然被掩盖（mix 2788 ≈ speech 2794）
- **静音帧里背景暴露**：mix silence 帧 centroid 155 / rolloff 125 / hnr 7.6 ≈ 纯 car
- 结论：方向 2 的可行路径 = 在语音停顿时隙（silence 帧）测背景，而不是从混合段分离

### Probe 8：方向 2 的强度上限（2026-12-01 晚）

探针 7 的「静音帧里背景露出来」只在特定条件下成立。实测更严格的验证：

```
15 秒语音 + -18dB car 噪声 → state 计数：voiced 950 / unvoiced 544 / silence 7
                                            静音合计 0.07 秒
speech_pause_background() → None（停顿太短，测不到）
纯 car 参考：centroid 92.2 / rolloff 46.9 / hnr 9.7
```

**结论**：-18dB 以上的背景声会把「静音帧」填满，静音检测器不再把它判为 silence，
于是「用停顿测背景」这条路在常见噪声强度下**不成立**。
只有当背景足够轻（静音帧仍占可观比例）时，`pauseBackground*` 才有值。
`prosody.py` 的实现保留了这条能力，但**不夸大**：测不到时如实返回
「这段没有说话停顿（或停顿太短），测不到背景」，不拿有声帧凑数。

## 下一步设计建议

1. **方向 3 已实现**（2026-12-01，commit 1e8fdea）：
   - `classify_background`：三个语义类 + 未知，接受线 = 类内 p95 × 3
   - `segment_speech_background` 的 background 段带 backgroundType/Note/Features
   - `detect_non_speech` 的 mechanical 判据修复 car 盲区
   - 3 条新回归测试 + 全量测试通过
2. **方向 2 待做**：对「有说话」段内的 silence 帧算频谱，作为「背景声参考」输出；
   诚实标注「说话时背景被掩盖，仅在停顿测得」（探针 7 证据）
3. **方向 1 待做**：先补两条确认不同的说话人录音（各 10 秒以上），
   验证「按 ASR 分句归人」是否优于窗式聚类
