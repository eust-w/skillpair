# SkillPair · 你的 Skill 到底有没有用？

用**同一个 Agent、同一批任务、同一套评分标准**，对比没有 Skill、安装 Skill 和明确给出 Skill 指令三种情况。也能只测 Agent，或把不同模型的结果放在一起看。

[English](README.md) · [给 Agent 的操作说明](skills/skillpair/SKILL.md) · [测试集格式](docs/suites.md) · [社区评测](https://github.com/eust-w/skillpair/issues?q=is%3Aissue%20is%3Aopen%20%22SkillPair%20v1%22%20in%3Atitle)

SkillPair 本身是一份 Skill，也是一套本地命令行工具。让你自己的 Agent 设计任务，工具负责检查覆盖、执行对照实验、评分和输出 HTML、JSON 报告。不需要注册平台账号，**评测结果默认不上传**。

## 先跑一个免费离线示例

需要 Node.js 22.14 或以上版本，支持 macOS 和 Linux。无需 API Key 或额外运行时依赖。

```sh
git clone https://github.com/eust-w/skillpair.git
cd skillpair
node bin/skillpair.js demo
```

打开输出中 `out` 目录下的 `report.html`。示例是按固定规则分配工单的程序，演示整个评测流程，**不代表任何真实模型的表现**。

在仓库目录运行 `npm install -g .` 安装命令行，或直接从 GitHub 安装：

```sh
npm install -g https://github.com/eust-w/skillpair/archive/refs/heads/main.tar.gz
skillpair --help
```

## 最省心的用法：初始化一次，以后只运行 `eval`

不用每次记住很长的 `run` 参数。先在**评测项目**根目录初始化一次；`--` 后面
只有在使用自定义 Agent 时才需要填写：

```sh
skillpair init ./my-skill --agent custom --model MODEL -- node ./my-agent.mjs
# 使用原生适配器也可以：
# skillpair init ./my-skill --agent codex --model MODEL
# 只测 Agent、不测 Skill：
# skillpair init --baseline-only --agent codex --model MODEL
```

以后只需要：

```sh
skillpair eval                 # 没有测试集时自动生成草稿，保存后停下来让你复核
skillpair eval --dry-run       # 看覆盖率、调用次数和矩阵，不启动 Agent
skillpair eval --confirm --open
skillpair latest               # 查看最近一次本地评测摘要
skillpair open                  # 打开最近一次 HTML 报告
```

`eval` 会从当前目录及父目录自动发现 `.skillpair/config.json`、
`skillpair.config.json` 或 `package.json#skillpair`。它会创建
`.skillpair/suites/` 和 `.skillpair/runs/`，不会覆盖已有测试集或评测结果；配置
里的 `./my-agent.mjs` 会相对项目配置文件解析。命令行中的 `--agent`、`--model`、
`--suite`、`--repeat`、`--pair`、`--models`、`--out` 和 `--confirm` 只覆盖本次运行。
自动生成的测试集一定会先保存并等待人工复核，再用 `--confirm` 执行。报告默认只
保存在本地，只有你明确运行 `publish` 才会公开。

## 对自己的 Agent 说

> 先读取 `skillpair guide`。帮我评测 `./my-skill`，从说明、脚本和参考资料中提取能力清单，设计正常、边界、异常和不应触发的测试。列出漏测项和预计调用次数，等我确认再运行。用我指定的两个模型分别对比 Agent 单独运行、自动发现 Skill、显式提供 Skill 的表现。报告哪些任务变好了，哪些变差了。只在本地保存，不上传。

也可以把仓库的 `skills/skillpair` 目录复制到**评测项目**的 `.agents/skills/`（Codex）或 `.claude/skills/`（Claude Code），让 Agent 自己发现它。评测项目和待测 Skill 目录要分开，命令行工具需单独安装。

## 自己运行

下面的 `MODEL` 替换为当前 Agent 支持的模型 ID。先在终端环境中配置密钥，不要把密钥写入测试集或命令参数。`plan` 和实际 `run` 可能向你选择的模型服务商发送数据并产生费用；`--dry-run` 不调用模型。

```sh
skillpair inspect ./my-skill
# 可选：调用自己的 Agent 生成草稿；也可直接用当前会话手写 suite.json
skillpair plan ./my-skill --agent codex --model MODEL --out suite.json
# 先人工复核能力清单、测试题、参考答案，再检查覆盖
skillpair check suite.json
skillpair run suite.json --skill ./my-skill --agent codex --model MODEL --repeat 3 --dry-run
# 确认成本和权限后再运行
skillpair run suite.json --skill ./my-skill --agent codex --model MODEL --repeat 3 --out .skillpair/a
```

| 组别 | 输入 | 用途 |
|---|---|---|
| `baseline` | 用户任务，不放入目标 Skill | 测 Agent 本身 |
| `auto` | 同一个任务，提供 Skill 目录 | 测日常使用下的效果，包括能否被发现 |
| `forced` | 提供目录，另把 Skill 指令放进提示词 | 测显式提供指令后的效果 |

- **只测 Agent：**把 `--skill ./my-skill` 替换为 `--baseline-only`，不需要准备 Skill。
- **只跑两组：**保留 `--skill`，追加 `--pair auto` 或 `--pair forced`。
- **跨模型：**用同一套题换模型重跑，输出到 `.skillpair/b`。执行 `skillpair compare .skillpair/a/report.json .skillpair/b/report.json`。测试集、素材、Skill、分组、配置模式、超时和重复次数不一致会拒绝比较。工具与评委版本需自行固定。
- **批量模型：**`skillpair batch suite.json --skill ./my-skill --agent custom --models model-a,model-b --out .skillpair/batch -- /absolute/agent` 会顺序运行同一矩阵，生成每个模型的报告、`batch.json`，以及至少两个模型成功时的 `compare.json`。单个模型失败会落在自己的 `failure.json`，不丢失已经完成的结果。
- **覆盖是否足够：**每个 Skill 单独定义「能力 × 适用场景」。工具会列出没有用例的组合并阻止运行；请把不应触发 Skill 的近似任务标为 `"kind":"negative"`，把拒绝、权限和无副作用要求标为 `"kind":"safety"`。它无法知道你遗漏了哪些能力，请对照真实需求和历史失败案例复核。[示例](examples/suite.json) · [文件断言、二进制素材和自定义评分](docs/suites.md)。

### 接入 Agent

| 适配器 | 默认认证与行为 |
|---|---|
| `--agent codex` | 需安装 Codex CLI，读取 `CODEX_API_KEY`；草稿只读，评测允许写工作区；目标在 `.agents/skills/` |
| `--agent claude` | 需安装 Claude Code，读取 `ANTHROPIC_API_KEY`；评测允许读写、搜索和调用 Skill，不启用 Bash；目标在 `.claude/skills/` |
| `--agent custom` | 任意非交互程序，从 stdin 读任务，stdout 只写最终答案。模型名来自 `SKILLPAIR_MODEL`，Skill 在 `.agents/skills/` |

自定义命令放在所有选项之后，使用绝对脚本路径。用 `--env NAME` 显式转交程序需要的环境变量。没有自动发现功能的 Agent 可用 `--pair forced`。

```sh
skillpair run suite.json --skill ./my-skill --agent custom --model my-model \
  --env MY_MODEL_KEY -- /absolute/path/to/my-agent --noninteractive
```

#### OpenAI 兼容接口

仓库自带无第三方依赖的 `examples/openai-compatible-agent.mjs`，可连接实现
`POST /chat/completions` 的网关。密钥只从环境变量读取，并且只有通过 `--env` 显式转交才会进入评测进程：

```sh
skillpair batch suite.json --skill ./my-skill --agent custom \
  --models model-a,model-b --repeat 3 --out .skillpair/batch \
  --env OPENAI_BASE_URL --env OPENAI_API_KEY --env OPENAI_MODEL \
  --env OPENAI_MAX_TOKENS --env OPENAI_TIMEOUT_MS --env OPENAI_RETRIES \
  -- node examples/openai-compatible-agent.mjs
```

裸 chat 接口本身不会发现本地文件。示例适配器在 `auto` 组把挂载的
`SKILLPAIR_SKILL_PATH` 作为 system message，在 `forced` 组使用 SkillPair 放进用户提示词的内容。
这是可复现的适配器策略，不代表所有 OpenAI 兼容 Agent 都原生支持 Skill 发现；有原生发现能力时应使用对应适配器。
不要把 Key 放进 suite、命令参数、报告或仓库。

原生适配器也可以显式选用 `--use-login` 复用登录目录，但已安装的其他 Skill、配置和凭据会影响对照。检测到常见安装路径中存在同名 Skill 会中止。优先使用干净环境。

每轮使用新目录，但**不等于操作系统沙箱**。只在可信环境运行已审查的 Skill、任务和程序。陌生代码请放到没有生产凭据、限制网络访问的隔离虚拟机。报告包含本地标识、耗时和指纹；默认不保留回答，`--save-answers` 只把经过常见 Key/Bearer 模式和已转交凭据值脱敏的回答存入本地 JSON，但仍建议敏感任务不要保存。模型服务商或 Agent 可能另行记录日志。

## 怎样读报告

每题全部检查通过才算成功。按同一题、同一次重复配对，统计从失败变成功、从成功变失败、结果不变的次数。`deltaPP` 表示相对基线变化的**百分点**。HTML 可查看各项能力、能力 × 场景、失败的检查编号、重复稳定性、描述性 95% 区间和不含打分的平均运行时间。区间只用于描述，不会把重复题目当成独立样本。

`auto` 只表示可用，不代表一定调用。如果仅 `forced` 有提升，先检查触发条件和发现路径。Skill 带来独有数据时要区分知识增益和流程增益。重复同一道题不等于新增独立样本，小样本不能证明普遍有效。

## 有选择地分享

社区结果保存为本仓库的 [GitHub 公开 Issue](https://github.com/eust-w/skillpair/issues)，不需要仓库写权限。`preview` 完全离线；`publish` 和 `board` 需要 `gh` 已登录 github.com。

```sh
skillpair preview .skillpair/a/report.json --label my-skill --model-label model-a --suite-label suite-v1
# 仅当你愿意公开时，由你本人在交互终端运行并确认
skillpair publish .skillpair/a/report.json --label my-skill --model-label model-a --suite-label suite-v1
skillpair board
```

`publish` 展示 Issue 全文，每次都要手动输入新的确认码。直接回车取消，不接受管道、CI 或 `--yes`，不会记住上次同意。**GitHub 账号和发布时间会公开**。三个别名默认是 `undisclosed`，请勿填写敏感信息。

仅公开别名、适配器、配置模式、题数、重复次数和各组汇总指标（包括平均耗时）。不附原始名称、题目、回答、路径、素材、文件指纹或逐题数据。离线演示和单组结果不支持上传。不确定是否成功时先检查 Issues，避免重复提交。

`board` 从最近 100 条开放 Issue 和 PR 中筛选符合格式的 Issue。结果是社区自行提交、未经独立验证的数据，不是跨任务的统一排行榜。

[MIT 许可](LICENSE)
