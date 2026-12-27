/** Presentation-only localization of the pinned upstream viewer. Protocol keys,
 * imported documents, model identifiers and exported maps are never rewritten.
 * Keeping the adapter separate makes upstream upgrades reviewable. */
const entries = `
About agentplay|关于 AgentPlay
Agent|智能体
Agents|智能体
All|全部
All agents|全部智能体
All models|全部模型
All repos|全部仓库
All sessions|全部会话
All time|全部时间
Allow writes|允许写入
Apply|应用
Applied|已应用
Artifact|产物
At playhead|当前播放位置
Autotune|自动调优
Autotune daily|每日自动调优
Autotune this repo|自动调优此仓库
Autotune needs the local CLI|自动调优需要本地分析服务
Back to the default selection (Prompts and Errors)|恢复默认选择（提示与错误）
Back to your sessions|返回你的会话
Back to the main session|返回主会话
Blocked|受阻
Breadcrumb|导航路径
By agent|按智能体
By model|按模型
Cache misses|缓存未命中
Can write|可写入
Calls|调用次数
Causal path|因果路径
Change History|变更历史
Clear filters|清除筛选
Clear the tool-category filter|清除工具类别筛选
Close|关闭
Close the events list (Escape)|关闭事件列表（Esc）
Collapse sidebar|收起侧栏
Collapse to one combined row|合并为一行
Colour|颜色
Colour tiles by|色块指标
Commit|提交
Compacted|已压缩
Compaction|上下文压缩
Compactions|压缩次数
Compactions · peak context|压缩次数与上下文峰值
Completed|已完成
Components|组成项
Connect your PRs|连接合并请求
Context|上下文
Context hygiene|上下文管理
Context now against the session peak|当前上下文相对会话峰值
Context window|上下文窗口
Continue without email|暂不填写邮箱
Copied|已复制
Copy|复制
Copy link|复制链接
Copy link to current view|复制当前视图链接
Copy-only|仅复制
Cost|费用
Cost per PR|每个合并请求的费用
Could not load sessions|无法加载会话
Could not load scan settings|无法加载扫描设置
Could not load this session map|无法加载此会话地图
Could not write|无法写入
Dead subagents|中止的子智能体
Delay|延迟
Delays|延迟
Delays (total)|总延迟
Delivery at build time|构建时生成
Demo sessions|示例会话
Demo sessions. Run|示例会话。运行
Details|详情
Dismiss|忽略
Drag to resize · double-click to reset|拖动调整大小，双击重置
Drop session maps to open them|拖入会话地图文件以打开
Edit|编辑
Edits|修改
Edits to files never read first|未先读取就修改的文件
Email|邮箱
Entelligence for teams|Entelligence 团队版
Error|错误
Errors|错误
Error signal|错误信号
Error signals|错误信号
Event|事件
Events|事件
Event categories: highlight on the timeline, map and activity|事件类别：在时间轴、地图和活动中高亮
Exec|执行
Exploration|探索
Failing commands|失败的命令
Files|文件
Files edited 3+ times|修改至少三次的文件
Filter sessions by coding agent|按编程智能体筛选会话
Filter the map, timeline and side panel|筛选地图、时间轴与侧栏
Filters|筛选
Fix|修复
Fix now|立即修复
Fixes|修复建议
Get updates|获取更新
Highlight a path or name|高亮路径或名称
Highlight files|高亮文件
How sessions end|会话结束方式
Incomplete|未完成
Insights|统计洞察
Insights pages|统计洞察页面
Interrupted|已中断
Jump to start|跳到起点
LLM latency p50 / p95|模型延迟 P50 / P95
LLM request|模型请求
Last 30d|近 30 天
Last 90d|近 90 天
Loading Session Explorer|正在加载执行分析
Loading images|正在加载图片
Local sessions|本地会话
MCP server|MCP 服务
MTD|本月至今
Main|主智能体
Main agent|主智能体
Main session|主会话
Map|地图
Map not available|地图不可用
Model|模型
Model switch|模型切换
Models|模型
Never suggest this|不再建议
Next|下一个
Next image|下一张图片
Next match|下一个匹配
Next subagent|下一个子智能体
Not now|暂不
Open|打开
Open map file|打开地图文件
Opened files|已打开的文件
Outcome|结果
Outcome mix|结果分布
Overview|概览
PR closed|合并请求已关闭
PR comment|合并请求评论
PR merged|合并请求已合并
PR opened|合并请求已创建
PR rate|合并请求产出率
Pasted images|粘贴的图片
Pending Approval|待审批
Pick a session|选择会话
Playback speed|播放速度
Play|播放
Pause|暂停
Play (Space)|播放（空格）
Pause (Space)|暂停（空格）
Points on the table|待改善项
Pre-edit hook|编辑前钩子
Prev|上一个
Previous|上一个
Previous image|上一张图片
Previous match|上一个匹配
Previous subagent|上一个子智能体
Produced|产出
Progress through this window|当前范围进度
Prompt|提示
Prompts|提示
Promise|预期
Pull requests|合并请求
Re-reads|重复读取
Re-reads of unchanged files|重复读取未变更文件
Read|读取
Read how|了解原理
Read the whitepaper|阅读白皮书
Recent activity|最近活动
Repo|仓库
Repos|仓库
Repository Access|仓库访问权限
Reset|重置
Retries|重试
Retries after a failure|失败后的重试
Retry loops|重试循环
Review|审查
Review comments on this PR|此合并请求的审查评论
Review comments, traced to the edit behind them|追溯审查评论对应的修改
Revoke|撤销授权
Rules file|规则文件
Run Schedule|运行计划
Run health|运行健康度
Run health components|运行健康度组成
Run now|立即运行
Scanning your sessions…|正在扫描会话…
Search|搜索
Search heatmap|搜索热力图
Search sessions|搜索会话
Search subagents…|搜索子智能体…
Search titles, files, commands, MCP…|搜索标题、文件、命令、MCP…
Searched files by folder|按目录查看搜索过的文件
Searched vs edited|搜索与修改对比
See it on a sample PR|查看示例合并请求
See sample|查看示例
Select time window|选择时间范围
Session details|会话详情
Session events|会话事件
Session explorer sidebar|执行分析侧栏
Session sidebar|会话侧栏
Sessions|会话
Sessions that cost the most points|最影响健康度的会话
Sessions with maps|已有地图的会话
Show errors on the timeline|在时间轴显示错误
Show outputs on the timeline|在时间轴显示产出
Show sidebar|展开侧栏
Show the subagents|显示子智能体
Signals|信号
Signed up as|订阅邮箱
Skill|技能
Skills|技能
Skill written|已写入技能
Span|时间跨度
Spend|消耗
Split spend by|消耗分组
Steps|步骤
Subagent|子智能体
Subagents|子智能体
Subagents in this session|当前会话中的子智能体
The files it can change|允许修改的文件
The managed block|托管区块
The rule|规则
Ticket|工单
Time|时间
Time window|时间范围
Timeline|时间轴
Timeline axis|时间轴模式
Timeline: drag to scrub, hover for details|时间轴：拖动定位，悬停查看详情
Tool|工具
Tools|工具
Tool call|工具调用
Tool categories|工具类别
Top failing commands|失败最多的命令
Trace review comments to the edits behind them|追溯审查评论对应的修改
Try again|重试
Unavailable|不可用
Undo|撤销
Unique activity|独立活动
Unresolved errors|未解决的错误
User turn|用户轮次
Verification|验证
Verified|已验证
Verify|验证
View|视图
Waste|可避免的消耗
Waste split by bucket|按类别查看可避免的消耗
Web|网页
What fails|失败分析
What’s sent?|会发送哪些内容？
Window|范围
whole session|整个会话
Whole session|整个会话
at playhead / session|当前位置 / 全会话
cost share|费用占比
estimate|估算
estimated|估算
failed|失败
map not available|地图不可用
message|消息
provider-side|服务商侧
retry|重试
suggested|建议
Abandoned spend|中断任务消耗
Activity|活动
Added|已添加
Agent orchestration|智能体协作
API error|接口错误
Cloud / infra|云与基础设施
Convention never read|未读取的约定
Daily|每天
Disabled|已停用
Enabled|已启用
Estimated cost|估算费用
Execution|执行
Explore|探索
Failed|失败
File|文件
File search|文件搜索
File system|文件系统
Health|健康度
High|高
History|历史
Hook|钩子
Integration|集成
Latency|延迟
List|列表
Low|低
Manual|手动
Max context|最大上下文
Medium|中
No data|暂无数据
No errors|没有错误
None|无
Off|关闭
On|开启
Output|产出
Outputs|产出
Package|依赖包
Pending|待处理
Permissions|权限
Points|分数
Read-only|只读
Reason|原因
Requests|请求数
Restore|恢复
Rule|规则
Saved|已保存
Schedule|计划
Session|会话
Settings|设置
Shell|终端
Source|来源
Status|状态
Success|成功
Task|任务
Tasks|任务
Tokens|Token 用量
Total|总计
Unknown|未知
Updated|已更新
Waiting|等待中
Write|写入
command|命令
files|文件
models|模型
errors|错误
tool calls|工具调用
LLM requests|模型请求
est. cost|估算费用
files read|读取文件
files edited|修改文件
error signals|错误信号
context now|当前上下文
context|上下文
cost n/a|费用未知
No changes yet.|暂无变更。
No compaction|没有上下文压缩
No errors in this session.|此会话没有错误。
No errors yet at the playhead|当前播放位置尚无错误
No failed commands in this window.|此范围没有失败的命令。
No failures in this window.|此范围没有失败记录。
No file searches in this window.|此范围没有文件搜索。
No repos yet. Build your sessions with the CLI first.|暂无仓库，分析服务完成扫描后会显示。
No session maps yet|暂无会话地图
No sessions in this window.|此范围没有会话。
No sessions match this filter|没有符合筛选条件的会话
No sessions match this window and these filters.|没有符合当前时间范围与筛选条件的会话。
No sessions with cost data in this window.|此范围没有带费用数据的会话。
No subagent matches.|没有匹配的子智能体。
Nothing in this scope.|此范围暂无内容。
Nothing of this kind yet|此类别暂无内容
Nothing produced in this scope.|此范围暂无产出。
Nothing waiting.|没有待审批的项目。
Nothing to write: this names an integration to fix by hand.|无需写入文件，此建议需要手动修复对应集成。
Nothing specific stands out in this window. Fixes appear when a pattern can be traced to a named command, tool or server.|此范围暂无明显问题。识别到具体命令、工具或服务的问题模式后会给出修复建议。
A subagent has no further nesting.|子智能体没有更深层级。
Choose a session on the left to replay its map.|从左侧选择会话以回放执行地图。
Details stay on the machine that recorded the session.|详情仅保留在记录该会话的本机。
Images stay on the machine that recorded the session.|图片仅保留在记录该会话的本机。
It only edits its own block in each file.|仅修改各文件中的托管区块。
It was recorded in a format this page cannot draw yet. Refresh the page to pick up the latest version.|当前页面暂不支持此记录格式，请更新插件后重试。
Patterns across your sessions. Root sessions only; computed on this machine.|分析多个会话中的模式，仅统计根会话，在本机计算。
Pick another session from the list.|请从列表中选择其他会话。
Session maps appear here once a coding-agent session has been indexed. Try a longer window if you expected one.|会话完成索引后会显示在此处，也可以扩大时间范围查找。
Something went wrong fetching the map. Try again.|地图加载失败，请重试。
The list of recorded sessions did not load. Try again in a moment.|会话列表加载失败，请稍后重试。
This helper touched no files or tools in this scope.|此子智能体在当前范围内未访问文件或工具。
This session could not be displayed.|无法显示此会话。
This session has no stored map. Pick another session from the list.|此会话没有已保存的地图，请选择其他会话。
This session map needs a newer page|此地图需要更新版本的插件
This session was long, so the map stops at its first 20,000 events.|此会话较长，地图仅保留前 20,000 个事件。
agentplay is building maps from your coding-agent sessions. They appear here as they are ready.|AgentPlay 正在生成会话地图，处理完成后会陆续显示。
agentplay is the first step toward coding agents that learn from their own mistakes.|AgentPlay 帮助编程智能体从执行记录中发现问题并改进。
agentplay writes only to the four agent files, and every change can be undone.|AgentPlay 仅写入四类智能体配置文件，每次变更均可撤销。
Autotune could not be loaded. Update the CLI if it is older than this viewer.|无法加载自动调优，请更新插件的本地分析服务。
Run health could not be loaded. If the CLI is older than this viewer, update it.|无法加载运行健康度，请更新插件后重试。
Run health reads your local store through the CLI. Run|运行健康度通过本地分析服务读取记录。运行
Write to shared CLAUDE.md instead of CLAUDE.local.md|写入共享的 CLAUDE.md，而非 CLAUDE.local.md
Resize the timeline: drag, or use the up and down arrow keys; double-click to reset|拖动或使用上下方向键调整时间轴高度，双击重置
Session map: repositories, files, MCP tools, skills, subagents and errors touched in this session|会话地图：仓库、文件、MCP 工具、技能、子智能体与错误
categories follow the chips · click to pin on the timeline|类别与筛选项一致，点击固定到时间轴
of 100|/ 100
pts|分
and|和
or run|或运行
loaded|已加载
`.trim();
const explanations = `
A 0–100 score for how well your agents are set up and run, not how hard the work was. It adds five parts worth 20 points each.|评分范围为 0–100，衡量智能体的配置与执行质量，由五个各占 20 分的部分组成。
A command or tool was refused near the end: blocked by a hook or setting, or permission denied.|会话结束前有命令或工具被钩子、设置或权限限制阻止。
A few heavily searched files are normal. The useful signal is a folder agents search through in many sessions before reading anything.|少量文件被频繁搜索很正常。重点关注多个会话中反复搜索、却迟迟没有读取的目录。
A session is one conversation with a coding agent, from your first prompt to the end.|一次会话是从首次提示到结束的一段编程智能体对话。
Agents read these files at the start of each session:|智能体会在会话开始时读取这些文件：
Anything that grants an agent access or runs code (permissions, hooks) waits here for your OK.|涉及权限授予或代码执行的变更会在此等待你批准。
At the first Claude Code session each day, from a SessionStart hook in your user settings.|通过用户设置中的 SessionStart 钩子，在每天首次 Claude Code 会话时运行。
Bundled as a skill; loads when the task type matches|打包为技能，在匹配任务类型时加载
Calls to MCP servers, the external tools an agent can use, like Linear or GitHub.|对 MCP 服务的调用，例如智能体使用 Linear、GitHub 等外部工具。
Changes that grant access or run code. Autotune never makes these on its own.|涉及授权或执行代码的变更，自动调优不会自行应用。
Commands the agent may run without asking. Always asks you first.|配置智能体可免询问执行的命令；修改前始终先征求你的同意。
Compiled into CLAUDE.md when the session is built|会话构建时写入 CLAUDE.md
Cost is only known per model request, so a failed command is charged the request that read its result. Every bucket is an estimate.|费用按模型请求统计，失败命令的费用归入读取其结果的请求。各类别均为估算。
Each bar is split by why the command failed:|每个柱状图按命令失败原因划分：
Each change is measured on its own metric. A change with no effect after 15 sessions is removed.|每项变更按对应指标评估；经过 15 次会话仍无效果的变更会被移除。
Each part scores 0–20 from a formula over your sessions in the window. Select one to see its inputs and the sessions that cost the most points.|每部分根据当前范围内的会话计算 0–20 分。选择后可查看评分依据及主要扣分会话。
Edits followed by a passing test, build or lint|修改之后通过测试、构建或代码检查
Environment health|环境健康度
Every failed action, grouped by where it failed. The names under each group are error classes.|按发生位置分组展示失败操作，各组下列出具体错误类别。
Every session gets exactly one outcome, read from how it ended: its last actions, any PR, and whether checks passed. agentplay never reads what was said. The first match in this order wins.|根据最后的操作、合并请求与检查结果，为会话分配一个结果；不读取对话正文，按以下顺序采用首个匹配项。
Every session in this repo|此仓库的每次会话
Everything · pick timeline chips to narrow|全部内容，选择时间轴类别可缩小范围
Expand: one row per subagent|展开：每个子智能体单独一行
Fail rate is failed runs of a command divided by all its runs. Retries are runs that repeat one that just failed. Only the command name is stored (pnpm test), never its arguments.|失败率为命令失败次数除以总运行次数。重试指重复刚失败的操作。仅保存命令名称，不保存参数。
Failed tool or MCP calls and their retries.|失败的工具或 MCP 调用及其重试。
Few permission, configuration and integration errors|较少的权限、配置与集成错误
Fewer sessions|较少会话
Files read again after a compaction with no change to them in between.|上下文压缩后，再次读取期间未发生变化的文件。
Filtered session|已筛选的会话
Git / VCS|Git 与版本控制
Half how few calls failed or were retried, half the share of input read from the prompt cache.|一半分数来自较低的失败与重试率，另一半来自输入的缓存命中率。
Hide change|隐藏变更
Hide sample|隐藏示例
How full the context was when it happened.|事件发生时的上下文占用情况。
How often does context fill up, and does it hurt?|上下文多久占满一次，会产生哪些影响？
How rarely calls fail on configuration: permissions, blocked or missing commands, hooks and MCP servers.|评估权限、命令缺失、钩子与 MCP 配置导致的调用失败频率。
How well your agents are set up and run, not how hard the work was. Every input is something you can change.|评估智能体的配置与执行质量，各项输入指标都可以改善。
Insights need the local store|统计洞察需要本地记录
Installed at build; runs before edits to trigger paths|构建时安装，在修改匹配路径前运行
It is an estimate, not your bill. Cursor records no tokens or cost, so its sessions are left out of every spend figure.|这里展示参考估算，实际账单以服务商为准。未上报用量的会话不计入费用统计。
It ran and exited with an error, e.g. failing tests or a compile error.|执行后报错退出，例如测试失败或编译错误。
It ran too long and was stopped.|运行时间过长而被停止。
LLM / API|模型与接口
Link copied|链接已复制
Load more sessions|加载更多会话
Loading preview|正在加载预览
Long pauses with no progress. Time lost, not money, so shown separately.|长时间停顿且没有进展，单独展示耗时，不计作费用。
Low failure and retry rate; high cache reuse|较低的失败与重试率，较高的缓存复用
MCP (other)|其他 MCP
MCP call|MCP 调用
MCP tool|MCP 工具
Measuring: no sessions since yet|正在评估，应用后尚无新会话
Merged is how many of those PRs agentplay later saw merged in an agent session. Merges done outside an agent are not visible yet.|已合并数来自后续智能体会话观察到的结果，暂不包含会话之外完成的合并。
More sessions|更多会话
No errors at the end and the agent gave a final reply, but no PR and no passing check.|结束时没有错误且给出了最终回复，但没有合并请求或通过的检查。
No session maps found in those files.|这些文件中没有找到会话地图。
Not enough sessions to score|会话数量不足，暂无法评分
Not scheduled yet. Turn it on from a terminal:|尚未设置计划，可通过以下命令开启：
Nothing in this scope|此范围暂无内容
Nothing recorded in this session|此会话暂无记录
Number above each bar: that week’s PR rate (sessions that opened a PR ÷ sessions that edited code).|每个柱上方的数字为当周合并请求产出率：创建合并请求的会话数除以修改代码的会话数。
Number above each bar: that week’s PR rate. Grey means too few sessions to read much into it.|柱上方为当周合并请求产出率，灰色表示会话太少，参考意义有限。
Off. Allow writes to a repo and turn it on below.|当前已关闭，请先授权仓库写入，再在下方开启。
Often edited|频繁修改
Once a day agentplay reruns the Run health rules on your last 30 days, writes the fixes it is allowed to, and removes earlier ones that stopped helping.|AgentPlay 每天分析最近 30 天的运行记录，应用已授权的修复，并移除不再有效的旧修复。
One file|一个文件
Only root sessions are counted: the ones you started. Subagents and helper runs an agent launches belong to their parent session.|仅统计你发起的根会话，智能体启动的子任务归入父会话。
Other tool|其他工具
PR created|已创建合并请求
PRs created|已创建的合并请求
PRs merged|已合并的请求
Package manager|包管理器
Patterns in your sessions that cost Run health points, each with a fix. A fix only appears when it can name the command, tool or server behind it.|显示影响运行健康度的问题模式与对应修复；只有能定位具体命令、工具或服务时才会给出修复。
Paying full price for input that could have come from the prompt cache at about a tenth of the cost.|原本可以使用低成本缓存的输入按完整价格计费。
Pending approval|待审批
Points are what the score would gain if the pattern stopped: the component recomputed without the failures, or with the rate raised to a target. They are estimates; Autotune checks them against what happens next.|分数表示消除该问题后预计可提升的健康度，仅供参考，自动调优会根据后续会话验证效果。
Preview change|预览变更
Reading a file again when nothing had changed it.|再次读取未发生变化的文件。
Registered at build; retrieved when trigger paths match|构建时注册，在匹配触发路径时检索
Repositories found in your sessions. Autotune writes nowhere else.|仅列出会话中发现的仓库，自动调优不会写入其他位置。
Run health needs the local CLI|运行健康度需要本地分析服务
Scripts that run automatically, e.g. tests before the agent stops. Always asks you first.|自动执行的脚本，例如停止前运行测试；修改前始终征求你的同意。
Search hits|搜索命中
Searched, rarely edited|经常搜索，少有修改
Session map not found|未找到会话地图
Session replay. Space plays or pauses, arrow keys step, Shift steps 10, Home and End jump to the first and last event, E jumps to the next edit, X to the next error, D to the next delay, O to the next output, R to the next retry.|会话回放：空格播放或暂停，方向键步进，Shift 加方向键跳转十步，Home 与 End 跳到首尾；E 跳到修改，X 跳到错误，D 跳到延迟，O 跳到产出，R 跳到重试。
Sessions that edit code and open a PR|修改代码并创建合并请求的会话
Sessions that opened a PR ÷ sessions that edited code.|创建合并请求的会话数除以修改代码的会话数。
Sessions where tests, a build or a linter passed after the last edit ÷ sessions that edited code.|最后修改后通过测试、构建或检查的会话数除以修改代码的会话数。
Shared instructions, committed with the repo. Only when you allow it for that repo.|随仓库提交的共享指令，仅在你授权该仓库时写入。
Shell commands and file tools: running tests, reading or editing files.|终端命令与文件工具，包括运行测试、读取或编辑文件。
Show top 5|显示前五项
Signup only talks to the agentplay server on this machine.|订阅仅通过本机 AgentPlay 服务提交。
Size is search hits.|色块大小表示搜索命中次数。
Skill invoked|已调用技能
Something went wrong. Try again.|发生错误，请重试。
Spawned in|创建于
Spec read, never applied|读取了规范，但未应用
Specific fixes, ranked by the points each would recover. Each names the command, tool or server behind it.|按预计可恢复分数排序的具体修复，均指向对应命令、工具或服务。
Spend on sessions that opened no PR is charged to the ones that did, so this falls when fewer sessions are wasted, not only when sessions get cheaper.|未产出合并请求的会话消耗也会分摊到已产出的会话；减少无效执行有助于降低该指标。
Spend on work that did not lead to a PR or a passing check, split into five buckets. Each dollar is counted once, in this order:|未产生合并请求或通过检查的工作消耗按以下五类划分，每笔费用仅计算一次：
Subagents that ended with no result, failed or were killed.|无结果、失败或被终止的子智能体。
Subagents that failed or were killed.|失败或被终止的子智能体。
Test / verify|测试与验证
Tests, a build or a linter passed, and nothing was edited after that.|通过测试、构建或代码检查，之后未再修改文件。
The agent opened a pull request. Wins over everything else, even errors afterwards.|智能体创建了合并请求，优先采用此结果，即使后续发生错误。
The agent was not allowed to run it.|智能体未获准执行此操作。
The command, or a file it needed, does not exist.|命令或所需文件不存在。
The map has no events to replay.|地图没有可回放的事件。
The model request itself: rate limits, overloaded servers, or a prompt too long for the context.|模型请求本身的问题，例如额度限制、服务过载或提示超过上下文长度。
The share of sessions that edited code and opened a pull request. Sessions that only answered a question or explored are left out, so they neither raise nor lower it.|修改代码并创建合并请求的会话占比；仅回答问题或探索的会话不参与统计。
This file is not a valid agentplay session map|此文件不是有效的 AgentPlay 会话地图
Times it was changed.|文件被修改的次数。
Times it was opened.|文件被读取的次数。
Times the file came up in a search result (grep, find, glob).|文件在 grep、find、glob 等搜索结果中出现的次数。
Tokens at compaction|压缩时的 Token 用量
Tool calls|工具调用
Total spend divided by the number of PRs opened.|总消耗除以创建的合并请求数量。
Two or more of the last 12 actions failed and the session ended there.|最后十二次操作中至少两次失败，且会话就此结束。
Updating fixes|正在更新修复
Verified before the last edit|验证发生在最后修改之前
Weekly session outcomes, and the trend in PR rate|每周会话结果与合并请求产出率趋势
What the model requests in these sessions would cost at list API prices, worked out from their token counts.|根据会话 Token 数量和公开接口参考价计算的估算费用。
When a conversation gets close to the model’s context limit, the agent summarises earlier turns and drops the detail to make room. That is a compaction.|对话接近模型上下文上限时，智能体会总结早期内容并丢弃部分细节，以腾出空间，这称为上下文压缩。
When a session opens a pull request, Entelligence links each review comment back to the edit that caused it, and clusters the repeats into a rule your agent gets next time.|会话创建合并请求后，Entelligence 可将审查评论追溯到对应修改，并把重复问题整理为后续规则。
Where agents spend effort finding code. Each tile is a file, grouped by folder. Size is how often it came up in search results; colour is how many sessions touched it, or how often it is searched compared with edited.|展示智能体寻找代码时的投入。色块按目录分组，大小表示搜索频率，颜色表示访问会话数或搜索与修改的比例。
Where is spend wasted?|哪些地方产生了可避免的消耗？
Which commands fail most? Command names only; arguments are never stored.|哪些命令最常失败？仅保存命令名称，不保存参数。
Which kinds of failure dominate? By error class, grouped by source.|哪些失败类型最多？按来源分组展示错误类别。
Writing fixes needs the local CLI|应用修复需要本地分析服务
You approved|你已批准
You stopped the agent near the end. Often the right call, so it is not treated as a failure.|你在结束前停止了智能体，此操作不计作失败。
Your own hook scripts that run before or after tool calls.|你配置的工具调用前后执行的钩子脚本。
to see them.|以查看这些内容。
to set it up.|以完成配置。
`.trim();
const extraSessionLabels = `All prompts|全部提示
All tasks|全部任务
sessions with maps · main sessions only|个会话 · 仅主会话
Pick a prompt in the sidebar or on the timeline to narrow the map and timeline. Hover any node or mark for details.|在侧栏或时间轴选择提示以缩小查看范围；悬停节点或标记可查看详情。
outside-repos|仓库外文件
`;
const lumoLabels = `You’re viewing sample sessions. Switch to Lumo sessions for your own runs, or open an exported session map.|当前为示例会话。切换到 Lumo 会话查看自己的执行记录，也可以打开导出的地图文件。
The selected files don’t contain session records.|所选文件中没有找到会话记录。
Execution Analytics|执行分析
Statistics couldn’t be loaded. Try again. Existing run records are kept.|统计加载未完成，请重试。已有执行记录会保留。
Summarizing execution statistics|正在汇总执行统计
Reload statistics|重新加载统计
Preview the changes before applying the repairs.|请先预览更改，再确认应用
Could not load the preview|无法加载预览
Confirm batch repairs|确认批量修复
Apply repairs|确认应用
Cancel|取消
After enabling a project, select “Run now” to check its recommendations. Only authorized safe rules are applied. Permission rules require approval. Autotune stops when you close the plugin.|启用项目后，点击“立即运行”检查当前建议。只有已授权的安全约定会应用；授权规则需要审批。关闭插件后不在后台执行。
To use autotune on a project, switch to Lumo sessions. Imported files and samples are read-only.|导入文件和示例会话不提供项目写入。请返回 Lumo 会话后使用自动调优。
Run plan|运行计划
Cost unknown|费用未知
Unreported usage stays unknown. Costs show the reported total.|未上报的用量保持未知；费用仅显示实际已上报金额。
Lumo execution analysis controls|Lumo 执行分析控制
Select a session to export first.|请先选择要导出的会话
Could not update scan settings|更新扫描设置失败
Show past session titles|显示历史会话标题
Lumo sessions|Lumo 会话
Export JSON|导出 JSON
Export gzip|导出 gzip
Agent tool history|工具自身历史
Hide file names|隐藏文件名
Export failed|导出失败
Session source|会话来源
All sources|全部来源
Path privacy|路径隐私
Relative paths|相对路径
Hashed paths|哈希路径
Scan again|重新扫描
See prompts, errors, and subagents|查看提示、错误与子智能体
Map unavailable|地图暂不可用
Based on Lumo’s existing messages. Historical tool timings are approximate, and unrecorded usage stays unknown.|来自 Lumo 已有消息记录；历史工具时序为近似值，未记录的用量保持未知。
Switch to Lumo sessions to view local run health. The demo has too few sessions to score.|切换到 Lumo 会话查看本机运行健康度。示例会话的数量不足以评分。`;
const supplements =
  "\nShipping|产出交付\nEfficiency|执行效率\nFew context compactions and re-reads|较少的上下文压缩与重复读取\nSessions with edits|修改过代码的会话\nVerified after last edit|最后修改后已验证\nOpened a PR|已创建合并请求\n20 points each|每项 20 分\nroot sessions in the window|所选范围内的根会话\nat list API prices|按公开接口参考价估算\n · unresolved or stopped mid-work| · 未解决或中途停止\n · failed calls and their retries| · 失败调用与重试\n · fresh input past a warm cache| · 缓存未命中的新输入\n · files read again unchanged| · 未修改却重复读取的文件\n · no result, failed or killed| · 无结果、失败或被终止\nStalls (time, not money):|停滞时间（不计费用）：\nnone|无\navg per|平均每个\navg per session|平均每会话\nof sessions compact|发生压缩的会话占比\nmedian tokens at compaction|压缩时 Token 中位数\nof spend|占总消耗\n费用数据缺失|费用数据缺失\n";
export const chinese = new Map(
  (
    entries +
    "\n" +
    explanations +
    "\n" +
    supplements +
    "\n" +
    extraSessionLabels +
    "\n" +
    lumoLabels
  )
    .split("\n")
    .map((line) => {
      const i = line.indexOf("|");
      return [line.slice(0, i), line.slice(i + 1)] as const;
    }),
);
export function translate(text: string): string {
  const key = text.trim().replace(/\s+/g, " ");
  const exact = chinese.get(key);
  if (exact) return text.replace(text.trim(), exact);
  let out = key;
  if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), [A-Z][a-z]{2} \d{1,2}/.test(key)) {
    const date = key
      .replace(
        /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), /,
        (_, v) =>
          ["周一", "周二", "周三", "周四", "周五", "周六", "周日"][
            ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(v)
          ],
      )
      .replace(
        /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2})/,
        (_, m, d) =>
          `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(m) + 1}月${d}日`,
      );
    return text.replace(text.trim(), date);
  }
  const patterns: Array<[RegExp, string | ((...args: any[]) => string)]> = [
    [/^(.+?) session in (.+)$/, (_, agent, repo) => `${agent} · ${repo} 会话`],
    [/^(.+?) session$/, (_, agent) => `${agent} 会话`],
    [/^Select session: (.+)$/, (_, title) => `选择会话：${title}`],
    [/^(\d+) sessions? loaded$/, (_, count) => `${count} 个会话（已加载）`],
    [/^(\d+) sessions?$/, (_, count) => `${count} 个会话`],
    [
      /^(\d+) execution errors?\. Select the session for details\.$/,
      (_, count) => `${count} 个执行错误，选择会话后查看详情`,
    ],
    [/^(\d+) execution errors?$/, (_, count) => `${count} 个执行错误`],
    [/^(\d+) match(?:es)?$/, (_, count) => `匹配 ${count} 处`],
    [/^(.+) · (\d+) calls$/, (_, scope, count) => `${scope} · ${count} 次调用`],
    [
      /^Could not open (\d+) files: (.+)$/,
      (_, count, details) => `${count} 个文件无法打开：${details}`,
    ],
    [/^History scan issue: (.+)$/, (_, error) => `历史扫描异常：${error}`],
    [/^Subagents \((\d+)\)$/, (_, count) => `子智能体（${count}）`],
    [/^Welcome to agentplay$/, "欢迎使用 AgentPlay"],
    [/^Your (\d+) sessions? (?:is|are) ready$/, (_, n) => `${n} 个会话已就绪`],
    [/^· (\d+) maps?$/, (_, n) => ` · ${n} 个地图`],
    [/^Back to local sessions$/, "返回本地会话"],
    [/^Local sessions · (\d+) maps?$/, (_, n) => `本地会话 · ${n} 个地图`],
    [/^(\d+) sessions with maps · main sessions only$/, (_, n) => `${n} 个会话 · 仅主会话`],
    [/^(\d+) prompts?$/, (_, n) => `${n} 条提示`],
    [/^(\d+) compactions?$/, (_, n) => `${n} 次压缩`],
    [/^(\d+) maps?$/, (_, n) => `${n} 个地图`],
    [/^(\d+) calls?$/, (_, n) => `${n} 次调用`],
    [/^(\d+) requests?$/, (_, n) => `${n} 次请求`],
    [/^(\d+) errors?$/, (_, n) => `${n} 个错误`],
    [/^(\d+) sessions? without cost data left out$/, (_, n) => `${n} 个会话未提供费用，未计入消耗`],
    [/^spend ÷ (\d+) PRs? opened$/, (_, n) => `总消耗 ÷ ${n} 个已创建合并请求`],
    [
      /^(\d+) of (\d+) code-changing sessions · (\d+) merged$/,
      (_, n, total, merged) =>
        `${total} 个代码修改会话中 ${n} 个创建了合并请求 · ${merged} 个已合并`,
    ],
    [
      /^Where does the money go\? (.+) in this window, by day.$/,
      (_, v) => `当前范围内消耗 ${v}，按天展示`,
    ],
    [/^Run health (\d+) out of 100$/, (_, n) => `运行健康度 ${n} / 100`],
    [/^Run the passing checks before the agent stops$/, "在智能体结束前运行验证检查"],
    [/^Use `(.+)` instead of `(.+)`$/, (_, good, bad) => `使用 ${good} 替代 ${bad}`],
    [
      /^Run `(.+)` so test output stops filling context$/,
      (_, cmd) => `运行 ${cmd}，减少测试输出占用上下文`,
    ],
    [/^Allow `(.+)` in (.+)$/, (_, cmd, repo) => `在 ${repo} 中允许 ${cmd}`],
    [/^Fix or remove the `(.+)` MCP server$/, (_, name) => `修复或移除 MCP 服务 ${name}`],
    [/^Fix the `(.+)` hook$/, (_, name) => `修复钩子 ${name}`],
    [
      /^Narrow or stop using the `(.+)` subagent$/,
      (_, name) => `缩小子智能体 ${name} 的职责或停止使用`,
    ],
    [
      /^Needs (\d+) sessions in the window to score; (\d+) so far. The parts below still show.$/,
      (_, min, n) => `评分需要 ${min} 个会话，目前 ${n} 个。下方仍展示各项指标。`,
    ],
    [/^Prompt (\d+)$/, (_, n) => `提示 ${n}`],
    [/^Task (\d+)$/, (_, n) => `任务 ${n}`],
    [/^Sub (\d+): (.+)$/, (_, n, type) => `子智能体 ${n}：${type}`],
    [/^took (.+?) · prompt (\d+)$/, (_, t, n) => `耗时 ${t} · 提示 ${n}`],
    [
      /^(.+?) edited · (.+?) read · (.+?) seen$/,
      (_, a, b, c) => `${a} 个已修改 · ${b} 个已读取 · ${c} 个已查看`,
    ],
    [
      /^(Read|Edit|Write|Search|Verify|Exec) (.+)$/,
      (_, verb, path) => `${chinese.get(verb)} ${path}`,
    ],
    [/^Switch to light theme$/, "切换为浅色主题"],
    [/^Switch to dark theme$/, "切换为深色主题"],
    [/^Read-only$/, "只读"],
    [/^rate_limit$/, "额度或速率限制"],
    [/^tool_error$/, "工具错误"],
    [/^agent_error$/, "智能体错误"],
    [/^authentication$/, "身份验证"],
    [/^(.+?) · scanning…$/, (_, s) => `${translate(s)} · 正在扫描…`],
  ];
  for (const [pattern, replacement] of patterns) {
    if (pattern.test(out)) {
      out = out.replace(pattern, replacement as string);
      break;
    }
  }
  // React often emits the number and its noun as adjacent text nodes.
  const fragments: Record<string, string> = {
    " calls": " 次调用",
    " calls · ": " 次调用 · ",
    " requests": " 次请求",
    " req": " 次请求",
    " tokens": " Token",
    map: "地图",
    maps: "地图",
    error: "错误",
    errors: "错误",
    unique: "种",
    " error": " 个错误",
    " errors": " 个错误",
    " unique": " 种",
    " root sessions in this window. Cursor sessions count without cost or cache data.":
      " 个根会话；Cursor 会话不包含费用与缓存数据。",
    " map": " 个地图",
    " maps": " 个地图",
    " · scanning…": " · 正在扫描…",
    " · failed": " · 失败",
    " · retried": " · 已重试",
    " · click to jump to next touch": " · 点击跳到下次访问",
    " · click to show only this model": " · 点击仅查看此模型",
    " · click to open this subagent's map": " · 点击打开此子智能体的地图",
  };
  if (fragments[text]) return fragments[text];
  if (fragments[key]) return text.replace(text.trim(), fragments[key]);
  return out === key ? text : text.replace(text.trim(), out);
}
