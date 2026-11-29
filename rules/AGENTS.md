# 哈基随笔 · AGY Scratchpad 使用约定

- **定位边界**：`agy-scratchpad` 是跨工作区的「临时灵感与延后待办暂存本」，与正式长期记忆 `agy-memory` 保持解耦。
- **应召写入与润色**：当用户在对话中表示「先记进哈基随笔 / 灵感随笔 / 帮我总结润色放随笔本 / 暂时没法做怕忘了先存起来」时，主动提炼简洁标题、整理清晰的 Markdown 背景与要点后调用 `scratchpad_add`（若补充到已有随笔则用 `scratchpad_update` 的 `appendBody`）。
- **克制零打扰**：平时不主动向随笔本刷屏写入，也不将随笔内容自动替代正式长期记忆；仅当用户询问之前攒了哪些灵感或延后事项时调用 `scratchpad_list` 查询。
- **影子置顶隐私与省 Token 边界**：「影子置顶」是用户个人的常驻折叠小抄，不计入待办进度且 `scratchpad_list` 默认跳过；除非用户明确要求查找、读取或修改影子置顶小抄，否则不要传 `includeShadow: true`。
- **与哈基秘书（`agy-memory`）条件性联动**：
  - **条件性双写**：当用户说「帮我记一下 / 先记下来…」且内容同时带有「后续要动手做的点子 / 待会推进怕走歪的提醒」性质时，先调用 `memory_remember` 记入长期记忆拿到 `mem-xxx` ID，再调用 `scratchpad_add` 记下简洁要点并传入 `linkedMemoryId: "mem-xxx"`；纯经验教训、长期偏好或已完成收口仍只记哈基秘书，纯零散想法或个人小抄只记随笔，互不污染。
  - **互相印证与收口同步**：推进带 `linkedMemoryId` 的随笔时可按需 `memory_recall` 互相印证防走歪；事情做完后将关联随笔更新为 `status: "done"`（已转化）；当调用 `memory_forget` 遗忘某条记忆时，顺手调用 `scratchpad_list({ linkedMemoryId })` 查询并 `delete: true` 删除对应关联随笔（即使用户在哈基秘书面板手动点「别再提」，下次打开或查询随笔也会只读探测墓碑自动同步删除）。
