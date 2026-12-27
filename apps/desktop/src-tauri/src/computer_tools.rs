//! Typed, permission-bound native app tools. Desktop automation never evaluates agent scripts.
#[cfg(target_os = "macos")]
mod acting;
#[cfg(target_os = "macos")]
mod background;
#[cfg(target_os = "macos")]
mod capture_scope;
#[cfg(target_os = "macos")]
pub(crate) use capture_scope::secure_input;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
mod permissions;
mod scheduling;
#[cfg(target_os = "macos")]
mod screenshot;
#[cfg(target_os = "macos")]
mod secure;
pub(crate) mod skydive;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

pub(crate) const FOREGROUND_BLOCKED: &str =
    "仅后台执行不能操作当前前台应用；请将目标留在后台，或关闭此设置";
pub(crate) const FOREGROUND_CHANGED: &str =
    "仅后台执行检测到前台变化，已停止后续输入；已发出的操作可能已完成，请先读取界面，勿重放";
const NO_READABLE_WINDOW: &str =
    "辅助功能已授权，但目标应用没有返回可读取的窗口。请打开目标窗口，关闭系统弹窗后重试；部分应用不支持读取界面。";

#[derive(Clone)]
struct Snapshot {
    at: Instant,
    bundle: String,
    pid: Value,
    nodes: Vec<SnapshotTarget>,
    skydive: bool,
}
// Cache only what a later mutation must verify. Observed text values stay in
// the response and do not need another full copy in the action table.
#[derive(Clone)]
struct SnapshotTarget {
    path: Value,
    identity: Value,
    frame: Value,
}
impl SnapshotTarget {
    fn from_node(node: &Value) -> Self {
        Self {
            path: node["path"].clone(),
            identity: json!({"role":node["role"],"subrole":node["subrole"],"name":node["name"],"description":node["description"],"identifier":node["identifier"],"placeholder":node["placeholder"]}),
            frame: node["frame"].clone(),
        }
    }
}
fn number_nodes(mut nodes: Vec<Value>, token: &str) -> (Vec<Value>, Vec<SnapshotTarget>) {
    let mut targets = Vec::with_capacity(nodes.len());
    for (i, node) in nodes.iter_mut().enumerate() {
        targets.push(SnapshotTarget::from_node(node));
        node.as_object_mut().unwrap().remove("path");
        node["id"] = json!(format!("{token}:{i}"));
    }
    (nodes, targets)
}
static OPERATIONS: OnceLock<scheduling::Scheduler> = OnceLock::new();
static SNAPSHOTS: OnceLock<Mutex<HashMap<String, Snapshot>>> = OnceLock::new();
fn schemas() -> &'static Vec<Value> {
    static SCHEMAS: OnceLock<Vec<Value>> = OnceLock::new();
    SCHEMAS.get_or_init(build_schemas)
}
pub fn tools() -> Vec<Value> {
    schemas().clone()
}
fn build_schemas() -> Vec<Value> {
    let mut tools = vec![
        json!({"name":"computer_apps","description":"列出本机正在运行的桌面应用。当前支持 macOS。先查看真实应用再操作，不得猜测界面。需要会话授权。","inputSchema":{"type":"object","properties":{},"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false}}),
        json!({"name":"computer_open","description":"用已知的 macOS bundleId 后台打开已安装应用或取得运行实例，返回 PID 和实际前台状态。后续要操作界面时传 snapshot:true，在同一回执的 observation 取得最新界面和节点 id。若打开成功但观察失败，只重新读取界面。需要启用 Skydive。","inputSchema":{"type":"object","properties":{"bundleId":{"type":"string"},"snapshot":{"type":"boolean","description":"打开后读取同一进程的界面，需要 macOS 辅助功能授权"}},"required":["bundleId"],"additionalProperties":false}}),
        json!({"name":"computer_activate","description":"把已运行的指定应用切换到前台。bundleId 来自 computer_apps。","inputSchema":{"type":"object","properties":{"bundleId":{"type":"string"}},"required":["bundleId"],"additionalProperties":false}}),
        json!({"name":"computer_snapshot","description":"读取指定应用实际界面与可交互节点。返回的节点 id 仅在本次任务最近一次快照中有效，5 分钟过期；操作后重新读取。需要 macOS 辅助功能授权。","inputSchema":{"type":"object","properties":{"bundleId":{"type":"string"}},"required":["bundleId"],"additionalProperties":false}}),
        json!({"name":"computer_click","description":"点击最近 computer_snapshot 返回的界面节点。只支持真实可点击的辅助功能控件。","inputSchema":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"],"additionalProperties":false}}),
        json!({"name":"computer_fill","description":"填写最近 computer_snapshot 返回的文本控件，支持中文。不能填写密码框。","inputSchema":{"type":"object","properties":{"id":{"type":"string"},"text":{"type":"string","maxLength":20000}},"required":["id","text"],"additionalProperties":false}}),
        json!({"name":"computer_key","description":"向指定应用发送快捷键。key: enter/tab/escape/backspace/delete/left/right/up/down/space/home/end/pageup/pagedown 或单个英文字母数字；modifiers 可选 command/control/option/shift。","inputSchema":{"type":"object","properties":{"bundleId":{"type":"string"},"key":{"type":"string"},"modifiers":{"type":"array","items":{"type":"string","enum":["command","control","option","shift"]},"maxItems":4}},"required":["bundleId","key"],"additionalProperties":false}}),
        json!({"name":"computer_screenshot","description":"传 bundleId 时只捕获该应用在主屏上的普通窗口，需 Skydive 和 macOS 14+。省略则读取主屏，严格后台模式要求指定应用。需要会话批准、屏幕录制与辅助功能授权；会遮罩可识别的密码区域。","inputSchema":{"type":"object","properties":{"bundleId":{"type":"string"}},"additionalProperties":false}}),
    ];
    tools.push(json!({"name":"computer_batch","description":"按顺序执行最多 16 步。click 使用 id，fill 使用 id 和 text，key 使用 bundleId 和 key，activate 使用 bundleId。节点 id 来自最近的快照，已包含所属应用。每步重新核验；失败时停止并返回 completed 与 failedIndex。snapshotBundleId 可在操作后读取界面。", "inputSchema":{"type":"object","properties":{"steps":{"type":"array","minItems":1,"maxItems":16,"items":{"type":"object","properties":{"action":{"type":"string","enum":["click","fill","key","activate"]},"id":{"type":"string","description":"click 或 fill 的界面节点 ID"},"text":{"type":"string","maxLength":20000,"description":"仅用于 fill"},"bundleId":{"type":"string","description":"key 和 activate 必填；click 和 fill 的应用由节点 id 确定"},"key":{"type":"string"},"modifiers":{"type":"array","maxItems":4,"items":{"type":"string","enum":["command","control","option","shift"]}}},"required":["action"],"additionalProperties":false}},"snapshotBundleId":{"type":"string"}},"required":["steps"],"additionalProperties":false}}));
    for tool in &mut tools {
        if !matches!(
            tool["name"].as_str(),
            Some("computer_batch" | "computer_screenshot" | "computer_open")
        ) {
            tool["inputSchema"]["properties"]["backend"] = json!({"type":"string","enum":["auto","computer-use"],"description":"默认 auto：Skydive 插件启用时优先原生后台执行。后台操作不兼容时可显式使用 computer-use 前台兜底，先读取界面确认状态，勿重放结果不确定的操作。"});
        }
    }
    if !cfg!(target_os = "macos") {
        tools.clear();
    }
    tools
}
#[cfg(target_os = "macos")]
async fn script(request: &Value) -> Result<Value, String> {
    use tokio::process::Command;
    let output = tokio::time::timeout(
        Duration::from_secs(20),
        Command::new("/usr/bin/osascript")
            .args([
                "-l",
                "JavaScript",
                "-e",
                include_str!(concat!(env!("OUT_DIR"), "/computer_tools/macos.js")),
                &request.to_string(),
            ])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "读取应用界面超时，请关闭系统弹窗或检查辅助功能权限后重试")?
    .map_err(|_| "无法启动系统应用操作接口")?;
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr);
        if message.contains("-1743") {
            return Err("macOS 拒绝了 Apple Events 自动化请求，请在系统设置 → 隐私与安全性 → 自动化中允许当前运行的 Lumo。".into());
        }
        return Err(format!(
            "应用操作失败：{}",
            message.chars().take(800).collect::<String>()
        ));
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "应用没有返回有效的界面数据".into())
}
#[cfg(not(target_os = "macos"))]
async fn script(_request: &Value) -> Result<Value, String> {
    Err("当前系统暂不支持内置桌面应用自动化，请使用已配置的电脑操作 MCP。".into())
}
fn installed(app: &AppHandle) -> bool {
    let hub = app.state::<crate::Hub>();
    skydive::enabled_at(&hub.file)
}

pub(crate) async fn resolve_skydive_application(app: &AppHandle, name: String) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let (send, receive) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let _ = send.send(skydive::resolve_application(&name));
        }).ok()?;
        tokio::time::timeout(Duration::from_millis(500), receive).await.ok()?.ok()?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, name);
        None
    }
}

pub(crate) fn skydive_background_only(file: &std::path::Path) -> Result<bool, String> {
    let policy = skydive::policy_at(file)?;
    if !policy.enabled {
        return Err("Skydive 插件已停用".into());
    }
    Ok(policy.background_only)
}

async fn observe_opened<F>(mut read: impl FnMut() -> F) -> Result<Value, String>
where
    F: std::future::Future<Output = Result<Value, String>>,
{
    let mut observation = read().await;
    for interval in [80, 160, 240] {
        // LaunchServices can return a process before it has an AX window.
        // Keep the PID and only repeat the observation.
        if observation.as_ref().err().map(String::as_str) != Some(NO_READABLE_WINDOW) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(interval)).await;
        observation = read().await;
    }
    observation
}

// Freefall 2c67a77: loginwindow can handle session chords even when events
// target a PID. This API sends complete app-scoped chords, not held keys.
fn validate_key_chord(args: &Value) -> Result<(), String> {
    let key = args["key"].as_str().unwrap_or("").to_ascii_lowercase();
    let mut mask = 0u8;
    for modifier in args["modifiers"].as_array().into_iter().flatten() {
        mask |= match modifier.as_str() {
            Some("command") => 1,
            Some("control") => 2,
            Some("option") => 4,
            Some("shift") => 8,
            _ => 0,
        };
    }
    let session = matches!((key.as_str(), mask), ("q", 3 | 9 | 13) | ("escape", 5 | 13));
    if session {
        return Err("不会向应用发送锁屏、注销或强制退出系统快捷键".into());
    }
    let app_only = matches!(
        (key.as_str(), mask),
        ("space", 1 | 5) | ("tab", 1 | 9) | ("d", 5) | ("3" | "4" | "5", 9 | 11)
    );
    if app_only {
        return Err("指定应用的快捷键不能触发系统应用切换、搜索、Dock 或屏幕截图".into());
    }
    Ok(())
}
pub async fn dispatch(
    app: &AppHandle,
    run: Arc<crate::engine::Process>,
    method: &str,
    args: &Value,
) -> Result<Value, String> {
    #[cfg(not(target_os = "macos"))]
    if method.starts_with("computer_") {
        return Err("Skydive 原生桌面操作目前仅支持 macOS".into());
    }
    let scheduler = OPERATIONS.get_or_init(Default::default);
    let spec = schemas()
        .iter()
        .find(|t| t["name"] == method)
        .ok_or("未知电脑工具")?;
    crate::plugin_tools::validate_input(&spec["inputSchema"], args, 0)?;
    if method == "computer_key" {
        validate_key_chord(args)?;
    }
    let policy_file = app.state::<crate::Hub>().file.clone();
    let policy = skydive::policy_at(&policy_file)?;
    let background_front = Arc::new(Mutex::new(None));
    policy.preflight(method, args)?;
    if method != "computer_batch" {
        let started = Instant::now();
        authorize(&run, method, args).await?;
        let authorization_ms = started.elapsed().as_secs_f64() * 1000.0;
        let observation =
            if method == "computer_snapshot" && policy.enabled && args["backend"] != "computer-use"
            {
                args["bundleId"]
                    .as_str()
                    .map(|bundle| (run.request.run_id.as_str(), bundle))
            } else {
                None
            };
        let queued = Instant::now();
        let permit = Arc::new(scheduler.acquire(observation).await?);
        let queue_ms = queued.elapsed().as_secs_f64() * 1000.0;
        policy.recheck(&policy_file)?;
        #[cfg(target_os = "macos")]
        let _acting = if [
            "computer_activate",
            "computer_open",
            "computer_click",
            "computer_fill",
            "computer_key",
        ]
        .contains(&method)
        {
            Some(acting::claim(&run)?)
        } else {
            None
        };
        #[cfg(not(target_os = "macos"))]
        let _acting = None;
        let mut result = dispatch_one(
            app,
            run.clone(),
            method,
            args,
            false,
            _acting,
            &permit,
            &policy,
            background_front.clone(),
        )
        .await?;
        if method == "computer_open" && args["snapshot"] == true {
            let target = json!({"bundleId":args["bundleId"],"pid":result["app"]["pid"]});
            let observation = observe_opened(|| {
                dispatch_one(
                    app,
                    run.clone(),
                    "computer_snapshot",
                    &target,
                    false,
                    None,
                    &permit,
                    &policy,
                    background_front.clone(),
                )
            })
            .await;
            result["next"] = json!(if observation.is_ok() {
                "使用 observation 返回的节点继续操作。"
            } else {
                "应用已打开。需要界面时用 computer_snapshot 查询，勿重复打开。"
            });
            result["observation"] = observation.unwrap_or_else(|error| json!({"error":error}));
        }
        result["authorizationMs"] = json!(authorization_ms);
        result["queueWaitMs"] = json!(queue_ms);
        return Ok(result);
    }
    if !installed(app) {
        return Err("批量操作需要安装并启用 Skydive 插件；可继续使用单步 computer 工具".into());
    }
    let steps = args["steps"].as_array().ok_or("缺少 steps")?;
    // Validate every step before the first mutation; no partial execution for bad input.
    let mut validated = Vec::with_capacity(steps.len());
    for step in steps {
        let name = format!("computer_{}", step["action"].as_str().unwrap_or(""));
        let input = step_args(&run.request.run_id, step)?;
        let spec = schemas()
            .iter()
            .find(|t| t["name"] == name)
            .ok_or("批量步骤无效")?;
        crate::plugin_tools::validate_input(&spec["inputSchema"], &input, 0)?;
        if name == "computer_key" {
            validate_key_chord(&input)?;
        }
        policy.preflight(&name, &input)?;
        validated.push((name, input));
    }
    let started = Instant::now();
    authorize(&run, method, args).await?;
    let authorization_ms = started.elapsed().as_secs_f64() * 1000.0;
    let queued = Instant::now();
    let permit = Arc::new(scheduler.acquire(None).await?);
    let queue_ms = queued.elapsed().as_secs_f64() * 1000.0;
    policy.recheck(&policy_file)?;
    #[cfg(target_os = "macos")]
    let _acting = Some(acting::claim(&run)?);
    #[cfg(not(target_os = "macos"))]
    let _acting = None;
    let mut completed = Vec::new();
    let mut failure = None;
    for (index, (method, input)) in validated.iter().enumerate() {
        match dispatch_one(
            app,
            run.clone(),
            method,
            input,
            true,
            _acting.clone(),
            &permit,
            &policy,
            background_front.clone(),
        )
        .await
        {
            Ok(result) => completed.push(json!({"index":index,"result":result})),
            Err(error) => {
                failure = Some((index, error));
                break;
            }
        }
    }
    invalidate(&run.request.run_id)?;
    let observation = if let Some(bundle) = args["snapshotBundleId"].as_str() {
        match dispatch_one(
            app,
            run.clone(),
            "computer_snapshot",
            &json!({"bundleId":bundle}),
            false,
            None,
            &permit,
            &policy,
            background_front,
        )
        .await
        {
            Ok(value) => value,
            Err(error) => json!({"error":error}),
        }
    } else {
        Value::Null
    };
    Ok(
        json!({"backend":"skydive","executionMode":policy.mode(),"authorizationMs":authorization_ms,"queueWaitMs":queue_ms,"completed":completed,"ok":failure.is_none(),
        "failedIndex":failure.as_ref().map(|f|f.0),"error":failure.map(|f|f.1),"observation":observation,
        "next":"检查 completed 和最新界面；失败步骤及后续步骤未自动重试"}),
    )
}
async fn authorize(run: &crate::engine::Process, method: &str, args: &Value) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if method == "computer_screenshot" {
        return run.authorize_screen_capture().await;
    }
    run.authorize_host_operation("操作电脑应用", json!({"tool":method,"input":args}))
        .await
}
fn step_args(run_id: &str, step: &Value) -> Result<Value, String> {
    let mut args = step.clone();
    let fields = args.as_object_mut().unwrap();
    fields.remove("action");
    if matches!(step["action"].as_str(), Some("click" | "fill")) {
        if let Some(bundle) = fields.remove("bundleId") {
            let id = step["id"].as_str().ok_or("缺少界面节点 id")?;
            with_snapshot_node(run_id, id, |snapshot, _| {
                if bundle.as_str() == Some(&snapshot.bundle) {
                    Ok(())
                } else {
                    Err("批量步骤的 bundleId 与节点所属应用不一致，请重新读取界面".into())
                }
            })?;
        }
    }
    Ok(args)
}

fn with_snapshot_node<T>(
    run_id: &str,
    id: &str,
    read: impl FnOnce(&Snapshot, &SnapshotTarget) -> Result<T, String>,
) -> Result<T, String> {
    let (token, index) = id
        .rsplit_once(':')
        .ok_or("节点标识无效，请重新读取应用界面")?;
    let snapshots = SNAPSHOTS
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| "界面快照不可用")?;
    let snapshot = snapshots
        .get(&format!("{run_id}:{token}"))
        .filter(|snapshot| snapshot.at.elapsed() < Duration::from_secs(300))
        .ok_or("界面快照已失效，请重新读取应用界面")?;
    let index = index.parse::<usize>().map_err(|_| "节点编号无效")?;
    let node = snapshot.nodes.get(index).ok_or("节点不存在")?;
    read(snapshot, node)
}
fn invalidate(run: &str) -> Result<(), String> {
    SNAPSHOTS
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| "界面快照不可用")?
        .retain(|k, _| !k.starts_with(&format!("{run}:")));
    Ok(())
}
async fn dispatch_one(
    app: &AppHandle,
    run: Arc<crate::engine::Process>,
    method: &str,
    args: &Value,
    preserve: bool,
    _operation: Option<Arc<std::fs::File>>,
    _permit: &Arc<scheduling::Permit>,
    policy: &skydive::Policy,
    _background_front: Arc<Mutex<Option<i32>>>,
) -> Result<Value, String> {
    let provider_file = app.state::<crate::Hub>().file.clone();
    policy.recheck(&provider_file)?;
    policy.preflight(method, args)?;
    let started = Instant::now();
    let mut fast = args["backend"] != "computer-use";
    if !cfg!(target_os = "macos") {
        return Err("当前系统暂不支持内置桌面应用自动化".into());
    }
    let action = method.strip_prefix("computer_").ok_or("未知电脑工具")?;
    if ![
        "apps",
        "activate",
        "open",
        "snapshot",
        "click",
        "fill",
        "key",
        "screenshot",
    ]
    .contains(&action)
    {
        return Err("未知电脑工具".into());
    }
    let mut request = args.clone();
    if !request.is_object() {
        request = json!({});
    }
    request["action"] = json!(if action == "apps" { "list" } else { action });
    let key = run.request.run_id.clone();
    if ["click", "fill"].contains(&action) {
        let id = args["id"].as_str().ok_or("缺少界面节点 id")?;
        with_snapshot_node(&key, id, |snapshot, node| {
            fast = fast && snapshot.skydive;
            request["bundleId"] = json!(snapshot.bundle);
            request["pid"] = snapshot.pid.clone();
            request["path"] = node.path.clone();
            request["frame"] = node.frame.clone();
            request["identity"] = node.identity.clone();
            Ok(())
        })?;
    }
    if action != "apps" && (action != "screenshot" || request.get("bundleId").is_some()) {
        request["bundleId"]
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 255
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c))
            })
            .ok_or("应用 bundleId 无效，请使用 computer_apps 返回的标识")?;
    }
    if action == "fill"
        && args["text"]
            .as_str()
            .is_none_or(|s| s.chars().count() > 20000)
    {
        return Err("文本无效或超过 20000 字".into());
    }
    #[cfg(target_os = "macos")]
    if ["snapshot", "click", "fill", "key"].contains(&action) {
        macos::check_permission()?;
    }
    // Read committed provider state once here; do not retain an enabled decision
    // across calls. Batch steps each recheck, including after an approval wait.
    let enabled = policy.enabled;
    if preserve && !enabled {
        return Err("Skydive 插件已停用".into());
    }
    fast = fast && enabled;
    policy.route(action, fast)?;
    if *run.done.borrow() || *run.cancel.borrow() {
        return Err("任务已结束".into());
    }
    #[cfg(target_os = "macos")]
    if action == "open" {
        if !fast {
            return Err("后台打开应用需要安装并启用 Skydive".into());
        }
        return open_background(app, run, &request, policy, _operation, _permit).await;
    }
    #[cfg(target_os = "macos")]
    if action == "screenshot" {
        let bundle = request["bundleId"].as_str();
        let scope = if let Some(bundle) = bundle {
            if !fast {
                return Err("单应用截图需要安装并启用 Skydive".into());
            }
            let lookup = workspace_read(
                app,
                json!({"action":"snapshot","bundleId":bundle,"uniqueTarget":true}),
            )
            .await?;
            let pid = lookup["app"]["pid"]
                .as_i64()
                .and_then(|pid| i32::try_from(pid).ok())
                .filter(|pid| *pid > 0)
                .ok_or("无法确认截图目标进程")?;
            Some((bundle, pid))
        } else {
            None
        };
        let mut image = screenshot::screenshot(app, scope, _permit).await?;
        if let Some((bundle, pid)) = scope {
            workspace_read(
                app,
                json!({"action":"snapshot","bundleId":bundle,"pid":pid}),
            )
            .await?;
        }
        if *run.done.borrow() || *run.cancel.borrow() {
            return Err("任务已结束".into());
        }
        policy.recheck(&provider_file)?;
        image["executionMode"] = json!(policy.mode());
        return Ok(image);
    }
    let mut fallback_reason: Option<String> = None;
    let mut result;
    let workspace_started = Instant::now();
    #[cfg(target_os = "macos")]
    {
        result = if fast {
            // Interface availability is checked before any operation. Never retry a
            // failed mutation through the legacy lane: it may already have happened.
            let input = request.clone();
            let (sender, receiver) = tokio::sync::oneshot::channel();
            let executing = run.clone();
            let activation_file = app.state::<crate::Hub>().file.clone();
            let operation = _operation.clone();
            let permit = _permit.clone();
            let activation_policy = policy.clone();
            app.run_on_main_thread(move || {
                let _operation = operation;
                let _permit = permit;
                let outcome = if input["action"] == "activate" {
                    if *executing.done.borrow() || *executing.cancel.borrow() {
                        Err("任务已结束".into())
                    } else if !skydive::enabled_at(&activation_file) {
                        Err("Skydive 插件已停用".into())
                    } else {
                        activation_policy.recheck(&activation_file).and_then(|_| {
                            activation_policy.preflight("activate", &input)?;
                            skydive::workspace(&input)
                        })
                    }
                } else {
                    skydive::workspace(&input)
                };
                let _ = sender.send(outcome);
            })
            .map_err(|_| "原生应用接口调度失败")?;
            match receiver.await.map_err(|_| "原生应用接口任务中断")? {
                Ok(value) => value,
                // A refused activation has posted no AX write or keyboard event.
                // Only this definitive pre-action failure is safe to retry.
                Err(error) if action == "activate" && error == "应用无法切换到前台" => {
                    policy.recheck(&provider_file)?;
                    policy.route(action, false)?;
                    fast = false;
                    fallback_reason = Some(error);
                    script(&request).await?
                }
                Err(error) => return Err(error),
            }
        } else {
            policy.recheck(&provider_file)?;
            script(&request).await?
        };
    }
    #[cfg(not(target_os = "macos"))]
    {
        result = script(&request).await?;
    }
    #[cfg(target_os = "macos")]
    if action == "activate" || (!fast && ["click", "fill", "key"].contains(&action)) {
        // Freefall #236: an approval can move focus to a prompt. The legacy
        // driver requests activation; confirm it before forwarding any input.
        // Skydive's PID-directed background lane keeps its existing focus.
        // Activation acceptance is asynchronous. Only an explicit activation
        // may try LaunchServices after a timeout; input is never replayed.
        let pid = result["app"]["pid"].as_i64().ok_or("应用进程标识无效")?;
        let reopened = confirm_foreground(
            pid,
            request["bundleId"].clone(),
            action == "activate",
            [Duration::from_millis(500), Duration::from_secs(1)],
            |input| {
                let (sender, receiver) = tokio::sync::oneshot::channel();
                let executing = run.clone();
                let provider_file = app.state::<crate::Hub>().file.clone();
                let operation = _operation.clone();
                let permit = _permit.clone();
                let policy = policy.clone();
                async move {
                    app.run_on_main_thread(move || {
                        let _operation = operation;
                        let _permit = permit;
                        let outcome = if input["action"] == "open-activate" {
                            if *executing.done.borrow() || *executing.cancel.borrow() {
                                Err("任务已结束".into())
                            } else if fast && !skydive::enabled_at(&provider_file) {
                                Err("Skydive 插件已停用".into())
                            } else {
                                policy.recheck(&provider_file).and_then(|_| {
                                    policy.preflight("open-activate", &input)?;
                                    skydive::workspace(&input)
                                })
                            }
                        } else {
                            skydive::workspace(&input)
                        };
                        let _ = sender.send(outcome);
                    })
                    .map_err(|_| "原生应用接口调度失败")?;
                    receiver.await.map_err(|_| "原生应用接口任务中断")?
                }
            },
            || {
                if *run.done.borrow() || *run.cancel.borrow() {
                    Err("任务已结束".into())
                } else {
                    policy.recheck(&provider_file)
                }
            },
        )
        .await?;
        policy.recheck(&provider_file)?;
        result["app"]["active"] = json!(true);
        if action == "activate" {
            result["activated"] = json!(true);
        }
        if reopened {
            result["activationVia"] = json!("launch-services");
        }
    }

    request["compact"] = json!(fast);
    result["workspaceMs"] = json!(workspace_started.elapsed().as_secs_f64() * 1000.0);

    #[cfg(target_os = "macos")]
    if ["snapshot", "click", "fill", "key"].contains(&action) {
        let ax_started = Instant::now();
        let pid = result["app"]["pid"].as_i64().ok_or("应用进程标识无效")? as i32;
        let input = request.clone();
        let provider_file = app.state::<crate::Hub>().file.clone();
        let executing = run.clone();
        let operation = _operation.clone();
        let permit = _permit.clone();
        let app = app.clone();
        let policy = policy.clone();
        let outcome = tauri::async_runtime::spawn_blocking(move || {
            // Keep the OS input lease if the awaiting RPC is dropped while AX
            // finishes on this blocking thread. Cancellation still stops writes.
            let _operation = operation;
            let _permit = permit;
            if *executing.done.borrow() || *executing.cancel.borrow() {
                return Err("任务已结束".into());
            }
            policy.recheck(&provider_file)?;
            let guard = if policy.background_only
                && ["click", "fill", "key"].contains(&input["action"].as_str().unwrap_or(""))
            {
                Some(background::Guard::start(&app, pid, &_background_front)?)
            } else {
                None
            };
            let outcome = macos::execute(pid, &input, || {
                if *executing.done.borrow() || *executing.cancel.borrow() {
                    return Err("任务已结束".into());
                }
                if fast && !skydive::enabled_at(&provider_file) {
                    return Err("Skydive 插件已停用".into());
                }
                policy.recheck(&provider_file)?;
                if let Some(guard) = &guard {
                    guard.verify(&app)?;
                }
                Ok(())
            });
            if outcome.is_ok() {
                if let Some(guard) = &guard {
                    guard.verify(&app)?;
                }
                policy.recheck(&provider_file)?;
            }
            outcome
        })
        .await
        .map_err(|_| "应用操作任务中断".to_string())
        .and_then(|r| r);
        if outcome.is_err() && ["click", "fill", "key"].contains(&action) {
            invalidate(&key)?;
        }
        let Value::Object(value) = outcome? else {
            return Err("应用没有返回有效的界面数据".into());
        };
        result.as_object_mut().unwrap().extend(value);
        result["axWorkerMs"] = json!(ax_started.elapsed().as_secs_f64() * 1000.0);
    }
    if action == "snapshot" {
        let token = uuid::Uuid::new_v4().to_string();
        let nodes = result["nodes"]
            .as_array_mut()
            .map(std::mem::take)
            .ok_or("应用没有返回界面节点")?;
        let (nodes, targets) = number_nodes(nodes, &token);
        let mut map = SNAPSHOTS
            .get_or_init(Default::default)
            .lock()
            .map_err(|_| "界面快照不可用")?;
        map.retain(|k, s| {
            !k.starts_with(&format!("{key}:")) && s.at.elapsed() < Duration::from_secs(300)
        });
        if map.len() >= 128 {
            map.clear();
        }
        map.insert(
            format!("{key}:{token}"),
            Snapshot {
                at: Instant::now(),
                bundle: request["bundleId"].as_str().unwrap().into(),
                pid: result["app"]["pid"].clone(),
                nodes: targets,
                skydive: fast,
            },
        );
        result["nodes"] = Value::Array(nodes);
    }
    if !preserve && ["activate", "click", "fill", "key"].contains(&action) {
        SNAPSHOTS
            .get_or_init(Default::default)
            .lock()
            .map_err(|_| "界面快照不可用")?
            .retain(|k, _| !k.starts_with(&format!("{key}:")));
    }
    result["backend"] = json!(if fast { "skydive" } else { "computer-use" });
    result["executionMode"] = json!(policy.mode());
    if let Some(reason) = fallback_reason {
        result["fallbackReason"] = json!(reason);
    }
    result["durationMs"] = json!(started.elapsed().as_secs_f64() * 1000.0);
    Ok(result)
}

#[cfg(target_os = "macos")]
async fn workspace_read(app: &AppHandle, request: Value) -> Result<Value, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = send.send(skydive::workspace(&request));
    })
    .map_err(|_| "原生应用接口调度失败")?;
    tokio::time::timeout(Duration::from_secs(2), receive)
        .await
        .map_err(|_| "原生应用查询超时")?
        .map_err(|_| "原生应用查询中断")?
}

#[cfg(target_os = "macos")]
async fn open_background(
    app: &AppHandle,
    run: Arc<crate::engine::Process>,
    request: &Value,
    policy: &skydive::Policy,
    lease: Option<Arc<std::fs::File>>,
    permit: &Arc<scheduling::Permit>,
) -> Result<Value, String> {
    let started = Instant::now();
    let file = app.state::<crate::Hub>().file.clone();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let reply = Arc::new(Mutex::new(Some(sender)));
    let bundle = request["bundleId"]
        .as_str()
        .ok_or("缺少应用标识")?
        .to_owned();
    let policy_check = policy.clone();
    let request_bundle = bundle.clone();
    let task = run.clone();
    let file_check = file.clone();
    let permit = permit.clone();
    app.run_on_main_thread(move || {
        let finish = move |result| {
            let _ = (&lease, &permit);
            if let Some(reply) = reply.lock().ok().and_then(|mut reply| reply.take()) {
                let _ = reply.send(result);
            }
        };
        let start = || {
            if *task.done.borrow() || *task.cancel.borrow() {
                return Err("任务已结束".into());
            }
            policy_check.recheck(&file_check)?;
            let before = skydive::workspace(&json!({"action":"frontmost"}))?["frontmostPid"]
                .as_i64()
                .filter(|pid| *pid > 0)
                .ok_or("无法确认当前前台应用")?;
            skydive::open_background(&request_bundle, {
                let finish = finish.clone();
                move |result| finish(result.map(|pid| (before, pid)))
            })
        };
        if let Err(error) = start() {
            finish(Err(error));
        }
    })
    .map_err(|_| "原生应用接口调度失败")?;
    let (before, pid) = tokio::time::timeout(Duration::from_secs(8), receiver)
        .await
        .map_err(|_| "后台打开结果待核对，请先查询应用状态")?
        .map_err(|_| "后台打开结果中断，请先查询应用状态")??;
    policy.recheck(&file)?;
    let result = workspace_read(
        app,
        json!({"action":"snapshot","bundleId":bundle,"pid":pid}),
    )
    .await?;
    let after = workspace_read(app, json!({"action":"frontmost"})).await?;
    if after["frontmostPid"] != before {
        return Err("后台打开期间前台应用发生变化，目标可能已打开，请先查询应用状态".into());
    }
    if *run.done.borrow() || *run.cancel.borrow() {
        return Err("任务已结束，请先查询应用状态".into());
    }
    policy.recheck(&file)?;
    invalidate(&run.request.run_id)?;
    Ok(
        json!({"backend":"skydive","executionMode":policy.mode(),"app":result["app"],
        "opened":true,"openedKind":"app","foregroundChanged":false,
        "next":"系统已确认目标进程。请对返回的 bundleId 读取快照，应用窗口可能仍在加载，无需重复打开。",
        "durationMs":started.elapsed().as_secs_f64()*1000.0}),
    )
}

// Input and observation share foreground confirmation. Only an explicit
// activation can reopen an app; it still has to become the same original PID.
#[cfg(target_os = "macos")]
async fn confirm_foreground<F, Fut, Check>(
    pid: i64,
    bundle: Value,
    allow_reopen: bool,
    timeouts: [Duration; 2],
    mut workspace: F,
    before_probe: Check,
) -> Result<bool, String>
where
    F: FnMut(Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
    Check: Fn() -> Result<(), String>,
{
    let mut deadline = Instant::now() + timeouts[0];
    let mut reopened = false;
    loop {
        before_probe()?;
        let current = workspace(json!({"action":"frontmost"})).await?;
        if current["frontmostPid"] == pid {
            return Ok(reopened);
        }
        if Instant::now() >= deadline {
            if allow_reopen && !reopened {
                before_probe()?;
                workspace(json!({"action":"open-activate","bundleId":bundle,"pid":pid})).await?;
                reopened = true;
                deadline = Instant::now() + timeouts[1];
                continue;
            }
            return Err("激活请求已发送但前台尚未确认，请先读取应用列表；不要重放后续输入".into());
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[cfg(all(test, target_os = "macos"))]
mod activation_tests {
    use super::*;
    #[tokio::test]
    async fn accepted_but_unfocused_activation_reopens_once_and_confirms_original_pid() {
        let mut requests = Vec::new();
        let mut reopened = false;
        let result = confirm_foreground(
            7,
            json!("owned.app"),
            true,
            [Duration::ZERO; 2],
            |request| {
                requests.push(request.clone());
                if request["action"] == "open-activate" {
                    reopened = true;
                }
                let result = json!({"frontmostPid":if reopened {7} else {9}});
                std::future::ready(Ok(result))
            },
            || Ok(()),
        )
        .await
        .unwrap();
        assert!(result);
        assert_eq!(
            requests,
            vec![
                json!({"action":"frontmost"}),
                json!({"action":"open-activate","bundleId":"owned.app","pid":7}),
                json!({"action":"frontmost"})
            ]
        );
    }
    #[tokio::test]
    async fn reopen_cannot_report_success_for_a_different_process_or_repeat_forever() {
        let mut requests = Vec::new();
        let result = confirm_foreground(
            7,
            json!("owned.app"),
            true,
            [Duration::ZERO; 2],
            |request| {
                requests.push(request);
                std::future::ready(Ok(json!({"frontmostPid":8})))
            },
            || Ok(()),
        )
        .await;
        assert!(result.is_err());
        assert_eq!(
            requests
                .iter()
                .filter(|r| r["action"] == "open-activate")
                .count(),
            1
        );
    }
    #[tokio::test]
    async fn input_never_reopens_or_replays_and_cancel_prevents_requests() {
        let mut requests = Vec::new();
        let result = confirm_foreground(
            7,
            json!("owned.app"),
            false,
            [Duration::ZERO; 2],
            |request| {
                requests.push(request);
                std::future::ready(Ok(json!({"frontmostPid":8})))
            },
            || Ok(()),
        )
        .await;
        assert!(result.is_err());
        assert_eq!(requests, vec![json!({"action":"frontmost"})]);
        requests.clear();
        let cancelled = confirm_foreground(
            7,
            json!("owned.app"),
            true,
            [Duration::ZERO; 2],
            |request| {
                requests.push(request);
                std::future::ready(Ok(json!({"frontmostPid":7})))
            },
            || Err("任务已结束".into()),
        )
        .await;
        assert_eq!(cancelled.unwrap_err(), "任务已结束");
        assert!(requests.is_empty());
    }
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;

    #[tokio::test]
    async fn opening_waits_for_a_window_without_retrying_other_observation_errors() {
        let mut receipts = [Err(NO_READABLE_WINDOW.into()), Ok(json!({"nodes":[{}]}))].into_iter();
        assert_eq!(
            observe_opened(|| std::future::ready(receipts.next().unwrap())).await,
            Ok(json!({"nodes":[{}]})),
        );
        let mut receipts = Some(Err("缺少辅助功能权限".into()));
        assert_eq!(
            observe_opened(|| std::future::ready(receipts.take().unwrap())).await,
            Err("缺少辅助功能权限".into()),
        );
    }

    #[test]
    fn batch_accepts_redundant_application_only_for_a_matching_live_node() {
        let run_id = uuid::Uuid::new_v4().to_string();
        let snapshot = Snapshot {
            at: Instant::now(),
            bundle: "com.apple.calculator".into(),
            pid: json!(1),
            nodes: vec![SnapshotTarget::from_node(&json!({"path":[0]}))],
            skydive: true,
        };
        SNAPSHOTS.get_or_init(Default::default).lock().unwrap()
            .insert(format!("{run_id}:token"), snapshot);
        let click = json!({"action":"click","id":"token:0","bundleId":"com.apple.calculator"});
        assert_eq!(step_args(&run_id, &click).unwrap(), json!({"id":"token:0"}));
        let mut wrong = click.clone();
        wrong["bundleId"] = json!("com.apple.finder");
        assert!(step_args(&run_id, &wrong).unwrap_err().contains("不一致"));
        assert!(step_args("other-run", &click).is_err());
        invalidate(&run_id).unwrap();
        assert!(step_args(&run_id, &click).is_err());
    }

    #[test]
    fn system_chords_are_refused_and_normal_app_chords_remain_available() {
        let names = ["command", "control", "option", "shift"];
        for key in [
            "q", "escape", "space", "tab", "d", "3", "4", "5", "c", "v", "right",
        ] {
            for mask in 0..16 {
                let modifiers = names
                    .iter()
                    .enumerate()
                    .filter(|(bit, _)| mask & (1 << bit) != 0)
                    .map(|(_, name)| *name)
                    .collect::<Vec<_>>();
                let refused =
                    validate_key_chord(&json!({"key":key,"modifiers":modifiers})).is_err();
                let expected = match key {
                    "q" => [3, 9, 13].contains(&mask),
                    "escape" => [5, 13].contains(&mask),
                    "space" => [1, 5].contains(&mask),
                    "tab" => [1, 9].contains(&mask),
                    "d" => mask == 5,
                    "3" | "4" | "5" => [9, 11].contains(&mask),
                    _ => false,
                };
                assert_eq!(refused, expected, "{key} mask {mask}");
            }
        }
        assert!(
            validate_key_chord(&json!({"key":"Q","modifiers":["control","command","control"]}))
                .is_err()
        );
    }
    #[test]
    fn numbering_preserves_public_observation_and_complete_write_identity() {
        let node = json!({"path":[0,2,4],"role":"AXTextField","subrole":"","name":"查询","description":"Find","identifier":"field","placeholder":"输入","value":"x".repeat(1500),"frame":[10,20,80,30],"enabled":true});
        let (public, targets) = number_nodes(vec![node.clone()], "token");
        let mut expected = node.clone();
        expected.as_object_mut().unwrap().remove("path");
        expected["id"] = json!("token:0");
        assert_eq!(public, vec![expected]);
        assert_eq!(targets[0].path, json!([0, 2, 4]));
        assert_eq!(targets[0].frame, node["frame"]);
        for key in [
            "role",
            "subrole",
            "name",
            "description",
            "identifier",
            "placeholder",
        ] {
            assert_eq!(targets[0].identity[key], node[key]);
        }
        assert!(targets[0].identity.get("value").is_none());
        assert_eq!(number_nodes(vec![], "empty").0, Vec::<Value>::new());
    }
    #[test]
    fn target_identity_ignores_value_changes_but_detects_renames_and_geometry() {
        let first = json!({"path":[0,3],"role":"AXTextField","name":"before","value":"one","frame":[1,2,3,4]});
        let mut changed = first.clone();
        changed["value"] = json!("two");
        assert_eq!(
            SnapshotTarget::from_node(&first).identity,
            SnapshotTarget::from_node(&changed).identity
        );
        changed["name"] = json!("after");
        assert_ne!(
            SnapshotTarget::from_node(&first).identity,
            SnapshotTarget::from_node(&changed).identity
        );
        changed["frame"] = json!([9, 2, 3, 4]);
        assert_ne!(
            SnapshotTarget::from_node(&first).frame,
            SnapshotTarget::from_node(&changed).frame
        );
    }
}
