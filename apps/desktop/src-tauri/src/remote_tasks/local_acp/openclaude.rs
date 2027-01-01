use serde_json::Value;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

pub(super) fn persisted(
    agent: &crate::types::Agent,
    cwd: &str,
    session: &str,
    event: &str,
    reply: &str,
) -> bool {
    let args_ok = agent.args.is_empty()
        || matches!(agent.args.as_slice(), [arg,model] if arg=="--model" && !model.starts_with('-') && !model.is_empty());
    if !args_ok
        || agent.instance_id.is_some()
        || agent.a2a.is_some()
        || !Path::new(cwd).is_absolute()
        || cwd.encode_utf16().count() > 200
        || uuid::Uuid::parse_str(session)
            .map_or(true, |id| id.is_nil() || id.to_string() != session)
        || std::env::var_os("OPENCLAUDE_SKIP_PROMPT_HISTORY").is_some()
        || agent
            .env
            .keys()
            .any(|key| key.eq_ignore_ascii_case("OPENCLAUDE_SKIP_PROMPT_HISTORY"))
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
    let Some(tail) = transcript_tail(&config, &project, session) else {
        return false;
    };
    matches_tail(&tail, cwd, session, event, reply)
}

// No history scan or wait for pending writes. Any ambiguity preserves the
// original replay prompt. Read only a bounded suffix of the exact transcript.
fn transcript_tail(config: &Path, project: &str, session: &str) -> Option<Vec<u8>> {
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
    if !plain_entry(&meta, false) || meta.len() > 8 * 1024 * 1024 {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let start = meta.len().saturating_sub(MAX);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    (&mut file).take(MAX + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != meta.len() - start || file.metadata().ok()?.len() != meta.len() {
        return None;
    }
    if start > 0 {
        let first = bytes.iter().position(|c| *c == b'\n')?;
        bytes.drain(..=first);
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

fn matches_tail(bytes: &[u8], cwd: &str, session: &str, event: &str, reply: &str) -> bool {
    let Some(lines) = bytes.strip_suffix(b"\n") else {
        return false;
    };
    let Some(id) = event
        .strip_prefix("claude:")
        .and_then(|s| s.strip_suffix(":0"))
    else {
        return false;
    };
    if [cwd, session, id, reply]
        .iter()
        .any(|s| s.trim().is_empty())
    {
        return false;
    }
    let mut matched = false;
    for line in lines.rsplit(|b| *b == b'\n') {
        let Ok(row) = serde_json::from_slice::<Value>(line) else {
            return false;
        };
        let message = &row["message"];
        if matched {
            // Repeated message IDs cannot distinguish snapshots of the same block.
            if message["id"] == id {
                return false;
            }
            continue;
        }
        if row["sessionId"] != session {
            return false;
        }
        // A restored OpenClaude session appends mode markers after its answer.
        let metadata = match row["type"].as_str() {
            Some("last-prompt") => row["lastPrompt"].is_string(),
            Some("code-mode") => row["codeMode"] == false,
            Some("mode") => row["mode"] == "normal",
            _ => false,
        };
        if metadata && message.is_null() {
            continue;
        }
        let Some([block]) = message["content"].as_array().map(Vec::as_slice) else {
            return false;
        };
        if row["type"] != "assistant"
            || row["isSidechain"] != false
            || row["cwd"] != cwd
            || message["id"] != id
            || message["stop_reason"] != "end_turn"
            || block["type"] != "text"
            || block["text"] != reply
        {
            return false;
        }
        matched = true;
    }
    matched
}

#[cfg(test)]
mod tests {
    use super::{matches_tail, Value};
    use serde_json::json;

    fn assistant() -> Value {
        json!({"type":"assistant","isSidechain":false,"cwd":"D:/项目","sessionId":"s",
            "message":{"id":"m","stop_reason":"end_turn","content":[{"type":"text","text":"ok"}]}})
    }

    fn accepts(tail: &str) -> bool {
        matches_tail(tail.as_bytes(), "D:/项目", "s", "claude:m:0", "ok")
    }

    #[test]
    fn requires_unique_final_message_and_complete_lines() {
        let row = assistant();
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
    fn rejects_mismatched_or_unfinished_replies() {
        for (path, value) in [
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
            assert!(!accepts(&format!("{row}\n")), "{path}");
        }
    }
}
