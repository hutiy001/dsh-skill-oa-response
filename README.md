# 审查意见答复助理技能｜dsh-skill-oa-response

**当前版本：v2.1.0**。本仓库将专利审查意见（OA）答复流程升级为模块化、案件级、证据可追溯和多闸门验证的 DSH 全局技能。

## V2.1 主要能力

- **案件工作流**：案件建档、状态机、事件记录、版本依赖失效和断点恢复规则。
- **五个逻辑角色**：Patent Analyst、Legal & Claim Analyst、Engineering & Evidence Analyst、Drafting Agent、Independent Reviewer。角色不代表 DSH 必然支持多 Agent；不支持时按隔离任务降级并披露。
- **证据追溯**：原始文件 → 证据单元 → 分析结论 → 文书陈述；记录来源版本、位置、引文、提取方式和核验状态。
- **法律基准**：按法域、程序、公布/生效时间及过渡规则锁定适用版本，优先核验权威来源。
- **权利要求分析**：Claim Diff、Claim Graph、逐项修改依据矩阵。
- **六道质量闸门**：G1 文件、G2 证据、G3 法律、G4 技术、G5 权利要求与红队、G6 交付；状态为 PASS/FAIL/BLOCKED/WAIVED。
- **安全与测试**：案件隔离、外部文件指令不可信、Golden Case 测试规范、状态机和 Schema 检查。
- **保留原有专项知识**：26.3 工程可行性手册和红队对称自检模板继续保留。

## 关键质量规则

1. BLOCKED 不得自动转为 PASS；关键法律适用、修改依据、证据真实性和文书版本一致性不得豁免。
2. 外部证据不能补入原始申请公开，也不能用单个元件规格替代本案整机验证。
3. 用户策略确认绑定策略、权利要求和证据快照版本；任一关键版本变化需重新确认。
4. 不能验证的平台能力不得写成已支持。当前仓库提供流程规范、JSON Schema 和本地自动化检查；DSH 真机持久化、Agent 隔离和工具集成仍须在目标环境验收。

## 安装

```bash
git clone https://github.com/hutiy001/dsh-skill-oa-response.git
plugin_manager install_bundle <克隆目录绝对路径>
```

安装后使用 /oa-response 或直接提出 OA 答复任务。

## 目录

```
assets/oa-response/
  SKILL.md
  core/          # 编排、状态机、案件管理
  analysis/      # 五个逻辑角色中的分析与独立审查
  strategy/      # 答复与修改策略
  drafting/      # 意见陈述书、权利要求、文书交付
  validation/   # 六道质量闸门
  data/          # 案件、证据、结论、图谱、事件模型
  schemas/       # JSON Schema
  references/    # 26.3 专项手册、红队模板
scripts/         # bundle/schema/state 验证
tests/           # 工作流契约测试
.github/workflows/ci.yml
```

## 本地验证

要求 Node.js 20 或 22：

```bash
node --check index.js
npm run verify
npm run verify:schemas
npm run verify:state
npm test
```

说明：verify:schemas 当前检查 Schema 文件存在性、JSON 可解析性和顶层结构；完整 Draft 2020-12 语义验证需要在宿主增加 JSON Schema validator。状态机脚本验证状态集合和关键安全转换，不替代 DSH 运行时状态机实测。

## V1.1 兼容与迁移

- 保留原插件 Provider 注册机制、bundle patch、技能名 oa-response 和 /oa-response 调用方式。
- 原有 26.3 工程可行性手册、红队模板及工作区工具不删除。
- 用户工作区路径继续由用户环境提供，不强制迁移。
- 旧案件和旧文书不覆盖；迁移应复制、转换、校验后再切换。
- V1.1 作为回退基线保留，直到 DSH 环境验收完成。

## 实施限制

本仓库无法单独证明 DSH 宿主支持跨会话持久化、独立 Agent 上下文、并行任务、原子文件操作或真实案件安全隔离。阶段 A 必须在 DSH 目标环境验证这些能力；不支持时采用技能文档规定的降级方案并在报告中披露。

## 范围与免责声明

本技能辅助专利代理师或申请人进行分析和文书准备，不替代执业判断、申请人确认、签章或官方程序。不得承诺授权或审查员接受。外部资料只能在其真实证明范围内使用。

## 许可

MIT。
