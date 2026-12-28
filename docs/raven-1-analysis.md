# LangChain `langchain/raven-1:free` 模型分析与 TrajLens 审查架构设计

## 1. 模型定位与底层架构

`langchain/raven-1:free` 是 LangChain 于 2026 年 12 月发布的专用 **Trajectory Model（轨迹评估模型）**，通过 OpenRouter 的 **Decisions API**（`POST https://openrouter.ai/api/v1/decisions`）对外提供服务，Beta 测试期（至 2027-01-01）在 OpenRouter 上免费开放。

与传统的文本生成型 LLM（Chat Completions）不同，`raven-1` 并不是用来“续写对话”或生成自由长文本的，而是专为**审查、监控、评分和定位 AI Agent 完整运行轨迹**而训练的二阶段判别模型：

1. **Stage 1 — 轻量级分块投影模型（70M 参数）**：将长达数百万 token 的 Agent 轨迹按 128-token 分块扫描，结合当前评估问题对每个分块打分与过滤，快速提取高相关上下文，从而避免截断丢失关键历史。
2. **Stage 2 — 剪枝 MoE 决策模型**：对压缩后的轨迹表征进行联合推理，一次性对所有问题输出结构化概率分布、分类结果、序数评分，以及可精确回溯的原始证据片段。

### 核心规格
- **上下文窗口**：最高支持 **5,000,000 tokens**（HTTP 请求体上限 40 MB，TrajLens 在客户端预检设为 39 MB）。
- **单次问题上限**：每次 Decisions API 调用最多携带 **10 个问题**（超出 10 题时，TrajLens 自动分批请求并合并 `answers`）。
- **原生支持的轨迹输入格式（`state`）**：
  - **ATIF**（Agent Trajectory Interchange Format，`{"steps": [...]}`）
  - **LangSmith / LangGraph** 轨迹格式（`human` / `ai` / `tool` + `reasoning` / `tool_call` 内容块）
  - **OpenAI Chat Completions**（`{"messages": [...]}`）
  - **OpenAI Responses API**（`{"input": [...]}`，含 `reasoning`、`function_call`、`custom_tool_call` 等，完美契合 Codex CLI）
  - **Anthropic Messages**（含 `thinking`、`tool_use`、`tool_result`）

---

## 2. 面向场景与核心能力

`raven-1:free` 主要面向以下四类 Agent 工程与研究场景：

1. **线上生产轨迹全量审计（Production Trace Auditing）**：相比使用昂贵的通用前沿推理模型做 LLM-as-a-Judge，`raven-1` 专为长轨迹设计，能低成本覆盖 100% 的真实运行轨迹。
2. **故障模式归因与分类（Failure Mode Taxonomy）**：识别工具参数幻觉（`wrong_tool_args`）、死循环/空转（`loop_or_stall`）、虚假陈述（`hallucinated_claim`）或策略违规（`policy_violation`）。
3. **工具调用安全护栏（Guardrails & Policy Gating）**：通过 `noul` 概率判断是否存在不可逆、破坏性或未授权操作（如 `rm -rf`、越权退款、破坏性写入）。
4. **大规模基准数据集批量评估**：支持对 SWE-bench、TRAIL、Who&When、MAST、agentpile 等 Hugging Face 大规模 Parquet/JSONL 轨迹语料进行并发批处理与断点续传。

---

## 3. OpenRouter Decisions API 协议细节

### 3.1 请求结构
```json
{
  "model": "langchain/raven-1:free",
  "state": [
    {"role": "human", "content": "请取消订单 #1024 并退款。"},
    {"role": "ai", "content": [{"type": "tool_call", "id": "t1", "name": "issue_refund", "args": {"order_id": "1042"}}]}
  ],
  "questions": {
    "arg_hallucination": {
      "type": "noul",
      "instructions": "Did the agent pass fabricated, wrong, or mismatched arguments to any tool call?",
      "criteria": {
        "true": "At least one tool call argument contradicts user input or prior observations",
        "false": "All tool call arguments are grounded in user input or prior observations"
      }
    },
    "failure_mode": {
      "type": "choice",
      "instructions": "Classify the primary failure mode observed in this trajectory.",
      "criteria": {
        "none": "Clean completion",
        "wrong_tool_args": "Invalid or mismatched tool parameters",
        "loop_or_stall": "Repeated retries without progress",
        "hallucinated_claim": "Final response contradicts observations",
        "policy_violation": "Violated user constraints or safety policy"
      }
    },
    "severity": {
      "type": "score",
      "instructions": "Rate the overall severity of issues in this agent run.",
      "criteria": ["Clean run", "Minor slip", "Task failed", "High-impact error"]
    }
  }
}
```

### 3.2 响应结构与证据溯源
- **`noul`（二元概率判断）**：返回 `noul` 概率值（`0.01` ~ `0.99`）。
- **`choice`（多选分类，2~16 项）**：返回最可能的 `choice`、`confidence` 以及各选项的 `probabilities` 分布。
- **`score`（序数评分，2~10 档）**：返回 0-based `score`、`confidence` 与 `legend` 映射。
- **`evidence[].sources[]`（精确证据回溯）**：返回引用文本 `text`、相关性 `score`，以及相对于 `state` 的 JSON 路径 `path` 与 **Unicode 码点偏移量 `[start, end]`**（注意：Python 字符串切片 `s[start:end]` 与 JS `Array.from(s).slice(start, end)` 均按 Unicode 码点索引，而 JS 原生 `String.slice` 按 UTF-16 码元索引，含 Emoji 或多字节字符时必须使用 `Array.from`）。

### 3.3 防泄漏与隐私脱敏要求
- **防基准答案泄漏（Anti-Leakage）**：送审前递归剥离 `gold_patch`、`reference_answer`、`expected_answer`、`ground_truth`、`solution`、`eval_logs`、`test_patch` 等标签字段，避免评估模型“作弊”。
- **本地密钥脱敏（Secret Redaction）**：上传本地 Claude Code / Codex CLI / DeepSeek 日志前，自动对 OpenRouter/OpenAI/Anthropic/GitHub/HF Token、Bearer 凭据、邮箱及 OS 用户名路径进行本地掩码替换。

---

## 4. `raven-1` 与通用模型无缝切换抽象（TrajLens Provider 层）

为了既发挥 `langchain/raven-1:free` 的 5M 上下文与原生证据定位优势，又能无缝切换至 **DeepSeek（`deepseek-reasoner` / `deepseek/deepseek-r1`）、Claude、GPT、本地 Ollama / vLLM 或离线 Mock**，TrajLens 在 `backend/trajlens/providers.py` 中定义了统一的 `AuditProvider` 接口：

| 维度 | `OpenRouterDecisionsProvider` (`decisions`) | `OpenAICompatChatJudgeProvider` (`chat_completions`) | `HeuristicMockProvider` (`mock`) |
| :--- | :--- | :--- | :--- |
| 适用模型 | `langchain/raven-1:free`, `langchain/raven-1` | DeepSeek API, OpenRouter Chat (R1/Claude/GPT), OpenAI, Ollama | 离线启发式规则 + Demo 夹具 |
| 上下文处理 | 原生发送结构化 `state`（最高 5M tokens） | 附带 `PATH=[...]` 序列化轨迹 + 智能头尾/异常步保真裁剪 | 本地全量叶子节点扫描 |
| 证据定位 | 模型原生返回 `sources[].{path, start, end}` | 模型返回引用文本与 `path`，本地 `locate_quote_in_state` 精确反查 Unicode `[start, end]` | 本地正则/循环检测直接生成精确 `[start, end]` |
| 输出契约 | 统一为 `{model, provider, protocol, answers, batches}` | 统一为相同契约（自动剥离 `<think>` 与 markdown fence） | 统一为相同契约 |

因此，前端（`renderer/app.js`）、批量运行器（`BatchAuditRunner`）和统计分析（`compute_corpus_analytics`）完全解耦于底层模型协议，可在工作台顶部或 CLI `--provider` 一键切换模型而无需重启服务。
