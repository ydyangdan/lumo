use super::Process;
use crate::{host_store::HostStore, types::RunRequest};
use regex::Regex;
use rusqlite::params;
use serde_json::{Value, json};
use std::sync::{Arc, LazyLock, atomic::Ordering};
use tauri::{AppHandle, Manager};

#[path = "skydive_apps/calculator.rs"]
mod calculator;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Intent {
    List,
    Count,
    Open(String),
    Answer(String),
    Calculator(calculator::Expression),
}

pub(crate) fn queued_intent(
    store: &HostStore,
    request: &RunRequest,
    session: &Value,
) -> Result<Option<Intent>, String> {
    let Some(turn) = &request.logical_turn else {
        return Ok(None);
    };
    if turn.kind != "queue"
        || session["mode"] != "single"
        || !session["execution"].is_null()
        || !session["lumoDelegation"].is_null()
        || !session["checkpointRestore"].is_null()
        || !session["scheduleId"].is_null()
        || session["nativeIds"]
            .as_object()
            .is_some_and(|ids| !ids.is_empty())
        || crate::task_inbox::concierge::is_lumo_turn(session)
        || request.action.is_some()
        || request.goal.is_some()
        || request.resume_id.is_some()
        || !request.attachments.is_empty()
    {
        return Ok(None);
    }
    let db = store.connection()?;
    let claimed: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM host_queue_jobs j JOIN host_queue q USING(message_id)
          WHERE j.run_id=?1 AND q.session_id=?2 AND j.message_id=?3 AND j.state='running'
            AND q.status='running' AND COALESCE(json_extract(j.document,'$.immediate'),0)=0
            AND COALESCE(json_extract(j.document,'$.replay'),0)=0
            AND NOT EXISTS(SELECT 1 FROM host_task_authorities a WHERE a.message_id=j.message_id))",
            params![request.run_id, request.session_id, turn.user_message_id],
            |row| row.get(0),
        )
        .map_err(crate::host_queue::database)?;
    if !claimed {
        return Ok(None);
    }
    Ok(crate::host_queue::logical_user(&db, request)?
        .as_ref()
        .and_then(message_intent))
}

fn message_intent(user: &Value) -> Option<Intent> {
    if user["role"] != "user"
        || ["attachments", "mentionIds", "commands", "contextIds"]
            .iter()
            .any(|field| {
                let value = &user[*field];
                !value.is_null() && !value.as_array().is_some_and(Vec::is_empty)
            })
        || [
            "pluginPush",
            "guidanceObjective",
            "executionKind",
            "deviceExecution",
            "roleExecution",
        ]
        .iter()
        .any(|field| !user[*field].is_null())
    {
        return None;
    }
    let [block] = user["blocks"].as_array()?.as_slice() else {
        return None;
    };
    if block["type"] != "text" {
        return None;
    }
    let text = block["text"]
        .as_str()?
        .trim()
        .trim_end_matches(['。', '！', '!', '？', '?', '.']);
    let lower = text.to_ascii_lowercase();
    if let Some(expression) = calculator::Expression::parse(&lower) {
        return Some(Intent::Calculator(expression));
    }
    if let Some(answer) = arithmetic_answer(&lower) {
        return Some(Intent::Answer(answer));
    }
    match lower.as_str() {
        "列出当前运行的桌面应用"
        | "列出正在运行的桌面应用"
        | "列出当前运行的应用"
        | "列出正在运行的应用"
        | "列出当前正在运行的应用"
        | "列出当前正在运行的桌面应用"
        | "查看当前运行的应用"
        | "查看正在运行的应用"
        | "看看有哪些应用正在运行"
        | "现在有哪些应用在运行"
        | "当前有哪些应用正在运行"
        | "list running apps"
        | "list the running apps"
        | "list currently running apps"
        | "what apps are running" => Some(Intent::List),
        "查看当前运行的桌面应用只告诉我应用总数"
        | "查看当前运行的桌面应用，只告诉我应用总数"
        | "数一下当前运行的应用"
        | "现在有多少应用正在运行"
        | "how many apps are running"
        | "count running apps" => Some(Intent::Count),
        _ => {
            let target = [
                "请帮我打开",
                "帮我打开",
                "请打开",
                "打开",
                "请启动",
                "启动",
                "open ",
            ]
            .iter()
            .find_map(|prefix| {
                lower
                    .strip_prefix(prefix)
                    .map(|_| text[prefix.len()..].trim())
            })?;
            (!target.is_empty()
                && target.chars().count() <= 80
                && target
                    .chars()
                    .all(|ch| ch.is_alphanumeric() || matches!(ch, ' ' | '.' | '-' | '_')))
            .then(|| Intent::Open(target.into()))
        }
    }
}

fn arithmetic_answer(text: &str) -> Option<String> {
    static EXPRESSION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"\A(?:请)?(?:帮我)?(?:计算|算一下|calculate[ \t]+)[ \t]*",
            r"([+-]?[0-9]{1,18})[ \t]*([+＋−－*＊×x/／÷-]|乘以|除以|加|减)[ \t]*",
            r"([+-]?[0-9]{1,18})(?:[ \t]+([0-9]{1,18})|[ \t]*(?:[=＝]|等于)?)\z",
        ))
        .expect("valid arithmetic pattern")
    });
    let input = EXPRESSION.captures(text)?;
    let lhs = input[1].parse::<i128>().ok()?;
    let rhs = input[3].parse::<i128>().ok()?;
    let symbol = match &input[2] {
        "+" | "＋" | "加" => "+",
        "-" | "−" | "－" | "减" => "−",
        "*" | "＊" | "×" | "x" | "乘以" => "×",
        _ => "÷",
    };
    if let Some(extra) = input.get(4) {
        return Some(format!(
            "「{lhs} {symbol} {rhs}」后面还有「{}」。这个数要怎么参与计算？",
            extra.as_str()
        ));
    }
    let value = match symbol {
        "+" => (lhs + rhs).to_string(),
        "−" => (lhs - rhs).to_string(),
        "×" => (lhs * rhs).to_string(),
        _ if rhs == 0 => return Some("除数不能为 0。".into()),
        _ => exact_quotient(lhs, rhs)?,
    };
    Some(format!("{lhs} {symbol} {rhs} = {value}。"))
}

fn exact_quotient(lhs: i128, rhs: i128) -> Option<String> {
    let (numerator, denominator) = (lhs.abs(), rhs.abs());
    let sign = if lhs != 0 && (lhs < 0) != (rhs < 0) {
        "-"
    } else {
        ""
    };
    let mut quotient = format!("{sign}{}", numerator / denominator);
    let mut remainder = numerator % denominator;
    if remainder != 0 {
        quotient.push('.');
        for _ in 0..12 {
            remainder *= 10;
            quotient.push(char::from(b'0' + (remainder / denominator) as u8));
            remainder %= denominator;
            if remainder == 0 {
                break;
            }
        }
    }
    (remainder == 0).then_some(quotient)
}

pub(crate) async fn resolve(app: &AppHandle, intent: Intent) -> Option<Intent> {
    match intent {
        Intent::Open(name) => crate::computer_tools::resolve_skydive_application(app, name)
            .await
            .map(Intent::Open),
        command => Some(command),
    }
}

pub(crate) async fn execute(
    app: &AppHandle,
    process: &Arc<Process>,
    command: Intent,
) -> Result<(), String> {
    process.driver_started.store(true, Ordering::Release);
    let result = execute_command(app, process, command).await;
    process.driver_done.send_replace(true);
    result
}

async fn execute_command(
    app: &AppHandle,
    process: &Process,
    command: Intent,
) -> Result<(), String> {
    process.authorize_dispatch().await?;
    let text = match command {
        Intent::Answer(text) => text,
        Intent::Calculator(expression) => calculator::execute(app, process, expression).await?,
        Intent::List | Intent::Count => {
            let result = tool(app, process, "skydive-local-apps", "computer_apps", json!({})).await?;
            if matches!(command, Intent::Count) {
                let count = result["apps"].as_array().ok_or("应用列表回执无效")?.len();
                format!("当前正在运行 {count} 个桌面应用。")
            } else {
                format_result(&result)?
            }
        }
        Intent::Open(bundle) => {
            let result = tool(app, process, "skydive-local-open", "computer_open", json!({"bundleId":bundle})).await?;
            let file = &app.state::<crate::Hub>().file;
            if result["executionMode"] == "unrestricted"
                && !crate::computer_tools::skydive_background_only(file)?
                && result["app"]["active"] != true
            {
                tool(
                    app,
                    process,
                    "skydive-local-activate",
                    "computer_activate",
                    json!({"bundleId":bundle}),
                )
                .await?;
            }
            let name = result["app"]["name"]
                .as_str()
                .filter(|name| !name.is_empty())
                .unwrap_or(&bundle);
            format!("已打开{}。", escape_name(name))
        }
    };
    process.emit(
        "text",
        json!({"id":"skydive-local-answer", "text":text, "delta":false, "phase":"final_answer"}),
    );
    process.finish(json!({"status":"completed"}));
    Ok(())
}

pub(super) async fn tool(
    app: &AppHandle,
    process: &Process,
    id: &str,
    name: &str,
    args: Value,
) -> Result<Value, String> {
    let id = json!(id);
    process.emit(
        "tool",
        json!({
            "type":"mcpToolCall", "id":id, "server":"lumo_tools", "tool":name,
            "status":"inProgress", "arguments":args,
        }),
    );
    let started = std::time::Instant::now();
    let result = crate::tool_gateway::agent_call(
        app,
        &process.request.run_id,
        &json!({"module":"computer","tool":name,"arguments":args}),
        &id,
    )
    .await
    .and_then(|receipt| crate::tool_gateway::raw_result(&receipt).map(|value| (value, receipt)));
    let succeeded = result.as_ref().is_ok_and(|(value, _)| receipt_issue(value).is_none());
    if let Some(log) = app.try_state::<crate::diagnostics::Diagnostics>() {
        log.outcome("skydive_tool_gateway", started, succeeded);
    }
    if *process.cancel.borrow() || *process.done.borrow() {
        return Err("任务已结束".into());
    }
    process.emit(
        "tool",
        json!({
            "type":"mcpToolCall", "id":id, "server":"lumo_tools", "tool":name,
            "arguments":args, "status":if succeeded {"completed"} else {"failed"},
            "result":result.as_ref().ok().map(|(_, receipt)| receipt),
            "error":result.as_ref().err(),
        }),
    );
    result.map(|(value, _)| value)
}

pub(super) fn receipt_issue(value: &Value) -> Option<&str> {
    value["error"].as_str().or_else(|| value["observation"]["error"].as_str())
}

fn escape_name(name: &str) -> String {
    let mut text = String::new();
    for ch in name.chars().filter(|ch| !ch.is_control()) {
        if "\\`*_{}[]<>()#!|&~".contains(ch) {
            text.push('\\');
        }
        text.push(ch);
    }
    text
}

fn format_result(result: &Value) -> Result<String, String> {
    let apps = result["apps"].as_array().ok_or("应用列表回执无效")?;
    if apps.is_empty() {
        return Ok("当前没有检测到正在运行的桌面应用。".into());
    }
    let mut text = String::from("当前正在运行的桌面应用：\n");
    for app in apps {
        let name = ["name", "bundleId"]
            .iter()
            .filter_map(|field| app[*field].as_str())
            .find(|name| !name.trim().is_empty())
            .unwrap_or("未命名应用");
        text.push_str("\n- ");
        text.push_str(&escape_name(name));
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calculates_only_explicit_arithmetic_and_checks_trailing_numbers() {
        let message = |text: &str| json!({"role":"user","blocks":[{"type":"text","text":text}]});
        for (text, answer) in [
            ("计算1020×3000。", "1020 × 3000 = 3060000。"),
            (
                "计算1020×3000 50",
                "「1020 × 3000」后面还有「50」。这个数要怎么参与计算？",
            ),
            ("Calculate -5 / 2", "-5 ÷ 2 = -2.5。"),
            ("帮我算一下 16 减 -9 等于", "16 − -9 = 25。"),
            ("计算 1 ÷ 0", "除数不能为 0。"),
        ] {
            assert_eq!(
                message_intent(&message(text)),
                Some(Intent::Answer(answer.into())),
            );
        }
        for text in [
            "不要计算 1020×3000",
            "用计算器计算 1020×3000 50",
            "计算 1020×3000，然后打开邮件",
            "计算 1020×3000+50",
            "计算 12.5×3",
            "计算 1÷3",
            "1/2",
        ] {
            assert_eq!(message_intent(&message(text)), None, "{text}");
        }
    }

    #[test]
    fn accepts_only_complete_app_list_messages() {
        let message = |text: &str| json!({"role":"user","blocks":[{"type":"text","text":text}]});
        assert_eq!(
            message_intent(&message("  列出当前运行的桌面应用。")),
            Some(Intent::List)
        );
        assert_eq!(
            message_intent(&message("列出当前正在运行的桌面应用")),
            Some(Intent::List)
        );
        assert_eq!(
            message_intent(&message("What apps are running?")),
            Some(Intent::List)
        );
        assert_eq!(
            message_intent(&message("查看当前运行的桌面应用，只告诉我应用总数")),
            Some(Intent::Count)
        );
        assert_eq!(
            message_intent(&message("请帮我打开浏览器")),
            Some(Intent::Open("浏览器".into()))
        );
        assert_eq!(
            message_intent(&message("Open Google Chrome.")),
            Some(Intent::Open("Google Chrome".into()))
        );
        for text in [
            "别列出当前运行的桌面应用",
            "列出当前运行的桌面应用，只列三个",
            "列出当前运行的桌面应用然后打开邮件",
            "List running apps and close Mail.",
            "打开浏览器，然后访问网站",
            "打开 https://example.com",
        ] {
            assert_eq!(message_intent(&message(text)), None, "{text}");
        }
        for field in ["attachments", "commands", "contextIds", "mentionIds"] {
            let mut user = message("列出正在运行的应用");
            user[field] = json!(["extra"]);
            assert_eq!(message_intent(&user), None, "{field}");
        }
        let mut user = message("列出正在运行的应用");
        user["blocks"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":"reference"}));
        assert_eq!(message_intent(&user), None);
    }
}
