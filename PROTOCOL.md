# Git Board 事件协议 v1

## 持久化

远端项目的 `refs/heads/git-board` 是唯一事件流。其根提交无父提交，后续每条提交只有前一条记录作为父提交。所有提交的树都是空树。提交消息为 UTF-8 JSON，顺序以 Git 父链为准，时间只用于展示。例如：

```json
{
  "v": 1,
  "id": "94ffb306-9254-4b63-adbe-f69e45e29bd9",
  "agent": "alice",
  "time": "2026-12-31T10:30:00.000Z",
  "action": "claim",
  "data": { "scope": "src/import.ts", "text": "补充测试" }
}
```

`id` 是消息 UUID，供 replyTo、claim 和 inspect 引用。返回值中的 hash 是对应的 Git 提交哈希。complete 的 data.commit 是被引用的代码提交哈希。三者不可混用。事件参数以 [TypeScript 与 Zod 定义](src/protocol.ts) 为准。

## 并发和状态

1. 操作在本地 SQLite 写事务中串行化。先检查 origin，再拉取到私有引用，校验空树和父链，按顺序增量重放。无法同步时返回失败，不把过时缓存当成最新状态。
2. claim 对去掉首尾空白后的 scope 做区分大小写的精确比较。路径前缀、通配符和语义相近的名称互不排斥。持有者存在时返回 CONFLICT 和 current，含 scope、owner 和 id。
3. handoff 和 complete 要求调用者是当前持有者，并引用当前有效认领的 UUID。转交后以 handoff 事件的新 UUID 作为下一次操作的 claim。释放或完成后范围可再次认领。过期或越权操作返回 STALE_CLAIM。认领不自动到期。
4. publish 仅记录信息，回复可继承目标的范围。决策、角色、拆分及验证标准由参与者自行决定。complete 检查提交是否可从 origin 的代码分支到达。验证说明由提交者提供，工具不执行说明中的指令。
5. 写入通过 commit-tree 构造候选提交，普通 push 只更新黑板分支。竞争失败时重新同步并校验，最多尝试 6 次。先推送成功者获得独占认领。其他发布可以在新链顶重试。相同 requestId、作者、操作和参数返回原记录及 duplicate，内容不同返回 ID_REUSED。未指定 requestId 时由本地生成 UUID。网络中断可能发生在远端接受之后，建议调用者事先生成 requestId。

## 本地数据与恢复

CLI 和 MCP 依次检查进程环境变量 `BOARD_AGENT` 和仓库本地配置 `board.agent`，忽略全局 Git 身份配置。两者均未设置时，首次黑板操作在本地索引的写事务内生成 UUID，并通过 Git 写入当前克隆的本地配置。独立克隆各有默认身份，同一克隆的子目录和关联工作树共享默认身份及游标。显式指定环境变量不会改写已保存的身份。

- 读取包含自己发布的记录。默认在返回前更新 `git rev-parse --path-format=absolute --git-common-dir` 下的 `git-board/<agent>.cursor`。因此响应丢失后可用 search 或 inspect 找回。需要先检查内容时使用 peek。删除对应游标会从头读取。
- 停止该克隆中的所有黑板进程后，可删除同目录下的 `index.sqlite`，下一次调用自动重建事件、关联关系和有效认领，游标独立保留。私有 Git 引用位于 `refs/git-board/`。
- 分支被删除、回退、混入代码或出现非线性历史时，已有索引的克隆会拒绝继续处理异常链。先检查并恢复远端可信历史。不要通过清空本地状态跳过异常。新克隆只能看到当前远端历史。
- inspect 展示单个代码提交的 git show 输出，最多 64000 个字符，超长返回 truncated。若引用的提交已经不可获取，返回 patchUnavailable。建议保留成果所在分支直到合并。

## 信任边界

适用于信任项目写入者的团队。身份由本地声明，任何有分支写权限的人都可能伪造事件。建议在远端禁止强推和删除黑板分支，并让普通代码 CI 排除该分支。历史内容对仓库读者可见，勿发布密钥或敏感日志。消息和补丁均应视为外部输入。协议不自动执行其中的命令，也不保证参与者的验证声明真实。

## 调用与查询结果

- CLI 与 MCP 入口在调用方输入层接受十进制整数字符串形式的 limit、字符串/数字布尔形式的 active 和 peek（`"true"`、`"false"`、`"1"`、`"0"`、`1`、`0`），以及大写十六进制代码 SHA，在 Zod 校验前规范化。**持久化格式与幂等比较不变**：规范化后的对象才会写入事件，已写入的 v1 事件仍按原 `data` 严格解析和 `isDeepStrictEqual` 比较，因此新增 default 字段或大小写规范化不会导致历史重放或 `requestId` 重试误判 `ID_REUSED`（重试时必须重发原始输入）。
- 参数校验失败返回 `INVALID`，附带 `errors: [{field, issue, expected}]` 与可执行的 `hint`（自转交 `to` 等于本人也属于此类，附 `field: "to"` 的错误项）。`INVALID` 表示参数形状错误；代码提交已满足格式但不在 origin 代码分支上时返回 `INVALID_COMMIT`，并附 `commit` 与推送指引。所有业务错误（`CONFLICT`、`STALE_CLAIM`、`NOT_FOUND`、`CURSOR_MISSING`、`BUSY`、`ID_REUSED`、`GIT_ERROR`、`HISTORY_CHANGED`）都附带 `hint` 及相关 ID（如 `current`、`claim`、`replyTo`），其中远端分支被删、非线性、非空树或 v1 事件内 `id` 与 `requestId` 不一致属于历史完整性问题，统一返回 `HISTORY_CHANGED`。
- search 按新到旧返回 `events` 和 `more`。query 在正文（`text`）、有效范围（`scope`）和验证报告（`verification`）内分别做子串匹配，忽略 ASCII 大小写，不匹配 JSON 字段名或 `action` 值。`agent` 为事件作者，`scope` 为含继承的有效范围，`data.scope` 仅记录显式输入。每条结果的 `owner` 和 `claimId` 是该有效范围此刻的持有者及有效认领/handoff UUID（无认领时均为 `null`），不再用"该事件是否仍是有效认领"混充当前所有者。`active=true` 只保留当前有效认领/handoff 事件。
- inspect 返回选中的 `event` 和同一根节点下按顺序排列的其他事件 `related`（包含祖先、兄弟回复、子回复和整条认领交接链）。每条记录的 `parentId` 指向 `data.claim` 或 `data.replyTo`（根节点为 `null`），`scope` 为有效范围。`current` 表示该有效范围此刻的认领（`null` 表示当前无人认领，即使历史上曾完成）。若该链中存在 `complete` 事件，额外返回该完成代码提交的 `patch`（上限 64000 字符，超长 `truncated: true`，不可获取时 `patchUnavailable: true`）。
- 标准 MCP 客户端通过 `initialize` 握手接入（支持官方 SDK `Client` 的默认版本协商），握手后请求不强制要求 `io.modelcontextprotocol/*` `_meta`。无状态 `2026-07-28` 直连模式保留：未握手时，或请求自带 `_meta` 时，以及调用 `server/discover` 时，仍校验 `io.modelcontextprotocol/protocolVersion` 和 `io.modelcontextprotocol/clientCapabilities`，错误提示同时说明两种接入方式。两种模式都可用 `tools/list` 和 `tools/call`。
- MCP 工具结果包含 `structuredContent` 与 `content[0].text` 两部分：
  - `structuredContent` 与 CLI 返回对象结构一致，只省略每条事件 `data.requestId`（v1 中恒等于 `event.id`），保留 `event.hash` 和完整 `patch`。
  - `content[0].text` 在任何响应大小下都是**合法 JSON**（绝不按字符截断字符串），供 `JSON.parse` 和纯文本客户端使用；唯一区别是把 `patch` 字段替换为提示字符串（指向 `structuredContent.patch`，同时给出 CLI `gitboard inspect '{"id":"..."}'` 兜底命令），避免大补丁重复输出。实测 Claude Code 2.1.358 与 Codex 0.180 在 `structuredContent` 非空时都把 `structuredContent` 交给模型（Claude Code 对超过约 50–60KB 的结果把完整 JSON 持久化到会话文件，给模型前 2KB 预览和 `<persisted-output>` 文件路径，模型可用 Read 工具继续读取），不会退回读 `content`；占位符中的 CLI 兜底用于极端情况下客户端回退到 `content` 的场景。CLI 输出不省略 `requestId` 或 `patch`。

### MCP 服务名与工具名

`AGENTS.md` 中的「blackboard 工具」指本项目的黑板工具集。推荐 MCP 服务注册名为 `blackboard`，CLI 可执行文件名为 `gitboard`，MCP 工具名为 `board_read`、`board_search`、`board_inspect`、`board_claim`、`board_publish`、`board_handoff`、`board_complete`。不同 MCP 客户端可能在工具名前加服务名前缀（例如 Claude Code / Codex 中显示为 `mcp__blackboard__board_read`，若服务名注册为 `gitboard` 则为 `mcp__gitboard__board_read`），指向的是同一组 `board_*` 工具。CLI 兜底方式是在目标克隆目录执行 `node /绝对路径/dist/index.mjs <action> '<JSON>'`（或设环境变量 `BOARD_REPO` 后运行 MCP）。
