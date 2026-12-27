use crate::{cli_process, types::Agent};
use semver::Version;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::process::Command;

// See Orca's antigravity-usage-command.ts at b9b1e81e. The dedicated usage
// subcommand uses silent auth. Older print-mode slash commands can start a
// model turn or open a browser sign-in.
const MIN_USAGE_VERSION: Version = Version::new(1, 5, 22);
const USAGE_ARGS: &[&str] = &["usage", "--output-format", "json"];
const UNRECOGNIZED_USAGE: &str = "Antigravity CLI 未返回可识别的额度数据，请更新 agy 后重试。";

pub async fn read(agent: &Agent, cwd: &str, path: &str) -> Result<Value, String> {
    let command = |args: &[&str]| {
        let mut cmd = Command::new(&agent.command);
        cmd.args(args)
            .current_dir(cwd)
            .env("PATH", path)
            .envs(&agent.env)
            .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
        cmd
    };
    let version = cli_process::output_with_limits(
        &mut command(&["--version"]),
        Duration::from_secs(5),
        16 * 1024,
        16 * 1024,
    )
    .await?;
    let version_text = if version.stdout.iter().all(u8::is_ascii_whitespace) {
        &version.stderr
    } else {
        &version.stdout
    };
    let supported = version.status.success()
        && String::from_utf8_lossy(version_text)
            .split_whitespace()
            .find_map(|word| Version::parse(word.trim_start_matches('v')).ok())
            .is_some_and(|detected| detected >= MIN_USAGE_VERSION);
    if !supported {
        return Err(format!(
            "订阅额度需要 Antigravity CLI {MIN_USAGE_VERSION} 或更新版本，请更新 agy 后重试。"
        ));
    }

    let output = cli_process::output_with_limits(
        &mut command(USAGE_ARGS),
        Duration::from_secs(30),
        512 * 1024,
        64 * 1024,
    )
    .await?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if output.status.success() {
        if let Some(groups) = usage_groups(&stdout) {
            return normalize_groups(groups);
        }
    }
    let shows_auth_error = [stdout.as_ref(), stderr.as_ref()].iter().any(|stream| {
        let text = stream.to_ascii_lowercase();
        [
            "sign in",
            "not logged in",
            "not authenticated",
            "agy login",
            "unauthenticated",
        ]
        .iter()
        .any(|phrase| text.contains(phrase))
    });
    if shows_auth_error {
        return Err("暂时无法确认 Antigravity 登录状态，请运行 agy login 后刷新额度。".into());
    }
    Err(if output.status.success() {
        UNRECOGNIZED_USAGE
    } else {
        "Antigravity 额度查询失败，请检查 CLI 登录和网络状态后重试。"
    }
    .into())
}

fn usage_groups(stdout: &str) -> Option<Vec<Value>> {
    fn read_document(text: &str) -> Option<Vec<Value>> {
        let mut value: Value = serde_json::from_str(text).ok()?;
        if value["status"] != "SUCCESS" || value["command"]["name"] != "usage" {
            return None;
        }
        match value.pointer_mut("/command/data/groups")?.take() {
            Value::Array(groups) => Some(groups),
            _ => None,
        }
    }
    read_document(stdout).or_else(|| stdout.lines().find_map(read_document))
}

fn normalize_groups(groups: Vec<Value>) -> Result<Value, String> {
    let mut limits = Vec::new();
    for group in groups {
        let buckets = group["buckets"].as_array().ok_or(UNRECOGNIZED_USAGE)?;
        for bucket in buckets {
            if bucket["disabled"] == true {
                continue;
            }
            let id = bucket["id"].as_str().filter(|id| !id.is_empty());
            let remaining = bucket["remaining_fraction"]
                .as_f64()
                .filter(|value| (0.0..=1.0).contains(value));
            let (Some(id), Some(remaining)) = (id, remaining) else {
                return Err(UNRECOGNIZED_USAGE.into());
            };
            let minutes = match bucket["window"].as_str() {
                Some("5h") => Some(300),
                Some("weekly") => Some(10080),
                _ => None,
            };
            let group_name = group["name"].as_str().filter(|name| !name.is_empty());
            let bucket_name = bucket["name"].as_str().filter(|name| !name.is_empty());
            let name = match (group_name, bucket_name, minutes) {
                (Some(group), Some(bucket), None) if group != bucket => {
                    format!("{group} · {bucket}")
                }
                (group, bucket, _) => group.or(bucket).unwrap_or(id).to_owned(),
            };
            let reset = bucket["reset_time"].as_str();
            limits.push(json!({
                "id": id,
                "name": name,
                "primary": {
                    "usedPercent": (1.0 - remaining) * 100.0,
                    "windowDurationMins": minutes,
                    "resetsAt": reset
                }
            }));
        }
    }
    if limits.is_empty() {
        return Ok(json!({
            "source": "antigravity",
            "available": false,
            "reason": "当前 Antigravity 账号暂无可显示的额度窗口。",
            "limits": []
        }));
    }
    Ok(json!({"source": "antigravity", "available": true, "limits": limits}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_model_pools_and_skips_disabled_buckets() {
        let response = r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[
          {"name":"Gemini","buckets":[
            {"id":"gemini-5h","window":"5h","remaining_fraction":0.375,"reset_time":"2026-12-25T05:00:00Z"},
            {"id":"gemini-weekly","window":"weekly","remaining_fraction":0},
            {"id":"gemini-other","disabled":true}
          ]},
          {"name":"Claude","buckets":[{"id":"claude-preview","name":"Preview","remaining_fraction":1}]}
        ]}}}"#;
        let compact: Value = serde_json::from_str(response).unwrap();
        let groups = usage_groups(&format!("CLI diagnostic\n{compact}\n")).unwrap();
        assert_eq!(usage_groups(response).unwrap(), groups);
        let reading = normalize_groups(groups).unwrap();
        assert_eq!(reading["source"], "antigravity");
        assert_eq!(reading["limits"].as_array().unwrap().len(), 3);
        assert_eq!(
            reading["limits"][0]["primary"],
            json!({"usedPercent":62.5,"windowDurationMins":300,"resetsAt":"2026-12-25T05:00:00Z"})
        );
        assert_eq!(reading["limits"][1]["primary"]["usedPercent"], 100.0);
        assert_eq!(reading["limits"][1]["primary"]["windowDurationMins"], 10080);
        assert_eq!(reading["limits"][2]["name"], "Claude · Preview");
        assert_eq!(reading["limits"][2]["primary"]["usedPercent"], 0.0);
        assert!(reading["limits"][2]["primary"]["windowDurationMins"].is_null());
    }

    #[test]
    fn distinguishes_unmeasured_quota_from_malformed_results() {
        let disabled = json!({"buckets":[{"id":"disabled","disabled":true}]});
        assert_eq!(
            normalize_groups(vec![disabled]).unwrap()["available"],
            false
        );
        let malformed = json!({"buckets":[{"id":"invalid","remaining_fraction":1.1}]});
        assert!(normalize_groups(vec![malformed]).is_err());
        assert!(usage_groups(r#"{"status":"SUCCESS","num_turns":1}"#).is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn engine_uses_the_read_only_subcommand_on_supported_versions() {
        use std::{fs, os::unix::fs::PermissionsExt};
        let root = std::env::temp_dir().join(format!("lumo-agy-usage-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let cli = root.join("agy");
        fs::write(
            &cli,
            r#"#!/bin/sh
test "$AGY_CLI_DISABLE_AUTO_UPDATE" = true || exit 1
if [ "$#" = 1 ] && [ "$1" = --version ]; then
  printf 'Antigravity CLI v%s\n' "$TEST_AGY_VERSION"
  exit 0
fi
printf '%s\n' "$*" >> probe.log
test "$#" = 3 && [ "$1" = usage ] && [ "$2" = --output-format ] && [ "$3" = json ] || exit 2
printf '%s\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}'
"#,
        )
        .unwrap();
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();
        let probe = |version: &str| {
            let agent = serde_json::from_value(json!({
                "id":"antigravity","name":"Antigravity","command":cli,"protocol":"acp",
                "args":["acp"],"env":{"TEST_AGY_VERSION":version}
            }))
            .unwrap();
            crate::agent_products::adapter(&agent).read_quota(crate::agent_products::QuotaRequest {
                agent,
                cwd: root.clone(),
                path: std::env::var("PATH").unwrap_or_default(),
                state_root: None,
                locale: crate::language::Locale::Chinese,
            })
        };
        assert!(probe("1.5.21").await.unwrap_err().contains("1.5.22"));
        assert!(!root.join("probe.log").exists());
        assert_eq!(probe("1.5.22").await.unwrap()["available"], false);
        assert_eq!(
            fs::read_to_string(root.join("probe.log")).unwrap(),
            "usage --output-format json\n"
        );
        fs::remove_dir_all(&root).unwrap();
    }
}
