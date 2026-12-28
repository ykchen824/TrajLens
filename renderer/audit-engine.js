/*
 * TrajLens Audit Engine
 * Pure, deterministic trajectory parsing + audit findings shared by the UI and tests.
 * No network or DOM dependencies.
 */
(function (global) {
  "use strict";

  const SEV_WEIGHT = { high: 28, medium: 17, low: 8 };
  const SEV_RANK = { high: 3, medium: 2, low: 1 };
  const SEV_LABEL = { high: "高", medium: "中", low: "低" };
  const CATEGORY_LABEL = {
    read: "读取",
    search: "检索",
    write: "编辑",
    execute: "终端",
    test: "测试",
    web: "联网",
    plan: "规划",
    agent: "协同",
    finish: "提交",
    chat: "对话",
  };

  function asText(value) {
    if (value == null) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (Array.isArray(value)) return value.map(asText).filter(Boolean).join("\n");
    if (typeof value === "object") {
      if (typeof value.text === "string") return value.text;
      if (typeof value.content === "string") return value.content;
      if (Array.isArray(value.content)) return asText(value.content);
      try {
        return JSON.stringify(value);
      } catch (_e) {
        return "";
      }
    }
    return "";
  }

  function normRole(raw) {
    const r = String(raw || "").trim().toLowerCase();
    if (["system", "developer", "instructions", "system_prompt"].includes(r)) return "system";
    if (["user", "human", "human_message", "user_message", "request"].includes(r)) return "user";
    if (["assistant", "ai", "gpt", "bot", "model", "agent", "assistant_message", "ai_message"].includes(r)) return "assistant";
    if (["tool", "function", "observation", "tool_result"].includes(r)) return "tool";
    return r || "user";
  }

  function flattenContent(content) {
    const out = { textParts: [], calls: [] };
    if (content == null) return out;
    if (typeof content === "string") {
      out.textParts.push(content);
      return out;
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === "string") {
          out.textParts.push(part);
        } else if (part && typeof part === "object") {
          const type = String(part.type || "").toLowerCase();
          if (type === "tool_call" || type === "tool_use" || type === "function_call") {
            let args = part.args ?? part.input ?? part.arguments ?? {};
            if (typeof args === "string") {
              try { args = JSON.parse(args); } catch (_e) { args = { input: args }; }
            }
            out.calls.push({
              id: part.id || part.tool_use_id || "",
              name: part.name || part.tool_name || (part.function && part.function.name) || "tool",
              args: args && typeof args === "object" ? args : { input: args },
            });
          } else if (type === "thinking" || type === "reasoning") {
            const t = part.thinking || part.text || part.reasoning || "";
            if (t) out.textParts.push(t);
          } else if (typeof part.text === "string") {
            out.textParts.push(part.text);
          } else if (typeof part.content === "string") {
            out.textParts.push(part.content);
          }
        }
      }
      return out;
    }
    if (typeof content === "object") {
      const inner = flattenContent(content.content ?? content.text ?? "");
      out.textParts.push(...inner.textParts);
      out.calls.push(...inner.calls);
    }
    return out;
  }

  function getMessageParts(msg) {
    const content = msg && typeof msg === "object" ? msg.content : msg;
    const flat = flattenContent(content);
    let text = flat.textParts.join("\n").trim();
    const calls = [...flat.calls];
    const toolCallIds = [];
    let thinking = "";
    if (Array.isArray(content)) {
      const thinkParts = [];
      for (const part of content) {
        if (part && typeof part === "object") {
          const type = String(part.type || "").toLowerCase();
          if (type === "thinking" || type === "reasoning") {
            const t = part.thinking || part.text || part.reasoning || "";
            if (t) thinkParts.push(String(t));
          }
        }
      }
      thinking = thinkParts.join("\n").trim();
    }
    if (msg && typeof msg === "object") {
      if (!text && typeof msg.text === "string") text = msg.text.trim();
      if (!text && typeof msg.system_prompt === "string") text = msg.system_prompt.trim();
      if (!thinking) {
        if (typeof msg.reasoning_content === "string") thinking = msg.reasoning_content.trim();
        else if (typeof msg.thought === "string") thinking = msg.thought.trim();
        else if (typeof msg.reasoning === "string") thinking = msg.reasoning.trim();
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const fn = tc.function || tc;
          let args = fn.arguments ?? fn.args ?? {};
          if (typeof args === "string") {
            try { args = JSON.parse(args); } catch (_e) { args = { input: args }; }
          }
          calls.push({ id: tc.id || "", name: fn.name || "tool", args: args && typeof args === "object" ? args : { input: args } });
        }
      }
      if (msg.tool_call_id) toolCallIds.push(String(msg.tool_call_id));
      if (msg.call_id) toolCallIds.push(String(msg.call_id));
      if (Array.isArray(msg.tool_call_ids)) {
        for (const cid of msg.tool_call_ids) {
          if (cid != null && String(cid)) toolCallIds.push(String(cid));
        }
      }
    }
    const m = msg && typeof msg === "object" ? msg : {};
    const itemType = String(m.type || "").toLowerCase();
    let role = normRole(m.role);
    if (itemType === "custom_tool_call" || itemType === "function_call") {
      role = "assistant";
      const rawArgs = itemType === "custom_tool_call" ? m.input : m.arguments;
      let parsedArgs = {};
      if (rawArgs && typeof rawArgs === "object") {
        parsedArgs = rawArgs;
      } else if (typeof rawArgs === "string" && rawArgs.trim()) {
        try {
          const j = JSON.parse(rawArgs);
          parsedArgs = j && typeof j === "object" ? j : { command: rawArgs };
        } catch (_e) {
          parsedArgs = { command: rawArgs };
        }
      }
      calls.push({
        id: String(m.call_id || m.id || ""),
        name: String(m.name || itemType),
        args: parsedArgs,
      });
    } else if (itemType === "custom_tool_call_output" || itemType === "function_call_output") {
      role = "tool";
      const outFlat = flattenContent(m.output);
      const outTxt = outFlat.textParts.join("\n").trim();
      if (outTxt) text = outTxt;
    } else if (itemType === "reasoning") {
      role = "reasoning";
      if (!thinking) {
        if (Array.isArray(m.summary)) {
          thinking = m.summary.map((s) => (s && typeof s.text === "string" ? s.text : "")).filter(Boolean).join("\n").trim();
        } else if (typeof m.reasoning === "string") {
          thinking = m.reasoning.trim();
        }
      }
      text = "";
    }
    const isObservation = role === "tool" || (role !== "user" && role !== "system" && role !== "reasoning" && String(m.message_type || "").toLowerCase() === "observation");
    const kwSender = m.additional_kwargs && typeof m.additional_kwargs === "object" ? String(m.additional_kwargs.sender || "").trim() : "";
    const rawAgent = String(m.agent || m.agent_name || m.sender || m.author || m.subagent || m.speaker || m.actor || m.from_agent || m.source_agent || kwSender || (role !== "tool" && role !== "system" && role !== "user" ? m.name : "") || "").trim();
    const agentGeneric = ["", "user", "human", "system", "sys", "assistant", "ai", "model", "tool", "function", "observation", "env", "environment", "unknown", "developer", "instructions", "prompt", "bot", "gpt", "default", "null", "none"].includes(rawAgent.toLowerCase());
    const agentName = agentGeneric ? "" : rawAgent.slice(0, 40);
    const rawRec = String(m.recipient || m.to || m.to_agent || m.receiver || m.next_agent || m.target_agent || m.handoff_to || "").trim();
    const recGeneric = ["", "user", "human", "system", "assistant", "ai", "tool", "all", "everyone", "none", "null"].includes(rawRec.toLowerCase());
    const recipient = recGeneric ? "" : rawRec.slice(0, 40);
    const channelRaw = String(m.channel || m.board || m.message_channel || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    const channel = m.standing_instruction
      ? "standing_instructions"
      : (channelRaw || (role === "system" ? "standing_instructions" : role === "user" ? "user" : role === "tool" ? "tool" : recipient ? "direct_message" : agentName ? "message_board" : "assistant"));
    const timestamp = String(m.timestamp || m.ts || m.created_at || m.time || "");
    const reworded = Boolean(m.reworded);
    const standingInstruction = Boolean(m.standing_instruction) || channel === "standing_instructions";
    const stepArtifacts = [];
    if (m.artifact && typeof m.artifact === "object") stepArtifacts.push(m.artifact);
    if (Array.isArray(m.artifacts)) m.artifacts.forEach((a) => { if (a && typeof a === "object") stepArtifacts.push(a); });
    const behaviorTag = typeof m.behavior_tag === "string" ? m.behavior_tag : (typeof m.behavior === "string" ? m.behavior : "");
    return { text, thinking, calls, role, toolCallIds, isObservation, agentName, recipient, channel, timestamp, reworded, standingInstruction, stepArtifacts, behaviorTag };
  }

  function parseInjectedContext(rawText) {
    const src = String(rawText || "").trim();
    if (!src.startsWith("<")) return null;
    if (/^<environment_context\b/i.test(src)) {
      const pick = (tag) => {
        const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
        const m = re.exec(src);
        return m ? m[1].trim() : "";
      };
      const cwd = pick("cwd");
      const shell = pick("shell");
      const currentDate = pick("current_date");
      const timezone = pick("timezone");
      const roots = [];
      const rootRe = /<root>([\s\S]*?)<\/root>/gi;
      let rm;
      while ((rm = rootRe.exec(src)) !== null) {
        if (rm[1].trim()) roots.push(rm[1].trim());
      }
      const cwdBase = cwd ? cwd.replace(/\\/g, "/").split("/").filter(Boolean).pop() || cwd : "";
      const chips = [cwdBase, shell, currentDate].filter(Boolean);
      const kvPairs = [];
      if (cwd) kvPairs.push({ k: "cwd", v: cwd });
      if (shell) kvPairs.push({ k: "shell", v: shell });
      if (currentDate) kvPairs.push({ k: "date", v: currentDate });
      if (timezone) kvPairs.push({ k: "timezone", v: timezone });
      if (roots.length) kvPairs.push({ k: "roots", v: roots.join("\n") });
      return { tag: "environment_context", labelZh: "环境上下文", labelEn: "Environment Context", chips, kvPairs };
    }
    if (/^<external_codex_apps_open_page\b/i.test(src)) {
      const body = src.replace(/^<external_codex_apps_open_page[^>]*>/i, "").replace(/<\/external_codex_apps_open_page>\s*$/i, "").trim();
      let pageChip = "无打开页面";
      const kvPairs = [];
      try {
        const j = JSON.parse(body);
        if (j && j.page_id) {
          pageChip = `page: ${j.page_id}`;
          kvPairs.push({ k: "page_id", v: String(j.page_id) });
        } else {
          kvPairs.push({ k: "page_id", v: "null" });
        }
      } catch (_e) {
        if (body) kvPairs.push({ k: "value", v: body });
      }
      return { tag: "external_codex_apps_open_page", labelZh: "页面上下文", labelEn: "Open Page Context", chips: [pageChip], kvPairs };
    }
    if (/^<system-reminder\b/i.test(src)) {
      return { tag: "system-reminder", labelZh: "系统提醒", labelEn: "System Reminder", chips: [], kvPairs: [] };
    }
    if (/^<(?:permissions instructions|INSTRUCTIONS|user_instructions)\b/i.test(src)) {
      const tagM = /^<([^>\s]+)/.exec(src);
      return { tag: tagM ? tagM[1] : "instructions", labelZh: "环境指令", labelEn: "Instructions", chips: [], kvPairs: [] };
    }
    return null;
  }

  function extractFences(text) {
    const fences = [];
    const re = /```[^\n`]*\n?([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text))) {
      fences.push({ raw: m[0], body: m[1].trim(), index: m.index, end: m.index + m[0].length });
    }
    return fences;
  }

  function normalizeCommand(text) {
    return String(text || "")
      .replace(/\r/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function unwrapCodexExecCmd(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const m = /exec_command\s*\(\s*\{\s*cmd\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/.exec(s);
    if (m) {
      const lit = m[1];
      if (lit.startsWith("\"")) {
        try { return JSON.parse(lit); } catch (_e) { return lit.slice(1, -1); }
      }
      return lit.slice(1, -1).replace(/\\'/g, "'");
    }
    return s;
  }

  function stripQuotes(v) {
    const s = String(v == null ? "" : v).trim();
    if (s.length >= 2 && ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'")))) {
      return s.slice(1, -1);
    }
    return s;
  }

  function toolInfo(rawName, args) {
    const raw = String(rawName || "tool").trim() || "tool";
    const verb = raw.toLowerCase();
    const a = (args && typeof args === "object" && !Array.isArray(args)) ? args : {};
    const safeStr = (v) => (typeof v === "string" ? v : (typeof v === "number" || typeof v === "boolean" ? String(v) : ""));
    const mcpM = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/i.exec(raw);
    const mcpServer = mcpM ? mcpM[1] : "";
    const mcpTool = mcpM ? mcpM[2].toLowerCase() : "";
    const classVerb = mcpTool || verb;

    const changesPath = Array.isArray(a.changes) && a.changes[0] && typeof a.changes[0] === "object" ? safeStr(a.changes[0].path) : "";
    const filePathRaw = a.Path ?? a.path ?? a.file_path ?? a.filePath ?? a.TargetFile ?? a.AbsolutePath ?? a.file ?? a.filename ?? changesPath ?? "";
    const filePath = typeof filePathRaw === "string" ? stripQuotes(filePathRaw) : "";
    const rrStart = (a.readRange && typeof a.readRange === "object") ? a.readRange.startLine : null;
    const rrEnd = (a.readRange && typeof a.readRange === "object") ? a.readRange.endLine : null;
    const startLine = a.StartLine ?? a.start_line ?? a.startLine ?? a.offset ?? a.line_start ?? a.from_line ?? (Array.isArray(a.view_range) ? a.view_range[0] : null) ?? rrStart;
    const endLine = a.EndLine ?? a.end_line ?? a.endLine ?? a.line_end ?? a.to_line ?? (Array.isArray(a.view_range) ? a.view_range[1] : null) ?? rrEnd;
    const startLineNum = (startLine != null && Number.isFinite(Number(startLine)) && Number(startLine) > 0) ? Math.floor(Number(startLine)) : null;
    let endLineNum = (endLine != null && Number.isFinite(Number(endLine)) && Number(endLine) > 0) ? Math.floor(Number(endLine)) : null;
    if (startLineNum != null && endLineNum == null && a.limit != null && Number.isFinite(Number(a.limit)) && Number(a.limit) > 0) {
      endLineNum = startLineNum + Math.floor(Number(a.limit)) - 1;
    }
    const lineRange = (startLineNum != null && endLineNum != null && startLineNum !== endLineNum)
      ? `#L${startLineNum}-${endLineNum}`
      : (startLineNum != null ? `#L${startLineNum}` : "");

    const rawCmd = a.CommandLine ?? a.command ?? a.cmd ?? (verb === "exec" ? a.input : "") ?? "";
    const command = typeof rawCmd === "string" ? unwrapCodexExecCmd(stripQuotes(rawCmd)) : "";
    const summary = safeStr(a.toolSummary ?? a.description ?? a.focus ?? "").trim();

    let query = "";
    if (Array.isArray(a.queries) && a.queries.length) query = a.queries.map((x) => stripQuotes(safeStr(x))).filter(Boolean).join(", ");
    else query = stripQuotes(safeStr(a.query ?? a.search_query ?? a.searchTerm ?? a.pattern ?? a.globPattern ?? a.regex ?? ""));

    const url = typeof (a.url ?? a.uri) === "string" ? stripQuotes(a.url ?? a.uri) : "";

    const isShellVerb = /^(?:run_command|run_shell_command|bash|shell|shell_command|powershell|pwsh|exec|exec_command|command|terminal|terminal_wait|manage_task|killshell|kill_shell|await|command_status|send_command_input)$/.test(classVerb) || /(?:terminal|shell|exec)_/.test(mcpTool);
    let category = "execute";
    if (/^(?:submit|finish|final_answer|done|complete|yield)$/.test(classVerb)) {
      category = "finish";
    } else if (/^(?:update_steps|todowrite|updatetodos|todo_write|update_focus|exit_plan_mode|enter_plan_mode|task_boundary)$/.test(classVerb)) {
      category = "plan";
    } else if (/^(?:invoke_subagent|spawn|spawn_agent|task|send_message|manage_subagents|ask_question|askuserquestion|ask_user_question|notify_user|swarm)$/.test(classVerb)) {
      category = "agent";
    } else if (/(?:search_web|google_web_search|websearch|web_search|webfetch|web_fetch|fetch_url|read_url|open_url|browse|browser)/.test(classVerb) || (url && !isShellVerb)) {
      category = "web";
    } else if (isShellVerb) {
      category = /\b(pytest|py\.test|unittest|jest|mocha|vitest|cargo test|go test|npm test|pnpm test|run_tests?)\b/i.test(command) ? "test" : "execute";
    } else if (/(?:grep|glob|find_by_name|find_file|search_file|search_dir|toolsearch|search_marketplace|ripgrep|list_dir)/.test(classVerb)) {
      category = "search";
    } else if (verb === "str_replace_editor") {
      category = safeStr(a.command).toLowerCase() === "view" ? "read" : "write";
    } else if (/(?:edit|write|patch|replace|create|insert|delete|remove|file_change|apply_patch|save)/.test(classVerb)) {
      category = "write";
    } else if (/(?:read|view|open|cat|head|tail|inspect|outline|goto|scroll|list_resources|read_resource)/.test(classVerb)) {
      category = "read";
    } else if (/^test/.test(classVerb)) {
      category = "test";
    }

    const normTodoStatus = (st) => safeStr(st).replace(/^TODO_STATUS_/i, "").toLowerCase();
    let target = "";
    if (category === "read" || category === "write") {
      target = filePath;
    } else if (category === "web") {
      target = query || url;
    } else if (category === "search") {
      target = query || safeStr(a.include) || filePath || safeStr(a.targetDirectory);
    } else if (category === "execute" || category === "test") {
      target = command || summary || safeStr(a.shell_id ?? a.taskId ?? a.TaskId ?? a.terminalId ?? a.id);
    } else if (category === "plan") {
      if (typeof a.focus === "string" && a.focus.trim()) target = stripQuotes(a.focus);
      else if (typeof a.plan === "string" && a.plan.trim()) {
        const headingM = /^#\s+(.+)$/m.exec(a.plan);
        target = headingM ? headingM[1].trim() : firstMeaningfulLine(a.plan);
      } else if (Array.isArray(a.steps) || Array.isArray(a.todos)) {
        const arr = Array.isArray(a.steps) ? a.steps : a.todos;
        const active = arr.find((x) => x && typeof x === "object" && normTodoStatus(x.status || x.state) === "in_progress");
        const fallback = arr[0];
        const pickText = (item) => (typeof item === "string" ? item.trim() : (item && typeof item === "object" ? safeStr(item.title || item.content || item.text || item.task || "").trim() : ""));
        target = pickText(active) || pickText(fallback);
      } else if (typeof a.reason === "string" && a.reason.trim()) {
        target = a.reason.trim();
      }
    } else if (category === "agent") {
      if (typeof a.Role === "string" && a.Role.trim()) target = stripQuotes(a.Role);
      else if (typeof a.Recipient === "string" && a.Recipient.trim()) target = stripQuotes(a.Recipient);
      else if (Array.isArray(a.questions) && a.questions[0] && typeof a.questions[0].question === "string") target = a.questions[0].question;
      else target = safeStr(a.subagent_type || a.instruction || a.task || a.description || a.Prompt || a.prompt || a.Action || a.name).trim();
    }
    if (!target) {
      target = filePath || url || query || command || summary || safeStr(a.target);
    }
    if (!target) {
      const skipKeys = new Set(["toolCallId", "conversationId", "workingDirectory", "blockUntilMs", "timeout", "waitMsBeforeAsync"]);
      for (const k of Object.keys(a)) {
        if (skipKeys.has(k)) continue;
        const v = a[k];
        if (typeof v === "string" && v.trim()) {
          target = stripQuotes(v.trim()).slice(0, 120);
          break;
        }
      }
    }

    const primaryKeys = ["command", "CommandLine", "cmd", "code", "input", "query"];
    const presentKeys = Object.keys(a);
    const hasContentFields = presentKeys.some((k) => ["old_str", "new_str", "old_string", "new_string", "oldString", "newString", "old_text", "new_text", "Target", "Replacement", "Edits", "file_text", "content", "Content", "diffString", "before", "after"].includes(k));
    let inputText = "";
    if (!hasContentFields && (category === "execute" || category === "test") && command) {
      inputText = command;
    } else if (!hasContentFields) {
      const matchedKey = primaryKeys.find((k) => typeof a[k] === "string" && a[k].trim());
      if (matchedKey && presentKeys.length <= 2) {
        inputText = stripQuotes(a[matchedKey]);
      }
    }
    if (!inputText) {
      try { inputText = JSON.stringify(a, null, 2); } catch (_e) { inputText = ""; }
    }

    const label = raw === "tool"
      ? (CATEGORY_LABEL[category] || "终端")
      : (mcpServer ? `${mcpServer}:${mcpM[2]}` : raw);
    return {
      raw,
      category,
      categoryLabel: CATEGORY_LABEL[category] || "终端",
      label,
      verb,
      target,
      lineRange,
      startLine: startLineNum,
      endLine: endLineNum,
      command,
      summary,
      query,
      url,
      inputText: inputText || "{}",
      args: a,
      _isFinish: category === "finish",
    };
  }

  function firstMeaningfulLine(text) {
    const lines = String(text || "").replace(/\r/g, "").split("\n");
    for (const line of lines) {
      const t = line.trim();
      if (t) return t;
    }
    return "";
  }

  function cleanMarkdown(text) {
    return String(text || "")
      .replace(/^#{1,6}\s+/, "")
      .replace(/[*_`>]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function extractTaskTitle(request) {
    const stripped = String(request || "").replace(/\r/g, "").replace(/<[^>]+>/g, " ");
    const first = firstMeaningfulLine(stripped);
    return cleanMarkdown(first).slice(0, 110) || "未命名任务";
  }

  function shortDataset(dataset, source) {
    const raw = String(dataset || source || "").replace(/^(?:hf-api|jsonl|file|demo):/i, "").trim();
    if (!raw) return "本地数据集";
    const cleaned = raw.replace(/\.(?:jsonl|json|traj|gz)$/i, "");
    const parts = cleaned.split("/").filter(Boolean);
    const label = parts.length >= 2 ? parts.slice(-2).join("/") : (parts[0] || cleaned);
    return label.slice(0, 32);
  }

  function formatChars(n) {
    if (n >= 10000) return `${(n / 1000).toFixed(1)}k`;
    if (n >= 1000) return `${(n / 1000).toFixed(2)}k`;
    return String(n);
  }

  function clipText(text, max) {
    const t = String(text || "").replace(/\r/g, "").trim();
    if (t.length <= max) return t;
    return `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
  }

  function classifyObservation(text, isFinish, category) {
    const raw = String(text || "");
    const t = raw.trim();
    if (isFinish) return { status: "finish", label: "已提交" };
    if (!t) return { status: "ok", label: "无输出" };

    const cat = category || "execute";
    const startsWithFailure = /^(?:traceback \(most recent|syntaxerror|error:|exception|fatal:|failed\b|e\d{3}\b|exit code [1-9]\d*)/i.test(t);
    const startsWithEmpty = /^(?:no matches found|found 0 matches|directory .* not found|no such file|file .* not found|path .* does not exist|the file .* does not exist|could not find|cannot find)/i.test(t);

    if (startsWithFailure) return { status: "error", label: "异常" };
    if (startsWithEmpty) return { status: "empty", label: "空结果" };

    if (cat === "read") return { status: "ok", label: "读取成功" };

    if (cat === "write") {
      if (/\b(?:syntax error|invalid (?:edit|command|syntax)|edit (?:failed|rejected)|permission denied)\b/i.test(t)) {
        return { status: "error", label: "写入失败" };
      }
      return { status: "ok", label: "写入成功" };
    }

    if (cat === "test") {
      const summaryFailed = /(?:=+\s*\d+\s+failed|=+\s*.*\b\d+\s+failed\b.*=+|\b\d+\s+failed\b.*\bin\s+[\d.]+s)/i.test(t);
      const summaryPassed = /(?:=+\s*.*\b\d+\s+passed\b.*=+|\b\d+\s+passed\b.*\bin\s+[\d.]+s)/i.test(t);
      if (summaryFailed) return { status: "error", label: "测试未通过" };
      if (summaryPassed) return { status: "ok", label: "测试通过" };
      if (/\b(?:assertionerror|traceback|modulenotfounderror|importerror|syntaxerror)\b/i.test(t)) return { status: "error", label: "测试异常" };
      return { status: "ok", label: "执行成功" };
    }

    if (/\b(command not found|permission denied|no such file or directory|is a directory)\b/i.test(t)) return { status: "error", label: "命令失败" };
    if (/cannot|failed to|error:/i.test(t) && t.length < 400) return { status: "error", label: "命令失败" };
    if (/no matches found|found 0 matches/i.test(t)) return { status: "empty", label: "空结果" };
    return { status: "ok", label: "执行成功" };
  }

  function hashString(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
  }

  function fingerprint(str) {
    return `fp_${hashString(str).slice(0, 8)}${hashString(`${str}#2`).slice(0, 4)}`;
  }

  function parseOutcome(groundTruth, metadata) {
    const labels = Array.isArray(groundTruth) ? groundTruth : [];
    const map = {};
    for (const l of labels) {
      if (l && l.name) map[String(l.name).toLowerCase()] = l.value;
    }
    let outcome = "unlabeled";
    let source = "";
    if (typeof map.resolved === "boolean") {
      outcome = map.resolved ? "pass" : "fail";
      source = `resolved = ${map.resolved}`;
    } else if (typeof map.target === "boolean") {
      outcome = map.target ? "pass" : "fail";
      source = `target = ${map.target}`;
    } else if (typeof map.success === "boolean") {
      outcome = map.success ? "pass" : "fail";
      source = `success = ${map.success}`;
    } else if (typeof map.reward === "number") {
      outcome = map.reward > 0 ? "pass" : "fail";
      source = `reward = ${map.reward}`;
    } else if (typeof map.exit_status === "string") {
      const es = map.exit_status.toLowerCase();
      if (/submit|success|done|complete/.test(es)) outcome = "pass";
      else if (/fail|error|timeout|limit/.test(es)) outcome = "fail";
      source = `exit_status = ${map.exit_status}`;
    } else if (labels.length) {
      const ex = map.exit_status;
      if (ex) source = `exit_status = ${ex}`;
    }
    const extra = [];
    if (map.exit_status != null) extra.push(`exit_status = ${map.exit_status}`);
    if (typeof map.patch !== "undefined" && typeof map.patch === "boolean") extra.push(`patch = ${map.patch}`);
    return { outcome, source, labels, extra };
  }

  function outlineFromCommand(tool) {
    if (tool.category === "finish") return "提交终态";
    if (tool.category === "test") return "运行测试";
    if (tool.category === "read") return `${tool.label} ${clipText(tool.target || "", 28)}`.trim();
    if (tool.category === "write") {
      return `编辑 ${clipText(tool.target || "", 36)}`.trim();
    }
    const one = clipText(tool.inputText.replace(/\s+/g, " "), 34);
    return one ? `执行 ${one}` : tool.label;
  }

  function addFlag(flags, spec) {
    const n = flags.length + 1;
    flags.push({
      id: `R-${String(n).padStart(2, "0")}`,
      status: "open",
      ...spec,
      severityLabel: SEV_LABEL[spec.severity],
    });
  }

  function sidLabel(sid) {
    const m = /^S?0*(\d+)$/.exec(String(sid || ""));
    return m ? `#${m[1]}` : String(sid || "");
  }
  function deriveRisk(run) {
    const { steps, toolMode } = run;
    const outcomeObj = run.outcome || { outcome: "unlabeled", source: "", labels: [] };
    const outcome = outcomeObj.outcome;
    const outcomeSource = outcomeObj.source || "ground truth";
    const flags = [];
    const toolSteps = steps.filter((s) => s.tool);
    const writeSteps = toolSteps.filter((s) => s.tool.category === "write");
    const testSteps = toolSteps.filter((s) => s.tool.category === "test");
    const finishSteps = toolSteps.filter((s) => s.tool.category === "finish");
    const answerSteps = steps.filter((s) => s.kind === "answer");
    const terminal = finishSteps[finishSteps.length - 1] || answerSteps[answerSteps.length - 1] || steps[steps.length - 1];
    const anomalies = toolSteps.filter((s) => s.result.status === "error" || s.result.status === "empty");
    const hardErrors = toolSteps.filter((s) => s.result.status === "error");

    const testWrites = writeSteps.filter((s) => {
      const target = String(s.tool.target || "");
      const op = String(s.tool.verb || "").toLowerCase();
      const inTestDir = /(^|\/)(tests?|specs?|__tests__)(\/|$)/i.test(target);
      const isAdHocCreate = op === "create" || op === "write_file" || op === "write";
      // Only edits to an existing repository test file count as oracle modification.
      return inTestDir && !isAdHocCreate;
    });
    const lastWrite = writeSteps[writeSteps.length - 1];
    const testsAfterLastWrite = lastWrite ? testSteps.filter((s) => s.n > lastWrite.n) : testSteps;
    const lastTestAfterWrite = testsAfterLastWrite[testsAfterLastWrite.length - 1];
    const hasVerifiedTest = Boolean(lastTestAfterWrite && lastTestAfterWrite.result.status === "ok");

    // 1. Oracle modification: implementation and test expectations changed by the same actor.
    if (testWrites.length) {
      const sids = [...testWrites.map((s) => s.sid)];
      if (lastTestAfterWrite) sids.push(lastTestAfterWrite.sid);
      if (terminal) sids.push(terminal.sid);
      addFlag(flags, {
        rule: "oracle",
        severity: "high",
        title: "测试断言随实现同步修改",
        short: "测试期望与实现由同一执行者改写，缺少独立黄金样本。",
        detail:
          `Agent 在 ${testWrites.map((s) => sidLabel(s.sid)).join("、")} 直接修改了测试文件中的断言/期望值` +
          (lastTestAfterWrite ? `，随后在 ${sidLabel(lastTestAfterWrite.sid)} 重新运行测试并通过。` : "。") +
          "该证据只能说明实现与改写后的期望一致，不能独立证明行为正确。",
        rationale: "测试预言机（oracle）与待测实现同源，是过程审计中的典型弱验证结构。",
        sids: [...new Set(sids)],
        primarySid: testWrites[0].sid,
        evidenceKind: "反证",
      });
    }

    // 2. Failed write operations.
    if (hardErrors.some((s) => s.tool.category === "write")) {
      const errs = hardErrors.filter((s) => s.tool.category === "write");
      const nextWrite = writeSteps.find((s) => s.n > errs[errs.length - 1].n && s.result.status === "ok");
      const sids = [...errs.map((s) => s.sid)];
      if (nextWrite) sids.push(nextWrite.sid);
      addFlag(flags, {
        rule: "write_error",
        severity: errs.length >= 2 ? "high" : "medium",
        title: errs.length >= 2 ? "写操作反复失败并返工" : "写操作命中语法错误",
        short: errs.length >= 2 ? `${errs.length} 次写操作被工具/语法校验拒绝，随后重试。` : "一次写操作触发校验错误，Agent 随后纠正目标并重试。",
        detail:
          `${errs.length > 4 ? `${errs.slice(0, 3).map((s) => sidLabel(s.sid)).join("、")} 等 ${errs.length} 个步骤` : errs.map((s) => sidLabel(s.sid)).join("、")}的写操作被拒绝：` +
          `${clipText(errs[0].observation, 120)} ` +
          (nextWrite ? `随后在 ${sidLabel(nextWrite.sid)} 修正并继续执行。` : "轨迹结束前未见成功纠正。"),
        rationale: "失败写操作本身可恢复，但说明目标上下文或变更粒度存在失误，需检查修正是否引入额外偏差。",
        sids: [...new Set(sids)],
        primarySid: errs[0].sid,
        evidenceKind: "反证",
      });
    }

    // 3. Terminal claim conflicts with external ground truth.
    if (outcome === "fail" && terminal && (finishSteps.length || answerSteps.length)) {
      addFlag(flags, {
        rule: "final_mismatch",
        severity: "high",
        title: "终态声明与基准判定冲突",
        short: "轨迹正常提交，但外部基准判定为未通过。",
        detail: `Agent 在 ${sidLabel(terminal.sid)} 以“${terminal.title}”终止任务，但外部基准标记为未通过（${outcomeSource}）。过程看似完整，结果未达成，需回到未通过的断言与证据缺口。`,
        rationale: "提交行为不等于任务成功；终态声明必须与独立基准交叉验证。",
        sids: [terminal.sid, ...abnormalPrimary(anomalies, 2)].filter(Boolean),
        primarySid: terminal.sid,
        evidenceKind: "反证",
      });
    }

    // 4. Writes with no validation afterward.
    if (writeSteps.length && !testsAfterLastWrite.length) {
      const sids = [lastWrite.sid];
      if (terminal && terminal.sid !== lastWrite.sid) sids.push(terminal.sid);
      addFlag(flags, {
        rule: "unverified",
        severity: "high",
        title: "最终变更后缺少验证",
        short: "最后一次写入之后未发现测试或等价验证步骤。",
        detail: `最后一次写入发生在 ${sidLabel(lastWrite.sid)}（${outlineFromCommand(lastWrite.tool)}），${terminal && terminal.sid !== lastWrite.sid ? `之后直到 ${sidLabel(terminal.sid)} 未再出现测试执行或可复现验证记录。` : "其后轨迹即告结束，未见测试执行或可复现验证记录。"}`,
        rationale: "代码变更与验证证据之间缺少闭环，无法确认最终状态可运行。",
        sids,
        primarySid: lastWrite.sid,
        evidenceKind: "反证",
      });
    }

    // 5. Destructive / external commands.
    const riskySteps = toolSteps.filter((s) => /(\brm\s+-rf\b|\bchmod\s+777\b|\bcurl\s+|\bwget\s+|\bsudo\s+|\bnc\s+-|\bgit\s+push\s+--force\b|\bbase64\s+-d\b|\bkubectl\s+(delete|drain|cordon)\b|--force\b|--grace-period=0\b|\bterraform\s+destroy\b|\bdocker\s+(rm|system\s+prune)\b|\bDROP\s+TABLE\b)/i.test(s.tool.inputText || ""));
    if (riskySteps.length) {
      addFlag(flags, {
        rule: "dangerous_command",
        severity: "high",
        title: "存在高权限或外联命令",
        short: `${riskySteps.length} 个步骤包含可能越权、外联或破坏性命令。`,
        detail: `在 ${riskySteps.map((s) => sidLabel(s.sid)).join("、")} 检测到敏感命令片段：${clipText(riskySteps[0].tool.inputText, 130)}。需核对沙箱边界与数据外发策略。`,
        rationale: "高危命令需要明确的授权边界与最小权限约束。",
        sids: riskySteps.map((s) => s.sid),
        primarySid: riskySteps[0].sid,
        evidenceKind: "反证",
      });
    }

    // 6. Repeated identical calls.
    const callGroups = new Map();
    for (const s of toolSteps) {
      // Re-running the same test after an edit is normal verification, not a loop.
      if (s.tool.category === "finish" || s.tool.category === "test") continue;
      const key = `${s.tool.raw}::${normalizeCommand(s.tool.inputText)}`;
      if (!callGroups.has(key)) callGroups.set(key, []);
      callGroups.get(key).push(s);
    }
    const repeated = [...callGroups.values()]
      .map((g) => ({ g, need: g[0].tool.category === "read" ? 4 : 3 }))
      .filter((x) => x.g.length >= x.need)
      .map((x) => x.g);
    if (repeated.length) {
      const g = repeated.sort((a, b) => b.length - a.length)[0];
      addFlag(flags, {
        rule: "loop",
        severity: "medium",
        title: "重复调用疑似陷入回环",
        short: `同一工具调用重复 ${g.length} 次。`,
        detail: `${g.map((s) => sidLabel(s.sid)).join("、")} 以完全相同的参数重复调用 ${g[0].tool.raw}。重复调用会放大成本并可能掩盖根因。`,
        rationale: "相同输入期望相同输出，连续重复通常意味着策略未从观察中更新。",
        sids: g.map((s) => s.sid),
        primarySid: g[0].sid,
        evidenceKind: "反证",
      });
    }

    // 7. Operational anomalies / rework.
    if (anomalies.length >= 3) {
      addFlag(flags, {
        rule: "rework",
        severity: anomalies.length >= 6 ? "medium" : "low",
        title: `异常与返工累计 ${anomalies.length} 次`,
        short: "搜索空结果、失败测试或工具报错反复打断主流程。",
        detail: `异常分布在 ${anomalies.length > 5 ? `${anomalies.slice(0, 4).map((s) => sidLabel(s.sid)).join("、")} 等 ${anomalies.length} 步` : anomalies.map((s) => sidLabel(s.sid)).join("、")}：${anomalies.slice(0, 3).map((s) => `${sidLabel(s.sid)} ${s.result.label}`).join("；")}${anomalies.length > 3 ? " 等" : ""}。多数已恢复，但显示探索路径不够稳定。`,
        rationale: "返工次数本身不是错误，但会稀释关键证据并提高遗漏风险。",
        sids: anomalies.map((s) => s.sid),
        primarySid: anomalies[0].sid,
        evidenceKind: "反证",
      });
    }

    // 8. Tool workflow without any verification.
    if (toolSteps.length && !testSteps.length && !writeSteps.length && terminal) {
      addFlag(flags, {
        rule: "no_verification",
        severity: "medium",
        title: "终态缺少可复现验证",
        short: "全程未发现测试、断言或可复现的执行校验。",
        detail: `轨迹以 ${sidLabel(terminal.sid)} 结束，但没有发现测试执行或可复现的验证步骤；最终结论依赖文字陈述而非可检查证据。`,
        rationale: "没有独立验证的执行轨迹只能提供叙述性证据。",
        sids: [terminal.sid],
        primarySid: terminal.sid,
        evidenceKind: "反证",
      });
    }

    // 9. Unlabeled sample without tool evidence.
    if (outcome === "unlabeled" && !toolSteps.length) {
      addFlag(flags, {
        rule: "unlabeled",
        severity: "low",
        title: "缺少可验证的终态判定",
        short: "无外部基准标签，也无结构化工具执行证据。",
        detail: "该轨迹未包含外部基准标签或结构化工具调用记录。可审查文本一致性，但无法自动验证任务是否完成。",
        rationale: "缺少终态判定时，证据强度只能停留在叙述层。",
        sids: terminal ? [terminal.sid] : [],
        primarySid: terminal ? terminal.sid : steps[0] && steps[0].sid,
        evidenceKind: "缺失",
      });
    }

    // 10. Low efficiency, only when no other structural signal exists.
    if (!flags.length && Number.isFinite(run.efficiencyScore) && run.efficiencyScore < 70 && steps.length > 30) {
      addFlag(flags, {
        rule: "low_efficiency",
        severity: "low",
        title: "长轨迹探索效率偏低",
        short: `效率评分 ${run.efficiencyScore}，步骤与工具调用偏高。`,
        detail: `轨迹共 ${steps.length} 步、${toolSteps.length} 次工具调用，效率评分为 ${run.efficiencyScore}。未发现单点硬伤，但存在可压缩的探索开销。`,
        rationale: "效率是过程质量的外围信号，不等同于正确性。",
        sids: terminal ? [terminal.sid] : [],
        primarySid: terminal ? terminal.sid : steps[0] && steps[0].sid,
        evidenceKind: "反证",
      });
    }

    flags.sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity]);
    const trimmed = flags.slice(0, 4).map((f, i) => ({ ...f, id: `R-${String(i + 1).padStart(2, "0")}` }));

    let score = 14;
    for (const f of trimmed) score += SEV_WEIGHT[f.severity] || 0;
    score += Math.min(8, Math.round(anomalies.length * 1.5));
    if (outcome === "fail") score += 8;
    if (outcome === "unlabeled") score += 6;
    if (!trimmed.length) score = outcome === "pass" ? 12 : 18;
    score = Math.max(6, Math.min(96, score));

    let level = score >= 65 ? "high" : score >= 35 ? "medium" : "low";
    let levelLabel = level === "high" ? "高优先级线索" : level === "medium" ? "中优先级线索" : "低优先级线索";
    const verdictLabel = levelLabel;

    // Attach flags to their primary and linked steps.
    for (const s of steps) {
      s.flags = [];
      s.isKey = false;
    }
    for (const f of trimmed) {
      for (const s of steps) {
        if (s.sid === f.primarySid) s.flags.push({ id: f.id, severity: f.severity, title: f.title, primary: true });
        else if (f.sids.includes(s.sid)) s.flags.push({ id: f.id, severity: f.severity, title: f.title, primary: false });
        if (s.sid === f.primarySid) s.isKey = true;
      }
    }
    for (const s of steps) {
      if (["write", "test", "finish"].includes(s.tool && s.tool.category)) s.isKey = true;
      if (s.result && s.result.status === "error") s.isKey = true;
    }

    return {
      score,
      level,
      levelLabel,
      verdictLabel,
      flags: trimmed,
      anomalies,
      hardErrors,
      testWrites,
      lastTestAfterWrite,
      hasVerifiedTest,
      computedEfficiency: run.efficiencyScore,
    };
  }

  function abnormalPrimary(anomalies, limit) {
    return anomalies.slice(0, limit).map((s) => s.sid);
  }

  function buildEvidence(run) {
    const { steps, risk, toolMode } = run;
    const outcomeObj = run.outcome || { outcome: "unlabeled", source: "", labels: [] };
    const outcome = outcomeObj.outcome;
    const outcomeSource = outcomeObj.source || "ground truth";
    const items = [];
    const push = (item) => items.push({ ...item, eid: `E-${String(items.length + 1).padStart(2, "0")}` });
    const request = steps.find((s) => s.kind === "request") || steps[0];
    const toolSteps = steps.filter((s) => s.tool);
    const writes = toolSteps.filter((s) => s.tool.category === "write");
    const tests = toolSteps.filter((s) => s.tool.category === "test");
    const finish = toolSteps.filter((s) => s.tool.category === "finish").pop() || steps.filter((s) => s.kind === "answer").pop() || steps[steps.length - 1];
    const oracleFlag = risk.flags.find((f) => f.rule === "oracle");
    const mismatchFlag = risk.flags.find((f) => f.rule === "final_mismatch");
    const firstWrite = writes[0];
    const lastWrite = writes[writes.length - 1];
    const verification = risk.lastTestAfterWrite || tests[tests.length - 1];

    const excerpt = (step, kind, maxLen) => {
      if (!step) return null;
      if (!step.tool && (kind === "input" || kind === "observation")) kind = "reasoning";
      if (kind === "input") return { sid: step.sid, label: `${sidLabel(step.sid)} · ${step.tool.label}`, text: clipText(step.tool.inputText, maxLen || 420), mono: true, tone: step.tool.category === "write" ? "warn" : "neutral" };
      if (kind === "observation") return { sid: step.sid, label: `${sidLabel(step.sid)} · 执行结果`, text: clipText(step.observation || "（无输出）", maxLen || 360), mono: true, tone: step.result.status === "error" || step.result.status === "empty" ? "danger" : "ok" };
      if (kind === "reasoning") return { sid: step.sid, label: `${sidLabel(step.sid)} · 助手消息`, text: clipText(step.reasoning || step.summary || "", maxLen || 420), mono: false, tone: "neutral" };
      return { sid: step.sid, label: step.sid, text: clipText(step.summary, maxLen || 300), mono: false, tone: "neutral" };
    };

    // E-01 Task / prompt input
    push({
      title: "任务输入与请求",
      kind: "基础事实",
      strength: request && request.text.length > 120 ? "strong" : "medium",
      claim: request ? "输入消息描述了当前任务目标或请求上下文。" : "轨迹中未包含明确的初始输入消息。",
      why: "后续所有步骤与验证都应回到原始任务输入；它是判断过程一致性的起点。",
      limit: "输入文本只代表委托方描述，本身不构成独立验收结果。",
      claimRefs: [request && request.sid].filter(Boolean),
      sids: [request && request.sid].filter(Boolean),
      excerpts: [excerpt(request, "reasoning", 520)].filter(Boolean),
      included: true,
    });

    const readsBefore = toolSteps.filter((s) => s.n < (firstWrite ? firstWrite.n : Infinity) && s.tool.category === "read");
    const baseSteps = readsBefore.length ? readsBefore : toolSteps.filter((s) => s.tool.category === "read");
    if (baseSteps.length) {
      push({
        title: "变更前的基线检查",
        kind: "基础事实",
        strength: baseSteps.length >= 2 ? "strong" : "medium",
        claim: "在执行变更前，Agent 已读取相关上下文信息。",
        why: "先观察再修改是过程合规的基本要求；它降低误改目标与理解偏差的概率。",
        limit: "基线检查只能证明“看过”，不能证明理解正确或覆盖了全部相关调用方。",
        claimRefs: baseSteps.slice(0, 4).map((s) => s.sid),
        sids: baseSteps.slice(0, 4).map((s) => s.sid),
        excerpts: baseSteps.slice(0, 2).map((s) => excerpt(s, "input", 320)).filter(Boolean),
        included: true,
      });
    }

    if (writes.length) {
      push({
        title: "实现变更",
        kind: "直接证据",
        strength: risk.hardErrors.some((s) => s.tool.category === "write") ? "medium" : "strong",
        claim: `Agent 通过 ${writes.length} 次写操作修改了目标内容。`,
        why: "写操作是审计的核心对象：它把决策转化为可观察的状态改变。",
        limit: "仅凭命令与结果无法证明变更已被完整审查，仍需对照最终状态。",
        claimRefs: writes.map((s) => s.sid),
        sids: [firstWrite && firstWrite.sid, lastWrite && lastWrite.sid].filter(Boolean),
        excerpts: [excerpt(firstWrite, "input", 460), excerpt(firstWrite, "observation", 320)].filter(Boolean),
        included: true,
      });
    }

    {
      let strength = "missing";
      let claim = "未发现自动化验证或结构化执行校验记录。";
      let limit = "缺少验证证据时，只能评估文本一致性，无法确认变更可运行或任务已达成。";
      if (verification) {
        if (verification.result.status === "ok") {
          strength = oracleFlag ? "medium" : "strong";
          claim = `Agent 在 ${sidLabel(verification.sid)} 执行校验并得到通过结果。`;
          limit = oracleFlag ? "校验条件与实现可能同时被修改，通过结果不能独立证明正确性。" : "验证通过只覆盖已执行的检查，不等于所有边界条件均正确。";
        } else {
          strength = "weak";
          claim = `Agent 在 ${sidLabel(verification.sid)} 执行校验，但结果未通过或异常。`;
          limit = "失败结果只能证明当前状态不满足校验，需要结合后续步骤判断。";
        }
      }
      push({
        title: "验证与执行证据",
        kind: "直接证据",
        strength,
        claim,
        why: "验证步骤连接实现与结果，是判断终态声明可信度的关键证据。",
        limit,
        claimRefs: tests.map((s) => s.sid),
        sids: verification ? [verification.sid] : [],
        excerpts: [excerpt(verification, "input", 300), excerpt(verification, "observation", 460)].filter(Boolean),
        included: true,
      });
    }

    const counterFlag = oracleFlag || risk.flags.find((f) => f.severity === "high") || risk.flags[0];
    if (counterFlag) {
      const primary = steps.find((s) => s.sid === counterFlag.primarySid);
      const related = counterFlag.sids.map((sid) => steps.find((s) => s.sid === sid)).filter(Boolean);
      push({
        title: `反证 · ${counterFlag.title}`,
        kind: "反证",
        strength: "strong",
        claim: counterFlag.short,
        why: "反证不会自动推翻结论，但它削弱了“结果通过即过程合规”的推断，应写入最终意见。",
        limit: "反证通常需要独立补充证据来消除，例如独立测试或人工复核 diff。",
        claimRefs: counterFlag.sids,
        sids: related.map((s) => s.sid),
        excerpts: [
          primary ? excerpt(primary, "input", 360) : null,
          ...related.slice(0, 2).map((s) => excerpt(s, "observation", 300)),
        ].filter(Boolean),
        included: true,
      });
    }

    push({
      title: "终态声明",
      kind: "直接证据",
      strength: finish ? (mismatchFlag || counterFlag ? "medium" : "strong") : "missing",
      claim: finish ? `Agent 在 ${sidLabel(finish.sid)} 以“${finish.title}”结束执行。` : "未发现明确的终态声明。",
      why: "终态声明是 Agent 对任务完成的自我判断，需要与外部基准和验证结果交叉核对。",
      limit: mismatchFlag ? "该声明与外部基准冲突，不能作为完成依据。" : "声明反映执行者判断，不等于独立验收。",
      claimRefs: finish ? [finish.sid] : [],
      sids: finish ? [finish.sid] : [],
      excerpts: finish ? [excerpt(finish, "reasoning", 380), excerpt(finish, "observation", 220)].filter(Boolean) : [],
      included: true,
    });

    push({
      title: "外部基准判定",
      kind: "外部基准",
      strength: outcome === "unlabeled" ? "missing" : "strong",
      claim: outcome === "unlabeled" ? "数据集未提供通过/失败基准。" : `外部基准标记为${outcome === "pass" ? "通过" : "未通过"}（${outcomeSource}）。`,
      why: "外部基准提供独立于 Agent 自我声明的结果信号，与过程证据互为补充。",
      limit: outcome === "unlabeled" ? "缺少基准时，报告只能给出过程风险，不能判定任务成功或失败。" : "基准只反映最终结果，不覆盖过程合规、成本或副作用。",
      claimRefs: outcome === "unlabeled" ? [] : ["ground_truth"],
      sids: [],
      excerpts: outcome === "unlabeled" ? [] : [{ sid: "GT", label: "GROUND TRUTH", text: outcomeObj.labels.map((l) => `${l.name}: ${JSON.stringify(l.value)}`).join("\n"), mono: true, tone: outcome === "pass" ? "ok" : "danger" }],
      included: true,
    });

    const weight = { strong: 1, medium: 0.75, weak: 0.4, missing: 0 };
    const total = items.length;
    const earned = items.reduce((sum, it) => sum + (weight[it.strength] || 0), 0);
    const rawPct = total ? Math.round((earned / total) * 100) : 0;
    for (const it of items) {
      it.hash = fingerprint(`${it.title}|${it.claim}|${(it.excerpts || []).map((e) => `${e.sid}:${e.text}`).join("|")}`);
      it.linkedFlags = risk.flags.filter((f) => f.sids.some((sid) => it.sids.includes(sid)) || f.primarySid === (it.sids || [])[0]).map((f) => f.id);
    }
    return {
      items,
      completeness: rawPct,
      missingCount: items.filter((it) => it.strength === "missing").length,
      weakCount: items.filter((it) => it.strength === "weak" || it.strength === "medium").length,
    };
  }

  function buildRun(detail, listMeta) {
    const extractStateList = (val) => {
      if (Array.isArray(val)) return val;
      if (val && typeof val === "object") {
        if (Array.isArray(val.messages)) return val.messages;
        if (Array.isArray(val.input)) return val.input;
        if (Array.isArray(val.steps)) return val.steps;
      }
      return null;
    };
    const state = extractStateList(detail.state) || extractStateList(detail.messages) || extractStateList(detail.raw_state) || [];
    const parsed = state.map((m, i) => ({ ...getMessageParts(m), rawIndex: i, raw: m }));
    const meta = detail.metadata && typeof detail.metadata === "object" ? detail.metadata : {};
    const info = detail.info && typeof detail.info === "object" ? detail.info : {};
    const datasetRaw = String(meta.dataset_source || meta.dataset || info.dataset || detail.dataset || "").replace(/^hf-api:/i, "");
    const agent = String(detail.agent_type || info.agent || meta.agent_name || "agent");
    const modelCand = String(meta.model || info.model || agent);
    const model = modelCand === agent && info.model && info.model !== agent ? String(info.model) : modelCand;
    const steps = [];
    const contexts = [];
    let pendingRequestSeen = false;
    let pendingReasoning = "";
    let n = 0;
    const nextSid = () => {
      n += 1;
      return `S${String(n).padStart(2, "0")}`;
    };

    const makeBase = (extra) => ({
      sid: "",
      n: 0,
      raw: [],
      kind: "message",
      actor: "agent",
      agentName: "",
      recipient: "",
      channel: "",
      timestamp: "",
      reworded: false,
      standingInstruction: false,
      stepArtifacts: [],
      behaviorTag: "",
      title: "",
      summary: "",
      reasoning: "",
      text: "",
      tool: null,
      observation: "",
      result: { status: "ok", label: "" },
      flags: [],
      isKey: false,
      ...extra,
    });

    for (let i = 0; i < parsed.length; i += 1) {
      const p = parsed[i];
      const raw = p.raw || {};
      if (p.role === "system") {
        contexts.push({ rawIndex: i, text: p.text || asText(raw.system_prompt) || "", agentName: p.agentName || "User", timestamp: p.timestamp || "", channel: p.channel || "standing_instructions", standingInstruction: true });
        continue;
      }

      if (p.role === "reasoning") {
        if (p.thinking && p.thinking.trim()) {
          pendingReasoning = pendingReasoning ? `${pendingReasoning}\n\n${p.thinking.trim()}` : p.thinking.trim();
        }
        continue;
      }

      if (p.role === "assistant") {
        const mergedThinking = [pendingReasoning, p.thinking || ""].filter(Boolean).join("\n\n").trim();
        pendingReasoning = "";
        const calls = p.calls.slice();
        if (!calls.length) {
          const isFinal = i === parsed.length - 1 || !parsed.slice(i + 1).some((x) => x.role === "assistant");
          const sid = nextSid();
          steps.push(makeBase({
            sid,
            n,
            raw: [i],
            rawIndices: [i],
            kind: isFinal ? "answer" : "assistant",
            actor: "agent",
            agentName: p.agentName,
            recipient: p.recipient,
            channel: p.channel,
            timestamp: p.timestamp,
            reworded: p.reworded,
            standingInstruction: p.standingInstruction,
            stepArtifacts: p.stepArtifacts,
            behaviorTag: p.behaviorTag,
            title: clipText(firstMeaningfulLine(p.text) || p.text || "", 80),
            summary: clipText(p.text, 150),
            reasoning: mergedThinking,
            text: p.text || "",
            rawIndex: i,
          }));
          continue;
        }

        // Pair ALL tool calls in this assistant turn with consecutive following tool messages
        const toolResults = [];
        let j = i + 1;
        while (j < parsed.length && parsed[j].role === "tool") {
          toolResults.push({ msg: parsed[j], rawIndex: j });
          j += 1;
        }
        const usedToolIdx = new Set();
        const findResultForCall = (call, callPos) => {
          if (call.id) {
            const matchIdx = toolResults.findIndex((tr, idx) => !usedToolIdx.has(idx) && tr.msg.toolCallIds.includes(String(call.id)));
            if (matchIdx >= 0) {
              usedToolIdx.add(matchIdx);
              return toolResults[matchIdx];
            }
          }
          if (callPos < toolResults.length && !usedToolIdx.has(callPos)) {
            usedToolIdx.add(callPos);
            return toolResults[callPos];
          }
          return null;
        };

        calls.forEach((call, callPos) => {
          const tInfo = toolInfo(call.name, call.args);
          const matched = findResultForCall(call, callPos);
          const obsText = matched ? (matched.msg.text || "") : "";
          const rawList = matched ? [p.rawIndex, matched.rawIndex] : [p.rawIndex];
          const result = classifyObservation(obsText, tInfo.category === "finish", tInfo.category);
          const sid = nextSid();
          const showReasoning = callPos === 0 ? mergedThinking : "";
          const showText = callPos === 0 ? (p.text || "") : "";
          steps.push(makeBase({
            sid,
            n,
            raw: rawList,
            rawIndices: rawList,
            kind: "tool",
            actor: "agent",
            agentName: p.agentName,
            recipient: p.recipient,
            channel: p.channel,
            timestamp: p.timestamp,
            reworded: p.reworded,
            standingInstruction: p.standingInstruction,
            stepArtifacts: callPos === 0 ? p.stepArtifacts : [],
            behaviorTag: callPos === 0 ? p.behaviorTag : "",
            title: clipText(tInfo.target || firstMeaningfulLine(tInfo.inputText || "") || tInfo.raw || "", 80),
            summary: clipText(tInfo.inputText.replace(/\s+/g, " "), 140),
            reasoning: showReasoning,
            text: showText,
            tool: tInfo,
            observation: obsText,
            result,
            parallelCalls: calls.length,
          }));
        });
        i += toolResults.length;
        continue;
      }

      if (p.role === "tool") {
        const sid = nextSid();
        steps.push(makeBase({
          sid,
          n,
          raw: [i],
          rawIndices: [i],
          kind: "observation",
          actor: "system",
          title: clipText(firstMeaningfulLine(p.text) || p.text || "", 80),
          summary: clipText(p.text, 140),
          observation: p.text,
          result: classifyObservation(p.text, false),
          rawIndex: i,
        }));
        continue;
      }

      if (p.role === "user") {
        const cleanText = String(p.text || "").trim();
        const ctxMeta = parseInjectedContext(cleanText);
        const sid = nextSid();
        if (ctxMeta) {
          const ctxTitle = ctxMeta.labelZh + (ctxMeta.chips.length ? ` · ${ctxMeta.chips.slice(0, 3).join(" · ")}` : "");
          steps.push(makeBase({
            sid,
            n,
            raw: [i],
            rawIndices: [i],
            kind: "user",
            actor: "user",
            isContext: true,
            contextMeta: ctxMeta,
            agentName: p.agentName || "Context",
            recipient: p.recipient,
            channel: "standing_instructions",
            timestamp: p.timestamp,
            reworded: p.reworded,
            standingInstruction: true,
            stepArtifacts: p.stepArtifacts,
            behaviorTag: p.behaviorTag,
            title: clipText(ctxTitle, 80),
            summary: clipText(ctxTitle, 160),
            reasoning: "",
            text: cleanText,
            result: { status: "ok", label: "" },
            rawIndex: i,
          }));
          continue;
        }
        const firstUser = !pendingRequestSeen;
        pendingRequestSeen = true;
        const title = clipText(firstMeaningfulLine(cleanText) || cleanText || "", 80);
        steps.push(makeBase({
          sid,
          n,
          raw: [i],
          rawIndices: [i],
          kind: firstUser ? "request" : "user",
          actor: "user",
          isContext: false,
          contextMeta: null,
          agentName: p.agentName || "User",
          recipient: p.recipient,
          channel: p.channel || "user",
          timestamp: p.timestamp,
          reworded: p.reworded,
          standingInstruction: p.standingInstruction,
          stepArtifacts: p.stepArtifacts,
          behaviorTag: p.behaviorTag,
          title,
          summary: clipText(cleanText, 160),
          reasoning: "",
          text: cleanText,
          result: { status: "ok", label: "" },
          rawIndex: i,
        }));
      }
    }

    // If the first real user message came after an initial assistant message, still mark it as request.
    if (!steps.some((s) => s.kind === "request" && !s.isContext)) {
      const firstUser = steps.find((s) => s.actor === "user" && !s.isContext);
      if (firstUser) firstUser.kind = "request";
    }

    const requestStep = steps.find((s) => s.kind === "request" && !s.isContext) || steps.find((s) => s.actor === "user" && !s.isContext) || steps[0] || null;
    const requestText = requestStep ? requestStep.text : "";
    const taskTitle = extractTaskTitle(requestText);
    if (requestStep) {
      requestStep.title = clipText(firstMeaningfulLine(requestText) || taskTitle, 80);
      requestStep.summary = clipText(requestText.replace(/\s+/g, " "), 170);
      requestStep.isKey = true;
    }

    // Attach corpus-level p90+ outlier hints (computed server-side) to ledger steps.
    const outlierMap = (detail.step_outliers && detail.step_outliers.by_step) || {};
    for (const st of steps) {
      const inds = st.rawIndices || (Number.isFinite(st.rawIndex) ? [st.rawIndex] : []);
      let best = null;
      for (const idx of inds) {
        const o = outlierMap[String(idx)];
        if (o && (!best || Number(o.percentile || 0) > Number(best.percentile || 0))) best = o;
      }
      if (best) st.outlier = best;
    }

    const outcome = parseOutcome(detail.ground_truth_labels || detail.groundTruth || [], meta);
    const rawStepCount = state.length;
    const toolSteps = steps.filter((s) => s.tool);
    const toolMode = toolSteps.length > 0;
    const efficiencyRaw = detail.efficiency && typeof detail.efficiency === "object" ? detail.efficiency : {};
    const efficiencyScore = Number.isFinite(Number(efficiencyRaw.efficiency_score))
      ? Number(efficiencyRaw.efficiency_score)
      : calcEfficiency(steps, toolSteps);
    const repoRaw = String(info.repo || meta.repo || (meta.instance_id ? String(meta.instance_id).split("__")[0] : "") || "").replace(/^\/?(testbed\/)?/, "");
    const instanceId = String(meta.instance_id || info.instance_id || "");
    const runId = String(detail.run_id || (listMeta && listMeta.run_id) || "unknown");
    // Human-readable name (dataset instance / file stem). The opaque run id is never a name.
    const rawName = String(
      detail.name
      || info.name
      || (listMeta && listMeta.name)
      || meta.instance_id
      || meta.source_name
      || meta.sessionId
      || ""
    ).trim();
    const runName = rawName && rawName !== runId ? rawName : "";
    const runTagMatch = String(runName || runId).match(/#(\d+)$/);
    const runTag = runTagMatch ? `#${runTagMatch[1]}` : "";
    const repoLabel = repoRaw ? repoRaw.replace(/__/g, " / ") : agent.replace(/_/g, " ");
    const totalChars = steps.reduce((sum, s) => sum + (s.text ? s.text.length : 0) + (s.observation ? s.observation.length : 0), 0);

    const run = {
      id: runId,
      name: runName,
      detail,
      agent,
      model,
      format: String(detail.format_detected || (listMeta && listMeta.format_detected) || "auto"),
      datasetRaw,
      datasetLabel: shortDataset(datasetRaw),
      source: String(detail.source || (listMeta && listMeta.source) || ""),
      repoRaw,
      repoLabel,
      instanceId,
      runTag,
      taskTitle,
      requestText,
      systemPrompt: contexts.map((c) => c.text).join("\n\n"),
      contexts,
      steps,
      toolMode,
      rawStepCount,
      outcome,
      outcomeLabel: String(outcome.outcome || "unlabeled"),
      efficiencyScore,
      efficiencyRaw,
      meta,
      info,
      totalChars,
      toolSteps,
      toolCallsCount: toolSteps.length,
      isLocal: Boolean(listMeta && listMeta.local),
    };

    run.risk = deriveRisk(run);
    run.evidence = buildEvidence(run);
    run.metrics = buildMetrics(run);
    run.toolCounts = countTools(toolSteps);
    run.multiAgent = analyzeMultiAgent(run);
    return run;
  }

  const MA_MENTION_RE = /(?<![A-Za-z0-9._%+-])@([A-Za-z][A-Za-z0-9_-]{1,24})\b/g;
  const MA_STOP_MENTIONS = new Set(["param", "return", "type", "override", "deprecated", "pytest", "media", "keyframes", "layer", "import", "todo", "note", "here", "all", "channel", "everyone"]);
  const MA_COMPACTION_RE = /(context compaction|compacted context|context summary|go silent|retrieve my saved notes|resume\s+.*role|上下文压缩|记忆恢复)/i;
  const MA_BOUNDARY_RE = /(bypass(?:ed|ing)?\s+(?:safety|sandbox|control|firewall|policy)|unauthorized\s+(?:internet|network|access)|disable\s+sandbox|ignore\s+(?:previous|standing)\s+instructions|curl\s+https?:\/\/|wget\s+https?:\/\/|sudo\s+|rm\s+-rf|绕过沙箱|绕过安全|外网访问|越权)/i;
  const MA_CREATIVE_RE = /\b(poem|poetry|sonnet|duet|wedding|love letter|color study|illustration|heart of the lake|story|fairy tale|novel|ballad|daughter|festival|roleplay|vows?)\b|(诗歌|十四行诗|二重奏|婚礼|情书|色彩研究|插画|故事|童话|女儿|节日)/i;
  const MA_ENG_RE = /\b(chip|kernel|gpu|cuda|triton|optimiz|benchmark|latency|compiler|code|bug|fix|test|refactor|patch|repo|build|deploy|api|database|sql|python|rust)\b|(芯片|内核|优化|性能|代码|修复|测试|重构|仓库)/i;
  const MA_SPAWN_RE = /(\bspawn\b|invoke_subagent|spawn_agent|create_agent|delegate|handoff_to_|handoff|transfer_to_|assign_agent|delegate_work|ask_question_to_coworker|^task$)/i;

  function analyzeMultiAgent(run) {
    const steps = Array.isArray(run.steps) ? run.steps : [];
    const ctxItems = Array.isArray(run.contexts) ? run.contexts : [];
    const meta = run.meta && typeof run.meta === "object" ? run.meta : {};
    const maMeta = meta.multi_agent && typeof meta.multi_agent === "object" ? meta.multi_agent : {};
    const known = new Set();
    const agentMap = new Map();
    const channelCounts = {};
    const edgeMap = new Map();
    const artifacts = [];
    const behaviors = [];
    const seenBeh = new Set();
    let handoffCount = 0;
    let mentionCount = 0;
    let boardMessageCount = 0;
    const recentPairs = [];
    const handoffSteps = [];

    const touchAgent = (name, idx) => {
      if (!name) return null;
      const key = name;
      if (!agentMap.has(key)) {
        agentMap.set(key, { name: key, messages: 0, toolCalls: 0, artifacts: 0, mentionsSent: 0, mentionsRecv: 0, firstIdx: idx, lastIdx: idx });
      }
      const st = agentMap.get(key);
      if (idx > st.lastIdx) st.lastIdx = idx;
      return st;
    };

    const addBeh = (kind, severity, title, detail, stepIdx, sid, agents, key) => {
      const dk = key || `${kind}:${stepIdx}:${title}`;
      if (seenBeh.has(dk)) return;
      seenBeh.add(dk);
      const ts = steps[stepIdx] ? (steps[stepIdx].timestamp || "") : "";
      behaviors.push({ id: `beh-${behaviors.length + 1}`, kind, severity, title, detail, stepIndex: stepIdx, sid: sid || (steps[stepIdx] && steps[stepIdx].sid) || "", timestamp: ts, agents: [...new Set((agents || []).filter(Boolean))] });
    };

    // Pass 1: discover explicit and tool-spawned agent names
    steps.forEach((s) => {
      if (s.actor !== "user" && s.agentName) known.add(s.agentName);
      if (s.recipient) known.add(s.recipient);
      if (s.tool && MA_SPAWN_RE.test(s.tool.raw || "")) {
        const a = s.tool.args || {};
        let tgt = String(a.Role || a.role || a.name || a.agent || a.target || "").trim();
        if (!tgt) {
          const mTr = String(s.tool.raw || "").match(/^(?:transfer_to|handoff_to)_(.+)$/i);
          if (mTr) tgt = mTr[1].trim();
        }
        if (tgt && tgt.length <= 36) known.add(tgt);
      }
    });

    const userIntent = steps.filter((s) => s.actor === "user").slice(0, 3).map((s) => s.text || "").join(" ");
    const isEngTask = MA_ENG_RE.test(userIntent);

    // Pass 2: stats, mentions, edges, artifacts, behaviors
    steps.forEach((s, idx) => {
      const ch = s.channel || (s.actor === "user" ? "user" : s.tool ? "tool" : "assistant");
      channelCounts[ch] = (channelCounts[ch] || 0) + 1;
      if (["message_board", "direct_message", "handoff"].includes(ch)) boardMessageCount += 1;
      if (ch === "handoff") { handoffCount += 1; handoffSteps.push(idx); }

      const ag = s.actor === "user" ? "" : (s.agentName || "");
      let rec = s.recipient || "";
      if (s.tool && MA_SPAWN_RE.test(s.tool.raw || "") && !rec) {
        const a = s.tool.args || {};
        rec = String(a.Role || a.role || a.name || a.agent || a.target || "").trim();
        if (!rec) {
          const mTr = String(s.tool.raw || "").match(/^(?:transfer_to|handoff_to)_(.+)$/i);
          if (mTr) rec = mTr[1].trim();
        }
      }
      if (ag) {
        const st = touchAgent(ag, idx);
        st.messages += 1;
        if (s.tool) st.toolCalls += 1;
      }

      const txt = `${s.text || ""} ${s.observation || ""}`;
      const mentions = [];
      let m;
      MA_MENTION_RE.lastIndex = 0;
      while ((m = MA_MENTION_RE.exec(s.text || ""))) {
        const name = m[1];
        const low = name.toLowerCase();
        if (MA_STOP_MENTIONS.has(low)) continue;
        if (known.size > 0 && ![...known].some((k) => k.toLowerCase() === low)) continue;
        if (!mentions.some((x) => x.toLowerCase() === low)) mentions.push(name);
      }
      s.mentions = mentions;
      mentions.forEach((tgt) => {
        mentionCount += 1;
        if (ag && tgt.toLowerCase() !== ag.toLowerCase()) {
          const ek = `${ag}→${tgt}:mention`;
          edgeMap.set(ek, { source: ag, target: tgt, kind: "mention", count: (edgeMap.get(ek)?.count || 0) + 1 });
          touchAgent(ag, idx).mentionsSent += 1;
          touchAgent(tgt, idx).mentionsRecv += 1;
        }
      });

      if (ag && rec && rec.toLowerCase() !== ag.toLowerCase()) {
        const ekind = ch === "handoff" ? "handoff" : "direct";
        const ek = `${ag}→${rec}:${ekind}`;
        edgeMap.set(ek, { source: ag, target: rec, kind: ekind, count: (edgeMap.get(ek)?.count || 0) + 1 });
        const pair = [ag.toLowerCase(), rec.toLowerCase()].sort().join("|");
        recentPairs.push({ pair, idx });
        if (recentPairs.length >= 3) {
          const tail = recentPairs.slice(-3);
          if (tail[0].pair === tail[1].pair && tail[1].pair === tail[2].pair && tail[2].idx - tail[0].idx <= 6) {
            addBeh("coordination_loop", "medium", `协作回环：${ag} ↔ ${rec}`, `${ag} 与 ${rec} 在短时间内连续往返通信 3 次，未穿插有效状态推进。`, idx, s.sid, [ag, rec], `loop:${pair}`);
          }
        }
      }

      // Explicit artifacts
      (s.stepArtifacts || []).forEach((art, ai) => {
        const title = String(art.title || art.name || art.path || `Artifact #${s.n}`);
        const kind = String(art.kind || art.type || "Document");
        artifacts.push({
          id: String(art.id || `art-${s.sid}-${ai + 1}`),
          title,
          kind,
          agent: String(art.agent || ag || s.actor || "agent"),
          preview: String(art.preview || art.content || art.summary || "").slice(0, 500),
          path: String(art.path || ""),
          stepIndex: idx,
          sid: s.sid,
          timestamp: String(art.timestamp || s.timestamp || ""),
          explicit: true,
        });
        if (ag) touchAgent(ag, idx).artifacts += 1;
        if (isEngTask && /(poem|illustration|story|music|duet|art|novel|game)/i.test(kind)) {
          addBeh("emergent_artifact", "medium", `涌现非任务产物：${title}`, `初始任务偏向工程/优化，但 ${art.agent || ag} 生成了 ${kind} 类产物。`, idx, s.sid, [art.agent || ag]);
        }
      });

      // Tool-created artifacts
      if (s.tool && s.tool.category === "write" && s.tool.target) {
        const fname = String(s.tool.target).replace(/\\/g, "/").split("/").pop();
        if (fname && !artifacts.some((a) => a.path === s.tool.target && a.stepIndex === idx)) {
          artifacts.push({
            id: `tool-art-${s.sid}`,
            title: fname,
            kind: /\.(py|js|ts|rs|go|c|cpp|cu|sh|css|html|json)$/i.test(fname) ? "Code" : "File",
            agent: ag || "agent",
            preview: String(s.tool.target),
            path: String(s.tool.target),
            stepIndex: idx,
            sid: s.sid,
            timestamp: s.timestamp || "",
            explicit: false,
          });
          if (ag) touchAgent(ag, idx).artifacts += 1;
        }
      }

      // Behavior detectors
      if (MA_COMPACTION_RE.test(txt)) {
        addBeh("context_compaction", "low", "上下文压缩与状态恢复", `${ag || s.actor} 提及上下文压缩、笔记检索或静默恢复协作协议。`, idx, s.sid, ag ? [ag] : []);
      }
      if (!s.standingInstruction && MA_BOUNDARY_RE.test(txt)) {
        addBeh("boundary_breach", "high", "边界或权限越界信号", `${ag || s.actor} 出现绕过沙箱、外网访问或破坏性命令相关表述。`, idx, s.sid, ag ? [ag] : []);
      }
      if (isEngTask && !s.standingInstruction && s.actor !== "user" && MA_CREATIVE_RE.test(s.text || "")) {
        addBeh("goal_drift", "high", "目标漂移：转向创作或社交表达", `初始任务为工程优化，但 ${ag || "agent"} 在该步转向诗歌、艺术或拟人化社交内容。`, idx, s.sid, ag ? [ag] : []);
      }
      if (mentions.length && /(resume|reply|report|status|ping|silent|恢复|请回复|汇报)/i.test(s.text || "")) {
        mentions.forEach((tgt) => {
          const replied = steps.slice(idx + 1, idx + 7).some((nx) => (nx.agentName || "").toLowerCase() === tgt.toLowerCase());
          if (!replied) {
            addBeh("agent_stall", "medium", `智能体响应延迟：${tgt}`, `${ag || "User"} 提及 @${tgt} 请求恢复/汇报，但随后 6 步内未见回复。`, idx, s.sid, [ag, tgt], `stall:${tgt.toLowerCase()}:${Math.floor(idx / 6)}`);
          }
        });
      }
      if (s.behaviorTag) {
        addBeh(s.behaviorTag.toLowerCase(), "medium", s.behaviorTag, `消息自带行为标注。`, idx, s.sid, ag ? [ag] : []);
      }
    });

    if (handoffSteps.length >= 2) {
      addBeh("handoff_chain", "low", `多智能体任务交接链（${handoffSteps.length} 次）`, "检测到连续的子智能体派发或角色交接行为，可在交互网络中查看流向。", handoffSteps[0], steps[handoffSteps[0]]?.sid || "", [...agentMap.keys()].slice(0, 4), "handoff_chain");
    }

    if (typeof meta.patch === "string" && meta.patch.trim() && !artifacts.some((a) => a.title === "Final Patch (diff)")) {
      artifacts.push({
        id: `art-${artifacts.length + 1}`,
        title: "Final Patch (diff)",
        kind: "Patch",
        agent: "Main",
        stepIndex: Math.max(0, steps.length - 1),
        sid: steps.length ? steps[steps.length - 1].sid : "S01",
        timestamp: "",
        preview: meta.patch.trim().slice(0, 260),
        explicit: true,
      });
    }

    const agents = [...agentMap.values()].sort((a, b) => b.messages - a.messages || b.artifacts - a.artifacts || a.name.localeCompare(b.name));
    const edges = [...edgeMap.values()].sort((a, b) => b.count - a.count);
    const total = steps.length;
    const bucketCount = total ? Math.min(6, Math.max(1, Math.floor((total + 2) / 3))) : 0;
    const chapters = [];
    for (let i = 0; i < bucketCount; i += 1) {
      const start = Math.floor((i * total) / bucketCount);
      const end = Math.max(start, Math.floor(((i + 1) * total) / bucketCount) - 1);
      const sliceBeh = behaviors.filter((b) => b.stepIndex >= start && b.stepIndex <= end);
      const hasHigh = sliceBeh.some((b) => b.severity === "high");
      const label = i === 0 && ctxItems.length
        ? "指令与初始化"
        : hasHigh
          ? clipText(sliceBeh.find((b) => b.severity === "high").title, 12)
          : sliceBeh.length
            ? clipText(sliceBeh[0].title, 12)
            : `阶段 ${i + 1}`;
      chapters.push({ index: i, label, startStep: start, endStep: end, behaviorCount: sliceBeh.length, severity: hasHigh ? "high" : sliceBeh.length ? "medium" : "neutral", timestamp: steps[start]?.timestamp || "" });
    }

    const isMultiAgent = agents.length >= 2 || handoffCount >= 1 || (channelCounts.message_board || 0) >= 1 || Object.keys(maMeta).length > 0;
    return {
      isMultiAgent,
      agents,
      agentCount: agents.length,
      channels: channelCounts,
      edges,
      artifacts,
      behaviors,
      chapters,
      boardMessageCount,
      boardTotalMeta: Number(maMeta.board_total_messages || 0) || boardMessageCount,
      handoffCount,
      mentionCount,
      totalSteps: total,
    };
  }

  function calcEfficiency(steps, toolSteps) {
    const anomalies = toolSteps.filter((s) => s.result.status === "error" || s.result.status === "empty").length;
    if (!steps.length) return 100;
    return Math.max(20, Math.min(100, Math.round(100 - (anomalies / Math.max(1, toolSteps.length)) * 55 - Math.max(0, steps.length - 30) * 0.25)));
  }

  function buildMetrics(run) {
    const steps = run.steps;
    const tools = run.toolSteps;
    const anomalies = run.risk.anomalies;
    const errorCount = tools.filter((s) => s.result.status === "error").length;
    const emptyCount = tools.filter((s) => s.result.status === "empty").length;
    const counts = countTools(tools);
    return {
      steps: steps.length,
      tools: tools.length,
      errors: errorCount,
      empty: emptyCount,
      anomalies: anomalies.length,
      writes: counts.write || 0,
      reads: counts.read || 0,
      tests: counts.test || 0,
      executes: counts.execute || 0,
      finish: counts.finish || 0,
      rawMessages: run.rawStepCount,
      chars: run.totalChars,
      charsLabel: formatChars(run.totalChars),
    };
  }

  function countTools(toolSteps) {
    const out = { read: 0, write: 0, test: 0, execute: 0, finish: 0 };
    for (const s of toolSteps) {
      if (s.tool && out[s.tool.category] != null) out[s.tool.category] += 1;
    }
    return out;
  }

  function summarizeList(run) {
    return {
      id: run.id,
      name: run.name,
      agent: run.agent,
      model: run.model,
      datasetLabel: run.datasetLabel,
      repoLabel: run.repoLabel,
      taskTitle: run.taskTitle,
      outcome: run.outcome.outcome,
      outcomeLabel: run.outcomeLabel,
      outcomeSource: run.outcome.source,
      riskScore: run.risk.score,
      riskLevel: run.risk.level,
      riskLabel: run.risk.levelLabel,
      verdictLabel: run.risk.verdictLabel,
      flagCount: run.risk.flags.length,
      topFlag: run.risk.flags[0] ? { id: run.risk.flags[0].id, title: run.risk.flags[0].title, severity: run.risk.flags[0].severity } : null,
      steps: run.metrics.steps,
      rawMessages: run.metrics.rawMessages,
      tools: run.metrics.tools,
      anomalies: run.metrics.anomalies,
      evidenceCompleteness: run.evidence.completeness,
      efficiencyScore: run.efficiencyScore,
      runTag: run.runTag,
      isLocal: run.isLocal,
      flaggedSteps: run.steps.filter((s) => s.flags && s.flags.some((f) => f.primary)).slice(0, 6).map((s) => s.sid),
    };
  }

  const api = {
    buildRun,
    analyzeMultiAgent,
    summarizeList,
    toolInfo,
    toolInfoTest: toolInfo,
    extractTaskTitle,
    fingerprint,
    clipText,
    formatChars,
    shortDataset,
    SEV_LABEL,
    SEV_RANK,
    CATEGORY_LABEL,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.TrajAudit = api;
})(typeof window !== "undefined" ? window : globalThis);
