# TrajLens

基于 **Electron + Python + LangChain `langchain/raven-1:free`** 的 Agent 轨迹可视化与审查 Harness，支持无缝切换多模型后端、解析常用 Agent 单条轨迹，以及对网络 URL 和 Hugging Face 大规模轨迹数据集进行流式或分片下载分析。

> 关于 `langchain/raven-1:free` 的面向场景、Decisions API 协议细节及与通用 LLM 裁判的对比分析，请参阅 [docs/raven-1-analysis.md](docs/raven-1-analysis.md)。

## 核心能力

1. **多模型无缝切换 (`backend/trajlens/providers.py`)**
   - **OpenRouter Decisions API**：默认使用 `langchain/raven-1:free`（最高 5M tokens 上下文，自动 ≤10 题分批、防泄漏剥离、Unicode 码点级证据坐标回溯）。
   - **OpenAI 兼容 Chat Judge**：支持一键切换至 DeepSeek（`deepseek-reasoner` / `deepseek/deepseek-r1`）、Claude Sonnet 4、GPT-4.1 Mini、或本地 Ollama / vLLM，自动生成带 `PATH=[...]` 锚点的结构化 JSON 与可点击高亮证据。
   - **离线 Heuristic Mock**：内置危险命令、报错关键字与重复工具调用死循环检测。

2. **多 Agent / Harness 单条轨迹解析 (`backend/trajlens/parsers.py`)**
   - **Claude Code**（`~/.claude/projects/**/*.jsonl`，UUID 去重、`thinking` 转 `reasoning`、`tool_use`/`tool_result`）
   - **OpenAI Codex CLI**（`~/.codex/sessions/**/rollout-*.jsonl`，`session_meta`、`response_item`、`custom_tool_call`）
   - **DeepSeek**（含 `reasoning_content` + `tool_calls`、API 响应 JSONL、Web 导出 `fragments`/`mapping`）
   - **SWE-agent / mini-swe-agent `.traj`**、**OpenHands**、**ATIF**、**LangSmith**、**ShareGPT**，支持 `auto` 自动识别格式。

3. **网络与大规模轨迹数据 (`backend/trajlens/sources.py`)**
   - **网络 URL 获取**：支持 HTTP/HTTPS 原始轨迹文件，自动将 GitHub `blob` 与 Hugging Face `blob` 链接转换为原始下载链接。
   - **粘贴导入**：在工作台直接粘贴 JSON / JSONL 轨迹分析。
   - **Hugging Face Hub & 本地规模语料**：支持 `datasets` 流式加载或零依赖 Datasets Server REST API（含自动 split 发现）、`huggingface_hub` 分片下载（`.parquet` / `.jsonl` / `.jsonl.gz`），以及 `agentpile` ATIF 基准。

## 快速启动

> **环境变量提示**：项目根目录下的 `.env`（已被 `.gitignore` 忽略）会在启动时自动加载，可在其中配置 `OPENROUTER_API_KEY=...`、`DEEPSEEK_API_KEY=...` 等密钥。

### 1. Web 工作台（无需 Node，零依赖 Python）
```powershell
python backend/server.py --port 8765
# 浏览器打开 http://127.0.0.1:8765
```

工作台默认把轨迹数据库与全文索引、审查与诊断结果、配置、会话副本及已安装的插件保存在用户数据目录。Windows 使用 `%APPDATA%\TrajLens`，macOS 使用 `~/Library/Application Support/TrajLens`，Linux 使用 `$XDG_DATA_HOME/trajlens`（未设置时使用 `~/.local/share/trajlens`）。可以通过 `TRAJLENS_USER_DATA_DIR` 指定仓库外的目录。Hugging Face 下载填写相对路径时，以用户数据目录为基准。

旧版仓库中的数据库和配置不会自动合并到新目录。要沿用旧数据，请先停止旧版服务并确认目标工作台没有需要保留的数据，再用 SQLite 备份功能复制 `data/trajlens_workspace.db` 到用户数据目录（备份会包含已提交的 WAL 内容）。如果仓库根目录中有 `trajlens.config.json`，可一并复制，并检查其中是否指定了仓库内的存储路径。

### 2. 日常快速开发与调试（无需重新构建 `.msi`）

| 命令 | 启动耗时 | 适用场景 | 热重载 / 调试能力 |
| :--- | :--- | :--- | :--- |
| `npm run dev:web` | ~0.3s | 调试前端 UI 与 Python API（浏览器直接访问 `http://127.0.0.1:8765`） | 修改 `backend/**/*.py` 自动重启后端；禁用静态缓存，刷新浏览器即生效 |
| `npm run dev` / `npm run dev:devtools` | ~1s | 调试完整 Electron 桌面端 | 修改 `renderer/*` 自动无刷新重载（<200ms）；修改 `backend/**/*.py` 自动重启后端；修改 `main.js`/`preload.js` 自动重启 Electron；支持 `F12` 开发者工具、`F5`/`Ctrl+R` 强刷、`Ctrl+Shift+R` 重启后端 |
| `npm run test:all` | <1s | 提交前快速回归 | 运行全部 `unittest`、CLI/UI `--self-test` 及 JS 语法检查 |
| `npm run build:dir` | ~10s | 验证打包态目录结构 | 生成免安装 `dist/win-unpacked/TrajLens.exe`，跳过耗时的 WiX `.msi` 压缩 |

### 3. Electron 桌面端与 `.msi` 安装包构建
```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
npm install
npm start

# 构建 Windows .msi 安装包（自动打包独立 Python 后端与图标，输出至 dist/*.msi）
npm run build:msi
```

> 使用 `.msi` 安装后无需本机预先安装 Python。可在界面顶部直接填写 API Key，或将密钥保存至 `%APPDATA%\TrajLens\.env`（如 `OPENROUTER_API_KEY=...`），应用启动时会自动加载。

### 3. CLI 批量审查与断点续传
```powershell
# 查看自检
python backend/raven_audit_harness.py --self-test

# 使用 raven-1:free 审查本地 Claude Code 最近 5 条会话（带密钥脱敏）
python backend/raven_audit_harness.py --source claude --redact --limit 5 --output claude_audit.jsonl

# 无缝切换至 DeepSeek 直连审查单条 .traj 文件
python backend/raven_audit_harness.py --source auto-file --path ./run.traj --provider deepseek-direct

# 从 Hugging Face 下载分片并批量审查（支持 --resume 断点续传）
python backend/raven_audit_harness.py --source hf-download --dataset nebius/SWE-agent-trajectories --download-dir ./hf_data --max-files 2
python backend/raven_audit_harness.py --source local-corpus --path ./hf_data --workers 4 --output swe_audit.jsonl --resume
```
