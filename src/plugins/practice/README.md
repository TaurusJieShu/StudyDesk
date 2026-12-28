# practice 插件：错题整理、冻结组卷与统一间隔复习

第三刀（Cut-3）后端插件。复用主库 `studydesk.db`（SQLite WAL，`new DatabaseSync(ctx.store.dbPath)`），
不写 Vault，不引入任何新依赖。

## 文件

| 文件           | 职责                                                                                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `scheduler.ts` | 纯函数：四互斥复习桶、SM-2 + 犹豫降档 + 考期压缩、判分纠正后的历史重放、组卷排序                                                  |
| `store.ts`     | 五张表（`practice_questions` / `practice_question_revisions` / `practice_papers` / `practice_attempts` / `practice_corrections`） |
| `service.ts`   | `PracticeService implements PracticeApi`，完整业务服务                                                                            |
| `markdown.ts`  | 做题版 Markdown 渲染（题面 + 作答留白 + 末尾 `<details>` 折叠答案与解析）                                                         |
| `routes.ts`    | 本机 HTTP 路由 `/api/practice/*`                                                                                                  |
| `ipc.ts`       | `registerPracticeIpc(ipcMain, service)`，通道与 `src/preload/app.ts` 一一对应                                                     |
| `index.ts`     | `createPracticePlugin()`（返回含 `readonly service: PracticeService` 的插件）                                                     |
| `v2` 扩展      | `src/plugins/practice-v2/**` 作为 practice 插件内部扩展；不注册第 8 个插件，首版不挂 HTTP 路由                                    |
| `smoke.ts`     | 全链路冒烟脚本（编译后 `node dist/plugins/practice/smoke.js`）                                                                    |

## 复习桶（四互斥）

`determineReviewBucket(state, now)` 按以下顺序判定：

1. `attemptCount === 0` → `unpracticed`
2. `box >= 4` 且最近一次作答正确且未犹豫 → `mastered`
3. `nextReviewAt <= now`（或缺失）→ `due`
4. 其余 → `upcoming`

读取时始终按当前时间重新推导桶；同时回写 `practice_questions.bucket` 列保持落库值一致。

## 间隔更新（`updateScheduleAfterAttempt`）

| 作答结果                                                            | box               | intervalDays                                                                   | easeFactor           |
| ------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------ | -------------------- |
| 答错                                                                | `0`               | `1`（连续错 ≥ 2 次记 `priority = 1` 次日优先）                                 | `max(1.3, ef - 0.2)` |
| 答对但犹豫（`activeSeconds >= 阈值` 或自信度 `hesitant`/`guessed`） | `min(2, box + 1)` | `min(3, max(1, round(prev * 1.2)))`，永不会直接进 `mastered`                   | 不变                 |
| 答对且自信                                                          | `min(5, box + 1)` | `1 → 3 → 7 → 15 → 30` 天，按 `easeFactor / 2.5` 缩放；`box >= 4` 进 `mastered` | 不变                 |

默认犹豫阈值 45 秒（`DEFAULT_HESITATE_THRESHOLD_SECONDS`）。
距考期 ≤ 30 天时 `compressIntervalForExam` 会压缩长间隔（3 天内 → 1 天；7 天内 → 2 天；14 天内 → 4 天；21 天内 → 7 天；30 天内 → 14 天）。

## 组卷（`selectQuestionsForPaper`）

- 强度预设：`light` 8 题、`standard` 15 题、`sprint` 30 题、`smart` 12 题，`count` 可覆盖。
- 优先级：`due`（超期越久越前 → 错次越多越前 → 次日优先标记）→ 曾犹豫题 → `unpracticed` →
  `upcoming`（传 `examDate` 且距考期 ≤ 30 天时，等待天数被压缩、错题权重按考期紧迫度放大）→ `mastered`。
- `avoidRecentlyCorrect` 过滤“最近一次作答在 3 天内且生效判分为正确”的题目。
- 组卷时把当前题面完整冻结到 `practice_papers.frozen_questions_json`，之后改题不影响历史卷面。

## 作答证据链与判分纠正

- 每次作答追加一行 `practice_attempts`；`is_correct` 是原判，写入后永不覆盖。
- `correctAttempt` 只向 `practice_corrections` 追加审计记录（`previous_correct` 为当时生效判分），
  更新 `effective_correct`，并用 `replayScheduleFromAttempts` 按 `createdAt` 顺序重放整题历史，
  重新推导 `box / easeFactor / intervalDays / nextReviewAt / wrongCount / bucket`。
- 每次修改题面等字段：`revision + 1` 并向 `practice_question_revisions` 追加完整快照（创建时也写 revision 1）。

## 本机 HTTP 路由（由网关 `ctx.routes.registerRoute('practice', ...)` 挂载）

| 方法                 | 路径                                                                                                 | 说明                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------- |
| GET                  | `/api/practice/summary`                                                                              | `{ ok, summary }`                       |
| GET                  | `/api/practice/questions?subject=&module=&chapter=&topic=&buckets=due,upcoming&types=single&search=` | `{ ok, questions }`                     |
| POST                 | `/api/practice/questions`                                                                            | 创建题目，body 为 `CreateQuestionInput` |
| PATCH / PUT / DELETE | `/api/practice/questions/:id`                                                                        | 改题 / 删题                             |
| GET                  | `/api/practice/questions/:id/revisions`                                                              | 修订历史                                |
| POST                 | `/api/practice/papers`                                                                               | 冻结组卷，body 为 `GeneratePaperInput`  |
| GET                  | `/api/practice/papers` / `/api/practice/papers/:id`                                                  | 卷列表 / 卷详情（含冻结题面）           |
| POST                 | `/api/practice/papers/:id/complete` / `/export`                                                      | 完成卷 / 导出 Markdown                  |
| POST                 | `/api/practice/attempts`                                                                             | 提交作答（超阈值自动标犹豫）            |
| GET                  | `/api/practice/attempts?questionId=...`                                                              | 作答与纠正历史                          |
| POST                 | `/api/practice/corrections`                                                                          | append-only 判分纠正                    |

## Markdown 导出

`exportPaperMarkdown(paperId)` 写到 `<userData>/exports/papers/<paperId>.md`（不进入 Vault），
返回 `{ ok, path, markdown }`。卷面只使用冻结快照。

## 集成

```ts
import { createPracticePlugin, registerPracticeIpc } from './plugins/practice';

const practice = createPracticePlugin();
await practice.init(kernelCtx); // 初始化表、注册 /api/practice/* 路由
registerPracticeIpc(ipcMain, practice.service); // 一行接入 window.studydesk.practice.*
registerPracticeV2Ipc(ipcMain, practice.v2, { isTrustedSender: isTrustedWorkbenchFrameSender });
```

`PracticeV2Service` 复用同一个 `studydesk.db` 与同一个同步 SQLite 连接，所有复合写入走
`PracticeService.runWriteSync(ctx => ...)` 的单一 `BEGIN IMMEDIATE` 事务；旧卷/旧 API 行为保持不变。
V2 侧车表、共享冻结契约、私有贴图与受限导出分别位于
`src/shared/practiceV2.ts` 与 `src/plugins/practice-v2/{storeV2,serviceV2,assetsV2,exportV2,ipcV2}.ts`。

## 冒烟验证

```bash
npm run build:main && node dist/plugins/practice/smoke.js
```

覆盖：建题 → 冻结组卷 → 改题不改卷 → 超阈值自动犹豫 → 连错 → 到期 → 两次 append-only 纠正与排期重放 →
`mastered` → `avoidRecentlyCorrect` → 导出 Markdown → HTTP 路由 → IPC 注册 → 插件 init。
