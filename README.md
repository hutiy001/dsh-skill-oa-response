# 审查意见答复助理技能｜dsh-skill-oa-response

**当前版本：v2.1.0**。本仓库将专利审查意见（OA）答复流程升级为模块化、案件级、证据可追溯和多闸门验证的 DSH 全局技能。

## V2.1 主要能力
- 案件建档、状态机、机器可读转换表、事件记录、版本依赖失效和断点恢复规则。
- 五个逻辑角色：Patent Analyst、Legal & Claim Analyst、Engineering & Evidence Analyst、Drafting Agent、Independent Reviewer。角色不代表 DSH 必然支持多 Agent；不支持时按隔离任务降级并披露。
- 原始文件 → 证据单元 → 分析结论 → 文书陈述的证据追溯链。
- 法律基准按法域、程序、公布/生效时间及过渡规则管理。
- Claim Diff、Claim Graph、逐项修改依据矩阵。
- 六道质量闸门：G1 文件、G2 证据、G3 法律、G4 技术、G5 权利要求与红队、G6 交付。
- 案件隔离、外部文件指令不可信、Golden Case 测试规范和 Node 自动化检查。
- 保留原有 26.3 工程可行性手册与红队对称自检模板。

## 关键质量规则
1. BLOCKED 不得自动转为 PASS；关键法律适用、修改依据、证据真实性和文书版本一致性不得豁免。
2. 外部证据不能补入原始申请公开，也不能用单个元件规格替代本案整机验证。
3. 用户策略确认绑定策略、权利要求和证据快照版本；任一关键版本变化需重新确认。
4. 不能验证的平台能力不得写成已支持。DSH 真机持久化、Agent 隔离和工作区工具仍须在目标环境验收。

## 安装
```bash
git clone https://github.com/hutiy001/dsh-skill-oa-response.git
plugin_manager install_bundle <克隆目录绝对路径>
```
安装后使用 /oa-response 或直接提出 OA 答复任务。

## 本地验证
要求 Node.js 20 或 22：npm run verify、npm run verify:schemas、npm run verify:state、npm test。verify:schemas 检查 Schema 文件存在性、JSON 可解析性和顶层结构；完整 Draft 2020-12 语义验证需要宿主增加 JSON Schema validator。状态机脚本检查机器可读转换表，不替代 DSH 运行时实测。

## 兼容与限制
保留 V1.1 Provider 注册机制、bundle patch、技能名和旧工作区工具。旧案件和旧文书不覆盖；迁移须复制、转换、校验后再切换。仓库无法单独证明 DSH 支持跨会话持久化、独立 Agent 上下文、并行任务、原子文件操作或真实案件隔离；须在 DSH 目标环境验证。

## 免责声明
本技能辅助专利代理师或申请人进行分析和文书准备，不替代执业判断、申请人确认、签章或官方程序。不得承诺授权或审查员接受。外部资料只能在其真实证明范围内使用。

MIT License。
