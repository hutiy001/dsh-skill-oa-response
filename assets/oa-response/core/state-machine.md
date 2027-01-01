# State Machine｜案件状态与转换

本文件的人类可读说明与 data/state-transitions.json 的机器可读转换表共同构成状态机规范；两者不一致时视为 P1 缺陷，必须修复后才能发布。

状态：CREATED、INGESTING、SOURCE_VERIFIED、ANALYZING、ANALYSIS_READY、STRATEGY_PENDING、DRAFTING、VALIDATING、REVISION_REQUIRED、DELIVERY_READY、DELIVERED、BLOCKED、ARCHIVED。

主路径：CREATED → INGESTING → SOURCE_VERIFIED → ANALYZING → ANALYSIS_READY → STRATEGY_PENDING → DRAFTING → VALIDATING → DELIVERY_READY → DELIVERED → ARCHIVED。

阻塞恢复：BLOCKED 必须保存 blocked_from_state。仅允许恢复到 INGESTING 或 ANALYZING，且恢复后重新核验阻塞项；不得从 BLOCKED 直接进入策略、起草或交付。

策略确认：STRATEGY_PENDING → DRAFTING 必须验证用户确认绑定的 strategy_version、claim_set_version 和 evidence_snapshot_version 与当前活动版本一致。

验证回退：VALIDATING 分析层缺陷 → REVISION_REQUIRED → ANALYZING；文书层缺陷 → REVISION_REQUIRED → DRAFTING；修复后重新 VALIDATING。DELIVERED 后发现实质错误，创建新 artifact version 并重新验证，不覆盖已交付件。

事件至少包括 CASE_CREATED、SOURCE_ADDED、SOURCE_REPLACED、SOURCE_REMOVED、CASE_RESUMED、CASE_PAUSED、OA_UPDATED、REFERENCE_UPDATED、CLAIM_AMENDED、LAW_BASELINE_UPDATED、EVIDENCE_REVOKED、STRATEGY_CHANGED、USER_APPROVED、DRAFT_RENDERED、GATE_FAILED、GATE_PASSED、DELIVERY_CREATED、DELIVERED、CASE_ARCHIVED。

依赖失效：SOURCE_REPLACED 使该文件解析、证据单元及下游结论/文书过期；OA_UPDATED 使 OA 拆解、相关策略和文书过期；REFERENCE_UPDATED 使受影响特征比对、技术启示和策略过期；CLAIM_AMENDED 更新 Claim Diff/Graph 并使相关修改依据、清楚性分析及论证过期；LAW_BASELINE_UPDATED 使受影响法律判断、程序期限和文书引用过期并生成差异报告；EVIDENCE_REVOKED 阻断依赖该证据的结论和文书；STRATEGY_CHANGED 使依赖旧策略的草稿与验证结果过期。

不得因变更无条件重跑全案；也不得仅凭文件名相同认定内容未变。优先按 artifact_id、版本、哈希和依赖边传播。

恢复时核对 case_id、schema_version、active_version、blocked_from_state、文件哈希、最后事件序号和任务状态。状态文件损坏时使用最近有效快照；无快照则 BLOCKED 并保留原文件。
