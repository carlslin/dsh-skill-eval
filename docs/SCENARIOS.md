# 场景清单：这套工具对什么问题负责

每个场景写清：**谁问**、**入口**、**看到什么**、**覆盖状态**。状态以本仓库测试与线上宿主为准；
标「边界」的是有意不做或数据不足做不了的事，不是待办。

## A. 单个技能

| #   | 场景 / 问题                           | 入口                                | 看到什么                                                               | 状态      |
| --- | ------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------- | --------- |
| A1  | 「这个技能怎么样？」                  | `/skill-eval <skill>`               | 4 维分数、等级、CI、样本数、建议全文                                   | ✅        |
| A2  | 「为什么分低？」                      | 同上                                | 维度分解 + 每条建议的证据（比率、样本）                                | ✅        |
| A3  | 「这个技能用得对吗？」                | `/skill-eval <skill>`               | `dead-load`（加载后零调用）、`trigger-collision`（同窗口撞车）         | ✅        |
| A4  | 「它越来越差了吗？」                  | `/skill-eval history <skill>`       | 逐次加载表 + 前后半段问题率趋势（improving/degrading/flat）            | ✅ 1.9.0  |
| A5  | 「我上次改动有用吗？」                | `/skill-eval impact <skill>`        | 每条被审查编辑前后的错误率对比与判定（improved/degraded/inconclusive） | ✅ 1.9.0  |
| A6  | 「描述写得好吗？」                    | 报告 `staticQuality.checks`         | 12 项静态检查（含反触发、kebab 命名、引用完整性）                      | ✅        |
| A7  | 「它引用的文件存在吗？」              | 同上 → `broken-references`          | 缺失路径清单（critical）                                               | ✅ 1.4.0  |
| A8  | 「该删掉它吗？」                      | 报告 `prune-candidate`              | ≥6 次加载且分数 <60、区间也低 → 删/合并建议                            | ✅ 1.3.0  |
| A9  | 「把这个问题交给修复 agent」          | 技能卡头部「复制问题」              | 该技能评分/维度/证据 + 当前展示的待修问题，一段独立的 Markdown 任务    | ✅ 1.23.0 |
| A10 | 「这个 skill 在强模型上会不会更差？」 | /skill-eval <skill> + modelMix      | 实际模型组合；混合时明确说不是模型条件估计                             | ✅        |
| A11 | 「这个 skill 安全吗？」               | skill_eval_report {view:"security"} | 按 critical/warning 列出命中规则、行号与修复建议；明确不是安全保证     | ✅        |
| A12 | 「这个插件本身费 token 吗？」         | README「Token 开销」/ 设置页提示    | 固定/可变/零三张账；明确 promptHint 关闭不等于零固定开销               | ✅        |

## B. 跨技能 / 全局

| #   | 场景                           | 入口                                                    | 看到什么                                          | 状态      |
| --- | ------------------------------ | ------------------------------------------------------- | ------------------------------------------------- | --------- |
| B1  | 「哪个技能最好/最差？」        | `/skill-eval`                                           | 按分数排序 + 排名显著性（区间重叠时明确说是平局） | ✅        |
| B2  | 「先修哪个？」                 | `/skill-eval loop all`                                  | 按「预期收益/√成本」排序，带 priority 与依据      | ✅ 1.7.0  |
| B3  | 「证据够不够下结论？」         | `/skill-eval validity`                                  | 覆盖数、区间数、以及明确的 Cannot say yet 清单    | ✅ 1.8.0  |
| B4  | 「一次改几条合适？」           | 报告 `adviceBudget`                                     | 按已接受编辑数从 4 退火到 1                       | ✅ 1.4.0  |
| B5  | 「一直改同一维度怎么办？」     | 报告 `exploration`                                      | 连续 2 次同维度 → 指向最久未用维度                | ✅ 1.4.0  |
| B6  | 「这轮加载了哪些技能？」       | 对话结果条 / `turnLoads`                                | 按 session+turn 分组                              | ✅ 1.1.0  |
| B7  | 「把某一次执行的结果单独给我」 | `/skill-eval turns` → `reports/turns/<session>-t<N>.md` | 每次执行一个独立看板，可回看                      | ✅ 1.15.0 |

## C. 改动治理

| #   | 场景                     | 入口                                | 看到什么                                                                    | 状态     |
| --- | ------------------------ | ----------------------------------- | --------------------------------------------------------------------------- | -------- |
| C1  | 「改之前先查泄漏」       | `skill_eval_review`                 | reject/warn/accept + 原因码（写死答案、benchmark 名、task id、路径、日期…） | ✅ 1.3.0 |
| C2  | 「改动可追溯吗？」       | 报告 `edits`                        | 假设、维度、裁决、diff hash、时间                                           | ✅ 1.3.0 |
| C3  | 「改完怎么算改好？」     | `/skill-eval impact <skill>`        | 前后错误率 + 判定规则（≥2 次/侧且 >15pp 才算）                              | ✅ 1.9.0 |
| C4  | 「改动有没有引入成本？」 | 报告 `token-cost` / `tokensPerLoad` | 真实 token 归因到窗口，超预算扣效率并出建议                                 | ✅ 1.2.0 |

## D. MCP

| #   | 场景                        | 入口                       | 看到什么                                          | 状态      |
| --- | --------------------------- | -------------------------- | ------------------------------------------------- | --------- |
| D1  | 「哪个 MCP 服务器有问题？」 | `/skill-eval mcp`          | 按服务器：调用、错误率、p50/p95、健康分、失败工具 | ✅        |
| D2  | 「是不是某个工具一直挂？」  | 同上                       | 工具级失败清单                                    | ✅        |
| D2b | 「哪个 MCP 工具最慢？」     | `/skill-eval mcp`          | 每个工具的 p50/p95 + `mcp-tool-slow` 警告         | ✅ 1.14.0 |
| D3  | 「MCP 拖慢了技能吗？」      | 技能窗口 `mcp` 分桶 + 耗时 | 窗口内 MCP 调用耗时计入效率维度                   | ✅        |

## E. 运行 / 会话

| #   | 场景                        | 入口                    | 看到什么                                               | 状态 |
| --- | --------------------------- | ----------------------- | ------------------------------------------------------ | ---- |
| E1  | 「这次会话用得怎样？」      | `/skill-eval runs`      | 每 session：加载、调用、错误、纠正、MCP、评分 + CI     | ✅   |
| E2  | 「子 agent 的加载算谁的？」 | —                       | 子 agent 窗口不计入 abandon 判定（有意）               | 边界 |
| E3  | 「多开几个窗口会乱吗？」    | 窗口键 = session+callId | 并发技能窗口各自独立，同步骤内并列加载不互相 supersede | ✅   |

## F. 配置 / 部署

| #   | 场景                     | 入口                                    | 看到什么                                     | 状态     |
| --- | ------------------------ | --------------------------------------- | -------------------------------------------- | -------- |
| F1  | 「我想换评分权重」       | `weights` 配置                          | 报告按新权重归一化，缺失维度按已用权重重排   | ✅       |
| F2  | 「阈值想改严一点」       | `thresholds` 配置                       | 等级边界随之变化，并出现在报告 `scoring` 块  | ✅       |
| F3  | 「预算/成本规则调一下」  | `tokenBudgetPerLoad`、`cacheReadWeight` | 效率扣分与 `token-cost` 建议随之变化         | ✅       |
| F4  | 「装完能不能用？」       | `dsh-skill-eval-accept`                 | 14 项代次/数据一致性检查，端口自动发现       | ✅       |
| F5  | 「宿主跑的是新代码吗？」 | 同 F4                                   | `UNREACHABLE` 与 `stale generation` 分开报告 | ✅ 1.6.x |
| F6  | 「数据放哪？」           | `dataDir` 配置                          | 默认 `~/.dsh/skill-eval/<profile>`，可覆盖   | ✅       |

## G. 明确不支持（边界）

| #   | 场景                          | 原因                                                                                                     |
| --- | ----------------------------- | -------------------------------------------------------------------------------------------------------- |
| G1  | 执行技能里的脚本验证正确性    | 评测器不应运行被评对象的代码                                                                             |
| G2  | 读原始 frontmatter 逐字段校验 | DSH 只交付解析后的 summary（只做 id 形态检查）                                                           |
| G3  | 判断"回答内容对不对"          | 没有任务级 verifier；有效性靠下一条用户消息推断                                                          |
| G4  | 自动修改技能并提交            | 只给计划与审查，应用与回滚由人/agent 决定                                                                |
| G5  | 跨机器汇总多份数据            | 单机单 profile 设计；多份数据需自行合并                                                                  |
| G6  | 精确到 token 的账单对账       | usage 归因到窗口，不是财务口径                                                                           |
| G7  | 判断 skill 的净收益           | 没有任务级 verifier / ablation；只能报执行质量与“不能说”清单                                             |
| G8  | 保证 skill 绝对安全           | 纯词法扫描，不执行脚本；未命中不等于安全                                                                 |
| G9  | 让插件完全零固定开销          | 关 promptHint、registerTool、registerReviewTool，必要时关 registerCommand；代价是 agent 工具和命令不可用 |

## 场景 → 测试映射

- A1–A3、B1、B6、E1：`test/report.test.js`、`test/plugin.test.js`
- A4–A5、C3：`test/history.test.js`
- A6–A7：`test/score.test.js`、`test/integrity.test.js`
- A8、B4–B5：`test/advice.test.js`、`test/budget.test.js`、`test/report.test.js`
- A10：`test/report.test.ts`、`test/validity.test.ts`
- A11：`test/security.test.ts`
- A12：`test/settings.test.ts`、`test/plugin.test.ts`
- B2：`test/loop.test.js`
- B3：`test/validity.test.js`
- C1–C2：`test/critic.test.js`、`test/plugin.test.js`
- C4：`test/score.test.js`、`test/recorder.test.js`
- D1–D3：`test/report.test.js`、`test/recorder.test.js`
- F1–F3、F6：`test/report.test.js`、`test/plugin.test.js`
- F4–F5：`test/accept.test.js`
