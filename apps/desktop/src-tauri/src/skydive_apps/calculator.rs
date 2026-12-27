use super::{receipt_issue, tool, Process};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use tauri::AppHandle;

const BUNDLE: &str = "com.apple.calculator";
const CONTROLS_UNAVAILABLE: &str = "找不到计算器的基本运算按钮，请切换到计算器的基本模式后重试";

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Expression {
    left: String,
    operator: char,
    right: String,
    expected: i64,
}

impl Expression {
    pub(super) fn parse(text: &str) -> Option<Self> {
        static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"\A(?:请)?(?:帮我)?(?:(?:用|使用)[ \t]*(?:系统)?计算器[ \t]*(?:计算|算一下)?|",
                r"(?:use (?:the )?calculator to calculate|calculate with (?:the )?calculator))[ \t]*",
                r"([0-9]{1,6})[ \t]*([+＋−－*＊×x/／÷-]|乘以|除以|加|减)[ \t]*",
                r"([0-9]{1,6})[ \t]*(?:[=＝]|等于)?\z",
            ))
            .expect("valid calculator command pattern")
        });
        let input = PATTERN.captures(text)?;
        let left = input[1].parse::<i64>().ok()?;
        let right = input[3].parse::<i64>().ok()?;
        let (operator, expected) = match &input[2] {
            "+" | "＋" | "加" => ('+', left + right),
            "-" | "−" | "－" | "减" => ('−', left - right),
            "*" | "＊" | "×" | "x" | "乘以" => ('×', left * right),
            _ if right != 0 && left % right == 0 => ('÷', left / right),
            _ => return None,
        };
        Some(Self {
            left: left.to_string(),
            operator,
            right: right.to_string(),
            expected,
        })
    }

    fn keys(&self) -> impl Iterator<Item = char> + '_ {
        self.left
            .chars()
            .chain([self.operator])
            .chain(self.right.chars())
            .chain(['='])
    }
}

fn unique_node<'a>(
    observation: &'a Value,
    role: &str,
    matches: impl Fn(&Value) -> bool,
) -> Option<&'a Value> {
    let mut nodes = observation["nodes"]
        .as_array()?
        .iter()
        .filter(|node| node["role"] == role && node["enabled"] == true && matches(node));
    let first = nodes.next()?;
    nodes.next().is_none().then_some(first)
}

fn button<'a>(observation: &'a Value, names: &[&str]) -> Option<&'a str> {
    unique_node(observation, "AXButton", |node| {
        node["name"].as_str().is_some_and(|name| {
            names
                .iter()
                .any(|candidate| name.eq_ignore_ascii_case(candidate))
        })
    })?["id"]
        .as_str()
}

fn display_value(observation: &Value) -> Option<&Value> {
    Some(&unique_node(observation, "AXStaticText", |node| !node["value"].is_null())?["value"])
}

fn display(observation: &Value) -> Option<i64> {
    let value = display_value(observation)?;
    if let Some(text) = value.as_str() {
        let text = text.trim().replace('−', "-");
        // Calculator formats whole numbers with localized thousands separators.
        let parts = text
            .split([',', '.', '\u{a0}', '\u{202f}', '\u{2019}', '\''])
            .collect::<Vec<_>>();
        if parts.iter().skip(1).any(|group| group.len() != 3) {
            return None;
        }
        return parts.concat().parse().ok();
    }
    value.as_i64().or_else(|| {
        // AX numeric values reach us as JSON floats. Accept whole numbers only.
        let number = value.as_f64()?;
        let integer = number as i64;
        (number == integer as f64 && number < i64::MAX as f64).then_some(integer)
    })
}

fn all_clear(observation: &Value) -> Option<&str> {
    button(
        observation,
        &["全部清除", "清除全部", "All Clear", "Clear All", "AC"],
    )
}

fn operation_steps(observation: &Value, expression: &Expression) -> Result<Vec<Value>, String> {
    if display_value(observation).is_none() {
        return Err(CONTROLS_UNAVAILABLE.into());
    }
    expression
        .keys()
        .map(|key| {
            let mut name = [0; 4];
            button(observation, &[key.encode_utf8(&mut name)])
                .map(|id| json!({"action":"click","id":id}))
                .ok_or_else(|| CONTROLS_UNAVAILABLE.into())
        })
        .collect()
}

async fn click_batch(
    app: &AppHandle,
    process: &Process,
    id: &str,
    steps: Vec<Value>,
) -> Result<Value, String> {
    let result = tool(
        app,
        process,
        id,
        "computer_batch",
        json!({"steps":steps,"snapshotBundleId":BUNDLE}),
    )
    .await?;
    if let Some(issue) = receipt_issue(&result) {
        return Err(issue.into());
    }
    if result["ok"] != true {
        return Err("计算器操作中断，请查看执行记录".into());
    }
    Ok(result["observation"].clone())
}

pub(super) async fn execute(
    app: &AppHandle,
    process: &Process,
    expression: Expression,
) -> Result<String, String> {
    let mut opened = tool(
        app,
        process,
        "skydive-calculator-open",
        "computer_open",
        json!({"bundleId":BUNDLE,"snapshot":true}),
    )
    .await?;
    if opened["executionMode"] == "background-only" && opened["app"]["active"] == true {
        return Err(crate::computer_tools::FOREGROUND_BLOCKED.into());
    }
    if let Some(issue) = receipt_issue(&opened) {
        return Err(issue.into());
    }
    let mut observation = opened["observation"].take();
    let mut steps = operation_steps(&observation, &expression)?;
    if all_clear(&observation).is_none() {
        let clear = button(&observation, &["清除", "Clear", "C"]).ok_or(CONTROLS_UNAVAILABLE)?;
        // Clear Entry can expose All Clear. Re-read before using the new button.
        observation = click_batch(
            app,
            process,
            "skydive-calculator-clear-entry",
            vec![json!({"action":"click","id":clear})],
        )
        .await?;
        steps = operation_steps(&observation, &expression)?;
    }
    let clear = all_clear(&observation).ok_or(CONTROLS_UNAVAILABLE)?;
    steps.insert(0, json!({"action":"click","id":clear}));
    let result = click_batch(app, process, "skydive-calculator-apply", steps).await?;
    let actual = display(&result)
        .filter(|value| *value == expression.expected)
        .ok_or("计算器已收到按键，无法确认屏幕结果，请先查看计算器")?;
    Ok(format!(
        "{} {} {} = {actual}",
        expression.left, expression.operator, expression.right
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_a_numeric_accessibility_result_without_rounding() {
        let snapshot =
            |number| json!({"nodes":[{"role":"AXStaticText","value":number,"enabled":true}]});
        assert_eq!(display(&snapshot(5000.0)), Some(5000));
        assert_eq!(display(&snapshot(-1000.0)), Some(-1000));
        assert_eq!(display(&snapshot(0.0)), Some(0));
        assert_eq!(display(&snapshot(5000.25)), None);
        assert_eq!(display(&snapshot(1e30)), None);
    }

    #[test]
    fn chooses_controls_from_the_live_snapshot_and_rejects_ambiguous_layouts() {
        let expression = Expression::parse("使用计算器计算3000+2000").unwrap();
        let mut nodes = json!({"nodes":[
            {"role":"AXStaticText","value":"5,000","enabled":true},
            {"role":"AXButton","name":"0","id":"zero","enabled":true},
            {"role":"AXButton","name":"2","id":"two","enabled":true},
            {"role":"AXButton","name":"3","id":"three","enabled":true},
            {"role":"AXButton","name":"+","id":"add","enabled":true},
            {"role":"AXButton","name":"=","id":"equals","enabled":true},
            {"role":"AXButton","name":"全部清除","id":"reset","enabled":true}
        ]});
        let steps = operation_steps(&nodes, &expression).unwrap();
        assert_eq!(steps.len(), 10);
        assert_eq!(steps[0]["id"], "three");
        assert_eq!(steps[9]["id"], "equals");
        assert_eq!(all_clear(&nodes), Some("reset"));
        assert_eq!(display(&nodes), Some(5000));
        let other = nodes["nodes"][1].clone();
        nodes["nodes"].as_array_mut().unwrap().push(other);
        assert!(operation_steps(&nodes, &expression).is_err());
        for text in [
            "计算3000+2000",
            "用计算器算一下 1+2 50",
            "使用计算器计算 5+2，然后打开邮件",
        ] {
            assert!(Expression::parse(text).is_none(), "{text}");
        }
    }
}
