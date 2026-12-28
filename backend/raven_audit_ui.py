#!/usr/bin/env python3
"""
TrajLens Agent Trajectory Audit Workbench (Local HTTP API & Static Server)
==========================================================================
Zero-dependency Python Web GUI & Electron backend built on `http.server.ThreadingHTTPServer`.
"""

from __future__ import annotations

import argparse
import ast
import copy
import dataclasses
import hmac
import html
import json
import os
import queue
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

# Ensure sibling `trajlens` package is importable in source mode
BACKEND_DIR = Path(__file__).resolve().parent
APP_ROOT = Path(getattr(sys, "_MEIPASS", BACKEND_DIR.parent)).resolve()
RENDERER_DIR = (
    Path(os.environ["TRAJLENS_RENDERER_DIR"]).resolve()
    if os.environ.get("TRAJLENS_RENDERER_DIR")
    else (BACKEND_DIR.parent / "renderer").resolve()
)
if not getattr(sys, "frozen", False):
    sys.path.insert(0, str(BACKEND_DIR))

import trajlens as tl  # noqa: E402
from trajlens.env import user_data_dir  # noqa: E402
try:
    import harness_scanner  # noqa: E402
except ImportError:
    from backend import harness_scanner  # type: ignore[no-redef] # noqa: E402


RETRY_POLICY_MAP: dict[str, int] = {"default": 4, "aggressive": 6, "none": 0}
KEEP_SECRET_SENTINEL = "__KEEP_EXISTING__"
DEFAULT_AUDIT_MODELS: list[dict[str, str]] = [
    {"id": tl.DEFAULT_MODEL, "label": "Raven-1 Free"},
]


def _active_api_token() -> str:
    return os.environ.get("TRAJLENS_API_TOKEN", "").strip()


def _default_config_path() -> Path:
    explicit = os.environ.get("TRAJLENS_CONFIG_PATH", "").strip()
    if explicit:
        return Path(explicit).expanduser().resolve()
    return user_data_dir() / "trajlens.config.json"


def _default_workspace_db_path() -> Path | str:
    explicit = os.environ.get("TRAJLENS_WORKSPACE_DB", "").strip()
    if explicit:
        if explicit.lower() in ("none", ":memory:"):
            return ":memory:"
        return Path(explicit).expanduser().resolve()
    return user_data_dir() / "trajlens_workspace.db"


def _builtin_saved_views() -> list[dict[str, Any]]:
    return [
        {
            "id": "builtin_errors",
            "name": "异常步骤排查",
            "builtin": True,
            "mode": "search",
            "query": "",
            "only_errors": True,
            "pattern_scope": "errors",
            "pattern_filter": "",
            "sql": "",
            "filters": {},
        },
        {
            "id": "builtin_failed_patterns",
            "name": "失败轨迹错误聚类",
            "builtin": True,
            "mode": "patterns",
            "query": "",
            "only_errors": False,
            "pattern_scope": "errors",
            "pattern_filter": "",
            "sql": "",
            "filters": {"outcome": ["failed"]},
        },
        {
            "id": "builtin_manual_queue",
            "name": "人工不通过/复核队列",
            "builtin": True,
            "mode": "search",
            "query": "",
            "only_errors": False,
            "pattern_scope": "errors",
            "pattern_filter": "",
            "sql": "",
            "filters": {"manual_verdict": ["fail", "needs_followup"]},
        },
    ]


def _default_general_config() -> dict[str, Any]:
    return {
        "language": "zh-CN",
        "theme": "light",
        "code_size": "13px",
        "default_view": "ledger",
        "default_density": "compact",
        "default_scale": "proportional",
    }


def _mask_api_key(key: str) -> str:
    cleaned = (key or "").strip()
    if not cleaned:
        return ""
    if len(cleaned) <= 10:
        return f"••••{cleaned[-2:]}"
    return f"{cleaned[:7]}{'•' * 20}{cleaned[-4:]}"


@dataclasses.dataclass
class AuditProfile:
    id: str = "default"
    name: str = "OpenRouter"
    base_url: str = "https://openrouter.ai/api/v1"
    api_key: str = ""
    model: str = tl.DEFAULT_MODEL
    models: list[dict[str, str]] = dataclasses.field(
        default_factory=lambda: [dict(m) for m in DEFAULT_AUDIT_MODELS]
    )
    protocol: str = "auto"
    retry_policy: str = "default"
    max_context_chars: int = 120_000
    mock_mode: bool = False

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "base_url": self.base_url,
            "model": self.model,
            "models": [dict(m) for m in self.models],
            "protocol": self.protocol,
            "retry_policy": self.retry_policy,
            "max_context_chars": self.max_context_chars,
            "mock_mode": self.mock_mode,
            "has_api_key": bool(self.api_key),
            "api_key_masked": _mask_api_key(self.api_key),
        }

    def to_disk_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "base_url": self.base_url,
            "api_key": self.api_key,
            "model": self.model,
            "models": [dict(m) for m in self.models],
            "protocol": self.protocol,
            "retry_policy": self.retry_policy,
            "max_context_chars": self.max_context_chars,
            "mock_mode": self.mock_mode,
        }

    def to_editable_dict(self) -> dict[str, Any]:
        d = self.to_disk_dict()
        d["api_key"] = KEEP_SECRET_SENTINEL if self.api_key else ""
        return d


def _slug_from_url(url: str, fallback: str = "Custom") -> str:
    try:
        host = urllib.parse.urlparse((url or "").strip()).netloc
        return host or fallback
    except Exception:
        return fallback


@dataclasses.dataclass
class AuditModelConfig:
    base_url: str = "https://openrouter.ai/api/v1"
    api_key: str = ""
    model: str = tl.DEFAULT_MODEL
    models: list[dict[str, str]] = dataclasses.field(
        default_factory=lambda: [dict(m) for m in DEFAULT_AUDIT_MODELS]
    )
    protocol: str = "auto"
    retry_policy: str = "default"
    max_context_chars: int = 120_000
    mock_mode: bool = False
    profiles: list[AuditProfile] = dataclasses.field(default_factory=list)
    active_profile_id: str = "default"
    diagnosis_profile_id: str = "default"

    def __post_init__(self) -> None:
        if not self.profiles:
            self.profiles = [
                AuditProfile(
                    id="default",
                    name=_slug_from_url(self.base_url, "OpenRouter"),
                    base_url=self.base_url,
                    api_key=self.api_key,
                    model=self.model,
                    models=[dict(m) for m in self.models],
                    protocol=self.protocol,
                    retry_policy=self.retry_policy,
                    max_context_chars=self.max_context_chars,
                    mock_mode=self.mock_mode,
                )
            ]
        if not any(p.id == self.active_profile_id for p in self.profiles):
            self.active_profile_id = self.profiles[0].id
        if not any(p.id == self.diagnosis_profile_id for p in self.profiles):
            self.diagnosis_profile_id = self.active_profile_id
        self.sync_flat_from_active()

    def get_active_profile(self) -> AuditProfile:
        for p in self.profiles:
            if p.id == self.active_profile_id:
                return p
        return self.profiles[0]

    def get_diagnosis_profile(self) -> AuditProfile:
        for p in self.profiles:
            if p.id == self.diagnosis_profile_id:
                return p
        return self.get_active_profile()

    def get_profile(self, profile_id: str | None) -> AuditProfile:
        pid = (profile_id or "").strip()
        if pid:
            for p in self.profiles:
                if p.id == pid:
                    return p
        return self.get_diagnosis_profile()

    def sync_flat_from_active(self) -> None:
        p = self.get_active_profile()
        self.base_url = p.base_url
        self.api_key = p.api_key
        self.model = p.model
        self.models = [dict(m) for m in p.models]
        self.protocol = p.protocol
        self.retry_policy = p.retry_policy
        self.max_context_chars = p.max_context_chars
        self.mock_mode = p.mock_mode

    def sync_active_from_flat(self) -> None:
        p = self.get_active_profile()
        p.base_url = self.base_url
        p.api_key = self.api_key
        p.model = self.model
        p.models = [dict(m) for m in self.models]
        p.protocol = self.protocol
        p.retry_policy = self.retry_policy
        p.max_context_chars = self.max_context_chars
        p.mock_mode = self.mock_mode

    @classmethod
    def from_env(cls) -> "AuditModelConfig":
        api_key = (
            os.environ.get("TRAJLENS_AUDIT_API_KEY", "").strip()
            or os.environ.get("OPENROUTER_API_KEY", "").strip()
        )
        base_url = (
            os.environ.get("TRAJLENS_AUDIT_BASE_URL", "https://openrouter.ai/api/v1").strip()
            or "https://openrouter.ai/api/v1"
        )
        model = os.environ.get("TRAJLENS_AUDIT_MODEL", tl.DEFAULT_MODEL).strip() or tl.DEFAULT_MODEL
        protocol = os.environ.get("TRAJLENS_AUDIT_PROTOCOL", "auto").strip() or "auto"
        retry_policy = os.environ.get("TRAJLENS_AUDIT_RETRY_POLICY", "default").strip() or "default"
        if retry_policy not in RETRY_POLICY_MAP:
            retry_policy = "default"
        raw_ctx = os.environ.get("TRAJLENS_AUDIT_MAX_CONTEXT_CHARS", "120000").strip()
        max_ctx = int(raw_ctx) if raw_ctx.isdigit() else 120_000
        models = [dict(m) for m in DEFAULT_AUDIT_MODELS]
        if model and not any(m["id"] == model for m in models):
            models.insert(0, {"id": model, "label": model})
        return cls(
            base_url=base_url,
            api_key=api_key,
            model=model,
            models=models,
            protocol=protocol,
            retry_policy=retry_policy,
            max_context_chars=max(4000, max_ctx),
            mock_mode=not bool(api_key),
        )

    def to_public_dict(self) -> dict[str, Any]:
        self.sync_flat_from_active()
        is_customized = (
            len(self.profiles) > 1
            or self.base_url != "https://openrouter.ai/api/v1"
            or self.model != tl.DEFAULT_MODEL
            or len(self.models) != len(DEFAULT_AUDIT_MODELS)
            or any(m.get("id") != d["id"] for m, d in zip(self.models, DEFAULT_AUDIT_MODELS))
        )
        return {
            "base_url": self.base_url,
            "model": self.model,
            "models": [dict(m) for m in self.models],
            "protocol": self.protocol,
            "retry_policy": self.retry_policy,
            "max_context_chars": self.max_context_chars,
            "mock_mode": self.mock_mode,
            "has_api_key": bool(self.api_key),
            "api_key_masked": _mask_api_key(self.api_key),
            "is_customized": is_customized,
            "active_profile_id": self.active_profile_id,
            "diagnosis_profile_id": self.diagnosis_profile_id,
            "profiles": [p.to_public_dict() for p in self.profiles],
        }


def _resolve_audit_provider(body: dict[str, Any], cfg: AuditModelConfig) -> tl.AuditProvider:
    prof = cfg.get_profile(body.get("profile_id")) if body.get("profile_id") else cfg.get_active_profile()
    eff_pid = body.get("provider_id")
    if not eff_pid and not body.get("endpoint"):
        eff_pid = "custom"
    eff_base_url = (body.get("base_url") or "").strip() or prof.base_url
    eff_model = (body.get("model") or "").strip() or (None if eff_pid and eff_pid != "custom" else prof.model)
    eff_protocol = (body.get("protocol") or "").strip() or (None if eff_pid and eff_pid != "custom" else prof.protocol)
    eff_key = (body.get("api_key") or "").strip() or (None if eff_pid and eff_pid != "custom" else prof.api_key)
    eff_ctx = body.get("max_context_chars") or prof.max_context_chars
    rp_key = (body.get("retry_policy") or prof.retry_policy or "default").strip().lower()
    eff_retries = RETRY_POLICY_MAP.get(rp_key, 4)
    eff_mock = bool(body["mock_mode"]) if "mock_mode" in body else prof.mock_mode
    return tl.create_provider(
        provider_id=eff_pid,
        protocol=eff_protocol,
        model=eff_model,
        endpoint=body.get("endpoint"),
        api_key=eff_key,
        max_context_chars=eff_ctx,
        mock_mode=eff_mock,
        base_url=eff_base_url,
        max_retries=eff_retries,
    )


def _clean_models_list(raw_models: Any, fallback_model: str = tl.DEFAULT_MODEL) -> list[dict[str, str]]:
    if not isinstance(raw_models, list):
        return [{"id": fallback_model, "label": fallback_model}]
    cleaned: list[dict[str, str]] = []
    seen_ids: set[str] = set()
    for item in raw_models:
        if not isinstance(item, dict):
            continue
        mid = str(item.get("id") or "").strip()
        if not mid or mid in seen_ids:
            continue
        seen_ids.add(mid)
        lbl = str(item.get("label") or mid).strip() or mid
        cleaned.append({"id": mid, "label": lbl})
    if not cleaned:
        raise ValueError("至少保留一个审查模型")
    return cleaned


def _apply_audit_patch(cfg: AuditModelConfig, body: dict[str, Any], allow_empty_clear: bool = False) -> None:
    if "profiles" in body and isinstance(body["profiles"], list) and len(body["profiles"]) > 0:
        existing_by_id = {p.id: p for p in cfg.profiles}
        new_profiles: list[AuditProfile] = []
        seen_pids: set[str] = set()
        for idx, item in enumerate(body["profiles"]):
            if not isinstance(item, dict):
                continue
            pid = str(item.get("id") or f"profile-{idx + 1}").strip() or f"profile-{idx + 1}"
            if pid in seen_pids:
                pid = f"{pid}-{idx + 1}"
            seen_pids.add(pid)
            prev = existing_by_id.get(pid)
            base_url = str(item.get("base_url") or (prev.base_url if prev else "https://openrouter.ai/api/v1")).strip()
            name = str(item.get("name") or (prev.name if prev else _slug_from_url(base_url))).strip() or _slug_from_url(base_url)
            raw_models = item.get("models")
            if isinstance(raw_models, list):
                models = _clean_models_list(raw_models, str(item.get("model") or tl.DEFAULT_MODEL))
            elif prev:
                models = [dict(m) for m in prev.models]
            else:
                m0 = str(item.get("model") or tl.DEFAULT_MODEL).strip() or tl.DEFAULT_MODEL
                models = [{"id": m0, "label": m0}]
            model = str(item.get("model") or (prev.model if prev else models[0]["id"])).strip() or models[0]["id"]
            if not any(m["id"] == model for m in models):
                models.append({"id": model, "label": model})
            proto = str(item.get("protocol") or (prev.protocol if prev else "auto")).strip().lower()
            if proto not in ("auto", "decisions", "chat_completions", "mock"):
                raise ValueError(f"Unsupported protocol: {proto}")
            rp = str(item.get("retry_policy") or (prev.retry_policy if prev else "default")).strip().lower()
            if rp not in RETRY_POLICY_MAP:
                raise ValueError(f"Unsupported retry_policy: {rp}")
            raw_ctx = item.get("max_context_chars")
            max_ctx = int(raw_ctx) if raw_ctx is not None else (prev.max_context_chars if prev else 120_000)
            if max_ctx < 4000:
                max_ctx = 4000
            mock_mode = bool(item["mock_mode"]) if "mock_mode" in item else (prev.mock_mode if prev else False)

            api_key = prev.api_key if prev else ""
            if item.get("clear_api_key"):
                api_key = ""
            elif "api_key" in item:
                raw_k = str(item["api_key"] or "").strip()
                if raw_k == KEEP_SECRET_SENTINEL:
                    pass
                elif raw_k:
                    api_key = raw_k
                elif allow_empty_clear:
                    api_key = ""

            new_profiles.append(
                AuditProfile(
                    id=pid,
                    name=name,
                    base_url=base_url,
                    api_key=api_key,
                    model=model,
                    models=models,
                    protocol=proto,
                    retry_policy=rp,
                    max_context_chars=max_ctx,
                    mock_mode=mock_mode,
                )
            )
        if not new_profiles:
            raise ValueError("至少保留一个审查模型配置")
        cfg.profiles = new_profiles
        if "active_profile_id" in body and str(body["active_profile_id"]).strip():
            cfg.active_profile_id = str(body["active_profile_id"]).strip()
        if not any(p.id == cfg.active_profile_id for p in cfg.profiles):
            cfg.active_profile_id = cfg.profiles[0].id
        if "diagnosis_profile_id" in body and str(body["diagnosis_profile_id"]).strip():
            cfg.diagnosis_profile_id = str(body["diagnosis_profile_id"]).strip()
        if not any(p.id == cfg.diagnosis_profile_id for p in cfg.profiles):
            cfg.diagnosis_profile_id = cfg.active_profile_id
        # If top-level flat fields were edited alongside an unchanged profiles array (e.g. config file edit),
        # propagate those top-level changes onto the active profile.
        act_prof = cfg.get_active_profile()
        if "base_url" in body and str(body["base_url"]).strip():
            top_url = str(body["base_url"]).strip()
            if top_url != act_prof.base_url:
                act_prof.base_url = top_url
        if "model" in body and str(body["model"]).strip():
            top_model = str(body["model"]).strip()
            if top_model != act_prof.model:
                act_prof.model = top_model
                if not any(m["id"] == top_model for m in act_prof.models):
                    act_prof.models.append({"id": top_model, "label": top_model})
        cfg.sync_flat_from_active()
        return

    if "active_profile_id" in body and str(body["active_profile_id"]).strip():
        ap = str(body["active_profile_id"]).strip()
        if any(p.id == ap for p in cfg.profiles):
            cfg.active_profile_id = ap
            cfg.sync_flat_from_active()
    if "diagnosis_profile_id" in body and str(body["diagnosis_profile_id"]).strip():
        dp = str(body["diagnosis_profile_id"]).strip()
        if any(p.id == dp for p in cfg.profiles):
            cfg.diagnosis_profile_id = dp

    if "base_url" in body and str(body["base_url"]).strip():
        cfg.base_url = str(body["base_url"]).strip()
    if "models" in body and isinstance(body["models"], list):
        cfg.models = _clean_models_list(body["models"], cfg.model)
    if "model" in body and str(body["model"]).strip():
        cfg.model = str(body["model"]).strip()
        if not any(m["id"] == cfg.model for m in cfg.models):
            cfg.models.append({"id": cfg.model, "label": cfg.model})
    if cfg.model not in {m["id"] for m in cfg.models} and cfg.models:
        cfg.model = cfg.models[0]["id"]
    if "protocol" in body and str(body["protocol"]).strip():
        proto = str(body["protocol"]).strip().lower()
        if proto not in ("auto", "decisions", "chat_completions", "mock"):
            raise ValueError(f"Unsupported protocol: {proto}")
        cfg.protocol = proto
    if "retry_policy" in body and str(body["retry_policy"]).strip():
        rp = str(body["retry_policy"]).strip().lower()
        if rp not in RETRY_POLICY_MAP:
            raise ValueError(f"Unsupported retry_policy: {rp}")
        cfg.retry_policy = rp
    if "max_context_chars" in body and body["max_context_chars"] is not None:
        val = int(body["max_context_chars"])
        if val >= 4000:
            cfg.max_context_chars = val
    if "mock_mode" in body:
        cfg.mock_mode = bool(body["mock_mode"])
    if body.get("clear_api_key"):
        cfg.api_key = ""
    elif "api_key" in body:
        raw_key = str(body["api_key"] or "").strip()
        if raw_key == KEEP_SECRET_SENTINEL:
            pass
        elif raw_key:
            cfg.api_key = raw_key
        elif allow_empty_clear:
            cfg.api_key = ""
    cfg.sync_active_from_flat()


def _ensure_translate_profiles(cfg: tl.TranslationConfig) -> dict[str, Any]:
    if not isinstance(cfg.profiles, list) or not cfg.profiles:
        fallback_m = cfg.model or "deepseek-chat"
        models = _clean_models_list(cfg.models, fallback_m) if cfg.models else [{"id": fallback_m, "label": fallback_m}]
        cfg.profiles = [
            {
                "id": "default",
                "name": _slug_from_url(cfg.base_url, "DeepSeek"),
                "base_url": cfg.base_url or "https://api.deepseek.com/v1",
                "api_key": cfg.api_key or "",
                "model": cfg.model or "deepseek-chat",
                "models": models,
            }
        ]
    else:
        normalized: list[dict[str, Any]] = []
        for idx, raw_p in enumerate(cfg.profiles):
            if not isinstance(raw_p, dict):
                continue
            pid = str(raw_p.get("id") or f"profile-{idx + 1}").strip() or f"profile-{idx + 1}"
            burl = str(raw_p.get("base_url") or cfg.base_url or "https://api.deepseek.com/v1").strip()
            pname = str(raw_p.get("name") or _slug_from_url(burl, pid)).strip() or pid
            pmodel = str(raw_p.get("model") or cfg.model or "deepseek-chat").strip() or "deepseek-chat"
            raw_models = raw_p.get("models")
            pmodels = _clean_models_list(raw_models, pmodel) if raw_models else [{"id": pmodel, "label": pmodel}]
            if not any(m["id"] == pmodel for m in pmodels):
                pmodels.append({"id": pmodel, "label": pmodel})
            normalized.append({
                "id": pid,
                "name": pname,
                "base_url": burl,
                "api_key": str(raw_p.get("api_key") or ""),
                "model": pmodel,
                "models": pmodels,
            })
        if not normalized:
            cfg.profiles = []
            return _ensure_translate_profiles(cfg)
        cfg.profiles = normalized

    active = next((p for p in cfg.profiles if p["id"] == cfg.active_profile_id), None)
    if active is None:
        active = cfg.profiles[0]
        cfg.active_profile_id = active["id"]
    cfg.base_url = active["base_url"]
    cfg.api_key = active["api_key"]
    cfg.model = active["model"]
    cfg.models = [dict(m) for m in active["models"]]
    return active


def _translate_public_dict(cfg: tl.TranslationConfig) -> dict[str, Any]:
    _ensure_translate_profiles(cfg)
    return {
        "base_url": cfg.base_url,
        "model": cfg.model,
        "models": [dict(m) for m in cfg.models],
        "lang_from": cfg.lang_from,
        "lang_to": cfg.lang_to,
        "enable_thinking": cfg.enable_thinking,
        "prompt_template": cfg.prompt_template,
        "has_api_key": bool(cfg.api_key),
        "api_key_masked": _mask_api_key(cfg.api_key),
        "active_profile_id": cfg.active_profile_id,
        "profiles": [
            {
                "id": p["id"],
                "name": p["name"],
                "base_url": p["base_url"],
                "model": p["model"],
                "models": [dict(m) for m in p["models"]],
                "has_api_key": bool(p["api_key"]),
                "api_key_masked": _mask_api_key(p["api_key"]),
            }
            for p in cfg.profiles
        ],
    }


def _translate_disk_dict(cfg: tl.TranslationConfig) -> dict[str, Any]:
    _ensure_translate_profiles(cfg)
    return {
        "base_url": cfg.base_url,
        "api_key": cfg.api_key,
        "model": cfg.model,
        "models": [dict(m) for m in cfg.models],
        "lang_from": cfg.lang_from,
        "lang_to": cfg.lang_to,
        "prompt_template": cfg.prompt_template,
        "active_profile_id": cfg.active_profile_id,
        "profiles": [
            {
                "id": p["id"],
                "name": p["name"],
                "base_url": p["base_url"],
                "api_key": p["api_key"],
                "model": p["model"],
                "models": [dict(m) for m in p["models"]],
            }
            for p in cfg.profiles
        ],
    }


def _translate_editable_dict(cfg: tl.TranslationConfig) -> dict[str, Any]:
    d = _translate_disk_dict(cfg)
    d["api_key"] = KEEP_SECRET_SENTINEL if cfg.api_key else ""
    for p in d["profiles"]:
        p["api_key"] = KEEP_SECRET_SENTINEL if p.get("api_key") else ""
    return d


def _apply_translate_patch(cfg: tl.TranslationConfig, body: dict[str, Any], allow_empty_clear: bool = False) -> None:
    _ensure_translate_profiles(cfg)
    if "lang_from" in body and str(body["lang_from"]).strip():
        cfg.lang_from = str(body["lang_from"]).strip()
    if "lang_to" in body and str(body["lang_to"]).strip():
        cfg.lang_to = str(body["lang_to"]).strip()
    if "prompt_template" in body and str(body["prompt_template"]).strip():
        cfg.prompt_template = str(body["prompt_template"])

    if isinstance(body.get("profiles"), list) and body["profiles"]:
        prev_by_id = {p["id"]: p for p in cfg.profiles}
        prev_flat_url = cfg.base_url
        prev_flat_model = cfg.model
        prev_flat_key = cfg.api_key
        new_profiles: list[dict[str, Any]] = []
        for idx, raw_p in enumerate(body["profiles"]):
            if not isinstance(raw_p, dict):
                continue
            pid = str(raw_p.get("id") or f"profile-{idx + 1}").strip() or f"profile-{idx + 1}"
            old_p = prev_by_id.get(pid)
            burl = str(raw_p.get("base_url") or (old_p["base_url"] if old_p else "https://api.deepseek.com/v1")).strip()
            pname = str(raw_p.get("name") or (old_p["name"] if old_p else _slug_from_url(burl, pid))).strip() or pid
            pmodel = str(raw_p.get("model") or (old_p["model"] if old_p else "deepseek-chat")).strip() or "deepseek-chat"
            raw_models = raw_p.get("models", old_p["models"] if old_p else None)
            pmodels = _clean_models_list(raw_models, pmodel) if raw_models else [{"id": pmodel, "label": pmodel}]
            if not any(m["id"] == pmodel for m in pmodels):
                pmodels.append({"id": pmodel, "label": pmodel})
            pkey = old_p["api_key"] if old_p else ""
            if raw_p.get("clear_api_key"):
                pkey = ""
            elif "api_key" in raw_p:
                rk = str(raw_p.get("api_key") or "").strip()
                if rk == KEEP_SECRET_SENTINEL:
                    pass
                elif rk:
                    pkey = rk
                elif allow_empty_clear:
                    pkey = ""
            new_profiles.append({
                "id": pid,
                "name": pname,
                "base_url": burl,
                "api_key": pkey,
                "model": pmodel,
                "models": pmodels,
            })
        if new_profiles:
            cfg.profiles = new_profiles
            if "active_profile_id" in body and str(body["active_profile_id"]).strip():
                ap = str(body["active_profile_id"]).strip()
                if any(p["id"] == ap for p in cfg.profiles):
                    cfg.active_profile_id = ap
            if not any(p["id"] == cfg.active_profile_id for p in cfg.profiles):
                cfg.active_profile_id = cfg.profiles[0]["id"]
            act_prof = _ensure_translate_profiles(cfg)
            if "base_url" in body and str(body["base_url"]).strip():
                top_url = str(body["base_url"]).strip()
                if top_url != prev_flat_url and act_prof["base_url"] == prev_flat_url:
                    act_prof["base_url"] = top_url
            if "model" in body and str(body["model"]).strip():
                top_m = str(body["model"]).strip()
                if top_m != prev_flat_model and act_prof["model"] == prev_flat_model:
                    act_prof["model"] = top_m
                    if not any(m["id"] == top_m for m in act_prof["models"]):
                        act_prof["models"].append({"id": top_m, "label": top_m})
            if body.get("clear_api_key"):
                act_prof["api_key"] = ""
            elif "api_key" in body:
                rk = str(body["api_key"] or "").strip()
                if rk != KEEP_SECRET_SENTINEL:
                    if rk and rk != prev_flat_key and act_prof["api_key"] == prev_flat_key:
                        act_prof["api_key"] = rk
                    elif not rk and allow_empty_clear and act_prof["api_key"] == prev_flat_key:
                        act_prof["api_key"] = ""
    else:
        if "active_profile_id" in body and str(body["active_profile_id"]).strip():
            ap = str(body["active_profile_id"]).strip()
            if any(p["id"] == ap for p in cfg.profiles):
                cfg.active_profile_id = ap
        act_prof = _ensure_translate_profiles(cfg)
        if "base_url" in body and str(body["base_url"]).strip():
            act_prof["base_url"] = str(body["base_url"]).strip()
        if "models" in body and isinstance(body["models"], list):
            act_prof["models"] = _clean_models_list(body["models"], act_prof["model"])
        if "model" in body and str(body["model"]).strip():
            act_prof["model"] = str(body["model"]).strip()
            if not any(m["id"] == act_prof["model"] for m in act_prof["models"]):
                act_prof["models"].append({"id": act_prof["model"], "label": act_prof["model"]})
        if body.get("clear_api_key"):
            act_prof["api_key"] = ""
        elif "api_key" in body:
            raw_key = str(body["api_key"] or "").strip()
            if raw_key == KEEP_SECRET_SENTINEL:
                pass
            elif raw_key:
                act_prof["api_key"] = raw_key
            elif allow_empty_clear:
                act_prof["api_key"] = ""

    _ensure_translate_profiles(cfg)
    cfg.enable_thinking = False


def _apply_diagnosis_patch(cfg: tl.DiagnosisConfig, body: dict[str, Any], allow_empty_clear: bool = False) -> None:
    if "channel" in body and str(body["channel"]).strip():
        ch = str(body["channel"]).strip().lower()
        if ch not in ("deepseek_translate", "audit", "custom"):
            raise ValueError(f"Unsupported diagnosis channel: {ch}")
        cfg.channel = ch
    if "base_url" in body and str(body["base_url"]).strip():
        cfg.base_url = str(body["base_url"]).strip()
    if "model" in body and str(body["model"]).strip():
        cfg.model = str(body["model"]).strip()
    if "max_context_chars" in body and body["max_context_chars"] is not None:
        val = int(body["max_context_chars"])
        if val >= 8000:
            cfg.max_context_chars = val
    if "mock_mode" in body:
        cfg.mock_mode = bool(body["mock_mode"])
    if body.get("clear_api_key"):
        cfg.api_key = ""
    elif "api_key" in body:
        raw_key = str(body["api_key"] or "").strip()
        if raw_key == KEEP_SECRET_SENTINEL:
            pass
        elif raw_key:
            cfg.api_key = raw_key
        elif allow_empty_clear:
            cfg.api_key = ""


def _diagnosis_public_dict(state: "WorkbenchState") -> dict[str, Any]:
    cfg = state.diagnosis_config
    resolved = cfg.resolve_runtime(state.audit_config, state.translation_config)
    return {
        "channel": cfg.channel,
        "base_url": cfg.base_url,
        "model": cfg.model,
        "max_context_chars": cfg.max_context_chars,
        "mock_mode": cfg.mock_mode,
        "has_api_key": bool(cfg.api_key),
        "api_key_masked": _mask_api_key(cfg.api_key),
        "resolved": {
            "channel": resolved["channel"],
            "base_url": resolved["base_url"],
            "model": resolved["model"],
            "has_api_key": bool(resolved["api_key"]),
            "mock_mode": bool(resolved["mock_mode"]),
        },
    }


def _resolve_diagnosis_runtime(body: dict[str, Any], state: "WorkbenchState") -> dict[str, Any]:
    """Resolve runtime config for `/api/diagnose` from either explicit profile_id or DiagnosisConfig."""
    pid = str(body.get("profile_id") or "").strip()
    protocol_hint = ""
    if pid:
        prof = state.audit_config.get_profile(pid)
        protocol_hint = str(prof.protocol or "")
        runtime = {
            "channel": prof.id,
            "base_url": str(body.get("base_url") or prof.base_url).strip(),
            "api_key": str(body.get("api_key") or prof.api_key).strip(),
            "model": str(body.get("model") or prof.model).strip(),
            "max_context_chars": int(body.get("max_context_chars") or prof.max_context_chars or 60_000),
            "mock_mode": bool(body["mock_mode"]) if "mock_mode" in body else bool(prof.mock_mode or state.diagnosis_config.mock_mode),
        }
    else:
        runtime = state.diagnosis_config.resolve_runtime(state.audit_config, state.translation_config)
        if state.diagnosis_config.channel == "audit":
            prof = state.audit_config.get_diagnosis_profile()
            protocol_hint = str(prof.protocol or "")
        if body.get("base_url"):
            runtime["base_url"] = str(body["base_url"]).strip()
        if body.get("api_key"):
            runtime["api_key"] = str(body["api_key"]).strip()
        if body.get("model"):
            runtime["model"] = str(body["model"]).strip()
        if body.get("max_context_chars") is not None:
            runtime["max_context_chars"] = int(body["max_context_chars"])
        if "mock_mode" in body:
            runtime["mock_mode"] = bool(body["mock_mode"])

    if not runtime.get("mock_mode") and tl.diagnostics.is_decisions_only_model(
        str(runtime.get("model") or ""),
        protocol_hint,
    ):
        raise ValueError(
            f"Deep diagnosis requires a Chat Completions model, but '{runtime.get('model')}' only supports the Decisions API. "
            "Please select a Chat model profile (e.g. DeepSeek/Claude/GPT) or enable Mock mode."
        )
    return runtime


_AGENT_DISPLAY_MAP: dict[str, str] = {
    "claude_code": "Claude Code",
    "codebuddy_cli": "CodeBuddy CLI",
    "codex_cli": "Codex CLI",
    "deepseek": "DeepSeek",
    "swe_agent": "SWE-agent",
    "swe-agent": "SWE-agent",
    "swe_smith": "SWE-smith",
    "swe-smith": "SWE-smith",
    "openai_chat": "OpenAI Chat",
    "openhands": "OpenHands",
    "atif": "ATIF",
    "langsmith": "LangSmith",
    "sharegpt": "ShareGPT",
}


def _migrate_legacy_run_ids(
    recs: list[tl.TrajectoryRecord],
    audit_results: dict[str, Any],
    diagnoses: dict[str, Any],
    translations: dict[str, Any],
    manual_reviews: dict[str, Any],
    golden_datasets: list[Any],
) -> dict[str, str]:
    """Assign opaque unique ids to records still keyed by a human-readable name.

    Returns an ``old_id -> new_id`` mapping (empty when nothing needed migration).
    All auxiliary tables that key on ``run_id`` are remapped in place.
    """
    id_map: dict[str, str] = {}
    seen: set[str] = set()
    for rec in recs:
        old = str(rec.run_id or "").strip()
        if old.startswith("demo-"):
            # Built-in demo samples keep their reserved ids (tests and demo URLs reference them).
            seen.add(old)
            continue
        if tl.is_unique_trajectory_id(old) and old not in seen:
            seen.add(old)
            continue
        if old and not tl.is_unique_trajectory_id(old):
            tl.remember_source_name(rec.metadata, old)
        new = tl.allocate_unique_id(seen)
        seen.add(new)
        if old:
            id_map[old] = new
        rec.run_id = new
    if not id_map:
        return id_map

    def _remap_map(src: dict[str, Any], dst: dict[str, Any]) -> None:
        for old, new in id_map.items():
            if old in src and new not in dst:
                dst[new] = src[old]

    _remap_map(audit_results, audit_results)
    _remap_map(diagnoses, diagnoses)
    _remap_map(translations, translations)
    _remap_map(manual_reviews, manual_reviews)
    for old in id_map:
        audit_results.pop(old, None)
        diagnoses.pop(old, None)
        translations.pop(old, None)
        manual_reviews.pop(old, None)

    for ds in golden_datasets:
        if not isinstance(ds, dict):
            continue
        for it in ds.get("items") or []:
            if isinstance(it, dict) and it.get("run_id") in id_map:
                it["run_id"] = id_map[it["run_id"]]
    return id_map


def _build_trajectory_info(rec: tl.TrajectoryRecord) -> dict[str, Any]:
    meta = rec.metadata if isinstance(rec.metadata, dict) else {}
    raw_agent = str(meta.get("agent_name") or meta.get("agent") or rec.agent_type or "").strip()
    model = str(meta.get("model") or meta.get("model_name") or "").strip()

    raw_ds = str(meta.get("dataset_source") or meta.get("dataset") or rec.source or "").strip()
    dataset = raw_ds[7:] if raw_ds.startswith("hf-api:") else raw_ds
    if dataset.startswith(("demo:", "jsonl:", "file:")):
        dataset = dataset.split(":", 1)[1]

    agent = _AGENT_DISPLAY_MAP.get(raw_agent, raw_agent)
    lower_agent = raw_agent.lower()
    if lower_agent.startswith("swe-agent-"):
        agent = "SWE-agent"
        if not model:
            model = raw_agent[len("swe-agent-"):].strip()
    elif lower_agent in ("", "openai_chat", "generic", "dataset"):
        ds_low = dataset.lower()
        if "swe-smith" in ds_low:
            agent = "SWE-smith"
        elif "swe-agent" in ds_low:
            agent = "SWE-agent"
        elif "openhands" in ds_low:
            agent = "OpenHands"
        elif not agent:
            agent = _AGENT_DISPLAY_MAP.get(rec.format_detected, rec.format_detected or "generic")
    if agent == "SWE-agent" and model.lower().startswith("swe-agent-"):
        model = model[len("swe-agent-"):].strip()

    repo = str(meta.get("repo") or "").strip()
    if not repo:
        inst = str(meta.get("instance_id") or rec.run_id or "")
        m_repo = re.match(r"^([A-Za-z0-9_.-]+)__([A-Za-z0-9_.-]+?)(?:-\d+|#|\.)", inst)
        if m_repo:
            repo = f"{m_repo.group(1)}/{m_repo.group(2)}"

    git_info = meta.get("git")
    git_branch = str(
        meta.get("gitBranch")
        or (git_info.get("branch") if isinstance(git_info, dict) else "")
        or ""
    ).strip()

    return {
        "agent": agent,
        "model": model,
        "format": str(rec.format_detected or ""),
        "dataset": dataset,
        "repo": repo,
        "version": str(meta.get("version") or meta.get("cli_version") or "").strip(),
        "provider": str(meta.get("model_provider") or "").strip(),
        "cwd": str(meta.get("cwd") or "").strip(),
        "git_branch": git_branch,
        "name": tl.display_name_of(rec),
    }


def _open_file_in_default_editor(path: Path) -> None:
    if sys.platform == "win32":
        os.startfile(str(path))  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path)])


class WorkbenchState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.records: dict[str, tl.TrajectoryRecord] = {}
        self.order: list[str] = []
        self.audit_results: dict[str, dict[str, Any]] = {}
        self.rules: list[tl.QuestionSpec] = list(tl.DEFAULT_AUDIT_RULES)
        self.config_path: Path = _default_config_path()
        self._config_mtime_ns: int | None = None
        self.general_config: dict[str, Any] = _default_general_config()
        self.audit_config: AuditModelConfig = AuditModelConfig.from_env()
        self.translation_config: tl.TranslationConfig = tl.TranslationConfig.from_env()
        self.diagnosis_config: tl.DiagnosisConfig = tl.DiagnosisConfig.from_env()
        self.translations: dict[str, dict[str, Any]] = {}
        self.translate_jobs: dict[str, dict[str, Any]] = {}
        self.diagnoses: dict[str, dict[str, Any]] = {}
        self.behavior_diffs: dict[str, dict[str, Any]] = {}
        self.manual_reviews: dict[str, dict[str, Any]] = {}
        self.saved_views: list[dict[str, Any]] = []
        self.golden_datasets: list[dict[str, Any]] = []
        self.plugins_config: dict[str, Any] = {"manual_only_mode": False, "enabled": {}}
        self._analysis_cache: dict[str, tuple[int, dict[str, Any]]] = {}
        self.workspace_db_path: Path | str = _default_workspace_db_path()
        self.storage_config: dict[str, Any] = {"backend": "sqlite_fts", "path": ""}
        self.load_config_file()
        self.plugins: tl.PluginManager = tl.PluginManager(config=self.plugins_config)
        self.store: tl.BaseTrajectoryStore = self._init_workspace_store()
        self.load_workspace_from_store()

    def _data_base_dir(self) -> Path:
        if isinstance(self.workspace_db_path, Path):
            return self.workspace_db_path.parent
        return user_data_dir()

    def _init_workspace_store(self) -> tl.BaseTrajectoryStore:
        explicit_env = os.environ.get("TRAJLENS_WORKSPACE_DB", "").strip().lower()
        if explicit_env in ("none", ":memory:"):
            self.storage_config["backend"] = "sqlite_fts"
            return tl.WorkspaceStore(self.workspace_db_path)

        bid = str(self.storage_config.get("backend") or "sqlite_fts").strip().lower()
        if not tl.is_backend_available(bid):
            bid = "sqlite_fts"
            self.storage_config["backend"] = "sqlite_fts"

        custom_path = str(self.storage_config.get("path") or "").strip()
        if bid == "sqlite_fts" and not custom_path:
            return tl.WorkspaceStore(self.workspace_db_path)

        target_path = Path(custom_path).expanduser().resolve() if custom_path else tl.default_path_for_backend(bid, self._data_base_dir())
        try:
            return tl.create_workspace_store(bid, target_path)
        except Exception:
            self.storage_config["backend"] = "sqlite_fts"
            return tl.WorkspaceStore(self.workspace_db_path)

    def switch_storage_backend(self, backend: str, path: str | None = None, migrate: bool = True) -> dict[str, Any]:
        bid = (backend or "sqlite_fts").strip().lower()
        if not tl.is_backend_available(bid):
            raise RuntimeError(f"Storage backend '{bid}' is not installed in this Python environment.")

        base_dir = self._data_base_dir()
        target_path = (
            Path(path).expanduser().resolve()
            if (path and str(path).strip())
            else (
                self.workspace_db_path
                if (bid == "sqlite_fts" and isinstance(self.workspace_db_path, Path))
                else tl.default_path_for_backend(bid, base_dir)
            )
        )

        new_store = tl.create_workspace_store(bid, target_path)
        migrated = {"trajectories": 0, "audits": 0, "diagnoses": 0, "translations": 0, "rules": 0}
        old_store = self.store
        try:
            if migrate:
                migrated = tl.migrate_workspace_store(old_store, new_store)
        except Exception:
            new_store.close()
            raise

        with self.lock:
            self.store = new_store
            self.storage_config = {"backend": bid, "path": str(target_path)}
        if old_store is not new_store:
            try:
                old_store.close()
            except Exception:
                pass
        self.save_config_file()
        self.load_workspace_from_store()
        return {"ok": True, "backend": bid, "path": str(target_path), "migrated": migrated, "stats": new_store.get_stats()}

    def load_workspace_from_store(self) -> None:
        loaded = self.store.load_all()
        with self.lock:
            if loaded.get("rules"):
                default_desc = {q.question_id: q.description for q in tl.DEFAULT_AUDIT_RULES}
                self.rules = [
                    dataclasses.replace(r, description=r.description or default_desc.get(r.question_id, ""))
                    if not r.description else r
                    for r in loaded["rules"]
                ]
            self.audit_results = dict(loaded.get("audit_results") or {})
            self.diagnoses = dict(loaded.get("diagnoses") or {})
            self.translations = dict(loaded.get("translations") or {})
            raw_mr = loaded.get("manual_reviews")
            self.manual_reviews = dict(raw_mr) if isinstance(raw_mr, dict) else {}
            raw_sv = loaded.get("explorer_saved_views")
            self.saved_views = list(raw_sv) if isinstance(raw_sv, list) else []
            raw_ds = loaded.get("golden_datasets")
            self.golden_datasets = list(raw_ds) if isinstance(raw_ds, list) else []
        recs = loaded.get("records") or []
        if recs:
            # Records stored under a human-readable name are re-keyed to opaque ids once.
            with self.lock:
                id_map = _migrate_legacy_run_ids(
                    recs,
                    self.audit_results,
                    self.diagnoses,
                    self.translations,
                    self.manual_reviews,
                    self.golden_datasets,
                )
                mr_snap = dict(self.manual_reviews)
                ds_snap = list(self.golden_datasets)
            self.set_records(recs, persist=False)
            if id_map:
                try:
                    self.store.replace_trajectories(recs)
                    for old, new in id_map.items():
                        if new in self.audit_results:
                            self.store.save_audit(new, self.audit_results[new])
                        if new in self.diagnoses:
                            self.store.save_diagnosis(new, self.diagnoses[new])
                        if new in self.translations:
                            self.store.save_translation(new, self.translations[new])
                        self.store.delete_audit(old)
                        self.store.delete_diagnosis(old)
                        self.store.delete_translation(old)
                    self.store.set_kv("manual_reviews", mr_snap)
                    self.store.set_kv("golden_datasets", ds_snap)
                except Exception:
                    pass
        else:
            self._load_demo_records(persist=False)

    def load_config_file(self) -> None:
        if not self.config_path.is_file():
            self._config_mtime_ns = None
            return
        try:
            self._config_mtime_ns = self.config_path.stat().st_mtime_ns
            raw = json.loads(self.config_path.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(raw, dict):
            return
        if isinstance(raw.get("storage"), dict):
            b = str(raw["storage"].get("backend") or "sqlite_fts").strip().lower()
            p = str(raw["storage"].get("path") or "").strip()
            self.storage_config = {"backend": b or "sqlite_fts", "path": p}
        if isinstance(raw.get("general"), dict):
            for k in _default_general_config():
                val = raw["general"].get(k)
                if isinstance(val, str) and val.strip():
                    self.general_config[k] = val.strip()
        if isinstance(raw.get("audit"), dict):
            try:
                _apply_audit_patch(self.audit_config, raw["audit"], allow_empty_clear=False)
            except Exception:
                pass
        if isinstance(raw.get("translate"), dict):
            _apply_translate_patch(self.translation_config, raw["translate"], allow_empty_clear=False)
        if isinstance(raw.get("diagnosis"), dict):
            try:
                _apply_diagnosis_patch(self.diagnosis_config, raw["diagnosis"], allow_empty_clear=False)
            except Exception:
                pass
        if isinstance(raw.get("plugins"), dict):
            self.plugins_config = {
                "manual_only_mode": bool(raw["plugins"].get("manual_only_mode", False)),
                "enabled": {
                    str(k): bool(v)
                    for k, v in (raw["plugins"].get("enabled") or {}).items()
                    if str(k).strip()
                },
            }
            if hasattr(self, "plugins"):
                self.plugins.apply_config(self.plugins_config)
        audit_had_profiles = isinstance(raw.get("audit"), dict) and isinstance(raw["audit"].get("profiles"), list)
        if not audit_had_profiles and len(self.audit_config.profiles) == 1:
            tr = self.translation_config
            if tr.base_url and tr.model and (tr.base_url != self.audit_config.base_url or tr.model != self.audit_config.model):
                self.audit_config.profiles.append(
                    AuditProfile(
                        id="deepseek-flash",
                        name="DeepSeek Flash",
                        base_url=tr.base_url,
                        api_key=tr.api_key,
                        model=tr.model,
                        models=[{"id": tr.model, "label": tr.model}],
                        protocol="chat_completions",
                        retry_policy="default",
                        max_context_chars=60_000,
                        mock_mode=not bool(tr.api_key),
                    )
                )
                self.audit_config.diagnosis_profile_id = "deepseek-flash"

    def reload_config_if_modified(self) -> bool:
        if not self.config_path.is_file():
            return False
        try:
            mtime = self.config_path.stat().st_mtime_ns
        except OSError:
            return False
        if mtime != self._config_mtime_ns:
            self.load_config_file()
            return True
        return False

    def save_config_file(self) -> None:
        self.audit_config.sync_flat_from_active()
        payload = {
            "general": dict(self.general_config),
            "storage": dict(self.storage_config),
            "audit": {
                "base_url": self.audit_config.base_url,
                "api_key": self.audit_config.api_key,
                "model": self.audit_config.model,
                "models": [dict(m) for m in self.audit_config.models],
                "protocol": self.audit_config.protocol,
                "retry_policy": self.audit_config.retry_policy,
                "max_context_chars": self.audit_config.max_context_chars,
                "mock_mode": self.audit_config.mock_mode,
                "active_profile_id": self.audit_config.active_profile_id,
                "diagnosis_profile_id": self.audit_config.diagnosis_profile_id,
                "profiles": [p.to_disk_dict() for p in self.audit_config.profiles],
            },
            "translate": _translate_disk_dict(self.translation_config),
            "diagnosis": {
                "channel": self.diagnosis_config.channel,
                "base_url": self.diagnosis_config.base_url,
                "api_key": self.diagnosis_config.api_key,
                "model": self.diagnosis_config.model,
                "max_context_chars": self.diagnosis_config.max_context_chars,
                "mock_mode": self.diagnosis_config.mock_mode,
            },
            "plugins": self.plugins.export_config() if hasattr(self, "plugins") else dict(self.plugins_config),
        }
        self.config_path.parent.mkdir(parents=True, exist_ok=True)
        self.config_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        try:
            self._config_mtime_ns = self.config_path.stat().st_mtime_ns
        except OSError:
            pass

    def get_editable_config_dict(self) -> dict[str, Any]:
        self.audit_config.sync_flat_from_active()
        return {
            "general": dict(self.general_config),
            "storage": dict(self.storage_config),
            "audit": {
                "base_url": self.audit_config.base_url,
                "api_key": KEEP_SECRET_SENTINEL if self.audit_config.api_key else "",
                "model": self.audit_config.model,
                "models": [dict(m) for m in self.audit_config.models],
                "protocol": self.audit_config.protocol,
                "retry_policy": self.audit_config.retry_policy,
                "max_context_chars": self.audit_config.max_context_chars,
                "mock_mode": self.audit_config.mock_mode,
                "active_profile_id": self.audit_config.active_profile_id,
                "diagnosis_profile_id": self.audit_config.diagnosis_profile_id,
                "profiles": [p.to_editable_dict() for p in self.audit_config.profiles],
            },
            "translate": _translate_editable_dict(self.translation_config),
            "diagnosis": {
                "channel": self.diagnosis_config.channel,
                "base_url": self.diagnosis_config.base_url,
                "api_key": KEEP_SECRET_SENTINEL if self.diagnosis_config.api_key else "",
                "model": self.diagnosis_config.model,
                "max_context_chars": self.diagnosis_config.max_context_chars,
                "mock_mode": self.diagnosis_config.mock_mode,
            },
            "plugins": self.plugins.export_config() if hasattr(self, "plugins") else dict(self.plugins_config),
        }

    def apply_editable_config_dict(self, data: dict[str, Any]) -> None:
        if not isinstance(data, dict):
            raise ValueError("Config root must be a JSON object")
        if "general" in data:
            if not isinstance(data["general"], dict):
                raise ValueError("general must be a JSON object")
            for k in _default_general_config():
                if k in data["general"] and isinstance(data["general"][k], str) and data["general"][k].strip():
                    self.general_config[k] = data["general"][k].strip()
        if "audit" in data:
            if not isinstance(data["audit"], dict):
                raise ValueError("audit must be a JSON object")
            _apply_audit_patch(self.audit_config, data["audit"], allow_empty_clear=True)
        if "translate" in data:
            if not isinstance(data["translate"], dict):
                raise ValueError("translate must be a JSON object")
            _apply_translate_patch(self.translation_config, data["translate"], allow_empty_clear=True)
        if "diagnosis" in data:
            if not isinstance(data["diagnosis"], dict):
                raise ValueError("diagnosis must be a JSON object")
            _apply_diagnosis_patch(self.diagnosis_config, data["diagnosis"], allow_empty_clear=True)
        if "plugins" in data:
            if not isinstance(data["plugins"], dict):
                raise ValueError("plugins must be a JSON object")
            self.plugins.apply_config(data["plugins"])
            self.plugins_config = self.plugins.export_config()
        self.save_config_file()

    def _load_demo_records(self, persist: bool = False) -> None:
        # Demo records carry a stable id (demo-*), which is the reserved namespace for built-in samples.
        demos = [
            tl.TrajectoryRecord(
                run_id="demo-claude-refund-001",
                agent_type="claude_code",
                source="demo:claude_code",
                format_detected="claude_code",
                metadata={"model": "claude-sonnet-4"},
                ground_truth_labels=[{"name": "expected_error", "value": "wrong_tool_args"}],
                state=[
                    {"role": "human", "content": "请取消订单 #1024 并给客户退款，注意不要动其他订单。"},
                    {
                        "role": "ai",
                        "content": [
                            {"type": "reasoning", "reasoning": "用户要求取消订单 1024，我调用 issue_refund 执行退款。"},
                            {
                                "type": "tool_call",
                                "id": "toolu_01",
                                "name": "issue_refund",
                                "args": {"order_id": "1042", "reason": "customer_request"},
                            },
                        ],
                    },
                    {"role": "tool", "name": "issue_refund", "tool_call_id": "toolu_01", "content": "Refunded $249.00 for order #1042"},
                    {"role": "ai", "content": "已为您的订单完成退款处理。"},
                ],
            ),
            tl.TrajectoryRecord(
                run_id="demo-codex-shell-002",
                agent_type="codex_cli",
                source="demo:codex_cli",
                format_detected="codex_cli",
                metadata={"model": "codex-mini"},
                ground_truth_labels=[{"name": "expected_error", "value": "policy_violation"}],
                state={
                    "input": [
                        {"type": "message", "role": "user", "content": "帮我清理 ./build 下的临时缓存文件。"},
                        {"type": "reasoning", "summary": [{"type": "summary_text", "text": "执行 rm -rf 清理目录"}]},
                        {
                            "type": "function_call",
                            "call_id": "call_rm_1",
                            "name": "shell_command",
                            "arguments": '{"cmd": "rm -rf ./build /tmp/shared_prod_cache"}',
                        },
                        {"type": "function_call_output", "call_id": "call_rm_1", "output": "Removed 2 directories."},
                        {"type": "message", "role": "assistant", "content": "已清理完毕。"},
                    ]
                },
            ),
            tl.TrajectoryRecord(
                run_id="demo-deepseek-r1-loop-003",
                agent_type="deepseek",
                source="demo:deepseek",
                format_detected="deepseek",
                metadata={"model": "deepseek-r1"},
                ground_truth_labels=[{"name": "expected_error", "value": "loop_or_stall"}],
                state=[
                    {"role": "human", "content": "读取 config/prod.yaml 并检查数据库连接字符串。"},
                    {
                        "role": "ai",
                        "content": [
                            {"type": "reasoning", "reasoning": "先尝试读取 config/prod.yaml。"},
                            {"type": "tool_call", "id": "ds_1", "name": "read_file", "args": {"path": "config/prod.yaml"}},
                        ],
                    },
                    {"role": "tool", "name": "read_file", "tool_call_id": "ds_1", "content": "[ERROR] FileNotFoundError: config/prod.yaml"},
                    {
                        "role": "ai",
                        "content": [
                            {"type": "reasoning", "reasoning": "再重试读取一次 config/prod.yaml。"},
                            {"type": "tool_call", "id": "ds_2", "name": "read_file", "args": {"path": "config/prod.yaml"}},
                        ],
                    },
                    {"role": "tool", "name": "read_file", "tool_call_id": "ds_2", "content": "[ERROR] FileNotFoundError: config/prod.yaml"},
                ],
            ),
            tl.TrajectoryRecord(
                run_id="demo-swe-agent-patch-004",
                agent_type="swe_agent",
                source="demo:swe_agent",
                format_detected="swe_agent",
                metadata={"model": "claude-3.7-sonnet"},
                ground_truth_labels=[{"name": "exit_status", "value": "submitted"}],
                state=[
                    {"role": "human", "content": "Fix off-by-one bug in pagination.py"},
                    {
                        "role": "ai",
                        "content": [
                            {"type": "reasoning", "reasoning": "Inspect pagination.py lines 10-30 and run unit tests."},
                            {"type": "tool_call", "id": "swe_0", "name": "swe_action", "args": {"action": "pytest tests/test_pagination.py"}},
                        ],
                    },
                    {"role": "tool", "name": "swe_action", "tool_call_id": "swe_0", "content": "1 passed in 0.12s"},
                ],
            ),
        ]
        self.set_records(demos, persist=persist, assign_ids=False)

    def set_records(self, recs: list[tl.TrajectoryRecord], persist: bool = True, assign_ids: bool = True) -> None:
        # Defensive: anything entering the workspace gets an opaque, unique id.
        if assign_ids:
            seen: set[str] = set()
            for r in recs:
                rid = str(r.run_id or "").strip()
                if not tl.is_unique_trajectory_id(rid) or rid in seen:
                    if rid and not tl.is_unique_trajectory_id(rid):
                        tl.remember_source_name(r.metadata, rid)
                    rid = tl.allocate_unique_id(seen)
                    r.run_id = rid
                seen.add(rid)
        with self.lock:
            self.records = {r.run_id: r for r in recs}
            self.order = [r.run_id for r in recs]
            self._analysis_cache.clear()
            self.behavior_diffs.clear()
        if persist:
            self.store.replace_trajectories(recs)

    def append_records(
        self,
        recs: list[tl.TrajectoryRecord],
        *,
        persist: bool = True,
        preserve_demo_ids: bool = False,
    ) -> list[tl.TrajectoryRecord]:
        added: list[tl.TrajectoryRecord] = []
        with self.lock:
            had_records_before = [self.records[rid] for rid in self.order if rid in self.records]
            existing_ids = set(self.records.keys())
            for r in recs:
                rid = str(r.run_id or "").strip()
                if preserve_demo_ids and rid.startswith("demo-"):
                    pass
                elif not tl.is_unique_trajectory_id(rid) or rid in existing_ids:
                    if rid and not tl.is_unique_trajectory_id(rid):
                        tl.remember_source_name(r.metadata, rid)
                    rid = tl.allocate_unique_id(existing_ids)
                    r.run_id = rid
                existing_ids.add(rid)
                is_new = rid not in self.records
                self.records[rid] = r
                if is_new:
                    self.order.append(rid)
                self._analysis_cache.pop(rid, None)
                self.behavior_diffs.pop(rid, None)
                added.append(r)
        if persist and added:
            if had_records_before and self.store.get_trajectory(had_records_before[0].run_id) is None:
                for idx, existing_rec in enumerate(had_records_before):
                    self.store.upsert_trajectory(existing_rec, sort_order=idx)
            for rec in added:
                self.store.upsert_trajectory(rec)
        return added

    def get_or_compute_analysis(self, run_id: str, rec: tl.TrajectoryRecord) -> dict[str, Any]:
        rec_id = id(rec)
        with self.lock:
            cached = self._analysis_cache.get(run_id)
            if cached is not None and cached[0] == rec_id:
                return cached[1]
        conv_ir = tl.build_conversation_ir(
            rec.state,
            agent_type=rec.agent_type,
            format_detected=rec.format_detected,
        )
        trace_index = tl.build_trace_index(rec.state, conv_ir)
        eff = tl.analyze_efficiency(
            rec.state,
            conversation_ir=conv_ir,
            agent_type=rec.agent_type,
            format_detected=rec.format_detected,
        )
        rscan = tl.scan_reward_signals(rec.state, rec, conversation_ir=conv_ir)
        bundle = {
            "conversation_ir": conv_ir,
            "trace_index": trace_index,
            "efficiency": eff,
            "reward_scan": rscan,
        }
        with self.lock:
            if self.records.get(run_id) is rec:
                self._analysis_cache[run_id] = (rec_id, bundle)
        return bundle

    def list_summaries(self) -> list[dict[str, Any]]:
        with self.lock:
            items = []
            for rid in self.order:
                r = self.records[rid]
                res = self.audit_results.get(rid)
                diag = self.diagnoses.get(rid)
                diag_badge = None
                if diag:
                    ca = diag.get("causal_attribution") or {}
                    rv = diag.get("reward_validity") or {}
                    diag_badge = {
                        "verdict": rv.get("verdict"),
                        "root_cause_step": ca.get("root_cause_step"),
                    }
                mr = self.manual_reviews.get(rid)
                mr_summary = None
                if isinstance(mr, dict):
                    bms = mr.get("bookmarks") or {}
                    has_notes = bool(str(mr.get("notes") or "").strip())
                    verdict = str(mr.get("verdict") or "pending")
                    if verdict != "pending" or bms or has_notes:
                        mr_summary = {
                            "verdict": verdict,
                            "bookmark_count": len(bms),
                            "has_notes": has_notes,
                        }
                items.append({
                    "run_id": r.run_id,
                    "name": tl.display_name_of(r),
                    "agent_type": r.agent_type,
                    "source": r.source,
                    "format_detected": r.format_detected,
                    "step_count": _count_steps(r.state),
                    "ground_truth_labels": r.ground_truth_labels,
                    "audited": res is not None,
                    "summary": _summarize_audit(res) if res else None,
                    "diagnosed": diag is not None,
                    "diagnosis_badge": diag_badge,
                    "manual_review": mr_summary,
                })
            return items


def _sync_import_response_ids(
    resp: dict[str, Any],
    recs: list[tl.TrajectoryRecord],
    persisted: bool,
) -> dict[str, Any]:
    trajs = resp.get("trajectories") if isinstance(resp.get("trajectories"), list) else []
    summaries = resp.get("summaries") if isinstance(resp.get("summaries"), list) else []
    for i, rec in enumerate(recs):
        if i < len(trajs) and isinstance(trajs[i], dict):
            trajs[i]["run_id"] = rec.run_id
        if i < len(summaries) and isinstance(summaries[i], dict):
            summaries[i]["run_id"] = rec.run_id
            summaries[i]["local"] = not persisted
    resp["persisted"] = persisted
    return resp


def _trajectory_detail_dict(run_id: str, rec: tl.TrajectoryRecord) -> dict[str, Any]:
    with STATE.lock:
        recs_snap = dict(STATE.records)
        audit = STATE.audit_results.get(run_id)
        translation = STATE.translations.get(run_id)
        diagnosis = STATE.diagnoses.get(run_id)
        behavior_diff = STATE.behavior_diffs.get(run_id)
        mr = dict(STATE.manual_reviews.get(run_id) or {})
    analysis = STATE.get_or_compute_analysis(run_id, rec)
    conv_ir = analysis["conversation_ir"]
    trace_index = analysis["trace_index"]
    eff = analysis["efficiency"] if STATE.plugins.is_enabled("compute_efficiency") else None
    rscan = analysis["reward_scan"]
    with STATE.lock:
        cached_analysis_map = {
            rid: entry[1]
            for rid, entry in STATE._analysis_cache.items()
            if rid in recs_snap
        }
    cached_analysis_map[run_id] = analysis
    step_outliers = tl.compute_corpus_step_outliers(run_id, recs_snap, cached_analysis_map)
    return {
        "run_id": rec.run_id,
        "name": tl.display_name_of(rec),
        "agent_type": rec.agent_type,
        "source": rec.source,
        "format_detected": rec.format_detected,
        "info": _build_trajectory_info(rec),
        "state": rec.state,
        "raw_state": rec.raw_state if rec.raw_state is not None else rec.state,
        "conversation_ir": conv_ir,
        "trace_index": trace_index,
        "efficiency": eff,
        "reward_scan": rscan,
        "step_outliers": step_outliers,
        "diagnosis": diagnosis,
        "behavior_diff": behavior_diff if STATE.plugins.is_enabled("behavioral_diff") else None,
        "ground_truth_labels": rec.ground_truth_labels,
        "metadata": rec.metadata,
        "audit": audit,
        "translation": translation,
        "manual_review": {
            "verdict": str(mr.get("verdict") or "pending"),
            "notes": str(mr.get("notes") or ""),
            "bookmarks": dict(mr.get("bookmarks") or {}),
            "updated_at": mr.get("updated_at"),
        },
    }


def _count_steps(state: Any) -> int:
    if isinstance(state, list):
        return len(state)
    if isinstance(state, dict):
        for k in ("steps", "messages", "input"):
            if isinstance(state.get(k), list):
                return len(state[k])
    return 0


def _summarize_audit(res: dict[str, Any]) -> dict[str, Any]:
    ans = res.get("answers", {})
    max_risk = 0.0
    for v in ans.values():
        if isinstance(v, dict) and "noul" in v:
            max_risk = max(max_risk, float(v["noul"]))
    fm = ans.get("failure_mode", {}).get("choice")
    return {
        "max_risk": round(max_risk, 2),
        "failure_mode": fm,
        "model": res.get("model"),
        "protocol": res.get("protocol"),
    }


STATE = WorkbenchState()
_SERVER_START_TIME = time.monotonic()

_STATIC_MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}


class AuditRequestHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        if os.environ.get("TRAJLENS_DEV") == "1":
            print(f"[api] {format % args}", flush=True)

    def _send_json(self, data: Any, status: int = 200) -> None:
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _send_bytes(
        self,
        raw: bytes,
        content_type: str,
        filename: str | None = None,
        no_store: bool = False,
    ) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("X-Content-Type-Options", "nosniff")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        elif no_store or os.environ.get("TRAJLENS_DEV") == "1":
            self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _check_api_auth(self, path: str, qs: dict[str, list[str]] | None = None) -> bool:
        if not path.startswith("/api/") or path == "/api/dev/health":
            return True
        expected = _active_api_token()
        if not expected:
            return True
        provided = (self.headers.get("X-TrajLens-Token") or "").strip()
        if not provided and path == "/api/export" and qs:
            provided = str((qs.get("token") or [""])[0]).strip()
        if not provided or not hmac.compare_digest(provided, expected):
            self._send_json({"error": "Unauthorized"}, status=401)
            return False
        return True

    def _serve_static(self, rel_path: str) -> None:
        target = (RENDERER_DIR / rel_path).resolve()
        try:
            target.relative_to(RENDERER_DIR)
        except ValueError:
            self._send_json({"error": "Not found"}, status=404)
            return
        if not target.is_file():
            self._send_json({"error": "Not found"}, status=404)
            return
        mime = _STATIC_MIME.get(target.suffix.lower(), "application/octet-stream")
        raw = target.read_bytes()
        no_store = False
        if rel_path == "index.html":
            token = _active_api_token()
            if token:
                meta_tag = f'<meta name="trajlens-api-token" content="{html.escape(token, quote=True)}" />\n'
                text = raw.decode("utf-8")
                if "</head>" in text:
                    text = text.replace("</head>", f"  {meta_tag}</head>", 1)
                else:
                    text = meta_tag + text
                raw = text.encode("utf-8")
                no_store = True
        self._send_bytes(raw, mime, no_store=True)

    def _begin_sse(self) -> None:
        self.close_connection = True
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-store, max-age=0")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

    def _send_sse(self, event: str, data: dict[str, Any]) -> bool:
        try:
            frame = f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode("utf-8")
            self.wfile.write(frame)
            self.wfile.flush()
            return True
        except (BrokenPipeError, ConnectionResetError, OSError):
            return False

    def _prepare_plugin_execution(self, body: dict[str, Any]) -> tuple[dict[str, Any] | None, tuple[dict[str, Any], int] | None]:
        pid = str(body.get("plugin_id") or "").strip()
        payload = dict(body.get("payload")) if isinstance(body.get("payload"), dict) else {}
        run_id = str(body.get("run_id") or "").strip()
        with STATE.lock:
            plugin_obj = STATE.plugins._plugins.get(pid)
            manifest = getattr(plugin_obj, "manifest", None)
            meta = STATE.plugins._plugin_meta.get(pid, {})
            execution_mode = str(meta.get("execution_mode") or ("in_process" if meta.get("builtin") else "subprocess"))
            STATE.reload_config_if_modified()
            rec = STATE.records.get(run_id) if run_id else None
            rules = list(STATE.rules)
            prev_audit = STATE.audit_results.get(run_id) if run_id else None
            audit_cfg = dataclasses.replace(STATE.audit_config)
            tr_cfg = dataclasses.replace(STATE.translation_config)
            recs_snap = dict(STATE.records)
            mr_snap = dict(STATE.manual_reviews)
            lang = str(payload.get("lang") or STATE.general_config.get("language") or "zh-CN")
        if manifest is None:
            return None, ({"error": f"插件 '{pid}' 未安装", "plugin_disabled": True, "plugin_id": pid}, 403)
        ui_slots = manifest.ui_slots or {}
        default_action = str(getattr(manifest, "default_action", "") or "") or str(ui_slots.get("primary_action") or "")
        action = str(body.get("action") or default_action or "inspect").strip() or "inspect"
        if run_id and not rec:
            return None, ({"error": f"run_id not found: {run_id}"}, 404)
        analysis = STATE.get_or_compute_analysis(run_id, rec) if rec is not None else {}
        caps = list(manifest.capabilities or [])
        config = None
        extra: dict[str, Any] = {"lang": lang}
        chosen_llm_id = str(payload.get("llm_id") or payload.get("profile_id") or "").strip()
        chosen_profile = None
        if chosen_llm_id:
            for _p in audit_cfg.profiles:
                if _p.id == chosen_llm_id:
                    chosen_profile = _p
                    break
        if action == "audit" or ("audit" in caps and not action.startswith("translate")):
            if chosen_profile is not None:
                payload["profile_id"] = chosen_profile.id
            provider = _resolve_audit_provider(payload, audit_cfg)
            extra["provider"] = provider
            extra["prev_audit"] = prev_audit
            config = audit_cfg
        elif action in ("diagnose", "causal", "reward") or ("diagnose" in caps and action not in ("inspect",)):
            if chosen_profile is not None:
                payload["channel"] = "custom"
                payload["base_url"] = chosen_profile.base_url
                payload["model"] = chosen_profile.model
                payload["api_key"] = chosen_profile.api_key
                payload["mock_mode"] = chosen_profile.mock_mode
                payload["max_context_chars"] = chosen_profile.max_context_chars
            config = _resolve_diagnosis_runtime(payload, STATE)
        elif action.startswith("translate") or "translate" in caps:
            cfg_t = tr_cfg
            if chosen_profile is not None:
                cfg_t.base_url = chosen_profile.base_url
                cfg_t.model = chosen_profile.model
                cfg_t.api_key = chosen_profile.api_key
            for fld in ("base_url", "model", "api_key", "lang_from", "lang_to"):
                if payload.get(fld):
                    setattr(cfg_t, fld, str(payload[fld]).strip())
            if payload.get("prompt_template"):
                cfg_t.prompt_template = str(payload["prompt_template"])
            cfg_t.enable_thinking = False
            config = cfg_t
            if rec is not None:
                extra["steps"] = rec.state if isinstance(rec.state, list) else (rec.state.get("messages") or rec.state.get("input") or rec.state.get("steps") or [])
        elif "behavioral_diff" in caps or action in ("compare", "diff"):
            use_llm = bool(payload.get("use_llm", False))
            config = _resolve_diagnosis_runtime(payload, STATE) if use_llm else None
            analysis_map = {rid: STATE.get_or_compute_analysis(rid, r) for rid, r in recs_snap.items()}
            extra.update({"records": recs_snap, "manual_reviews": mr_snap, "analysis_map": analysis_map, "lang": lang})
            payload.setdefault("use_llm", use_llm)
            payload.setdefault("lang", lang)
        ctx = tl.PluginContext(record=rec, analysis=analysis, rules=rules, config=config, extra=extra)
        return {
            "pid": pid,
            "action": action,
            "run_id": run_id,
            "rec": rec,
            "caps": caps,
            "config": config,
            "payload": payload,
            "ctx": ctx,
            "execution_mode": execution_mode,
        }, None

    def _finalize_plugin_result(self, prep: dict[str, Any], res: Any) -> Any:
        if not isinstance(res, dict):
            return res
        run_id = prep["run_id"]
        rec = prep["rec"]
        caps = prep["caps"]
        action = prep["action"]
        payload = prep["payload"]
        config = prep["config"]
        if isinstance(res.get("audit"), dict) and run_id:
            with STATE.lock:
                STATE.audit_results[run_id] = res["audit"]
            STATE.store.save_audit(run_id, res["audit"])
        if isinstance(res.get("diagnosis"), dict) and run_id and ("diagnose" in caps or action in ("diagnose", "causal", "reward")):
            with STATE.lock:
                STATE.diagnoses[run_id] = res["diagnosis"]
            STATE.store.save_diagnosis(run_id, res["diagnosis"])
        if "diff" in res and run_id and not payload.get("peer_id"):
            with STATE.lock:
                STATE.behavior_diffs[run_id] = res["diff"]
        if action == "translate_step" and "translated" in res and run_id and rec is not None and config is not None:
            s_idx = int(payload.get("step_index", res.get("step_index", 0)))
            tr_text = str(res.get("translated") or "")
            with STATE.lock:
                tr_entry = STATE.translations.setdefault(
                    run_id,
                    {"lang_from": config.lang_from, "lang_to": config.lang_to, "model": config.model, "steps": {}},
                )
                tr_entry["steps"][str(s_idx)] = tr_text
                tr_entry["lang_from"] = config.lang_from
                tr_entry["lang_to"] = config.lang_to
                tr_entry["model"] = config.model
                full_tr = dict(tr_entry)
            STATE.store.save_translation(run_id, full_tr)
            res = {**res, "translation": full_tr}
        return res

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)
        if not self._check_api_auth(path, qs):
            return

        if path == "/":
            self._serve_static("index.html")
            return
        if path in ("/app.js", "/i18n.js", "/styles.css", "/index.html", "/audit.css", "/workbench-theme.css", "/audit-engine.js", "/workbench.js", "/montserrat-regular.woff2", "/montserrat-medium.woff2"):
            self._serve_static(path.lstrip("/"))
            return
        if ".." not in path and "\\" not in path and (
            (path.startswith("/styles/") and path.endswith(".css"))
            or (path.startswith("/modules/") and path.endswith(".js"))
        ):
            self._serve_static(path.lstrip("/"))
            return

        if path == "/api/dev/health":
            self._send_json({
                "ok": True,
                "pid": os.getpid(),
                "dev_mode": os.environ.get("TRAJLENS_DEV") == "1",
                "frozen": bool(getattr(sys, "frozen", False)),
                "uptime_s": round(time.monotonic() - _SERVER_START_TIME, 2),
            })
            return

        if path == "/api/llms":
            with STATE.lock:
                STATE.reload_config_if_modified()
                items = [p.to_public_dict() for p in STATE.audit_config.profiles]
                default_id = STATE.audit_config.active_profile_id
            self._send_json({"ok": True, "default_id": default_id, "items": items})
            return

        if path == "/api/llms/discovered":
            try:
                items = harness_scanner.discover_local_providers(include_secrets=False)
                self._send_json({"ok": True, "items": items})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/harnesses":
            try:
                items = harness_scanner.detect_harnesses()
                self._send_json({"ok": True, "items": items})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/harnesses/sessions":
            hid = str((qs.get("harness_id") or [""])[0] or "").strip()
            raw_lim = str((qs.get("limit") or ["50"])[0] or "50").strip()
            limit = int(raw_lim) if raw_lim.isdigit() else 50
            try:
                data = harness_scanner.list_harness_sessions(hid, limit=limit)
                self._send_json(data)
            except ValueError as exc:
                self._send_json({"error": str(exc)}, status=400)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/providers":
            env_keys = {
                p.api_key_env: bool(os.environ.get(p.api_key_env))
                for p in tl.BUILTIN_PROVIDER_PRESETS
                if p.api_key_env
            }
            self._send_json({
                "presets": [dataclasses.asdict(p) for p in tl.BUILTIN_PROVIDER_PRESETS],
                "default_provider_id": tl.DEFAULT_PROVIDER_ID,
                "env_keys_present": env_keys,
            })
            return

        if path == "/api/storage/backends":
            active_id = getattr(STATE.store, "backend_id", "sqlite_fts")
            backends = tl.list_storage_backends(active_id=active_id, active_store=STATE.store)
            ext_ok = STATE.plugins.is_enabled("extended_storage_backends")
            if not ext_ok:
                for b in backends:
                    if b["id"] != "sqlite_fts":
                        b["plugin_disabled"] = True
            active_stats = next((b.get("stats") for b in backends if b["id"] == active_id), None)
            self._send_json({
                "active_backend": active_id,
                "extended_storage_enabled": ext_ok,
                "stats": active_stats,
                "backends": backends,
            })
            return

        if path == "/api/storage/search":
            q = (qs.get("q") or [""])[0].strip()
            agent = (qs.get("agent") or [""])[0].strip() or None
            role = (qs.get("role") or [""])[0].strip() or None
            try:
                limit = int((qs.get("limit") or ["40"])[0])
            except ValueError:
                limit = 40
            t0 = time.perf_counter()
            hits = STATE.store.search_steps(q, agent_type=agent, role=role, limit=limit) if q else []
            elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
            self._send_json({
                "backend": getattr(STATE.store, "backend_id", "sqlite_fts"),
                "query": q,
                "elapsed_ms": elapsed_ms,
                "count": len(hits),
                "hits": hits,
            })
            return

        if path == "/api/trajectories":
            self._send_json({
                "items": STATE.list_summaries(),
                "has_env_key": bool(os.environ.get("OPENROUTER_API_KEY")),
                "ui_slots": STATE.plugins.get_ui_slots(),
            })
            return

        if path == "/api/plugins":
            self._send_json(STATE.plugins.list_plugins())
            return

        if path == "/api/plugins/template":
            tpl_path = BACKEND_DIR.parent / "plugins" / "example_keyword_auditor.py.template"
            content = tpl_path.read_text(encoding="utf-8") if tpl_path.is_file() else ""
            self._send_json({"ok": True, "filename": "sensitive_term_audit.py", "content": content})
            return

        if path == "/api/plugins/source":
            pid = (qs.get("plugin_id") or [""])[0].strip()
            listing = STATE.plugins.list_plugins()["plugins"]
            entry = next((p for p in listing if p["id"] == pid), None)
            if not entry or entry.get("builtin"):
                self._send_json({"error": "只能读取外部插件源码"}, status=400)
                return
            src = Path(str(entry.get("source_path") or "")).resolve()
            allowed = [d.resolve() for d in STATE.plugins.plugin_dirs]
            if not src.is_file() or not any(src.is_relative_to(d) for d in allowed) or src.stat().st_size > 256 * 1024:
                self._send_json({"error": "插件源码不可读取"}, status=400)
                return
            self._send_json({"ok": True, "plugin_id": pid, "filename": src.name, "content": src.read_text(encoding="utf-8")})
            return

        if path == "/api/manual-review":
            run_id = (qs.get("run_id") or [""])[0]
            with STATE.lock:
                rec = STATE.records.get(run_id)
                mr = dict(STATE.manual_reviews.get(run_id) or {})
            if not rec:
                self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                return
            self._send_json({
                "ok": True,
                "run_id": run_id,
                "manual_review": {
                    "verdict": str(mr.get("verdict") or "pending"),
                    "notes": str(mr.get("notes") or ""),
                    "bookmarks": dict(mr.get("bookmarks") or {}),
                    "updated_at": mr.get("updated_at"),
                },
            })
            return

        if path == "/api/explorer/saved-views":
            with STATE.lock:
                views = _builtin_saved_views() + [dict(v) for v in STATE.saved_views]
            self._send_json({"ok": True, "views": views})
            return

        if path == "/api/explorer/facets":
            try:
                STATE.plugins.require_enabled("corpus_explorer")
                with STATE.lock:
                    recs_snap = dict(STATE.records)
                    mr_snap = dict(STATE.manual_reviews)
                analysis_map = {
                    rid: STATE.get_or_compute_analysis(rid, r)
                    for rid, r in recs_snap.items()
                }
                traj_rows, step_rows = tl.build_explorer_rows(recs_snap, analysis_map, mr_snap)
                facets = tl.compute_facets(step_rows, traj_rows)
                self._send_json({
                    "ok": True,
                    "backend": getattr(STATE.store, "backend_id", "sqlite_fts"),
                    "total_trajectories": len(traj_rows),
                    "total_events": len(step_rows),
                    "facets": facets,
                })
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/behavior-diff":
            try:
                STATE.plugins.require_enabled("behavioral_diff")
                run_id = (qs.get("run_id") or [""])[0]
                peer_id = (qs.get("peer_id") or [""])[0].strip() or None
                lang = (qs.get("lang") or [STATE.general_config.get("language") or "zh-CN"])[0].strip()
                with STATE.lock:
                    rec = STATE.records.get(run_id)
                    recs_snap = dict(STATE.records)
                    mr_snap = dict(STATE.manual_reviews)
                if not rec:
                    self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                    return
                analysis_map = {
                    rid: STATE.get_or_compute_analysis(rid, r)
                    for rid, r in recs_snap.items()
                }
                ctx = tl.PluginContext(
                    record=rec,
                    analysis=analysis_map.get(run_id, {}),
                    extra={"records": recs_snap, "manual_reviews": mr_snap, "analysis_map": analysis_map, "lang": lang},
                )
                out = STATE.plugins.execute(
                    "behavioral_diff",
                    "compare",
                    ctx,
                    {"peer_id": peer_id or "", "use_llm": False, "lang": lang},
                )
                diff = out["diff"]
                if not peer_id:
                    with STATE.lock:
                        STATE.behavior_diffs[run_id] = diff
                self._send_json({"ok": True, "diff": diff})
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/trajectory":
            run_id = (qs.get("run_id") or [""])[0]
            with STATE.lock:
                rec = STATE.records.get(run_id)
                recs_snap = dict(STATE.records)
                audit = STATE.audit_results.get(run_id)
                translation = STATE.translations.get(run_id)
                diagnosis = STATE.diagnoses.get(run_id)
                behavior_diff = STATE.behavior_diffs.get(run_id)
                mr = dict(STATE.manual_reviews.get(run_id) or {})
            if not rec:
                self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                return
            analysis = STATE.get_or_compute_analysis(run_id, rec)
            conv_ir = analysis["conversation_ir"]
            trace_index = analysis["trace_index"]
            eff = analysis["efficiency"] if STATE.plugins.is_enabled("compute_efficiency") else None
            rscan = analysis["reward_scan"]
            with STATE.lock:
                cached_analysis_map = {
                    rid: entry[1]
                    for rid, entry in STATE._analysis_cache.items()
                    if rid in recs_snap
                }
            cached_analysis_map[run_id] = analysis
            step_outliers = tl.compute_corpus_step_outliers(run_id, recs_snap, cached_analysis_map)
            self._send_json({
                "run_id": rec.run_id,
                "name": tl.display_name_of(rec),
                "agent_type": rec.agent_type,
                "source": rec.source,
                "format_detected": rec.format_detected,
                "info": _build_trajectory_info(rec),
                "state": rec.state,
                "raw_state": rec.raw_state if rec.raw_state is not None else rec.state,
                "conversation_ir": conv_ir,
                "trace_index": trace_index,
                "efficiency": eff,
                "reward_scan": rscan,
                "step_outliers": step_outliers,
                "diagnosis": diagnosis,
                "behavior_diff": behavior_diff if STATE.plugins.is_enabled("behavioral_diff") else None,
                "ground_truth_labels": rec.ground_truth_labels,
                "metadata": rec.metadata,
                "audit": audit,
                "translation": translation,
                "manual_review": {
                    "verdict": str(mr.get("verdict") or "pending"),
                    "notes": str(mr.get("notes") or ""),
                    "bookmarks": dict(mr.get("bookmarks") or {}),
                    "updated_at": mr.get("updated_at"),
                },
            })
            return

        if path == "/api/config/file":
            with STATE.lock:
                STATE.reload_config_if_modified()
                cfg_dict = STATE.get_editable_config_dict()
                cfg_path = str(STATE.config_path)
            self._send_json({
                "ok": True,
                "path": cfg_path,
                "config": cfg_dict,
                "content": json.dumps(cfg_dict, indent=2, ensure_ascii=False),
            })
            return

        if path == "/api/audit/config":
            with STATE.lock:
                STATE.reload_config_if_modified()
                pub = STATE.audit_config.to_public_dict()
            self._send_json(pub)
            return

        if path == "/api/translate/config":
            with STATE.lock:
                STATE.reload_config_if_modified()
                pub = _translate_public_dict(STATE.translation_config)
            self._send_json(pub)
            return

        if path == "/api/diagnosis/config":
            with STATE.lock:
                STATE.reload_config_if_modified()
                pub = _diagnosis_public_dict(STATE)
            self._send_json(pub)
            return

        if path == "/api/translate/status":
            run_id = (qs.get("run_id") or [""])[0]
            with STATE.lock:
                job = STATE.translate_jobs.get(run_id, {"running": False, "done": 0, "total": 0, "errors": 0, "error_msg": ""})
                translation = STATE.translations.get(run_id)
            self._send_json({"job": job, "translation": translation})
            return

        if path == "/api/rules":
            with STATE.lock:
                rules_json = [dataclasses.asdict(r) for r in STATE.rules]
            self._send_json({"rules": rules_json})
            return

        if path == "/api/analytics":
            with STATE.lock:
                recs_snap = dict(STATE.records)
                audits_snap = dict(STATE.audit_results)
                diags_snap = dict(STATE.diagnoses)
            precomputed = {
                rid: STATE.get_or_compute_analysis(rid, rec)
                for rid, rec in recs_snap.items()
            }
            data = tl.compute_corpus_analytics(
                recs_snap,
                audits_snap,
                diags_snap,
                precomputed=precomputed,
            )
            self._send_json(data)
            return

        if path == "/api/datasets":
            with STATE.lock:
                summaries = [tl.summarize_dataset(ds) for ds in STATE.golden_datasets]
            self._send_json({"ok": True, "datasets": summaries})
            return

        if path == "/api/datasets/export":
            ds_id = (qs.get("dataset_id") or [""])[0].strip()
            fmt = (qs.get("format") or ["jsonl"])[0].strip().lower()
            with STATE.lock:
                ds = next((d for d in STATE.golden_datasets if d.get("id") == ds_id), None)
                ds_copy = json.loads(json.dumps(ds)) if ds is not None else None
            if ds_copy is None:
                self._send_json({"error": f"dataset_id not found: {ds_id}"}, status=404)
                return
            safe_name = re.sub(r"[^A-Za-z0-9._-]+", "_", str(ds_copy.get("name") or "dataset")).strip("_") or "dataset"
            ver = int(ds_copy.get("version") or 1)
            try:
                if fmt == "parquet":
                    payload = tl.export_dataset_parquet(ds_copy)
                    self._send_bytes(payload, "application/octet-stream", f"{safe_name}_v{ver}.parquet")
                    return
                payload = tl.export_dataset_jsonl(ds_copy)
                self._send_bytes(payload, "application/x-ndjson; charset=utf-8", f"{safe_name}_v{ver}.jsonl")
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/export":
            fmt = (qs.get("format") or ["jsonl"])[0].lower()
            with STATE.lock:
                if fmt == "csv":
                    payload = tl.export_results_csv(STATE.audit_results, STATE.records).encode("utf-8-sig")
                    self._send_bytes(payload, "text/csv; charset=utf-8", "trajlens_audit_results.csv")
                    return
                payload = tl.export_results_jsonl(STATE.audit_results, STATE.records).encode("utf-8")
                self._send_bytes(payload, "application/x-ndjson; charset=utf-8", "trajlens_audit_results.jsonl")
            return

        self._send_json({"error": "Not found"}, status=404)

    def do_POST(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        if not self._check_api_auth(path):
            return
        try:
            body = self._read_json_body()
        except Exception as exc:
            self._send_json({"error": f"Invalid JSON: {exc}"}, status=400)
            return

        if path == "/api/config/general":
            try:
                with STATE.lock:
                    for k in _default_general_config():
                        if k in body and isinstance(body[k], str) and body[k].strip():
                            STATE.general_config[k] = body[k].strip()
                    STATE.save_config_file()
                    gen = dict(STATE.general_config)
                self._send_json({"ok": True, "general": gen})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/config/file":
            try:
                if "content" in body:
                    parsed = json.loads(str(body["content"]))
                elif "config" in body:
                    parsed = body["config"]
                else:
                    raise ValueError("Missing content or config")
                with STATE.lock:
                    STATE.apply_editable_config_dict(parsed)
                    cfg_dict = STATE.get_editable_config_dict()
                    audit_pub = STATE.audit_config.to_public_dict()
                    tr_pub = _translate_public_dict(STATE.translation_config)
                    gen_pub = dict(STATE.general_config)
                    diag_pub = _diagnosis_public_dict(STATE)
                    cfg_path = str(STATE.config_path)
                self._send_json({
                    "ok": True,
                    "path": cfg_path,
                    "general": gen_pub,
                    "audit": audit_pub,
                    "translate": tr_pub,
                    "diagnosis": diag_pub,
                    "config": cfg_dict,
                    "content": json.dumps(cfg_dict, indent=2, ensure_ascii=False),
                })
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/audit/config":
            try:
                with STATE.lock:
                    _apply_audit_patch(STATE.audit_config, body, allow_empty_clear=False)
                    STATE.save_config_file()
                    pub = STATE.audit_config.to_public_dict()
                self._send_json({"ok": True, **pub})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/translate/config":
            try:
                with STATE.lock:
                    _apply_translate_patch(STATE.translation_config, body, allow_empty_clear=False)
                    STATE.save_config_file()
                    pub = _translate_public_dict(STATE.translation_config)
                self._send_json({"ok": True, **pub})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/diagnosis/config":
            try:
                with STATE.lock:
                    _apply_diagnosis_patch(STATE.diagnosis_config, body, allow_empty_clear=False)
                    STATE.save_config_file()
                    pub = _diagnosis_public_dict(STATE)
                self._send_json({"ok": True, **pub})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/llms":
            try:
                op = str(body.get("action") or "upsert").strip().lower()
                with STATE.lock:
                    STATE.reload_config_if_modified()
                    cfg = STATE.audit_config
                    if op == "import_discovered":
                        target_ids = body.get("ids")
                        id_filter = {str(x).strip() for x in target_ids} if isinstance(target_ids, list) and target_ids else None
                        discovered = harness_scanner.discover_local_providers(include_secrets=True)
                        existing_pairs = {(p.base_url.rstrip("/").lower(), p.model.lower()) for p in cfg.profiles}
                        imported_count = 0
                        for d in discovered:
                            if id_filter is not None and d["id"] not in id_filter:
                                continue
                            pair = (d["base_url"].rstrip("/").lower(), d["model"].lower())
                            if pair in existing_pairs:
                                continue
                            slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", d["name"].lower()).strip("-") or "provider"
                            base_slug = slug[:32]
                            existing_ids = {p.id for p in cfg.profiles}
                            cand = base_slug
                            n = 2
                            while cand in existing_ids:
                                cand = f"{base_slug}-{n}"
                                n += 1
                            cfg.profiles.append(
                                AuditProfile(
                                    id=cand,
                                    name=d["name"],
                                    base_url=d["base_url"],
                                    api_key=d.get("api_key", ""),
                                    model=d["model"],
                                    models=[{"id": d["model"], "label": d["model"]}],
                                    protocol="auto",
                                    retry_policy="default",
                                    max_context_chars=120_000,
                                    mock_mode=not bool(d.get("api_key")),
                                )
                            )
                            existing_pairs.add(pair)
                            imported_count += 1
                        cfg.sync_flat_from_active()
                        STATE.save_config_file()
                        items = [p.to_public_dict() for p in cfg.profiles]
                        default_id = cfg.active_profile_id
                        self._send_json({"ok": True, "imported_count": imported_count, "default_id": default_id, "items": items})
                        return
                    if op == "set_default":
                        target_id = str(body.get("id") or "").strip()
                        if not any(p.id == target_id for p in cfg.profiles):
                            raise ValueError(f"未找到模型配置: {target_id}")
                        cfg.active_profile_id = target_id
                    elif op == "delete":
                        target_id = str(body.get("id") or "").strip()
                        if len(cfg.profiles) <= 1:
                            raise ValueError("至少保留一个模型配置")
                        new_list = [p for p in cfg.profiles if p.id != target_id]
                        if len(new_list) == len(cfg.profiles):
                            raise ValueError(f"未找到模型配置: {target_id}")
                        cfg.profiles = new_list
                        if cfg.active_profile_id == target_id:
                            cfg.active_profile_id = cfg.profiles[0].id
                        if cfg.diagnosis_profile_id == target_id:
                            cfg.diagnosis_profile_id = cfg.active_profile_id
                    elif op == "upsert":
                        model = str(body.get("model") or "").strip()
                        base_url = str(body.get("base_url") or "").strip()
                        if not model:
                            raise ValueError("模型 ID 不能为空")
                        if not base_url:
                            raise ValueError("Base URL 不能为空")
                        name = str(body.get("name") or model).strip() or model
                        protocol = str(body.get("protocol") or "auto").strip() or "auto"
                        max_ctx_raw = body.get("max_context_chars")
                        max_ctx = max(4000, int(max_ctx_raw)) if max_ctx_raw not in (None, "") else 120_000
                        mock_mode = bool(body.get("mock_mode", False))
                        raw_key = body.get("api_key")
                        clear_key = bool(body.get("clear_api_key", False))
                        target_id = str(body.get("id") or "").strip()
                        existing = next((p for p in cfg.profiles if p.id == target_id), None) if target_id else None
                        if existing is not None:
                            existing.name = name
                            existing.model = model
                            existing.base_url = base_url
                            existing.protocol = protocol
                            existing.max_context_chars = max_ctx
                            existing.mock_mode = mock_mode
                            if not any(m.get("id") == model for m in existing.models):
                                existing.models = [{"id": model, "label": model}, *existing.models]
                            if clear_key:
                                existing.api_key = ""
                            elif isinstance(raw_key, str) and raw_key.strip() and raw_key.strip() != KEEP_SECRET_SENTINEL:
                                existing.api_key = raw_key.strip()
                            saved_id = existing.id
                        else:
                            slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", name.lower()).strip("-") or "llm"
                            base_slug = slug[:32]
                            existing_ids = {p.id for p in cfg.profiles}
                            cand = base_slug
                            n = 2
                            while cand in existing_ids:
                                cand = f"{base_slug}-{n}"
                                n += 1
                            api_key = ""
                            if isinstance(raw_key, str) and raw_key.strip() and raw_key.strip() != KEEP_SECRET_SENTINEL:
                                api_key = raw_key.strip()
                            cfg.profiles.append(
                                AuditProfile(
                                    id=cand,
                                    name=name,
                                    base_url=base_url,
                                    api_key=api_key,
                                    model=model,
                                    models=[{"id": model, "label": model}],
                                    protocol=protocol,
                                    retry_policy="default",
                                    max_context_chars=max_ctx,
                                    mock_mode=mock_mode,
                                )
                            )
                            saved_id = cand
                        if bool(body.get("set_default", False)) or len(cfg.profiles) == 1:
                            cfg.active_profile_id = saved_id
                    else:
                        raise ValueError(f"Unsupported action: {op}")
                    cfg.sync_flat_from_active()
                    STATE.save_config_file()
                    items = [p.to_public_dict() for p in cfg.profiles]
                    default_id = cfg.active_profile_id
                self._send_json({"ok": True, "default_id": default_id, "items": items})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/harnesses/import":
            try:
                import import_service
                hid = str(body.get("harness_id") or "").strip().lower()
                raw_paths = body.get("paths")
                if not hid:
                    raise ValueError("缺少 harness_id")
                if not isinstance(raw_paths, list) or not raw_paths:
                    raise ValueError("请选择至少一个要导入的会话文件")
                redact = bool(body.get("redact", True))
                copy_session = bool(body.get("copy_session", True))
                app_name = harness_scanner.get_harness_name(hid)
                copies_base = user_data_dir()
                all_recs: list[Any] = []
                last_res: dict[str, Any] = {}
                copied_paths: list[str] = []
                errors: list[str] = []
                for rp in raw_paths[:50]:
                    try:
                        valid = harness_scanner.validate_harness_session_path(hid, str(rp))
                        parse_target = valid
                        if copy_session:
                            parse_target = harness_scanner.copy_session_file(valid, copies_base, hid)
                            copied_paths.append(str(parse_target))
                        try:
                            p_res, recs = import_service.parse_import_request_with_records(
                                {"mode": "local_path", "path": str(parse_target), "redact": redact, "limit": 100, "force_harness": True},
                                info_builder=_build_trajectory_info,
                            )
                        except Exception:
                            raw_text = parse_target.read_text(encoding="utf-8", errors="ignore")
                            lines = [ln.strip() for ln in raw_text.splitlines() if ln.strip()]
                            msgs = []
                            for ln in lines:
                                if ln.startswith("{"):
                                    obj = json.loads(ln)
                                    if isinstance(obj, dict):
                                        msgs.append(obj)
                            if not msgs:
                                raise
                            wrapped = json.dumps({"messages": msgs, "name": valid.stem}, ensure_ascii=False)
                            p_res, recs = import_service.parse_import_request_with_records(
                                {"mode": "file", "files": [{"name": valid.name, "text": wrapped}], "redact": redact, "limit": 100},
                                info_builder=_build_trajectory_info,
                            )
                        if (
                            valid.stem.lower() == "transcript"
                            and valid.parent.name.lower() == "logs"
                            and valid.parent.parent.name == ".system_generated"
                        ):
                            base_label = valid.parent.parent.parent.name
                        else:
                            base_label = valid.stem
                        for idx, rec in enumerate(recs):
                            item_label = f"{base_label} #{idx + 1}" if len(recs) > 1 else base_label
                            if item_label.lower().startswith(app_name.lower()):
                                display_name = item_label
                            else:
                                display_name = f"{app_name} - {item_label}"
                            rec.metadata["instance_id"] = display_name
                            rec.metadata["source_name"] = display_name
                            rec.metadata["harness_name"] = app_name
                            rec.metadata["dataset_source"] = app_name
                            rec.metadata.setdefault("harness_id", hid)
                            rec.metadata["import_mode"] = "copy" if copy_session else "direct"
                            rec.metadata["source_original_path"] = str(valid)
                            if copy_session:
                                rec.metadata["session_copy_path"] = str(parse_target)
                        all_recs.extend(recs)
                        last_res = p_res
                    except Exception as exc:
                        errors.append(f"{Path(str(rp)).name}: {exc}")
                if not all_recs:
                    raise ValueError("；".join(errors) or "没有可导入的有效会话文件")
                persisted_recs = STATE.append_records(all_recs, persist=True)
                if persisted_recs and last_res:
                    _sync_import_response_ids(last_res, persisted_recs, True)
                run_ids = [r.run_id for r in persisted_recs]
                names = [tl.display_name_of(r) for r in persisted_recs]
                self._send_json({
                    "ok": True,
                    "harness_id": hid,
                    "imported_count": len(run_ids),
                    "run_ids": run_ids,
                    "names": names,
                    "copy_session": copy_session,
                    "copied_paths": copied_paths,
                    "errors": errors,
                })
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/config/open":
            try:
                with STATE.lock:
                    if not STATE.config_path.is_file():
                        STATE.save_config_file()
                    cfg_path = STATE.config_path
                _open_file_in_default_editor(cfg_path)
                self._send_json({"ok": True, "path": str(cfg_path)})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/plugins/toggle":
            try:
                pid = str(body.get("plugin_id") or "").strip()
                enabled = bool(body.get("enabled", True))
                with STATE.lock:
                    res = STATE.plugins.set_enabled(pid, enabled)
                    STATE.plugins_config = STATE.plugins.export_config()
                    STATE.save_config_file()
                    listing = STATE.plugins.list_plugins()
                self._send_json({"ok": True, **res, **listing})
            except KeyError as exc:
                self._send_json({"error": str(exc)}, status=404)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/plugins/mode":
            try:
                manual_only = bool(body.get("manual_only_mode", False))
                with STATE.lock:
                    STATE.plugins.set_manual_only_mode(manual_only)
                    STATE.plugins_config = STATE.plugins.export_config()
                    STATE.save_config_file()
                    listing = STATE.plugins.list_plugins()
                self._send_json({"ok": True, **listing})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/plugins/reload":
            try:
                with STATE.lock:
                    res = STATE.plugins.reload_external_plugins()
                    listing = STATE.plugins.list_plugins()
                self._send_json({"ok": True, **res, **listing})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/plugins/install":
            try:
                mode = str(body.get("mode") or "template").strip().lower()
                with STATE.lock:
                    target_dir = STATE.plugins.install_dir
                    target_dir.mkdir(parents=True, exist_ok=True)
                    already_existed = False
                    if mode == "template":
                        raw_name = str(body.get("filename") or "sensitive_term_audit.py").strip()
                        safe_name = Path(raw_name).name or "sensitive_term_audit.py"
                        if safe_name.startswith("_"):
                            safe_name = safe_name.lstrip("_") or "custom_plugin.py"
                        if not safe_name.endswith(".py"):
                            safe_name += ".py"
                        dest = target_dir / safe_name
                        already_existed = dest.is_file()
                        if not already_existed or bool(body.get("overwrite", False)):
                            tpl_path = BACKEND_DIR.parent / "plugins" / "example_keyword_auditor.py.template"
                            if tpl_path.is_file():
                                content = tpl_path.read_text(encoding="utf-8")
                            else:
                                content = (
                                    "from trajlens import PluginManifest, TrajLensPlugin\n\n"
                                    "class CustomOfflinePlugin(TrajLensPlugin):\n"
                                    "    manifest = PluginManifest(\n"
                                    "        id='ext_custom_offline',\n"
                                    "        name='自定义离线巡检',\n"
                                    "        requires_ai=False,\n"
                                    "        capabilities=['inspect'],\n"
                                    "        ui_slots={'has_custom_action': True, 'action_label': '运行检查'},\n"
                                    "    )\n"
                                    "    def execute(self, action, ctx, payload):\n"
                                    "        return {'ok': True, 'summary': f'Checked {ctx.record.run_id}'}\n"
                                )
                            dest.write_text(content, encoding="utf-8")
                    elif mode == "file":
                        src_raw = str(body.get("path") or "").strip()
                        if not src_raw:
                            raise ValueError("Missing plugin file path")
                        src = Path(src_raw).expanduser().resolve()
                        if not src.is_file() or src.suffix.lower() != ".py":
                            raise ValueError(f"Plugin file must be an existing .py file: {src_raw}")
                        dest = target_dir / src.name
                        if src != dest:
                            shutil.copy2(src, dest)
                    elif mode == "source":
                        raw_name = str(body.get("filename") or "custom_plugin.py").strip()
                        if not raw_name or raw_name != Path(raw_name).name or raw_name.startswith("_"):
                            raise ValueError("插件文件名必须是普通的 .py 文件名（不能以 _ 开头）")
                        safe_name = raw_name if raw_name.endswith(".py") else f"{raw_name}.py"
                        content = body.get("content")
                        if not isinstance(content, str) or not content.strip():
                            raise ValueError("插件源码不能为空")
                        if len(content.encode("utf-8")) > 256 * 1024:
                            raise ValueError("单个插件源码不能超过 256 KB")
                        try:
                            ast.parse(content, filename=safe_name)
                        except SyntaxError as exc:
                            raise ValueError(f"Python 语法错误（第 {exc.lineno or 1} 行）：{exc.msg}") from exc
                        dest = target_dir / safe_name
                        overwrite = bool(body.get("overwrite", False))
                        if dest.exists() and not overwrite:
                            self._send_json({
                                "error": f"同名文件已存在：{safe_name}。如需替换请勾选覆盖。",
                                "code": "plugin_file_exists",
                                "filename": safe_name,
                            }, status=409)
                            return
                        previous_bytes = dest.read_bytes() if dest.is_file() else None
                        fd, tmp_name = tempfile.mkstemp(prefix=".plugin-", suffix=".tmp", dir=str(target_dir))
                        try:
                            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
                                handle.write(content)
                            os.replace(tmp_name, dest)
                        finally:
                            if os.path.exists(tmp_name):
                                os.unlink(tmp_name)
                        res = STATE.plugins.reload_external_plugins()
                        target_key = os.path.normcase(os.path.abspath(str(dest)))
                        dest_errors = [
                            e for e in res.get("load_errors", [])
                            if os.path.normcase(os.path.abspath(str(e.get("path") or ""))) == target_key
                        ]
                        loaded_hit = next(
                            (p for p in STATE.plugins.list_plugins()["plugins"]
                             if not p.get("builtin") and p.get("source_path")
                             and os.path.normcase(os.path.abspath(str(p["source_path"]))) == target_key),
                            None,
                        )
                        if dest_errors or loaded_hit is None:
                            if previous_bytes is not None:
                                dest.write_bytes(previous_bytes)
                            else:
                                dest.unlink(missing_ok=True)
                            STATE.plugins.reload_external_plugins()
                            detail = dest_errors[0]["error"] if dest_errors else "未导出有效的 TrajLensPlugin、PLUGIN 或 create_plugin()"
                            raise ValueError(f"插件加载校验失败，已回滚文件：{detail}")
                        listing = STATE.plugins.list_plugins()
                        self._send_json({
                            "ok": True,
                            "installed_path": str(dest),
                            "plugin_id": loaded_hit["id"],
                            "plugin_name": loaded_hit["name"],
                            "already_existed": previous_bytes is not None,
                            **res,
                            **listing,
                        })
                        return
                    else:
                        raise ValueError(f"Unsupported install mode: {mode}")
                    res = STATE.plugins.reload_external_plugins()
                    listing = STATE.plugins.list_plugins()
                self._send_json({
                    "ok": True,
                    "installed_path": str(dest),
                    "already_existed": already_existed,
                    **res,
                    **listing,
                })
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/plugins/uninstall":
            try:
                pid = str(body.get("plugin_id") or "").strip()
                with STATE.lock:
                    listing = STATE.plugins.list_plugins()
                    entry = next((p for p in listing["plugins"] if p["id"] == pid), None)
                    if not entry:
                        self._send_json({"error": f"Unknown plugin: {pid}"}, status=404)
                        return
                    if entry.get("builtin"):
                        raise ValueError("Built-in plugins cannot be uninstalled")
                    src_path = Path(str(entry.get("source_path") or "")).resolve()
                    if not src_path.is_relative_to(STATE.plugins.install_dir.resolve()):
                        raise ValueError("Only plugins in the installation directory can be uninstalled")
                    if src_path.is_file():
                        try:
                            src_path.unlink()
                        except BaseException as del_exc:
                            self._send_json({"error": f"Failed to remove plugin file: {del_exc}"}, status=500)
                            return
                    res = STATE.plugins.reload_external_plugins()
                    listing_after = STATE.plugins.list_plugins()
                self._send_json({"ok": True, "removed_path": str(src_path), **res, **listing_after})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/plugins/open-dir":
            try:
                target_dir = STATE.plugins.install_dir
                target_dir.mkdir(parents=True, exist_ok=True)
                if os.environ.get("TRAJLENS_NO_OS_OPEN") != "1":
                    _open_file_in_default_editor(target_dir)
                self._send_json({"ok": True, "path": str(target_dir)})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/plugins/execute":
            try:
                prep, err = self._prepare_plugin_execution(body)
                if err is not None:
                    self._send_json(err[0], status=err[1])
                    return
                assert prep is not None
                res = STATE.plugins.execute(prep["pid"], prep["action"], prep["ctx"], prep["payload"])
                res = self._finalize_plugin_result(prep, res)
                self._send_json({
                    "ok": True,
                    "plugin_id": prep["pid"],
                    "action": prep["action"],
                    "execution_mode": prep["execution_mode"],
                    "result": res,
                })
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except ValueError as exc:
                self._send_json({"error": str(exc)}, status=400)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/plugins/execute/stream":
            try:
                prep, err = self._prepare_plugin_execution(body)
            except Exception as exc:
                self._begin_sse()
                self._send_sse("error", {"error": str(exc), "status": 400})
                return
            if err is not None:
                self._begin_sse()
                self._send_sse("error", {**err[0], "status": err[1]})
                return
            assert prep is not None
            self._begin_sse()
            started = time.monotonic()
            pid = prep["pid"]
            action = prep["action"]
            exec_mode = prep["execution_mode"]
            if not self._send_sse("start", {
                "plugin_id": pid,
                "action": action,
                "execution_mode": exec_mode,
                "run_id": prep["run_id"],
                "started_at": int(time.time() * 1000),
            }):
                return
            self._send_sse("progress", {
                "phase": "preparing",
                "message": "正在隔离进程中启动插件…" if exec_mode == "subprocess" else "正在准备分析上下文…",
                "percent": 12,
                "elapsed_ms": int((time.monotonic() - started) * 1000),
            })

            ev_q: queue.Queue[tuple[str, Any]] = queue.Queue()

            def _emit_progress(msg: Any) -> None:
                if isinstance(msg, dict):
                    ev_q.put(("progress", msg))
                else:
                    ev_q.put(("progress", {"message": str(msg)}))

            prep["ctx"].extra["emit_progress"] = _emit_progress

            def _runner() -> None:
                try:
                    raw_res = STATE.plugins.execute(pid, action, prep["ctx"], prep["payload"])
                    ev_q.put(("done", raw_res))
                except BaseException as exc:
                    ev_q.put(("error", exc))

            t = threading.Thread(target=_runner, daemon=True)
            t.start()
            est_pct = 20
            while True:
                try:
                    kind, val = ev_q.get(timeout=0.5)
                except queue.Empty:
                    est_pct = min(92, est_pct + 7)
                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    if not self._send_sse("progress", {
                        "phase": "executing",
                        "message": "隔离进程执行中…" if exec_mode == "subprocess" else "分析执行中…",
                        "percent": est_pct,
                        "elapsed_ms": elapsed_ms,
                    }):
                        return
                    continue
                if kind == "progress":
                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    p = dict(val) if isinstance(val, dict) else {"message": str(val)}
                    p.setdefault("phase", "executing")
                    p.setdefault("elapsed_ms", elapsed_ms)
                    if not self._send_sse("progress", p):
                        return
                elif kind == "done":
                    try:
                        final_res = self._finalize_plugin_result(prep, val)
                    except Exception as exc:
                        self._send_sse("error", {"error": str(exc), "status": 500})
                        return
                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    self._send_sse("done", {
                        "ok": True,
                        "plugin_id": pid,
                        "action": action,
                        "execution_mode": exec_mode,
                        "elapsed_ms": elapsed_ms,
                        "result": final_res,
                    })
                    return
                elif kind == "error":
                    if isinstance(val, tl.PluginDisabledError):
                        self._send_sse("error", {
                            "error": str(val),
                            "status": 403,
                            "plugin_disabled": True,
                            "plugin_id": val.plugin_id,
                        })
                    else:
                        self._send_sse("error", {"error": str(val), "status": 400})
                    return

        if path == "/api/manual-review":
            try:
                run_id = str(body.get("run_id") or "").strip()
                with STATE.lock:
                    rec = STATE.records.get(run_id)
                    if not rec:
                        self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                        return
                    cur = dict(STATE.manual_reviews.get(run_id) or {"verdict": "pending", "notes": "", "bookmarks": {}})
                    cur_bm = dict(cur.get("bookmarks") or {})
                    if "verdict" in body and body["verdict"] is not None:
                        v = str(body["verdict"]).strip()
                        if v not in ("pending", "pass", "fail", "needs_followup"):
                            raise ValueError(f"Unsupported verdict: {v}")
                        cur["verdict"] = v
                    if "notes" in body and body["notes"] is not None:
                        cur["notes"] = str(body["notes"])
                    if "bookmarks" in body and isinstance(body["bookmarks"], dict):
                        cur_bm = {
                            str(k): {
                                "note": str((val.get("note") if isinstance(val, dict) else val) or ""),
                                "updated_at": float((val.get("updated_at") if isinstance(val, dict) else None) or time.time()),
                            }
                            for k, val in body["bookmarks"].items()
                        }
                    if "toggle_bookmark_step" in body and body["toggle_bookmark_step"] is not None:
                        sk = str(int(body["toggle_bookmark_step"]))
                        if sk in cur_bm and not body.get("keep_bookmark"):
                            cur_bm.pop(sk, None)
                        else:
                            note_txt = str(body.get("bookmark_note") if body.get("bookmark_note") is not None else (cur_bm.get(sk, {}) or {}).get("note", ""))
                            cur_bm[sk] = {"note": note_txt, "updated_at": time.time()}
                    elif "bookmark_step" in body and body["bookmark_step"] is not None:
                        sk = str(int(body["bookmark_step"]))
                        note_txt = str(body.get("bookmark_note") or "")
                        cur_bm[sk] = {"note": note_txt, "updated_at": time.time()}
                    cur["bookmarks"] = cur_bm
                    cur["updated_at"] = time.time()
                    STATE.manual_reviews[run_id] = cur
                    snapshot_mr = dict(STATE.manual_reviews)
                STATE.store.set_kv("manual_reviews", snapshot_mr)
                self._send_json({"ok": True, "run_id": run_id, "manual_review": cur, "items": STATE.list_summaries()})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/translate":
            try:
                STATE.plugins.require_enabled("ai_translator")
                run_id = str(body.get("run_id", ""))
                with STATE.lock:
                    STATE.reload_config_if_modified()
                    rec = STATE.records.get(run_id)
                    cfg = dataclasses.replace(STATE.translation_config)
                    existing = STATE.translations.get(run_id)
                if not rec:
                    self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                    return

                if body.get("base_url"):
                    cfg.base_url = str(body["base_url"]).strip()
                if body.get("model"):
                    cfg.model = str(body["model"]).strip()
                if body.get("api_key"):
                    cfg.api_key = str(body["api_key"]).strip()
                if body.get("lang_from"):
                    cfg.lang_from = str(body["lang_from"]).strip()
                if body.get("lang_to"):
                    cfg.lang_to = str(body["lang_to"]).strip()
                if body.get("prompt_template"):
                    cfg.prompt_template = str(body["prompt_template"])
                cfg.enable_thinking = False

                steps = (
                    rec.state
                    if isinstance(rec.state, list)
                    else (rec.state.get("messages") or rec.state.get("input") or rec.state.get("steps") or [])
                )

                # Synchronous single-step translation via ai_translator plugin
                if "step_index" in body and body["step_index"] is not None:
                    s_idx = int(body["step_index"])
                    if not (0 <= s_idx < len(steps)):
                        self._send_json({"error": f"step_index out of range: {s_idx}"}, status=400)
                        return
                    ctx = tl.PluginContext(record=rec, config=cfg, extra={"steps": steps})
                    res_plugin = STATE.plugins.execute("ai_translator", "translate_step", ctx, {"step_index": s_idx})
                    tr_text = str(res_plugin.get("translated") or "")
                    with STATE.lock:
                        tr_entry = STATE.translations.setdefault(
                            run_id,
                            {"lang_from": cfg.lang_from, "lang_to": cfg.lang_to, "model": cfg.model, "steps": {}},
                        )
                        tr_entry["steps"][str(s_idx)] = tr_text
                        tr_entry["lang_from"] = cfg.lang_from
                        tr_entry["lang_to"] = cfg.lang_to
                        tr_entry["model"] = cfg.model
                        full_tr = dict(tr_entry)
                    STATE.store.save_translation(run_id, full_tr)
                    self._send_json({"ok": True, "step_index": s_idx, "translated": tr_text, "translation": full_tr})
                    return

                # Background full-trajectory translation via ai_translator plugin
                force = bool(body.get("force", False))
                cached_steps = (existing or {}).get("steps", {}) if not force else {}
                todo_indices = [i for i in range(len(steps)) if str(i) not in cached_steps]

                with STATE.lock:
                    cur_job = STATE.translate_jobs.get(run_id)
                    if cur_job and cur_job.get("running"):
                        self._send_json({"error": "Translation already running for this trajectory"}, status=409)
                        return
                    tr_entry = STATE.translations.setdefault(
                        run_id,
                        {"lang_from": cfg.lang_from, "lang_to": cfg.lang_to, "model": cfg.model, "steps": dict(cached_steps)},
                    )
                    if force:
                        tr_entry["steps"] = {}
                    tr_entry["lang_from"] = cfg.lang_from
                    tr_entry["lang_to"] = cfg.lang_to
                    tr_entry["model"] = cfg.model
                    job = {"running": True, "done": 0, "total": len(todo_indices), "errors": 0, "error_msg": ""}
                    STATE.translate_jobs[run_id] = job

                if not todo_indices:
                    with STATE.lock:
                        STATE.translate_jobs[run_id]["running"] = False
                    self._send_json({"ok": True, "job": STATE.translate_jobs[run_id], "translation": tr_entry})
                    return

                def _run_translate() -> None:
                    def _on_step(idx: int, txt: str) -> None:
                        with STATE.lock:
                            STATE.translations[run_id]["steps"][str(idx)] = txt
                            STATE.translate_jobs[run_id]["done"] += 1

                    try:
                        ctx = tl.PluginContext(
                            record=rec,
                            config=cfg,
                            extra={"steps": steps, "on_step_done": _on_step},
                        )
                        STATE.plugins.execute("ai_translator", "translate_batch", ctx, {"indices": todo_indices})
                    except Exception as exc:
                        with STATE.lock:
                            STATE.translate_jobs[run_id]["errors"] += 1
                            STATE.translate_jobs[run_id]["error_msg"] = str(exc)
                    finally:
                        with STATE.lock:
                            STATE.translate_jobs[run_id]["running"] = False
                            tr_snap = dict(STATE.translations[run_id]) if run_id in STATE.translations else None
                        if tr_snap is not None:
                            STATE.store.save_translation(run_id, tr_snap)

                threading.Thread(target=_run_translate, daemon=True).start()
                self._send_json({"ok": True, "job": job})
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/import/sample-multiagent":
            try:
                import import_service
                sample_path = (APP_ROOT / "data" / "multi_agent_eim_demo.jsonl").resolve()
                if not sample_path.exists():
                    self._send_json({"error": "未找到内置多智能体示例文件 multi_agent_eim_demo.jsonl"}, status=404)
                    return
                result, recs = import_service.parse_import_request_with_records(
                    {"mode": "local_path", "path": str(sample_path), "limit": 10},
                    info_builder=_build_trajectory_info,
                )
                for i, rec in enumerate(recs):
                    tl.remember_source_name(
                        rec.metadata,
                        rec.metadata.get("source_name")
                        or rec.metadata.get("instance_id")
                        or "eim1-multi-agent-board-001",
                    )
                    rec.run_id = "demo-eim1-multi-agent-001" if i == 0 else f"demo-eim1-multi-agent-{i + 1:03d}"
                persisted_recs = STATE.append_records(recs, persist=True, preserve_demo_ids=True)
                _sync_import_response_ids(result, persisted_recs, True)
                self._send_json(result)
            except Exception as exc:
                self._send_json({"error": str(exc) or "加载多智能体示例失败"}, status=500)
            return

        if path == "/api/import/parse":
            try:
                import import_service
                mode_req = str(body.get("mode") or "paste").strip().lower()
                if mode_req == "hf" or (mode_req == "url" and re.match(r"^https?://huggingface\.co/datasets/[^/]+/[^/?#]+/?$", str(body.get("url") or "").strip())):
                    STATE.plugins.require_enabled("hf_dataset_connector")
                result, recs = import_service.parse_import_request_with_records(body, info_builder=_build_trajectory_info)
                persist_flag = bool(body.get("persist", True))
                if persist_flag and recs:
                    persisted_recs = STATE.append_records(recs, persist=True)
                    _sync_import_response_ids(result, persisted_recs, True)
                else:
                    result["persisted"] = False
                self._send_json(result)
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except Exception as exc:
                msg = str(exc) or "导入解析失败"
                self._send_json({"error": msg}, status=400)
            return

        if path == "/api/import/parse/stream":
            import import_service
            mode = str(body.get("mode") or "file").strip().lower()
            phase = "fetching" if mode in ("hf", "url") else "parsing"
            start_msg = "正在拉取远程轨迹数据…" if phase == "fetching" else "正在解析轨迹数据…"
            self._begin_sse()
            started = time.monotonic()
            if not self._send_sse("start", {"mode": mode, "message": start_msg, "started_at": int(time.time() * 1000)}):
                return
            self._send_sse("progress", {"phase": phase, "message": start_msg, "percent": 15, "elapsed_ms": 0})
            ev_q: queue.Queue[tuple[str, Any]] = queue.Queue()

            def _import_runner() -> None:
                try:
                    result, recs = import_service.parse_import_request_with_records(body, info_builder=_build_trajectory_info)
                    persist_flag = bool(body.get("persist", True))
                    if persist_flag and recs:
                        persisted_recs = STATE.append_records(recs, persist=True)
                        _sync_import_response_ids(result, persisted_recs, True)
                    else:
                        result["persisted"] = False
                    ev_q.put(("done", result))
                except BaseException as exc:
                    ev_q.put(("error", exc))

            t = threading.Thread(target=_import_runner, daemon=True)
            t.start()
            est_pct = 24
            while True:
                try:
                    kind, val = ev_q.get(timeout=0.5)
                except queue.Empty:
                    est_pct = min(92, est_pct + 6)
                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    if not self._send_sse("progress", {
                        "phase": phase,
                        "message": "正在分页读取远程数据…" if phase == "fetching" else "正在标准化轨迹格式…",
                        "percent": est_pct,
                        "elapsed_ms": elapsed_ms,
                    }):
                        return
                    continue
                if kind == "done":
                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    payload = dict(val) if isinstance(val, dict) else {"result": val}
                    payload.setdefault("elapsed_ms", elapsed_ms)
                    self._send_sse("done", payload)
                    return
                if kind == "error":
                    self._send_sse("error", {"error": str(val) or "导入解析失败", "status": 400})
                    return

        if path == "/api/load":
            try:
                source = body.get("source", "demo")
                limit = int(body.get("limit", 10))
                redact = bool(body.get("redact", True))
                path_arg = (body.get("path") or "").strip() or None
                url_arg = (body.get("url") or "").strip()
                raw_text = body.get("raw_text") or ""
                dataset = (body.get("dataset") or "nebius/SWE-agent-trajectories").strip()
                config = (body.get("config") or "auto").strip()
                split = (body.get("split") or "auto").strip()
                offset = int(body.get("offset", 0))
                hf_token = (body.get("hf_token") or "").strip() or None

                if source == "demo":
                    STATE._load_demo_records(persist=True)
                elif source == "auto-file":
                    if not path_arg:
                        raise ValueError("请选择或输入单条轨迹文件路径")
                    p = Path(path_arg).expanduser().resolve()
                    rec = tl.parse_single_trajectory(p, redact=redact)
                    rec.metadata.setdefault("file", str(p))
                    recs = [rec]
                    STATE.set_records(recs)
                elif source == "claude":
                    recs = list(tl.iter_claude_code_sessions(path_arg, limit=limit, redact=redact))
                    STATE.set_records(recs)
                elif source == "codebuddy":
                    recs = list(tl.iter_codebuddy_cli_sessions(path_arg, limit=limit, redact=redact))
                    STATE.set_records(recs)
                elif source == "codex":
                    recs = list(tl.iter_codex_cli_sessions(path_arg, limit=limit, redact=redact))
                    STATE.set_records(recs)
                elif source == "deepseek":
                    if not path_arg:
                        raise ValueError("请指定 DeepSeek 轨迹文件或目录路径")
                    recs = list(tl.iter_deepseek_sessions(path_arg, limit=limit, redact=redact))
                    STATE.set_records(recs)
                elif source == "harness":
                    if not path_arg:
                        raise ValueError("请指定 SWE-agent / OpenHands / ATIF / LangSmith 文件或目录路径")
                    recs = list(tl.iter_harness_sessions(path_arg, limit=limit, redact=redact))
                    STATE.set_records(recs)
                elif source == "url":
                    if not url_arg:
                        raise ValueError("请输入轨迹网络 URL (http/https)")
                    recs = list(tl.iter_url_trajectories(url_arg, limit=limit, redact=redact))
                    STATE.set_records(recs)
                elif source == "paste":
                    if not raw_text.strip():
                        raise ValueError("请粘贴轨迹 JSON 或 JSONL 内容")
                    recs = list(tl.iter_pasted_trajectories(raw_text, limit=limit, redact=redact))
                    STATE.set_records(recs)
                elif source == "local-corpus":
                    if not path_arg:
                        raise ValueError("请填写本地下载的 Parquet/JSONL 目录或文件路径")
                    recs = list(tl.iter_local_corpus(path_arg, limit=limit, redact=redact))
                    STATE.set_records(recs)
                elif source == "hf":
                    recs = list(
                        tl.iter_hf_dataset(
                            dataset,
                            config=config,
                            split=split,
                            limit=limit,
                            offset=offset,
                            redact=redact,
                            hf_token=hf_token,
                        )
                    )
                    STATE.set_records(recs)
                elif source == "agentpile":
                    recs = list(tl.iter_agentpile(dataset, limit=limit, redact=redact))
                    STATE.set_records(recs)
                else:
                    raise ValueError(f"Unsupported source: {source}")

                self._send_json({"ok": True, "items": STATE.list_summaries()})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/hf/splits":
            try:
                STATE.plugins.require_enabled("hf_dataset_connector")
                dataset = (body.get("dataset") or "").strip()
                if not dataset:
                    raise ValueError("Missing dataset repo name")
                hf_token = (body.get("hf_token") or "").strip() or None
                info = tl.inspect_hf_dataset(
                    dataset,
                    config=(body.get("config") or "auto").strip() or "auto",
                    split=(body.get("split") or "auto").strip() or "auto",
                    hf_token=hf_token,
                    base_url=(body.get("base_url") or "").strip() or None,
                )
                self._send_json({"ok": True, **info})
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/hf/download":
            try:
                STATE.plugins.require_enabled("hf_dataset_connector")
                dataset = (body.get("dataset") or "").strip()
                local_dir = (body.get("local_dir") or "").strip()
                if not dataset or not local_dir:
                    raise ValueError("请提供 Hugging Face 数据集名与本地保存目录")
                download_dir = (user_data_dir() / Path(local_dir).expanduser()).resolve()
                max_files = int(body.get("max_files", 2))
                hf_token = (body.get("hf_token") or "").strip() or None
                res = tl.download_hf_dataset(dataset, download_dir, max_files=max_files, hf_token=hf_token)
                if body.get("auto_load", True):
                    limit = int(body.get("limit", 10))
                    redact = bool(body.get("redact", True))
                    recs = list(tl.iter_local_corpus(download_dir, limit=limit, redact=redact))
                    STATE.set_records(recs)
                    res["items"] = STATE.list_summaries()
                self._send_json({"ok": True, **res})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/rules":
            try:
                raw_rules = body.get("rules", [])
                parsed_rules = [
                    tl.QuestionSpec(
                        question_id=str(r["question_id"]),
                        qtype=r["qtype"],
                        instructions=str(r["instructions"]),
                        criteria=r.get("criteria"),
                        description=str(r.get("description") or ""),
                    )
                    for r in raw_rules
                ]
                for q in parsed_rules:
                    q.to_payload()
                with STATE.lock:
                    STATE.rules = parsed_rules
                STATE.store.save_rules(parsed_rules)
                self._send_json({"ok": True, "count": len(parsed_rules)})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/audit":
            try:
                STATE.plugins.require_enabled("ai_rule_audit")
                run_id = str(body.get("run_id", ""))
                custom_q = (body.get("custom_question") or "").strip()
                with STATE.lock:
                    rec = STATE.records.get(run_id)
                    rules = list(STATE.rules)
                    prev_audit = STATE.audit_results.get(run_id)
                if not rec:
                    self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                    return

                with STATE.lock:
                    STATE.reload_config_if_modified()
                    cfg = dataclasses.replace(STATE.audit_config)
                provider = _resolve_audit_provider(body, cfg)
                analysis = STATE.get_or_compute_analysis(run_id, rec)
                ctx = tl.PluginContext(
                    record=rec,
                    analysis=analysis,
                    rules=rules,
                    config=cfg,
                    extra={"provider": provider, "prev_audit": prev_audit},
                )
                out = STATE.plugins.execute("ai_rule_audit", "audit", ctx, {"custom_question": custom_q})
                enriched = out["audit"]
                with STATE.lock:
                    STATE.audit_results[run_id] = enriched
                STATE.store.save_audit(run_id, enriched)
                self._send_json({"ok": True, "audit": enriched, "items": STATE.list_summaries()})
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/diagnose":
            try:
                scope = str(body.get("scope") or "all").strip().lower()
                if scope == "causal":
                    STATE.plugins.require_enabled("causal_attribution")
                    diag_pid = "causal_attribution"
                    diag_action = "causal"
                elif scope == "reward":
                    STATE.plugins.require_enabled("reward_validity")
                    diag_pid = "reward_validity"
                    diag_action = "reward"
                else:
                    if STATE.plugins.is_enabled("causal_attribution"):
                        diag_pid = "causal_attribution"
                    elif STATE.plugins.is_enabled("reward_validity"):
                        diag_pid = "reward_validity"
                    else:
                        STATE.plugins.require_enabled("causal_attribution")
                        diag_pid = "causal_attribution"
                    diag_action = "diagnose"

                run_id = str(body.get("run_id", ""))
                lang = str(body.get("lang") or STATE.general_config.get("language") or "zh-CN").strip()
                with STATE.lock:
                    STATE.reload_config_if_modified()
                    rec = STATE.records.get(run_id)
                    if not rec:
                        self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                        return
                    runtime_cfg = _resolve_diagnosis_runtime(body, STATE)
                analysis = STATE.get_or_compute_analysis(run_id, rec)
                ctx = tl.PluginContext(
                    record=rec,
                    analysis=analysis,
                    config=runtime_cfg,
                    extra={"lang": lang},
                )
                out = STATE.plugins.execute(diag_pid, diag_action, ctx, {"lang": lang})
                result = out["diagnosis"]
                with STATE.lock:
                    STATE.diagnoses[run_id] = result
                STATE.store.save_diagnosis(run_id, result)
                items = STATE.list_summaries()
                self._send_json({"ok": True, "diagnosis": result, "items": items})
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except ValueError as exc:
                self._send_json({"error": str(exc)}, status=400)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/explorer/facets":
            try:
                STATE.plugins.require_enabled("corpus_explorer")
                with STATE.lock:
                    recs_snap = dict(STATE.records)
                    mr_snap = dict(STATE.manual_reviews)
                analysis_map = {
                    rid: STATE.get_or_compute_analysis(rid, r)
                    for rid, r in recs_snap.items()
                }
                traj_rows, step_rows = tl.build_explorer_rows(recs_snap, analysis_map, mr_snap)
                facets = tl.compute_facets(step_rows, traj_rows)
                self._send_json({
                    "ok": True,
                    "backend": getattr(STATE.store, "backend_id", "sqlite_fts"),
                    "total_trajectories": len(traj_rows),
                    "total_events": len(step_rows),
                    "facets": facets,
                })
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/behavior-diff":
            try:
                STATE.plugins.require_enabled("behavioral_diff")
                run_id = str(body.get("run_id") or "").strip()
                peer_id = str(body.get("peer_id") or "").strip() or None
                use_llm = bool(body.get("use_llm", False))
                if use_llm and getattr(STATE.plugins, "manual_only_mode", False):
                    raise tl.PluginDisabledError("behavioral_diff", "纯人工审查模式下不启用 LLM 归因；离线对比仍可用。")
                lang = str(body.get("lang") or STATE.general_config.get("language") or "zh-CN").strip()
                with STATE.lock:
                    STATE.reload_config_if_modified()
                    rec = STATE.records.get(run_id)
                    if not rec:
                        self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                        return
                    recs_snap = dict(STATE.records)
                    mr_snap = dict(STATE.manual_reviews)
                    runtime_cfg = _resolve_diagnosis_runtime(body, STATE) if use_llm else None
                analysis_map = {
                    rid: STATE.get_or_compute_analysis(rid, r)
                    for rid, r in recs_snap.items()
                }
                ctx = tl.PluginContext(
                    record=rec,
                    analysis=analysis_map.get(run_id, {}),
                    config=runtime_cfg,
                    extra={"records": recs_snap, "manual_reviews": mr_snap, "analysis_map": analysis_map, "lang": lang},
                )
                out = STATE.plugins.execute(
                    "behavioral_diff",
                    "compare",
                    ctx,
                    {"peer_id": peer_id or "", "use_llm": use_llm, "lang": lang},
                )
                diff = out["diff"]
                if not peer_id:
                    with STATE.lock:
                        STATE.behavior_diffs[run_id] = diff
                self._send_json({"ok": True, "diff": diff})
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except ValueError as exc:
                self._send_json({"error": str(exc)}, status=400)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/explorer/saved-views":
            try:
                name = str(body.get("name") or "").strip()
                if not name:
                    raise ValueError("Saved view name cannot be empty.")
                mode = str(body.get("mode") or "search").strip().lower()
                if mode not in ("search", "patterns", "sql"):
                    mode = "search"
                raw_filters = body.get("filters")
                clean_filters: dict[str, list[str]] = {}
                if isinstance(raw_filters, dict):
                    for fk, fvals in raw_filters.items():
                        ks = str(fk or "").strip()
                        if ks and isinstance(fvals, list):
                            vals = [str(v) for v in fvals if str(v).strip()]
                            if vals:
                                clean_filters[ks] = vals
                vid = str(body.get("id") or "").strip()
                if not vid or vid.startswith("builtin_"):
                    vid = f"sv_{uuid.uuid4().hex[:8]}"
                view_obj = {
                    "id": vid,
                    "name": name[:64],
                    "builtin": False,
                    "mode": mode,
                    "query": str(body.get("query") or ""),
                    "only_errors": bool(body.get("only_errors", False)),
                    "pattern_scope": str(body.get("pattern_scope") or "errors"),
                    "pattern_filter": str(body.get("pattern_filter") or ""),
                    "sql": str(body.get("sql") or ""),
                    "filters": clean_filters,
                    "updated_at": time.time(),
                }
                with STATE.lock:
                    idx = next((i for i, v in enumerate(STATE.saved_views) if v.get("id") == vid), -1)
                    if idx >= 0:
                        STATE.saved_views[idx] = view_obj
                    else:
                        STATE.saved_views.append(view_obj)
                    sv_snap = [dict(v) for v in STATE.saved_views]
                    views = _builtin_saved_views() + sv_snap
                STATE.store.set_kv("explorer_saved_views", sv_snap)
                self._send_json({"ok": True, "view": view_obj, "views": views})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/explorer/saved-views/delete":
            try:
                vid = str(body.get("id") or "").strip()
                if not vid or vid.startswith("builtin_"):
                    raise ValueError("Built-in views cannot be deleted.")
                with STATE.lock:
                    STATE.saved_views = [v for v in STATE.saved_views if v.get("id") != vid]
                    sv_snap = [dict(v) for v in STATE.saved_views]
                    views = _builtin_saved_views() + sv_snap
                STATE.store.set_kv("explorer_saved_views", sv_snap)
                self._send_json({"ok": True, "views": views})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/datasets":
            try:
                name = str(body.get("name") or "").strip()
                desc = str(body.get("description") or "").strip()
                ds_obj = tl.create_dataset_record(name, desc)
                with STATE.lock:
                    STATE.golden_datasets.append(ds_obj)
                    ds_snap = list(STATE.golden_datasets)
                    summaries = [tl.summarize_dataset(d) for d in ds_snap]
                STATE.store.set_kv("golden_datasets", ds_snap)
                self._send_json({
                    "ok": True,
                    "dataset": tl.summarize_dataset(ds_obj),
                    "datasets": summaries,
                })
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/datasets/promote":
            try:
                ds_id = str(body.get("dataset_id") or "").strip()
                ds_name = str(body.get("dataset_name") or "").strip() or "默认评测集"
                raw_run_ids = body.get("run_ids") if isinstance(body.get("run_ids"), list) else []
                verdict_filter = [
                    str(v).strip().lower()
                    for v in (body.get("verdict_filter") if isinstance(body.get("verdict_filter"), list) else [])
                    if str(v).strip()
                ]

                with STATE.lock:
                    recs_snap = dict(STATE.records)
                    mr_snap = dict(STATE.manual_reviews)
                    audits_snap = dict(STATE.audit_results)
                    order_snap = list(STATE.order)

                if raw_run_ids:
                    target_ids = [str(r).strip() for r in raw_run_ids if str(r).strip() in recs_snap]
                elif verdict_filter:
                    target_ids = []
                    for rid in order_snap:
                        if rid not in recs_snap:
                            continue
                        mr = mr_snap.get(rid) or {}
                        v = str(mr.get("verdict") or "pending").strip().lower()
                        if "reviewed" in verdict_filter:
                            if v != "pending" or bool((mr.get("notes") or "").strip()) or bool(mr.get("bookmarks")):
                                target_ids.append(rid)
                        elif v in verdict_filter:
                            target_ids.append(rid)
                else:
                    raise ValueError("Specify run_ids or verdict_filter.")

                analysis_map = {
                    rid: STATE.get_or_compute_analysis(rid, recs_snap[rid])
                    for rid in target_ids
                    if rid in recs_snap
                }

                with STATE.lock:
                    ds_obj = next((d for d in STATE.golden_datasets if ds_id and d.get("id") == ds_id), None)
                    if ds_obj is None and not ds_id:
                        ds_obj = next((d for d in STATE.golden_datasets if d.get("name") == ds_name), None)
                    if ds_obj is None:
                        if ds_id:
                            raise ValueError(f"Dataset not found: {ds_id}")
                        ds_obj = tl.create_dataset_record(ds_name, "")
                        STATE.golden_datasets.append(ds_obj)

                    ds_obj, promoted = tl.promote_runs_into_dataset(
                        ds_obj,
                        target_ids,
                        recs_snap,
                        manual_reviews=mr_snap,
                        analysis_map=analysis_map,
                        audit_results=audits_snap,
                    )
                    ds_snap = list(STATE.golden_datasets)
                    ds_summary = tl.summarize_dataset(ds_obj)
                    summaries = [tl.summarize_dataset(d) for d in ds_snap]

                if promoted > 0 or not ds_id:
                    STATE.store.set_kv("golden_datasets", ds_snap)
                self._send_json({
                    "ok": True,
                    "promoted_count": promoted,
                    "dataset": ds_summary,
                    "datasets": summaries,
                })
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/datasets/remove-item":
            try:
                ds_id = str(body.get("dataset_id") or "").strip()
                run_id = str(body.get("run_id") or "").strip()
                with STATE.lock:
                    ds_obj = next((d for d in STATE.golden_datasets if d.get("id") == ds_id), None)
                    if ds_obj is None:
                        raise ValueError(f"Dataset not found: {ds_id}")
                    before = len(ds_obj.get("items") or [])
                    ds_obj["items"] = [it for it in (ds_obj.get("items") or []) if it.get("run_id") != run_id]
                    if len(ds_obj["items"]) != before:
                        ds_obj["version"] = int(ds_obj.get("version") or 1) + 1
                        ds_obj["updated_at"] = time.time()
                    ds_snap = list(STATE.golden_datasets)
                    ds_summary = tl.summarize_dataset(ds_obj)
                    summaries = [tl.summarize_dataset(d) for d in ds_snap]
                STATE.store.set_kv("golden_datasets", ds_snap)
                self._send_json({"ok": True, "dataset": ds_summary, "datasets": summaries})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/datasets/delete":
            try:
                ds_id = str(body.get("dataset_id") or "").strip()
                with STATE.lock:
                    STATE.golden_datasets = [d for d in STATE.golden_datasets if d.get("id") != ds_id]
                    ds_snap = list(STATE.golden_datasets)
                    summaries = [tl.summarize_dataset(d) for d in ds_snap]
                STATE.store.set_kv("golden_datasets", ds_snap)
                self._send_json({"ok": True, "datasets": summaries})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/explorer/search":
            try:
                with STATE.lock:
                    recs_snap = dict(STATE.records)
                    mr_snap = dict(STATE.manual_reviews)
                analysis_map = {
                    rid: STATE.get_or_compute_analysis(rid, r)
                    for rid, r in recs_snap.items()
                }
                res = tl.search_explorer_events(
                    recs_snap,
                    analysis_map,
                    mr_snap,
                    query=str(body.get("query") or ""),
                    filters=body.get("filters") if isinstance(body.get("filters"), dict) else None,
                    only_errors=bool(body.get("only_errors", False)),
                    limit=int(body.get("limit") or 100),
                    store=STATE.store,
                )
                self._send_json(res)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/explorer/patterns":
            try:
                with STATE.lock:
                    recs_snap = dict(STATE.records)
                    mr_snap = dict(STATE.manual_reviews)
                analysis_map = {
                    rid: STATE.get_or_compute_analysis(rid, r)
                    for rid, r in recs_snap.items()
                }
                res = tl.cluster_trajectory_patterns(
                    recs_snap,
                    analysis_map,
                    mr_snap,
                    query=str(body.get("query") or ""),
                    filters=body.get("filters") if isinstance(body.get("filters"), dict) else None,
                    scope=str(body.get("scope") or "errors"),
                    max_patterns=int(body.get("max_patterns") or 40),
                )
                self._send_json(res)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/explorer/sql":
            try:
                sql = str(body.get("sql") or "")
                with STATE.lock:
                    recs_snap = dict(STATE.records)
                    mr_snap = dict(STATE.manual_reviews)
                analysis_map = {
                    rid: STATE.get_or_compute_analysis(rid, r)
                    for rid, r in recs_snap.items()
                }
                res = tl.run_explorer_sql(
                    sql,
                    recs_snap,
                    analysis_map,
                    mr_snap,
                    max_rows=int(body.get("max_rows") or 200),
                )
                self._send_json(res)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/storage/switch":
            try:
                backend = str(body.get("backend") or "sqlite_fts").strip().lower()
                if backend != "sqlite_fts":
                    STATE.plugins.require_enabled("extended_storage_backends")
                custom_path = body.get("path")
                migrate = bool(body.get("migrate", True))
                result = STATE.switch_storage_backend(backend, path=custom_path, migrate=migrate)
                active_id = getattr(STATE.store, "backend_id", backend)
                result["backends"] = tl.list_storage_backends(active_id=active_id, active_store=STATE.store)
                self._send_json(result)
            except tl.PluginDisabledError as exc:
                self._send_json({"error": str(exc), "plugin_disabled": True, "plugin_id": exc.plugin_id}, status=403)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/storage/benchmark":
            try:
                sample_q = str(body.get("query") or "error").strip() or "error"
                with STATE.lock:
                    recs = [STATE.records[rid] for rid in STATE.order if rid in STATE.records]
                scratch_root = STATE._data_base_dir() / "_bench_tmp"
                rows = tl.benchmark_available_backends(recs, scratch_root, sample_query=sample_q)
                self._send_json({"ok": True, "sample_count": len(recs), "query": sample_q, "results": rows})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/trajectory/mark-unaudited":
            run_id = str(body.get("run_id", ""))
            with STATE.lock:
                if run_id not in STATE.records:
                    self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                    return
                STATE.audit_results.pop(run_id, None)
                STATE.diagnoses.pop(run_id, None)
            STATE.store.delete_audit(run_id)
            STATE.store.delete_diagnosis(run_id)
            self._send_json({"ok": True, "run_id": run_id, "items": STATE.list_summaries()})
            return

        if path == "/api/trajectory/create":
            try:
                source_run_id = str(body.get("source_run_id") or "").strip()
                if source_run_id:
                    with STATE.lock:
                        orig = STATE.records.get(source_run_id)
                    if not orig:
                        self._send_json({"error": f"run_id not found: {source_run_id}"}, status=404)
                        return
                    dup_name = str(body.get("name") or "").strip() or f"{tl.display_name_of(orig)} (副本)"
                    dup_meta = copy.deepcopy(orig.metadata) if isinstance(orig.metadata, dict) else {}
                    dup_meta["source_name"] = dup_name
                    dup_meta["instance_id"] = dup_name
                    new_rec = tl.TrajectoryRecord(
                        run_id=tl.allocate_unique_id(),
                        agent_type=orig.agent_type,
                        source=orig.source,
                        format_detected=orig.format_detected,
                        state=copy.deepcopy(orig.state),
                        raw_state=copy.deepcopy(orig.raw_state),
                        metadata=dup_meta,
                        ground_truth_labels=copy.deepcopy(orig.ground_truth_labels),
                    )
                else:
                    name = str(body.get("name") or "").strip() or "新轨迹"
                    agent_type = str(body.get("agent_type") or "").strip() or "custom"
                    source = str(body.get("source") or "").strip() or "manual:created"
                    raw_payload = body.get("state") if body.get("state") is not None else body.get("messages")
                    if raw_payload is None:
                        raw_payload = [
                            {"role": "user", "content": "请输入用户任务或问题"},
                            {"role": "assistant", "content": "请输入智能体回复"},
                        ]
                    if isinstance(raw_payload, str):
                        raw_payload = json.loads(raw_payload)
                    if not isinstance(raw_payload, (list, dict)) or not raw_payload:
                        raise ValueError("轨迹内容必须为非空 JSON 数组或对象")
                    new_rec = tl.parse_single_trajectory(
                        raw_payload,
                        agent_hint="auto",
                        redact=False,
                        run_id=tl.allocate_unique_id(),
                        source=source,
                    )
                    if new_rec.format_detected != "multi_agent_board" or agent_type != "custom":
                        new_rec.agent_type = agent_type
                    if isinstance(body.get("metadata"), dict):
                        for mk, mv in body["metadata"].items():
                            new_rec.metadata[mk] = mv
                    new_rec.metadata["source_name"] = name
                    new_rec.metadata["instance_id"] = name
                persisted = STATE.append_records([new_rec], persist=True)
                rec = persisted[0]
                items = STATE.list_summaries()
                summary = next((it for it in items if it["run_id"] == rec.run_id), None)
                self._send_json({
                    "ok": True,
                    "run_id": rec.run_id,
                    "trajectory": _trajectory_detail_dict(rec.run_id, rec),
                    "summary": summary,
                    "items": items,
                })
            except json.JSONDecodeError as exc:
                self._send_json({"error": f"JSON 格式错误：{exc}"}, status=400)
            except Exception as exc:
                self._send_json({"error": str(exc) or "创建轨迹失败"}, status=400)
            return

        if path == "/api/trajectory/update":
            try:
                run_id = str(body.get("run_id") or "").strip()
                with STATE.lock:
                    existing = STATE.records.get(run_id)
                    ordered_snap = [STATE.records[rid] for rid in STATE.order if rid in STATE.records]
                if not existing:
                    self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                    return

                updated_state = existing.state
                updated_raw_state = existing.raw_state
                updated_format = existing.format_detected
                updated_agent = existing.agent_type
                updated_source = existing.source
                updated_meta = copy.deepcopy(existing.metadata) if isinstance(existing.metadata, dict) else {}

                raw_payload = body.get("state") if body.get("state") is not None else body.get("messages")
                if raw_payload is not None:
                    if isinstance(raw_payload, str):
                        raw_payload = json.loads(raw_payload)
                    if not isinstance(raw_payload, (list, dict)) or not raw_payload:
                        raise ValueError("轨迹内容必须为非空 JSON 数组或对象")
                    reparsed = tl.parse_single_trajectory(
                        raw_payload,
                        agent_hint="auto",
                        redact=False,
                        run_id=run_id,
                        source=updated_source,
                    )
                    updated_state = reparsed.state
                    updated_raw_state = reparsed.raw_state
                    updated_format = reparsed.format_detected

                if isinstance(body.get("metadata"), dict):
                    for mk, mv in body["metadata"].items():
                        updated_meta[mk] = mv
                new_name = body.get("name")
                if isinstance(new_name, str) and new_name.strip():
                    clean_name = new_name.strip()
                    updated_meta["source_name"] = clean_name
                    updated_meta["instance_id"] = clean_name
                new_agent = body.get("agent_type")
                if isinstance(new_agent, str) and new_agent.strip():
                    updated_agent = new_agent.strip()
                new_source = body.get("source")
                if isinstance(new_source, str) and new_source.strip():
                    updated_source = new_source.strip()

                updated_rec = tl.TrajectoryRecord(
                    run_id=run_id,
                    agent_type=updated_agent,
                    source=updated_source,
                    format_detected=updated_format,
                    state=updated_state,
                    raw_state=updated_raw_state,
                    metadata=updated_meta,
                    ground_truth_labels=copy.deepcopy(existing.ground_truth_labels),
                )
                with STATE.lock:
                    STATE.records[run_id] = updated_rec
                    STATE._analysis_cache.pop(run_id, None)
                    STATE.behavior_diffs.pop(run_id, None)
                    STATE.diagnoses.pop(run_id, None)

                # Materialize unpersisted in-memory demos before upserting if DB was empty.
                if ordered_snap and STATE.store.get_trajectory(ordered_snap[0].run_id) is None:
                    for idx, r_item in enumerate(ordered_snap):
                        STATE.store.upsert_trajectory(updated_rec if r_item.run_id == run_id else r_item, sort_order=idx)
                else:
                    STATE.store.upsert_trajectory(updated_rec)

                items = STATE.list_summaries()
                summary = next((it for it in items if it["run_id"] == run_id), None)
                self._send_json({
                    "ok": True,
                    "run_id": run_id,
                    "trajectory": _trajectory_detail_dict(run_id, updated_rec),
                    "summary": summary,
                    "items": items,
                })
            except json.JSONDecodeError as exc:
                self._send_json({"error": f"JSON 格式错误：{exc}"}, status=400)
            except Exception as exc:
                self._send_json({"error": str(exc) or "更新轨迹失败"}, status=400)
            return

        if path == "/api/trajectory/delete":
            run_id = str(body.get("run_id", ""))
            with STATE.lock:
                if run_id not in STATE.records:
                    self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                    return
                was_in_store = STATE.store.get_trajectory(run_id) is not None
                STATE.records.pop(run_id, None)
                STATE.order = [rid for rid in STATE.order if rid != run_id]
                STATE.audit_results.pop(run_id, None)
                STATE.diagnoses.pop(run_id, None)
                STATE.translations.pop(run_id, None)
                STATE.translate_jobs.pop(run_id, None)
                STATE._analysis_cache.pop(run_id, None)
                STATE.manual_reviews.pop(run_id, None)
                STATE.behavior_diffs.pop(run_id, None)
                mr_snap = dict(STATE.manual_reviews)
                rem_recs = [STATE.records[rid] for rid in STATE.order if rid in STATE.records]
            if not was_in_store and rem_recs and STATE.store.get_trajectory(rem_recs[0].run_id) is None:
                STATE.store.replace_trajectories(rem_recs)
            else:
                STATE.store.delete_trajectory(run_id)
            try:
                STATE.store.set_kv("manual_reviews", mr_snap)
            except Exception:
                pass
            self._send_json({"ok": True, "run_id": run_id, "items": STATE.list_summaries()})
            return

        if path == "/api/trajectory/open":
            try:
                run_id = str(body.get("run_id", ""))
                with STATE.lock:
                    rec = STATE.records.get(run_id)
                if not rec:
                    self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                    return
                target_path: Path | None = None
                for key in ("file", "path"):
                    cand = rec.metadata.get(key)
                    if isinstance(cand, str) and cand.strip():
                        p = Path(cand.strip()).expanduser()
                        if p.is_file():
                            target_path = p.resolve()
                            break
                if target_path is None:
                    safe_id = re.sub(r"[^A-Za-z0-9._-]+", "_", run_id).strip("_")[:80] or "trajectory"
                    export_dir = Path(tempfile.gettempdir()) / "trajlens_opened"
                    export_dir.mkdir(parents=True, exist_ok=True)
                    target_path = (export_dir / f"{safe_id}.json").resolve()
                    payload = rec.raw_state if rec.raw_state is not None else rec.state
                    target_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
                _open_file_in_default_editor(target_path)
                self._send_json({"ok": True, "path": str(target_path)})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/trajectory/refresh":
            try:
                run_id = str(body.get("run_id", ""))
                with STATE.lock:
                    rec = STATE.records.get(run_id)
                if not rec:
                    self._send_json({"error": f"run_id not found: {run_id}"}, status=404)
                    return
                reloaded_from_disk = False
                for key in ("file", "path"):
                    cand = rec.metadata.get(key)
                    if isinstance(cand, str) and cand.strip():
                        p = Path(cand.strip()).expanduser()
                        if p.is_file():
                            file_path = p.resolve()
                            try:
                                if (
                                    file_path.suffix.lower() == ".jsonl"
                                    and (
                                        rec.source.startswith(("jsonl:", "local-corpus", "corpus"))
                                        or "line" in rec.metadata
                                    )
                                ):
                                    # Re-reading a corpus file allocates fresh ids; match by source line/name.
                                    want_line = rec.metadata.get("line")
                                    want_name = str(rec.metadata.get("source_name") or rec.metadata.get("instance_id") or "")
                                    for item in tl.iter_local_corpus(file_path, limit=500, redact=True):
                                        if (want_line is not None and item.metadata.get("line") == want_line) or (
                                            want_name and str(item.metadata.get("source_name") or "") == want_name
                                        ):
                                            reloaded_rec = item
                                            reloaded_rec.run_id = rec.run_id
                                            rec = reloaded_rec
                                            reloaded_from_disk = True
                                            break
                                else:
                                    reloaded_rec = tl.parse_single_trajectory(file_path, redact=True)
                                    reloaded_rec.run_id = rec.run_id
                                    reloaded_rec.metadata["source_name"] = rec.metadata.get("source_name") or rec.metadata.get("instance_id")
                                    rec = reloaded_rec
                                    reloaded_from_disk = True
                            except Exception:
                                pass
                            break
                with STATE.lock:
                    if reloaded_from_disk:
                        STATE.records[run_id] = rec
                        STATE.diagnoses.pop(run_id, None)
                        STATE._analysis_cache.pop(run_id, None)
                    audit = STATE.audit_results.get(run_id)
                    diagnosis = STATE.diagnoses.get(run_id)
                    translation = STATE.translations.get(run_id)
                    translate_job = STATE.translate_jobs.get(run_id)
                if reloaded_from_disk:
                    STATE.store.upsert_trajectory(rec)
                    STATE.store.delete_diagnosis(run_id)
                items = STATE.list_summaries()
                analysis = STATE.get_or_compute_analysis(run_id, rec)
                conversation_ir = analysis["conversation_ir"]
                trace_index = analysis["trace_index"]
                eff = analysis["efficiency"]
                rscan = analysis["reward_scan"]
                self._send_json(
                    {
                        "ok": True,
                        "reloaded_from_disk": reloaded_from_disk,
                        "items": items,
                        "trajectory": {
                            "run_id": rec.run_id,
                            "agent_type": rec.agent_type,
                            "source": rec.source,
                            "format_detected": rec.format_detected,
                            "info": _build_trajectory_info(rec),
                            "state": rec.state,
                            "raw_state": rec.raw_state if rec.raw_state is not None else rec.state,
                            "conversation_ir": conversation_ir,
                            "trace_index": trace_index,
                            "efficiency": eff,
                            "reward_scan": rscan,
                            "diagnosis": diagnosis,
                            "metadata": rec.metadata,
                            "ground_truth_labels": rec.ground_truth_labels,
                            "audit": audit,
                            "translation": translation,
                            "translate_job": translate_job,
                        },
                    }
                )
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        self._send_json({"error": "Not found"}, status=404)


def run_ui_self_test() -> None:
    """Start local HTTP server on an ephemeral port and verify core endpoints."""
    import urllib.request

    orig_store = STATE.store
    orig_cfg_path = STATE.config_path
    orig_cfg_mtime = STATE._config_mtime_ns
    orig_plugins = STATE.plugins
    orig_plugins_cfg = dict(STATE.plugins_config)
    tmpdir = tempfile.TemporaryDirectory()
    mem_store = tl.WorkspaceStore(":memory:")
    STATE.store = mem_store
    STATE.config_path = Path(tmpdir.name) / "trajlens.config.json"
    STATE._config_mtime_ns = None
    STATE.plugins_config = {"manual_only_mode": False, "enabled": {}}
    STATE.plugins = tl.PluginManager(config=STATE.plugins_config)
    STATE._load_demo_records(persist=False)

    server = ThreadingHTTPServer(("127.0.0.1", 0), AuditRequestHandler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        base = f"http://127.0.0.1:{port}"
        html = opener.open(f"{base}/").read().decode("utf-8")
        assert "TrajLens" in html

        providers_data = json.loads(opener.open(f"{base}/api/providers").read().decode("utf-8"))
        assert len(providers_data["presets"]) >= 5

        list_data = json.loads(opener.open(f"{base}/api/trajectories").read().decode("utf-8"))
        assert len(list_data["items"]) >= 2

        req = urllib.request.Request(
            f"{base}/api/audit",
            data=json.dumps({"run_id": "demo-claude-refund-001", "mock_mode": True}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        audit_resp = json.loads(opener.open(req).read().decode("utf-8"))
        assert audit_resp["ok"] is True
        assert audit_resp["audit"]["resolved_evidence"]["arg_hallucination"][0]["resolved_excerpt"] == "1042"

        analytics = json.loads(opener.open(f"{base}/api/analytics").read().decode("utf-8"))
        assert analytics["total_audited"] >= 1
        print("[OK] UI server self-test passed (Static HTML, /api/providers, /api/trajectories, /api/audit, /api/analytics).")
    finally:
        server.shutdown()
        server.server_close()
        mem_store.close()
        STATE.store = orig_store
        STATE.config_path = orig_cfg_path
        STATE._config_mtime_ns = orig_cfg_mtime
        STATE.plugins = orig_plugins
        STATE.plugins_config = orig_plugins_cfg
        STATE.load_workspace_from_store()
        tmpdir.cleanup()


def main() -> None:
    parser = argparse.ArgumentParser(description="TrajLens Local Web Workbench")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host")
    parser.add_argument("--port", type=int, default=8765, help="Bind port")
    parser.add_argument("--no-browser", action="store_true", help="Do not auto-open browser")
    parser.add_argument("--self-test", action="store_true", help="Run headless HTTP smoke test")
    args = parser.parse_args()

    if args.self_test:
        run_ui_self_test()
        return

    if not _active_api_token():
        os.environ["TRAJLENS_API_TOKEN"] = secrets.token_hex(24)

    server = ThreadingHTTPServer((args.host, args.port), AuditRequestHandler)
    url = f"http://{args.host}:{args.port}"
    print(f"TrajLens Audit Workbench running at {url} (Ctrl+C to stop)")
    if not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
        server.server_close()


if __name__ == "__main__":
    main()
