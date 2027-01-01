use serde_json::Value;
use std::io::Read;
use std::path::Path;

pub(super) fn persisted(
    agent: &crate::types::Agent,
    cwd: &str,
    session: &str,
    prompt: &str,
    event: &str,
    reply: &str,
) -> bool {
    let args_ok = agent.args.is_empty()
        || matches!(agent.args.as_slice(), [arg,model] if arg=="--model" && !model.starts_with('-') && !model.is_empty());
    let command = Path::new(&agent.command)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if ![
        "openclaude",
        "openclaude.cmd",
        "openclaude.exe",
        "openclaude.bat",
    ]
    .iter()
    .any(|s| s.eq_ignore_ascii_case(command))
        || !args_ok
        || agent.instance_id.is_some()
        || agent.a2a.is_some()
        || !Path::new(cwd).is_absolute()
        || cwd.encode_utf16().count() > 200
        || uuid::Uuid::parse_str(session)
            .map_or(true, |id| id.is_nil() || id.to_string() != session)
        || std::env::var_os("OPENCLAUDE_SKIP_PROMPT_HISTORY").is_some()
        || agent.env.keys().any(|key| {
            ["OPENCLAUDE_SKIP_PROMPT_HISTORY", "HOME", "USERPROFILE"]
                .iter()
                .any(|s| key.eq_ignore_ascii_case(s))
        })
    {
        return false;
    }
    let Ok(home) = crate::user_home::directory() else {
        return false;
    };
    let (config, _) = crate::agent_storage::openclaude_dirs(agent, &home);
    // OpenClaude 0.39 uses one dash per non-alphanumeric JS code unit.
    // Hashed names and other storage layouts deliberately fall back to text.
    let project: String = cwd
        .encode_utf16()
        .map(|u| {
            char::from_u32(u.into())
                .filter(char::is_ascii_alphanumeric)
                .unwrap_or('-')
        })
        .collect();
    let Some(tail) = read_transcript(&config, &project, session) else {
        return false;
    };
    matches_transcript(&tail, cwd, session, prompt, event, reply)
}

// No history scan or wait for pending writes. Any ambiguity preserves the
// original replay prompt. Only accept a complete transcript that fits the reading limit.
fn read_transcript(config: &Path, project: &str, session: &str) -> Option<Vec<u8>> {
    const MAX: u64 = 64 * 1024;
    if !config.is_absolute() {
        return None;
    }
    #[cfg(windows)]
    if !matches!(config.components().next(),Some(std::path::Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return None;
    }
    let mut path = config.to_owned();
    for part in [
        String::from("projects"),
        project.to_owned(),
        format!("{session}.jsonl"),
    ] {
        if !plain_entry(&std::fs::symlink_metadata(&path).ok()?, true) {
            return None;
        }
        path.push(part);
    }
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !plain_entry(&meta, false) || meta.len() > MAX {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    (&mut file).take(MAX + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != meta.len() || file.metadata().ok()?.len() != meta.len() {
        return None;
    }
    Some(bytes)
}

fn plain_entry(meta: &std::fs::Metadata, directory: bool) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        } // FILE_ATTRIBUTE_REPARSE_POINT
    }
    if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    }
}

fn canonical_id(value: &Value) -> Option<uuid::Uuid> {
    let raw = value.as_str()?;
    let id = uuid::Uuid::parse_str(raw).ok()?;
    (!id.is_nil() && id.to_string() == raw).then_some(id)
}

fn matches_transcript(
    bytes: &[u8],
    cwd: &str,
    session: &str,
    prompt: &str,
    event: &str,
    reply: &str,
) -> bool {
    let Some(lines) = bytes.strip_suffix(b"\n") else {
        return false;
    };
    let Some(id) = event
        .strip_prefix("claude:")
        .and_then(|s| s.strip_suffix(":0"))
    else {
        return false;
    };
    if [cwd, session, id, prompt, reply]
        .iter()
        .any(|s| s.trim().is_empty())
    {
        return false;
    }
    // OpenClaude selects the newest timestamp then follows parentUuid.
    // Require a single unambiguous main chain ending at our reply.
    let mut newest = None;
    let mut parent = None;
    let mut matched_input = false;
    let mut seen = std::collections::HashSet::new();
    for line in lines.rsplit(|b| *b == b'\n') {
        let Ok(row) = serde_json::from_slice::<Value>(line) else {
            return false;
        };
        let message = &row["message"];
        if row["sessionId"] != session {
            return false;
        }
        // A restored OpenClaude session appends mode markers after its answer.
        let metadata = match row["type"].as_str() {
            Some("queue-operation") => newest.is_some(),
            Some("last-prompt") => row["lastPrompt"].is_string(),
            Some("code-mode") => row["codeMode"] == false,
            Some("mode") => row["mode"] == "normal",
            _ => false,
        };
        if metadata && message.is_null() {
            continue;
        }
        let Some(uuid) = canonical_id(&row["uuid"]) else {
            return false;
        };
        let Some(when) = row["timestamp"]
            .as_str()
            .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
            .map(|t| t.timestamp_millis())
        else {
            return false;
        };
        if !seen.insert(uuid) || row["isSidechain"] != false || row["cwd"] != cwd {
            return false;
        }
        let previous = match row.get("parentUuid") {
            Some(Value::Null) => None,
            Some(value) => Some(match canonical_id(value) {
                Some(u) => u,
                None => return false,
            }),
            _ => return false,
        };
        if let Some(latest) = newest {
            if parent != Some(uuid)
                || when >= latest
                || message["id"] == id
                || message["role"] != row["type"]
                || !matches!(row["type"].as_str(), Some("user" | "assistant"))
            {
                return false;
            }
            // Tool results are user-role rows too. Match the most recent
            // human turn, allowing instructions appended by the engine.
            if row["type"] == "user" {
                if row["isMeta"] == true || row["isVirtual"] == true {
                    return false;
                }
                let content = &message["content"];
                let text = match content.as_array().map(Vec::as_slice) {
                    Some([block]) if block["type"] == "text" => block["text"].as_str(),
                    Some(blocks)
                        if previous.is_some()
                            && !blocks.is_empty()
                            && blocks.iter().all(|b| b["type"] == "tool_result") =>
                    {
                        parent = previous;
                        continue;
                    }
                    _ => content.as_str(),
                };
                let Some(text) = text.filter(|s| !s.trim().is_empty()) else {
                    return false;
                };
                if !matched_input
                    && text != prompt
                    && !text
                        .strip_prefix(prompt)
                        .is_some_and(|s| s.starts_with("\n\n"))
                {
                    return false;
                }
                matched_input = true;
            } else if previous.is_none() {
                return false;
            }
            parent = previous;
            continue;
        }
        let Some([block]) = message["content"].as_array().map(Vec::as_slice) else {
            return false;
        };
        if row["type"] != "assistant"
            || message["role"] != "assistant"
            || message["id"] != id
            || message["stop_reason"] != "end_turn"
            || block["type"] != "text"
            || block["text"] != reply
        {
            return false;
        }
        newest = Some(when);
        parent = previous;
    }
    matched_input && parent.is_none()
}

#[cfg(test)]
mod tests {
    use super::{matches_transcript, Value};
    use serde_json::json;

    fn assistant() -> Value {
        json!({"type":"assistant","isSidechain":false,"cwd":"D:/项目","sessionId":"s",
            "uuid":"79b6fa42-7f0c-49e4-b269-02d005ee432b","parentUuid":"cd747e04-94ce-4ef8-aca5-e7ee61852c21","timestamp":"2026-01-01T00:00:01Z",
            "message":{"role":"assistant","id":"m","stop_reason":"end_turn","content":[{"type":"text","text":"ok"}]}})
    }

    fn user() -> Value {
        json!({"type":"user","isSidechain":false,"cwd":"D:/项目","sessionId":"s",
            "uuid":"cd747e04-94ce-4ef8-aca5-e7ee61852c21","parentUuid":null,"timestamp":"2026-01-01T00:00:00Z",
            "message":{"role":"user","content":[{"type":"text","text":"question\n\npolicy"}]}})
    }

    fn accepts(tail: &str) -> bool {
        matches_transcript(
            tail.as_bytes(),
            "D:/项目",
            "s",
            "question",
            "claude:m:0",
            "ok",
        )
    }

    #[test]
    fn requires_unique_final_message_and_complete_lines() {
        let row = format!("{}\n{}", user(), assistant());
        let meta = json!({"type":"last-prompt","lastPrompt":"question","sessionId":"s"});
        assert!(accepts(&format!("{row}\r\n{meta}\r\n")));
        let mode = json!({"type":"mode","mode":"normal","sessionId":"s"});
        let code = json!({"type":"code-mode","codeMode":false,"sessionId":"s"});
        assert!(accepts(&format!("{row}\n{meta}\n{code}\n{mode}\n")));
        for other in [
            json!({"type":"mode","mode":"plan","sessionId":"s"}),
            json!({"type":"code-mode","codeMode":true,"sessionId":"s"}),
            json!({"type":"mode","mode":"normal","sessionId":"other"}),
        ] {
            assert!(!accepts(&format!("{row}\n{other}\n")));
        }
        assert!(!accepts(&row.to_string()));
        assert!(!accepts(&format!("{row}\n{row}\n")));
        for kind in ["user", "tool", "unknown", "assistant"] {
            let trailing = json!({"type":kind,"sessionId":"s"});
            assert!(!accepts(&format!("{row}\n{trailing}\n")));
        }
    }

    #[test]
    fn rejects_ambiguous_or_broken_chains() {
        let mut row = assistant();
        let mut user = user();
        assert!(accepts(&format!("{user}\n{row}\n")));
        assert!(!accepts(&format!("{row}\n")));
        row["parentUuid"] = Value::Null;
        assert!(!accepts(&format!("{row}\n")));
        row["parentUuid"] = json!("CD747E04-94CE-4EF8-ACA5-E7EE61852C21");
        assert!(!accepts(&format!("{user}\n{row}\n")));
        row["parentUuid"] = user["uuid"].clone();
        for timestamp in ["2026-01-01T00:00:01Z", "2027-01-01T00:00:00Z", "invalid"] {
            user["timestamp"] = json!(timestamp);
            assert!(!accepts(&format!("{user}\n{row}\n")));
        }
    }

    #[test]
    fn requires_the_actual_user_input() {
        let row = assistant();
        let mut user = user();
        user["message"]["content"] = json!("question");
        assert!(accepts(&format!("{user}\n{row}\n")));
        for invalid in [
            Value::Null,
            json!("questions"),
            json!([{"type":"tool_result"}]),
            json!([{"type":"text","text":"other"}]),
        ] {
            user["message"]["content"] = invalid;
            assert!(!accepts(&format!("{user}\n{row}\n")));
        }
    }

    #[test]
    fn rejects_mismatched_or_unfinished_replies() {
        for (path, value) in [
            ("/timestamp", Value::Null),
            ("/uuid", Value::Null),
            ("/isSidechain", json!(true)),
            ("/cwd", json!("D:/other")),
            ("/sessionId", json!("other")),
            ("/message/id", json!("other")),
            ("/message/stop_reason", json!("tool_use")),
            ("/message/content/0/type", json!("tool_use")),
            ("/message/content/0/text", json!("ok ")),
            ("/message/content", json!([{"type":"text","text":"ok"},{}])),
        ] {
            let mut row = assistant();
            *row.pointer_mut(path).unwrap() = value;
            assert!(!accepts(&format!("{}\n{row}\n", user())), "{path}");
        }
    }
}
