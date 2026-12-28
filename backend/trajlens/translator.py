"""Dedicated, non-destructive trajectory translation engine (thinking disabled)."""

from __future__ import annotations

import concurrent.futures
import json
import os
import re
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable

from .providers import _http_post_json_with_retry

DEFAULT_TRANSLATION_PROMPT = (
    "Translate the following content from ${langFrom} to ${langTo}, "
    "translating only natural language while keeping all structure, code, and formatting intact. "
    "Output only the translation.\n\n"
    "<source_text>\n"
    "${sourceText}\n"
    "</source_text>"
)


@dataclass
class TranslationConfig:
    """Configuration for the dedicated trajectory translation model."""

    base_url: str = "https://api.deepseek.com/v1"
    api_key: str = ""
    model: str = "deepseek-chat"
    lang_from: str = "English"
    lang_to: str = "Simplified Chinese"
    enable_thinking: bool = False
    prompt_template: str = DEFAULT_TRANSLATION_PROMPT
    max_chunk_chars: int = 9000
    workers: int = 4
    timeout_s: float = 90.0
    models: list[dict[str, str]] = field(default_factory=list)
    profiles: list[dict[str, Any]] = field(default_factory=list)
    active_profile_id: str = "default"

    @classmethod
    def from_env(cls) -> TranslationConfig:
        return cls(
            base_url=os.environ.get("TRAJLENS_TRANSLATE_BASE_URL", "https://api.deepseek.com/v1").strip(),
            api_key=os.environ.get("TRAJLENS_TRANSLATE_API_KEY", "").strip(),
            model=os.environ.get("TRAJLENS_TRANSLATE_MODEL", "deepseek-chat").strip(),
            lang_from=os.environ.get("TRAJLENS_TRANSLATE_LANG_FROM", "English").strip(),
            lang_to=os.environ.get("TRAJLENS_TRANSLATE_LANG_TO", "Simplified Chinese").strip(),
            enable_thinking=False,
        )


def format_translation_prompt(
    source_text: str,
    lang_from: str,
    lang_to: str,
    template: str = DEFAULT_TRANSLATION_PROMPT,
) -> str:
    """Substitute `${sourceText}`, `${langFrom}`, `${langTo}` literally (safe for JSON braces)."""
    tpl = template or DEFAULT_TRANSLATION_PROMPT
    return (
        tpl.replace("${sourceText}", source_text)
        .replace("${langFrom}", lang_from)
        .replace("${langTo}", lang_to)
    )


def extract_step_text_for_translation(step: Any) -> str:
    """Serialize a single trajectory step into a clean log snippet preserving roles & tool calls."""
    if not isinstance(step, dict):
        return str(step)

    role = str(step.get("role") or step.get("source") or step.get("type") or "step")
    parts: list[str] = []

    if isinstance(step.get("reasoning_content"), str) and step["reasoning_content"]:
        parts.append(f"[THINKING]\n{step['reasoning_content']}")

    if isinstance(step.get("message"), str) and step["message"]:
        parts.append(step["message"])
    elif isinstance(step.get("content"), str) and step["content"]:
        parts.append(step["content"])
    elif isinstance(step.get("text"), str) and step["text"]:
        parts.append(step["text"])
    elif isinstance(step.get("system_prompt"), str) and step["system_prompt"]:
        parts.append(step["system_prompt"])
    elif isinstance(step.get("content"), list):
        for blk in step["content"]:
            if not isinstance(blk, dict):
                parts.append(str(blk))
                continue
            btype = blk.get("type")
            if btype == "reasoning":
                r = blk.get("reasoning") or blk.get("text") or ""
                if r:
                    parts.append(f"[THINKING]\n{r}")
            elif btype == "tool_call":
                parts.append(
                    f"[TOOL_CALL {blk.get('name', 'tool')}] {json.dumps(blk.get('args', {}), ensure_ascii=False)}"
                )
            elif "text" in blk:
                parts.append(str(blk["text"]))
            else:
                parts.append(json.dumps(blk, ensure_ascii=False))
    elif step.get("type") == "reasoning":
        summary = step.get("summary")
        if isinstance(summary, list):
            parts.append("[THINKING]\n" + "\n".join(str(s.get("text", "")) for s in summary if isinstance(s, dict)))
        else:
            parts.append(f"[THINKING]\n{step.get('reasoning', '')}")
    elif step.get("type") in ("function_call", "custom_tool_call"):
        args_val = step.get("input") if step.get("type") == "custom_tool_call" else step.get("arguments")
        parts.append(f"[TOOL_CALL {step.get('name', step.get('type'))}] {args_val}")
    elif step.get("type") in ("function_call_output", "custom_tool_call_output") or "output" in step:
        parts.append(f"[TOOL_RESULT]\n{step.get('output', step.get('content', ''))}")
    else:
        parts.append(json.dumps(step, ensure_ascii=False))

    if isinstance(step.get("tool_calls"), list) and step["tool_calls"]:
        parts.append(f"[TOOL_CALLS] {json.dumps(step['tool_calls'], ensure_ascii=False)}")

    body = "\n".join(p for p in parts if p)
    return f"[{role}]\n{body}" if body else json.dumps(step, ensure_ascii=False)


class TrajectoryTranslator:
    """Client for translating agent trajectory steps via OpenAI-compatible Chat Completions (no thinking)."""

    def __init__(self, config: TranslationConfig) -> None:
        self.config = config
        self.last_thinking_mode_used: str = "thinking_disabled"

    def _chat_endpoint(self) -> str:
        base = self.config.base_url.strip().rstrip("/")
        if base.endswith("/chat/completions"):
            return base
        return f"{base}/chat/completions"

    def translate_text(
        self,
        source_text: str,
        lang_from: str | None = None,
        lang_to: str | None = None,
    ) -> str:
        if not source_text.strip():
            return source_text
        if not self.config.api_key:
            raise RuntimeError("Missing translation API key (set TRAJLENS_TRANSLATE_API_KEY or configure in Settings).")

        src_lang = lang_from or self.config.lang_from
        dst_lang = lang_to or self.config.lang_to
        prompt = format_translation_prompt(source_text, src_lang, dst_lang, self.config.prompt_template)

        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.config.api_key}",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) TrajLens/0.1",
        }
        base_payload: dict[str, Any] = {
            "model": self.config.model,
            "messages": [
                {
                    "role": "system",
                    "content": "You are a translator. Output only the translated content.",
                },
                {"role": "user", "content": prompt},
            ],
            "temperature": 0.1,
        }

        resp_json = self._post_no_thinking(base_payload, headers)
        msg = (resp_json.get("choices") or [{}])[0].get("message") or {}
        content = str(msg.get("content") or "")
        # Defensively strip any residual <think> blocks or echoed wrapper tags
        content = re.sub(r"<think>.*?</think>", "", content, flags=re.DOTALL).strip()
        content = re.sub(r"^\s*<source_text>\s*\n?", "", content, flags=re.IGNORECASE)
        content = re.sub(r"\n?\s*</source_text>\s*$", "", content, flags=re.IGNORECASE)
        return content.strip()

    def _post_no_thinking(self, base_payload: dict[str, Any], headers: dict[str, str]) -> dict[str, Any]:
        endpoint = self._chat_endpoint()
        if self.config.enable_thinking:
            self.last_thinking_mode_used = "enabled"
            return _http_post_json_with_retry(endpoint, base_payload, headers, timeout_s=self.config.timeout_s, max_retries=2)

        attempts: list[tuple[str, dict[str, Any]]] = [
            ("thinking:{type:disabled}", {**base_payload, "thinking": {"type": "disabled"}}),
            ("enable_thinking:false", {**base_payload, "enable_thinking": False}),
            ("plain_no_param", dict(base_payload)),
        ]
        last_exc: Exception | None = None
        for mode_label, payload in attempts:
            try:
                self.last_thinking_mode_used = mode_label
                return _http_post_json_with_retry(endpoint, payload, headers, timeout_s=self.config.timeout_s, max_retries=2)
            except RuntimeError as exc:
                last_exc = exc
                if "HTTP 400" in str(exc) or "HTTP 422" in str(exc):
                    continue
                raise
        raise last_exc or RuntimeError("Translation request failed.")

    def translate_steps(
        self,
        steps: list[Any],
        indices: list[int] | None = None,
        lang_from: str | None = None,
        lang_to: str | None = None,
        on_step_done: Callable[[int, str], None] | None = None,
    ) -> dict[str, str]:
        target_indices = list(range(len(steps))) if indices is None else list(indices)
        if not target_indices:
            return {}

        # Group indices into char-bounded chunks
        chunks: list[list[tuple[int, str]]] = []
        cur_chunk: list[tuple[int, str]] = []
        cur_chars = 0
        for idx in target_indices:
            if not (0 <= idx < len(steps)):
                continue
            txt = extract_step_text_for_translation(steps[idx])
            if cur_chunk and (cur_chars + len(txt) > self.config.max_chunk_chars or len(cur_chunk) >= 8):
                chunks.append(cur_chunk)
                cur_chunk = []
                cur_chars = 0
            cur_chunk.append((idx, txt))
            cur_chars += len(txt)
        if cur_chunk:
            chunks.append(cur_chunk)

        results: dict[str, str] = {}

        def _run_chunk(chunk: list[tuple[int, str]]) -> dict[int, str]:
            if len(chunk) == 1:
                idx, txt = chunk[0]
                return {idx: self.translate_text(txt, lang_from=lang_from, lang_to=lang_to)}

            bundled = "\n\n".join(f"<<<TRAJLENS_STEP_{idx}>>>\n{txt}" for idx, txt in chunk)
            translated_bundle = self.translate_text(bundled, lang_from=lang_from, lang_to=lang_to)
            parsed = self._split_step_markers(translated_bundle)

            chunk_out: dict[int, str] = {}
            for idx, txt in chunk:
                if idx in parsed and parsed[idx].strip():
                    chunk_out[idx] = parsed[idx].strip()
                else:
                    # Fallback to single-step translation if marker was dropped
                    chunk_out[idx] = self.translate_text(txt, lang_from=lang_from, lang_to=lang_to)
            return chunk_out

        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, self.config.workers)) as pool:
            futs = [pool.submit(_run_chunk, ch) for ch in chunks]
            for fut in concurrent.futures.as_completed(futs):
                chunk_res = fut.result()
                for idx, val in chunk_res.items():
                    results[str(idx)] = val
                    if on_step_done is not None:
                        on_step_done(idx, val)

        return results

    @staticmethod
    def _split_step_markers(text: str) -> dict[int, str]:
        pattern = re.compile(r"<<<TRAJLENS_STEP_(\d+)>>>")
        matches = list(pattern.finditer(text))
        out: dict[int, str] = {}
        for i, m in enumerate(matches):
            step_idx = int(m.group(1))
            start = m.end()
            end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
            out[step_idx] = text[start:end].strip()
        return out
