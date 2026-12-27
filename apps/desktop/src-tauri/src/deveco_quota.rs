use crate::{deveco_server::Server, language::Locale};
use reqwest::StatusCode;
use serde_json::{json, Value};

pub(crate) fn sign_in_required(locale: Locale) -> &'static str {
    locale.text(
        "请在 DevEco Code 使用设置中登录华为账号，再查询额度。",
        "Sign in with Huawei ID in DevEco Code Use Settings before checking quota.",
    )
}

pub(crate) async fn read(server: &Server, locale: Locale) -> Result<Value, String> {
    let failed = locale.text(
        "无法读取 DevEco Code 账号额度，请检查登录状态和网络后重试。",
        "Could not read DevEco Code account quota. Check sign-in and your network, then retry.",
    );
    let quota: Value = server
        .request("/stats/quota", None)
        .await
        .map_err(|status| {
            if status == Some(StatusCode::NOT_FOUND) {
                locale.text(
                "当前 DevEco Code CLI 版本未提供额度查询，请更新后重试。",
                "This DevEco Code CLI version does not report quota. Update the CLI and try again.",
            )
            } else {
                failed
            }
        })?;
    if !quota.is_object() || quota["credits"]["status"] == "unavailable" {
        return Err(failed.into());
    }
    if quota["credits"]["status"] == "unauthenticated" {
        return Err(sign_in_required(locale).into());
    }
    Ok(normalize(&quota))
}

fn window_limit(id: &str, window: &Value) -> Option<Value> {
    if window["enabled"] != true {
        return None;
    }
    let total = window["total"].as_f64().filter(|total| *total > 0.0)?;
    let used = window["used"]
        .as_f64()
        .or_else(|| {
            window["remaining"]
                .as_f64()
                .map(|remaining| total - remaining)
        })
        .filter(|used| *used >= 0.0)?;
    let minutes = window["periodHours"]
        .as_f64()
        .filter(|hours| *hours > 0.0)
        .map(|hours| (hours * 60.0).round());
    Some(json!({
        "id": id,
        "primary": {
            "usedPercent": (used / total).min(1.0) * 100.0,
            "windowDurationMins": minutes,
            "resetsAt": window["nextResetTime"].as_str(),
        },
    }))
}

fn normalize(quota: &Value) -> Value {
    let mut limits: Vec<_> = ["hourly", "weekly", "monthly"]
        .iter()
        .filter_map(|&id| window_limit(id, &quota[id]))
        .collect();
    let credits = &quota["credits"];
    if credits["status"] == "ok" {
        if let Some(balance) = credits["balance"].as_number() {
            limits.push(json!({"id": "credits", "credits": {"balance": balance.to_string()}}));
        }
    }
    json!({"source": "deveco", "available": !limits.is_empty(), "limits": limits})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_enabled_dev_eco_windows_and_preserves_reset_times() {
        let quota = normalize(&json!({
            "hourly": {"enabled":true,"periodHours":1,"nextResetTime":"2026-12-27T11:00:00+08:00","total":400,"used":100},
            "weekly": {"enabled":false,"total":1000,"used":1},
            "monthly": {"enabled":true,"periodHours":720,"total":8000,"used":9000}
        }));
        assert_eq!(quota["source"], "deveco");
        assert_eq!(quota["limits"].as_array().unwrap().len(), 2);
        assert_eq!(
            quota["limits"][0]["primary"],
            json!({
                "usedPercent":25.0,"windowDurationMins":60.0,"resetsAt":"2026-12-27T11:00:00+08:00"
            })
        );
        assert_eq!(quota["limits"][1]["id"], "monthly");
        assert_eq!(quota["limits"][1]["primary"]["usedPercent"], 100.0);
    }

    #[test]
    fn preserves_a_zero_credit_balance_without_inventing_a_quota_window() {
        let quota = normalize(&json!({
            "hourly": {"enabled":true,"used":0,"total":0},
            "credits": {"status":"ok","balance":0}
        }));
        assert_eq!(
            quota["limits"],
            json!([{"id":"credits","credits":{"balance":"0"}}])
        );
        assert_eq!(quota["available"], true);
        assert_eq!(
            normalize(&json!({"credits":{"status":"not_deployed"}}))["available"],
            false
        );
        assert_eq!(
            normalize(&json!({"hourly":{"enabled":true,"total":100,"remaining":100}}))["limits"][0]
                ["primary"]["usedPercent"],
            0.0
        );
    }
}
