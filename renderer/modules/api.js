/* ==========================================================================
   TrajLens API & SSE Streaming Module (renderer/modules/api.js)
   Handles Electron IPC / meta-token discovery, JSON REST calls, and
   fetch() + ReadableStream SSE parsing with X-TrajLens-Token auth.
   ========================================================================== */
(function (global) {
  "use strict";

  const NS = global.TrajLens || (global.TrajLens = {});

  let apiBase = global.location && global.location.protocol === "file:"
    ? "http://127.0.0.1:8765"
    : (global.location ? global.location.origin : "http://127.0.0.1:8765");
  let apiToken = "";

  function apiHeaders(extra) {
    return apiToken
      ? Object.assign({}, extra || {}, { "X-TrajLens-Token": apiToken })
      : Object.assign({}, extra || {});
  }

  async function initApi() {
    if (global.electronAPI && typeof global.electronAPI.getBackendUrl === "function") {
      try {
        const base = await global.electronAPI.getBackendUrl();
        if (base) apiBase = base;
        if (typeof global.electronAPI.getApiToken === "function") {
          apiToken = (await global.electronAPI.getApiToken()) || "";
        }
        return { base: apiBase, token: apiToken };
      } catch (_e) {
        /* fall through to meta token */
      }
    }
    const meta = global.document ? global.document.querySelector('meta[name="trajlens-api-token"]') : null;
    apiToken = meta ? (meta.getAttribute("content") || "") : "";
    return { base: apiBase, token: apiToken };
  }

  async function apiGet(path) {
    const res = await fetch(`${apiBase}${path}`, {
      cache: "no-store",
      headers: apiHeaders(),
    });
    if (!res.ok) throw new Error(`接口返回 HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body) {
    const res = await fetch(`${apiBase}${path}`, {
      method: "POST",
      cache: "no-store",
      headers: apiHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body || {}),
    });
    let data = null;
    try { data = await res.json(); } catch (_e) { data = null; }
    if (!res.ok) {
      const err = new Error((data && data.error) || `接口返回 HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data || {};
  }

  function dispatchSseFrame(rawFrame, callbacks) {
    if (!rawFrame || !rawFrame.trim()) return;
    let eventName = "message";
    const dataLines = [];
    const lines = rawFrame.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim() || "message";
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (!dataLines.length) return;
    const rawData = dataLines.join("\n");
    let parsed = rawData;
    try { parsed = JSON.parse(rawData); } catch (_e) { /* keep raw string */ }

    if (eventName === "start" && typeof callbacks.onStart === "function") callbacks.onStart(parsed);
    else if (eventName === "progress" && typeof callbacks.onProgress === "function") callbacks.onProgress(parsed);
    else if (eventName === "done" && typeof callbacks.onDone === "function") callbacks.onDone(parsed);
    else if (eventName === "error" && typeof callbacks.onError === "function") callbacks.onError(parsed);
    if (typeof callbacks.onEvent === "function") callbacks.onEvent(eventName, parsed);
  }

  async function apiStream(path, body, options) {
    const opts = options || {};
    let donePayload = null;
    let errorPayload = null;
    const callbacks = {
      onStart: opts.onStart,
      onProgress: opts.onProgress,
      onDone: (d) => { donePayload = d; if (typeof opts.onDone === "function") opts.onDone(d); },
      onError: (e) => { errorPayload = e; if (typeof opts.onError === "function") opts.onError(e); },
      onEvent: opts.onEvent,
    };

    try {
      const res = await fetch(`${apiBase}${path}`, {
        method: "POST",
        cache: "no-store",
        headers: apiHeaders({
          "Content-Type": "application/json",
          "Accept": "text/event-stream",
        }),
        body: JSON.stringify(body || {}),
        signal: opts.signal,
      });

      const contentType = (res.headers.get("Content-Type") || "").toLowerCase();
      if (!res.ok) {
        let errData = null;
        try { errData = await res.json(); } catch (_e) { errData = null; }
        const err = new Error((errData && errData.error) || `接口返回 HTTP ${res.status}`);
        err.status = res.status;
        err.data = errData;
        throw err;
      }

      if (!contentType.includes("text/event-stream") || !res.body || typeof res.body.getReader !== "function") {
        const json = await res.json();
        callbacks.onDone(json);
        return { ok: true, data: json };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, "\n");
        let sepIdx = buffer.indexOf("\n\n");
        while (sepIdx !== -1) {
          const frame = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          dispatchSseFrame(frame, callbacks);
          sepIdx = buffer.indexOf("\n\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        dispatchSseFrame(buffer, callbacks);
      }

      if (errorPayload) {
        const msg = typeof errorPayload === "object" ? (errorPayload.error || "流式执行失败") : String(errorPayload);
        const err = new Error(msg);
        if (typeof errorPayload === "object" && errorPayload.status) err.status = errorPayload.status;
        err.data = errorPayload;
        throw err;
      }
      return { ok: true, data: donePayload };
    } catch (err) {
      if (err && err.name === "AbortError") {
        return { aborted: true };
      }
      throw err;
    }
  }

  NS.api = {
    initApi,
    getBase: () => apiBase,
    getToken: () => apiToken,
    apiHeaders,
    apiGet,
    apiPost,
    apiStream,
  };
})(window);
