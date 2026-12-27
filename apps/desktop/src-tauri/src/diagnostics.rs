//! Deliberately metadata-only diagnostics: never record invocation arguments, prompts or errors' text.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};
const DAY: u64 = 86_400_000;
const LIMIT: usize = 512 * 1024;
const SEGMENT_LIMIT: u64 = 2 * 1024 * 1024;
#[derive(Clone)]
pub struct Diagnostics {
    root: PathBuf,
    segment: Arc<Mutex<Option<(u64, PathBuf)>>>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Event {
    pub event: String,
    pub operation: String,
    pub duration: u32,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Logs {
    filename: String,
    pub text: String,
    pub start: u64,
    pub end: u64,
    entries: usize,
    bytes: usize,
    pub truncated: bool,
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
impl Diagnostics {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root: root.join("logs"),
            segment: Arc::new(Mutex::new(None)),
        }
    }
    pub fn phase(&self, operation: &str, started: std::time::Instant) {
        self.outcome(operation, started, true);
    }
    pub(crate) fn clear(&self, report: &mut crate::storage_maintenance::Report) -> Result<(), String> {
        let mut segment = self.segment.lock().map_err(|_| "日志忙碌")?;
        crate::storage_cleanup::clear_files(&self.root, |path| {
            path.extension().is_none_or(|ext| ext != "jsonl")
        }, report);
        *segment = None;
        Ok(())
    }
    pub fn outcome(&self, operation: &str, started: std::time::Instant, success: bool) {
        self.duration(operation, started.elapsed(), success);
    }
    pub(crate) fn duration(&self, operation: &str, elapsed: std::time::Duration, success: bool) {
        let _ = self.append(Event {
            event: if success { "native_ok" } else { "native_error" }.into(),
            operation: operation.into(),
            duration: elapsed.as_millis().min(u32::MAX as u128) as u32,
        });
    }
    fn append(&self, event: Event) -> Result<(), String> {
        if !matches!(
            event.event.as_str(),
            "app_start" | "native_ok" | "native_error" | "frontend_error" | "unhandled_rejection"
        ) || event.operation.len() > 64
            || !event
                .operation
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b == b'_')
        {
            return Err("诊断事件无效".into());
        }
        let mut segment = self.segment.lock().map_err(|_| "日志忙碌")?;
        let time = now();
        let day = time / DAY;
        let new_day = segment
            .as_ref()
            .is_none_or(|(previous, _)| *previous != day);
        if new_day {
            fs::create_dir_all(&self.root).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&self.root, fs::Permissions::from_mode(0o700))
                    .map_err(|e| e.to_string())?;
            }
            for entry in fs::read_dir(&self.root)
                .map_err(|e| e.to_string())?
                .flatten()
            {
                if let Some(old) = entry
                    .file_name()
                    .to_str()
                    .and_then(|s| s.strip_suffix(".jsonl"))
                    .and_then(|s| {
                        s.parse::<u64>().ok().or_else(|| {
                            let (day, segment) = s.split_once('-')?;
                            segment.parse::<u64>().ok()?;
                            day.parse::<u64>().ok()
                        })
                    })
                {
                    if old.saturating_add(7) <= day {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
        }
        if new_day
            || segment.as_ref().is_some_and(|(_, path)| {
                !fs::metadata(path).is_ok_and(|meta| meta.len() < SEGMENT_LIMIT)
            })
        {
            *segment = Some((
                day,
                crate::storage_maintenance::diagnostic_segment(&self.root, day, SEGMENT_LIMIT),
            ));
        }
        let (_, path) = segment.as_ref().expect("diagnostic segment selected");
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(path).map_err(|e| {
            *segment = None;
            e.to_string()
        })?;
        let line = format!(
            "{}\n",
            json!({"timestamp":time,"event":event.event,"operation":event.operation,"durationMs":event.duration,"version":env!("CARGO_PKG_VERSION"),"platform":std::env::consts::OS})
        );
        file.write_all(line.as_bytes()).map_err(|e| e.to_string())
    }
    fn collect(&self, start: u64, end: u64) -> Result<Logs, String> {
        if start > end || end > now() + 60000 || end - start > 7 * DAY {
            return Err("请选择有效的日志时间范围（最多 7 天）".into());
        }
        let _guard = self.segment.lock().map_err(|_| "日志忙碌")?;
        let mut lines: VecDeque<String> = VecDeque::new();
        let mut bytes = 0;
        let mut truncated = start / DAY + 6 < now() / DAY;
        for day in start / DAY..=end / DAY {
            for path in crate::storage_maintenance::diagnostic_files(&self.root, day) {
                if fs::metadata(&path)
                    .map(|m| m.len() >= SEGMENT_LIMIT)
                    .unwrap_or(false)
                {
                    truncated = true;
                }
                let Ok(file) = fs::File::open(path) else {
                    continue;
                };
                for line in BufReader::new(file).lines().map_while(Result::ok) {
                    let Ok(v) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if let Some(t) = v["timestamp"].as_u64() {
                        if t >= start && t <= end {
                            // Rebuild from the known schema even if a log file was manually modified.
                            let Some(event) = v["event"].as_str() else {
                                continue;
                            };
                            if !matches!(
                                event,
                                "app_start"
                                    | "native_ok"
                                    | "native_error"
                                    | "frontend_error"
                                    | "unhandled_rejection"
                            ) {
                                continue;
                            }
                            let operation = v["operation"].as_str().unwrap_or("");
                            if operation.len() > 64
                                || !operation
                                    .bytes()
                                    .all(|b| b.is_ascii_lowercase() || b == b'_')
                            {
                                continue;
                            }
                            // SemVer suffixes and invalid platform names can contain private text.
                            let version = v["version"]
                                .as_str()
                                .filter(|value| value.len() <= 64)
                                .and_then(|value| semver::Version::parse(value).ok())
                                .map(|version| {
                                    format!("{}.{}.{}", version.major, version.minor, version.patch)
                                })
                                .unwrap_or_else(|| "unknown".to_owned());
                            let platform = match v["platform"].as_str() {
                                Some(
                                    value @ ("macos" | "windows" | "linux" | "android" | "ios"),
                                ) => value,
                                _ => "unknown",
                            };
                            let safe = json!({
                                "timestamp": t,
                                "event": event,
                                "operation": operation,
                                "durationMs": v["durationMs"].as_u64().unwrap_or(0),
                                "version": version,
                                "platform": platform,
                            });
                            let line = format!("{safe}\n");
                            bytes += line.len();
                            lines.push_back(line);
                            while bytes > LIMIT {
                                if let Some(line) = lines.pop_front() {
                                    bytes -= line.len();
                                    truncated = true;
                                }
                            }
                        }
                    }
                }
            }
        }
        let entries = lines.len();
        let text = lines.into_iter().collect::<String>();
        Ok(Logs {
            filename: format!("lumo-diagnostics-{start}-{end}.jsonl"),
            text,
            start,
            end,
            entries,
            bytes,
            truncated,
        })
    }
    pub fn startup(&self) {
        let _ = self.append(Event {
            event: "app_start".into(),
            operation: "startup".into(),
            duration: 0,
        });
    }
}
#[tauri::command]
pub async fn client_log(app: AppHandle, event: Event) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Diagnostics>().append(event))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn collect_client_logs(app: AppHandle, start: u64, end: u64) -> Result<Logs, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Diagnostics>().collect(start, end))
        .await
        .map_err(|e| e.to_string())?
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Draft {
    id: String,
    #[serde(default)]
    description: String,
    start: u64,
    end: u64,
    include_logs: bool,
    images: Vec<Picture>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Picture {
    name: String,
    mime: String,
    data: String,
}
#[tauri::command]
pub async fn submit_feedback(
    state: State<'_, Diagnostics>,
    server: String,
    draft: Draft,
) -> Result<Value, String> {
    send_feedback(&state, server, draft).await
}
async fn send_feedback(state: &Diagnostics, server: String, draft: Draft) -> Result<Value, String> {
    let url = reqwest::Url::parse(&server).map_err(|_| "服务地址无效")?;
    if (url.scheme() != "https"
        && !(url.scheme() == "http"
            && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))))
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("服务地址需要 HTTPS".into());
    }
    if uuid::Uuid::parse_str(&draft.id).is_err()
        || draft.images.len() > 5
        || draft.images.iter().any(|i| {
            i.data.len() > 2800000
                || i.name.len() > 640
                || !matches!(i.mime.as_str(), "image/png" | "image/jpeg" | "image/webp")
        })
    {
        return Err("反馈内容无效或图片过大".into());
    }
    let (log_text, log_start, log_end, truncated) = if draft.include_logs {
        let logs = state.collect(draft.start, draft.end)?;
        (logs.text, logs.start, logs.end, logs.truncated)
    } else {
        (String::new(), 0, 0, false)
    };
    let platform = match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        _ => "linux",
    };
    let payload = json!({
        "id": draft.id,
        "description": draft.description,
        "version": env!("CARGO_PKG_VERSION"),
        "platform": platform,
        "logs": {
            "text": log_text,
            "start": log_start,
            "end": log_end,
            "truncated": truncated,
        },
        "images": draft.images,
    });
    let encoded = serde_json::to_vec(&payload).map_err(|_| "反馈编码失败")?;
    if encoded.len() > 8 * 1024 * 1024 {
        return Err("反馈内容过大，请缩短说明或减少图片".into());
    }
    let mut response = crate::network::builder(&url)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "网络初始化失败")?
        .post(url.join("/v1/feedback").map_err(|_| "服务地址无效")?)
        .header("X-Lumo-Client", "desktop")
        .header("Content-Type", "application/json")
        .body(encoded)
        .timeout(std::time::Duration::from_secs(45))
        .send()
        .await
        .map_err(|_| "无法提交反馈，请检查网络后重试（填写内容已保留）")?;
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取服务响应失败")? {
        if bytes.len() + chunk.len() > 65536 {
            return Err("服务响应过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let result: Value = serde_json::from_slice(&bytes).map_err(|_| "服务响应无效")?;
    if !status.is_success() {
        return Err(result["error"]
            .as_str()
            .unwrap_or("反馈提交失败，请稍后重试")
            .into());
    }
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn maintenance_removes_expired_segments_and_preserves_unrelated_files() {
        let root = std::env::temp_dir().join(format!("lumo-logs-{}", uuid::Uuid::new_v4()));
        let log = Diagnostics::new(root.clone());
        fs::create_dir_all(&log.root).unwrap();
        let day = now() / DAY;
        let old = day - 8;
        for name in [
            format!("{old}.jsonl"),
            format!("{old}-1.jsonl"),
            format!("{day}-1.jsonl"),
            format!("{old}-notes.jsonl"),
        ] {
            fs::write(log.root.join(name), "").unwrap();
        }
        log.startup();
        assert!(!log.root.join(format!("{old}.jsonl")).exists());
        assert!(!log.root.join(format!("{old}-1.jsonl")).exists());
        assert!(log.root.join(format!("{day}-1.jsonl")).exists());
        assert!(log.root.join(format!("{old}-notes.jsonl")).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn append_recovers_after_the_log_directory_is_removed() {
        let root = std::env::temp_dir().join(format!("lumo-logs-{}", uuid::Uuid::new_v4()));
        let log = Diagnostics::new(root.clone());
        log.startup();
        fs::remove_dir_all(&log.root).unwrap();
        assert!(log
            .append(Event {
                event: "app_start".into(),
                operation: "startup".into(),
                duration: 0
            })
            .is_err());
        log.append(Event {
            event: "app_start".into(),
            operation: "startup".into(),
            duration: 0,
        })
        .unwrap();
        let time = now();
        assert_eq!(log.collect(time - 1000, time).unwrap().entries, 1);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn collection_filters_ranges_and_excludes_unknown_fields() {
        let root = std::env::temp_dir().join(format!("lumo-logs-{}", uuid::Uuid::new_v4()));
        let log = Diagnostics::new(root.clone());
        log.startup();
        let time = now();
        let file = log.root.join(format!("{}.jsonl", time / DAY));
        let mut f = OpenOptions::new().append(true).open(file).unwrap();
        writeln!(f,"{}",json!({"timestamp":time,"event":"native_error","operation":"save_state","prompt":"secret","durationMs":12})).unwrap();
        let got = log.collect(time - 1000, time + 100).unwrap();
        assert_eq!(got.entries, 2);
        assert!(!got.text.contains("secret"));
        assert!(!got.text.contains("prompt"));
        assert_eq!(log.collect(time + 200, time + 300).unwrap().entries, 0);
        assert!(log.collect(time, time - 1).is_err());
        assert!(log.collect(0, time).is_err());
        assert!(log
            .append(Event {
                event: "unknown".into(),
                operation: "api_key".into(),
                duration: 0
            })
            .is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn collection_preserves_recorded_release_metadata() {
        let root = std::env::temp_dir().join(format!("lumo-logs-{}", uuid::Uuid::new_v4()));
        let log = Diagnostics::new(root.clone());
        fs::create_dir_all(&log.root).unwrap();
        let time = now();
        let file = log.root.join(format!("{}.jsonl", time / DAY));
        let mut file = fs::File::create(file).unwrap();
        for (version, platform) in [
            ("0.1.57", "windows"),
            ("0.1.58+private-build", "macos"),
            ("invalid-version", "private-platform"),
        ] {
            writeln!(
                file,
                "{}",
                json!({
                    "timestamp": time,
                    "event": "app_start",
                    "operation": "startup",
                    "version": version,
                    "platform": platform,
                })
            )
            .unwrap();
        }

        let logs = log.collect(time, time).unwrap();
        let rows: Vec<Value> = logs
            .text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["version"], "0.1.57");
        assert_eq!(rows[0]["platform"], "windows");
        assert_eq!(rows[1]["version"], "0.1.58");
        assert_eq!(rows[1]["platform"], "macos");
        assert_eq!(rows[2]["version"], "unknown");
        assert_eq!(rows[2]["platform"], "unknown");
        fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn native_submission_posts_selected_metadata_logs_without_private_arguments() {
        let root = std::env::temp_dir().join(format!("lumo-feedback-{}", uuid::Uuid::new_v4()));
        let log = Diagnostics::new(root.clone());
        log.startup();
        let (tx, mut rx) = tokio::sync::mpsc::channel::<Value>(2);
        let app = axum::Router::new().route(
            "/v1/feedback",
            axum::routing::post(
                move |headers: axum::http::HeaderMap, axum::Json(v): axum::Json<Value>| {
                    let tx = tx.clone();
                    async move {
                        assert_eq!(headers.get("x-lumo-client").unwrap(), "desktop");
                        let id = v["id"].clone();
                        tx.send(v).await.unwrap();
                        axum::Json(json!({"id":id}))
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let job = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        for (include_logs, description) in [
            (true, Some("native feedback smoke test".into())),
            (false, None),
            (false, Some("短".into())),
            (false, Some("长".repeat(10001))),
        ] {
            let time = now();
            let start = if include_logs { time - 60000 } else { time + 1 };
            let mut request = json!({
                "id": uuid::Uuid::new_v4().to_string(),
                "start": start,
                "end": time,
                "includeLogs": include_logs,
                "images": [],
            });
            if let Some(description) = &description {
                request["description"] = json!(description);
            }
            let draft = serde_json::from_value::<Draft>(request).unwrap();
            assert!(send_feedback(&log, format!("http://{addr}"), draft)
                .await
                .is_ok());
            let payload = rx.recv().await.unwrap();
            assert_eq!(payload["description"], description.unwrap_or_default());
            assert_eq!(
                payload["logs"]["text"].as_str().unwrap().is_empty(),
                !include_logs
            );
            assert_eq!(
                payload["logs"]["start"],
                if include_logs { start } else { 0 }
            );
            assert_eq!(payload["logs"]["end"], if include_logs { time } else { 0 });
            assert_eq!(payload["logs"]["truncated"], false);
            assert!(payload.get("workspace").is_none());
        }
        job.abort();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn collection_is_bounded_and_retains_recent_entries() {
        let root = std::env::temp_dir().join(format!("lumo-logs-{}", uuid::Uuid::new_v4()));
        let log = Diagnostics::new(root.clone());
        for _ in 0..8000 {
            log.startup();
        }
        let time = now();
        let got = log.collect(time - 60000, time).unwrap();
        assert!(got.truncated);
        assert!(got.bytes <= LIMIT);
        assert!(got.entries > 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cached_segment_rolls_at_the_size_limit_and_restarts_after_clear() {
        let root = std::env::temp_dir().join(format!("lumo-logs-{}", uuid::Uuid::new_v4()));
        let log = Diagnostics::new(root.clone());
        let day = now() / DAY;
        log.startup();
        let first = log.root.join(format!("{day}.jsonl"));
        OpenOptions::new()
            .write(true)
            .open(&first)
            .unwrap()
            .set_len(SEGMENT_LIMIT)
            .unwrap();
        log.startup();
        log.startup();
        let second = log.root.join(format!("{day}-1.jsonl"));
        let lines = fs::read_to_string(&second).unwrap();
        assert_eq!(lines.lines().count(), 2);
        for line in lines.lines() {
            assert_eq!(
                serde_json::from_str::<Value>(line).unwrap()["operation"],
                "startup"
            );
        }
        let mut report = crate::storage_maintenance::Report::default();
        log.clear(&mut report).unwrap();
        log.startup();
        assert!(first.is_file());
        assert!(!second.exists());
        fs::remove_dir_all(root).unwrap();
    }
}
