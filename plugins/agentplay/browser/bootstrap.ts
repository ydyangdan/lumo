import { gzipSync } from "fflate";
import { withDeadline } from "./deadline.ts";

class AnalysisWorkerError extends Error {}

// All analysis executes in this isolated worker; only permissioned RPC crosses
// the host boundary. No local server, subprocess, or downloaded runtime.
export function install(
  workerSource,
  assets: any = {},
  { requestTimeoutMs = 20000, bridgeTimeoutMs = 15000 }: any = {},
) {
  let sequence = 0;
  let workerReady: Promise<Worker> | undefined;
  const pending = new Map<any, any>();
  const engineError = () => new AnalysisWorkerError("分析引擎加载失败，请重新打开插件");

  function startWorker() {
    return new Promise<Worker>((resolve, reject) => {
      const url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
      let worker: Worker;
      try {
        worker = new Worker(url);
      } catch {
        URL.revokeObjectURL(url);
        reject(engineError());
        return;
      }
      let ready = false;
      let stopped = false;
      let progressTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(startupTimer);
        clearTimeout(progressTimer);
        worker.terminate();
        URL.revokeObjectURL(url);
        const error = engineError();
        if (ready) {
          workerReady = undefined;
          for (const request of pending.values()) request.reject(error);
        } else {
          reject(error);
        }
      };
      const startupTimer = setTimeout(stop, Math.min(requestTimeoutMs, 5000));
      worker.onerror = (event) => {
        // WebKit can forward an opaque Worker load error to the plugin host,
        // which closes the panel. Handle it as an analysis failure instead.
        event.preventDefault();
        stop();
      };
      worker.onmessageerror = stop;
      worker.onmessage = async ({ data }) => {
        if (stopped) return;
        if (data.ready) {
          ready = true;
          clearTimeout(startupTimer);
          URL.revokeObjectURL(url);
          resolve(worker);
          return;
        }
        if (data.progress) {
          if (!progressTimer)
            progressTimer = setTimeout(() => {
              progressTimer = undefined;
              window.dispatchEvent(new Event("lumo:analysis-progress"));
            }, 100);
          return;
        }
        if (data.bridge) {
          const reply = { bridge: true, id: data.id, value: undefined, error: undefined };
          try {
            reply.value = await withDeadline(
              window.lumo.invoke(data.method, data.args),
              bridgeTimeoutMs,
              "客户端数据读取超时，请重试",
            );
          } catch (error) {
            reply.error = String(error.message || error);
          }
          if (!stopped) worker.postMessage(reply);
          return;
        }
        const request = pending.get(data.id);
        if (request) {
          if (data.error) request.reject(Error(data.error));
          else request.resolve(data.value);
        }
      };
    });
  }

  function getWorker() {
    // Retry only before a Worker has accepted any requests.
    return (workerReady ??= startWorker()
      .catch(() => startWorker())
      .catch((error) => {
        workerReady = undefined;
        throw error;
      }));
  }

  const request = (path, method, body, signal) =>
    new Promise<any>((resolve, reject) => {
      const id = ++sequence;
      let timer: ReturnType<typeof setTimeout> | undefined = undefined;
      const finish = (callback, value) => {
        clearTimeout(timer);
        pending.delete(id);
        signal?.removeEventListener("abort", abort);
        callback(value);
      };
      const abort = () => finish(reject, new DOMException("操作已取消", "AbortError"));
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      pending.set(id, {
        resolve: (value) => finish(resolve, value),
        reject: (error) => finish(reject, error),
      });
      timer = setTimeout(
        () => finish(reject, Error("分析请求超时，请重新加载统计；配置操作请先核对结果")),
        requestTimeoutMs,
      );
      void getWorker()
        .then((worker) => {
          if (pending.has(id)) worker.postMessage({ id, path, method, body });
        })
        .catch((error) => finish(reject, error));
    });
  window.fetch = async (input, options: any = {}) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = raw.startsWith("/") ? raw : new URL(raw, document.baseURI).pathname;
    const asset = assets[path];
    if (asset !== undefined)
      return new Response(JSON.stringify(asset), {
        headers: { "content-type": "application/json" },
      });
    if (!path.startsWith("/api/")) throw Error("插件不允许发起外部网络请求");
    try {
      const value = await request(
        path,
        options.method || "GET",
        options.body ? JSON.parse(options.body) : {},
        options.signal,
      );
      if (path.startsWith("/api/prompt-image?"))
        return new Response(
          Uint8Array.from(atob(value.base64), (c) => c.charCodeAt(0)),
          { headers: { "content-type": value.mediaType } },
        );
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      if (
        path.startsWith("/api/lumo/export") &&
        new URL(path, "https://plugin.invalid").searchParams.get("format") === "gzip"
      ) {
        return new Response(gzipSync(bytes), {
          headers: { "content-type": "application/gzip" },
        });
      }
      return new Response(bytes, {
        headers: { "content-type": "application/json" },
      });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      const unavailable = error instanceof AnalysisWorkerError;
      return new Response(
        JSON.stringify({
          error: error.message,
          code: unavailable ? "analysis_engine_unavailable" : "analysis_error",
        }),
        {
          status: unavailable ? 503 : 400,
          headers: { "content-type": "application/json" },
        },
      );
    }
  };
}
