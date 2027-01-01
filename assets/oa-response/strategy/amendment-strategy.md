# Amendment Strategy｜修改策略

每个修改方案记录 amendment_id、claim_id、before_text、after_text、feature_changes、original_basis_refs、basis_reasoning、scope_effect、clarity/support_impact、legal_review_status 和 user_approval。

检查新增特征是否来自原始申请明确记载或可直接、毫无疑义确定的内容；警惕中间概括、多个实施例不当拼接、选择性抽取、功能性特征扩张和删除必要限定。

先做 Claim Diff，再更新 Claim Graph，传播到受影响的从属项和答复论证。任何修改依据 BLOCKED/FAIL 时，不得将该修改方案作为已确认可提交版本。
