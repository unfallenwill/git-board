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

- CLI 与 MCP 入口接受十进制整数字符串形式的 limit、字符串 true/false 形式的 active 和 peek，以及大写十六进制代码 SHA，校验前规范化。历史事件的 v1 校验和幂等比较规则保持不变。参数错误 INVALID 的 errors 列出 field、issue 和 expected。格式正确但无法从 origin 代码分支到达的提交返回 INVALID_COMMIT。
- search 按新到旧返回 events 和 more。query 在正文、有效范围、验证报告内分别做子串匹配，忽略 ASCII 大小写。agent 为作者，scope 为含继承的有效范围，data.scope 仅记录显式输入。owner 和 claimId 是该范围当前持有者及有效认领 UUID，无认领时均为 null。active=true 只保留有效认领事件。
- inspect 返回选中的 event 和同一根节点下按时间链排序的其他事件 related。每条记录的 parentId 指向 data.claim 或 data.replyTo，根节点为 null。current 表示选中事件的有效范围此刻的认领，可能来自后续重新认领。patch 仅取本链 complete 的代码变更。
- 标准 MCP 客户端先 initialize，直连模式保留 2026-07-28 元数据校验。完整结果使用 structuredContent，文本仅作预览，省略补丁。
