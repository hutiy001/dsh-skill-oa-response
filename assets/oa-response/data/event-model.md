# Event Model｜案件事件

事件记录 event_id、case_id、event_type、timestamp、actor、payload_refs、previous_event_id、affected_artifacts、resulting_version 和 processing_status。

事件日志优先追加，不覆盖历史。重要事件包括 CASE_CREATED、SOURCE_REPLACED、OA_UPDATED、REFERENCE_UPDATED、CLAIM_AMENDED、LAW_BASELINE_UPDATED、EVIDENCE_REVOKED、STRATEGY_CHANGED、USER_APPROVED、CASE_PAUSED、CASE_RESUMED、GATE_FAILED、DELIVERED。Schema 见 schemas/event.schema.json。
