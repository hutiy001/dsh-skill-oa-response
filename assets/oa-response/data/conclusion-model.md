# Conclusion Model｜分析结论模型

每条结论记录 conclusion_id、conclusion_type（fact/legal_judgment/technical_judgment/inference/assumption）、statement、evidence_refs、contrary_refs、assumptions、verification_status、affected_artifacts、version_id 和 unresolved_risks。

置信度不得代替证据充分性。没有证据的推断必须显式标记，不得进入正式文书作为已证实事实。Schema 见 schemas/conclusion.schema.json。
