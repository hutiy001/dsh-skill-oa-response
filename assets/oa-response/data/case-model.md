# Case Model｜案件数据模型

逻辑字段：case_id、schema_version、jurisdiction、procedure_type、application_number、current_state、blocked_from_state（仅 BLOCKED 时记录阻塞前状态）、active_version、legal_baseline_id、source_files、evidence_registry、analysis_results、strategy、drafts、gate_results、unresolved_risks、user_decisions、event_log。

每个 artifact 具有 artifact_id、artifact_type、version_id、created_at、created_by、input_refs、dependency_refs、status。修改采用新版本，不覆盖历史。JSON Schema 见 schemas/case.schema.json。
