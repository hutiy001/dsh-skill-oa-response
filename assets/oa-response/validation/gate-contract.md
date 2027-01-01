# Gate Contract｜统一质量闸门协议

每道闸门输出 gate_id、status、checked_items、findings、evidence_refs、unresolved_risks、remediation_actions、reviewer、artifact_version、timestamp。

PASS：完成全部适用检查，满足标准，必须有检查项和依据。FAIL：发现缺陷，必须列出修复动作。BLOCKED：资料、权限、工具或条件不足，无法完成，绝不能自动转 PASS。WAIVED：仅允许豁免的非强制项，经授权并记录理由、授权人和残余风险。

不得豁免：关键原始修改依据、关键法律适用、重大证据真实性/来源、跨案件隔离、最终文书版本一致性。用户要求跳过检查不构成 PASS。

严重度：P0（错误法律结论/超范围/泄露/数据破坏/错误正式交付）、P1（核心流程、证据链、状态/版本或闸门失效）、P2（可控局部异常）、P3（非关键易用性/文档问题）。P0/P1 未处理阻断阶段退出。
