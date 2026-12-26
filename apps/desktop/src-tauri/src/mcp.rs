//! Translate the shared MCP resource format into each CLI's wire format.
use serde_json::{json, Value};

/// Connect on explicit user request only. No install command or shell is used;
/// timeout and drop always terminate the bounded inventory process.
pub async fn inventory(server: Value, path: String) -> Result<Value,String> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use std::process::Stdio;
    let command = server["command"].as_str().ok_or("MCP 缺少启动命令")?;
    let search = server["env"]["PATH"].as_str().unwrap_or(&path);
    let program = resolve_program(command, search).ok_or("找不到 MCP 启动程序；若从 Codex 导入，请确认对应 Computer Use 组件仍已安装，或使用 Lumo 内置 computer 工具")?;
    let mut process = tokio::process::Command::new(program);
    process.env("PATH",path).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    if let Some(args) = server["args"].as_array() {
        for arg in args { process.arg(arg.as_str().ok_or("MCP 启动参数无效")?); }
    }
    if let Some(env) = server["env"].as_object() {
        for (key,value) in env { process.env(key,value.as_str().ok_or("MCP 环境变量无效")?); }
    }
    #[cfg(windows)]
    process.creation_flags(0x08000000);
    let mut child = process.spawn().map_err(|_|"MCP 启动失败，请检查命令和运行环境")?;
    let mut stdin = child.stdin.take().ok_or("MCP 输入不可用")?;
    let mut stdout = BufReader::new(child.stdout.take().ok_or("MCP 输出不可用")?);
    let result = tokio::time::timeout(std::time::Duration::from_secs(25),async {
        let mut tools = Vec::new();
        let mut cursor:Option<String> = None;
        let mut seen = std::collections::HashSet::new();
        for page in 0..33u64 {
            let request = if page==0 {json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"Lumo","version":"0.1.22"}}})} else {json!({"jsonrpc":"2.0","id":page+1,"method":"tools/list","params":cursor.as_ref().map_or(json!({}),|c|json!({"cursor":c}))})};
            stdin.write_all(format!("{request}\n").as_bytes()).await.map_err(|_|"MCP 输入连接已断开")?;
            stdin.flush().await.map_err(|_|"MCP 输入连接已断开")?;
            let mut response = None;
            for _ in 0..200 {
                let mut bytes = Vec::new();
                let n=(&mut stdout).take(1024*1024+1).read_until(b'\n',&mut bytes).await.map_err(|_|"MCP 响应读取失败")?;
                if n==0 {return Err("MCP 进程已退出，未返回工具列表".to_string());}
                if n>1024*1024 {return Err("MCP 响应超过 1 MB".to_string());}
                let Ok(value)=serde_json::from_slice::<Value>(&bytes) else {continue;};
                if value["id"]==page+1 && value["method"].is_null() {response=Some(value);break;}
                if value["id"].is_number() && value["method"].is_string() {
                    let reply=json!({"jsonrpc":"2.0","id":value["id"],"error":{"code":-32601,"message":"Method not supported"}});
                    stdin.write_all(format!("{reply}\n").as_bytes()).await.map_err(|_|"MCP 输入连接已断开")?;
                }
            }
            let response=response.ok_or("MCP 未返回对应请求的响应")?;
            if response.get("error").is_some() {return Err("MCP 返回协议错误，请检查服务配置".into());}
            if page==0 {
                stdin.write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n").await.map_err(|_|"MCP 输入连接已断开")?;
                continue;
            }
            let list=response["result"]["tools"].as_array().ok_or("MCP 未返回有效工具列表")?;
            tools.extend(list.iter().map(|tool|json!({"name":tool["name"],"description":tool["description"]})));
            if tools.len()>5000 {return Err("MCP 工具数量超过 5000".into());}
            cursor=response["result"]["nextCursor"].as_str().map(str::to_owned);
            let Some(next)=&cursor else {return Ok(json!({"tools":tools.len(),"toolList":tools}));};
            if !seen.insert(next.clone()) {return Err("MCP 工具分页游标重复".into());}
        }
        Err("MCP 工具分页超过读取上限".into())
    }).await.map_err(|_|"MCP 工具读取超时，请检查服务是否能正常启动".to_string());
    let _ = child.kill().await;
    let _ = child.wait().await;
    result?
}

pub fn normalize(
    servers: &[Value],
    protocol: &str,
    capabilities: Option<&Value>,
    mut skipped: impl FnMut(String),
) -> Vec<Value> {
    servers
        .iter()
        .filter_map(|source| match normalize_server(source, protocol, capabilities) {
            Ok(server) => Some(server),
            Err(_) => {
                skipped(unavailable(source, "配置无效或当前 Agent 不支持此传输"));
                None
            }
        })
        .collect()
}

pub fn unavailable(server: &Value, reason: &str) -> String {
    let name = server["name"].as_str().filter(|name| !name.trim().is_empty());
    match name {
        Some(name) => format!("已跳过 MCP {name}：{reason}"),
        None => format!("已跳过一项 MCP：{reason}"),
    }
}

pub fn filter_launch(servers: &mut Vec<Value>, protocol: &str, cwd: &str, path: &str) -> Vec<String> {
    let mut names = std::collections::HashSet::new();
    let mut skipped = Vec::new();
    let capabilities = json!({"http":true,"sse":true});
    servers.retain_mut(|server| {
        if let Some(command) = server["command"].as_str() {
            if let Some(program) = resolve_program(command, server["env"]["PATH"].as_str().unwrap_or(path)) {
                server["command"] = json!(program);
            }
        }
        let reason = if normalize_server(server, protocol, Some(&capabilities)).is_err() {
            "配置无效或当前 Agent 不支持此传输"
        } else if !command_available(server, cwd, path) {
            "找不到启动程序"
        } else if !names.insert(server["name"].as_str().unwrap_or_default().to_owned()) {
            "服务名称重复"
        } else {
            return true;
        };
        skipped.push(unavailable(server, reason));
        false
    });
    // These clients use name-keyed maps, but the connection fingerprint sees an
    // array. Sort after first-valid-wins filtering. Equal keys keep Lumo's
    // built-in discovery order. ACP and ZCode consume the original list.
    if matches!(protocol, "codex" | "claude") {
        servers.sort_by_cached_key(|server| match server["name"].as_str().unwrap() {
            "lumo_memory" | "lumo_knowledge" | "lumo_plugins" | "lumo_browser" => (true, Vec::new()),
            name => (false, name.encode_utf16().collect::<Vec<_>>()),
        });
    }
    skipped
}

fn command_available(server: &Value, cwd: &str, path: &str) -> bool {
    let Some(command) = server["command"].as_str() else {
        return true;
    };
    if matches!(server["type"].as_str(), Some("http" | "sse")) {
        return true;
    }
    let program = std::path::Path::new(command);
    if program.is_relative() && program.file_name() != Some(program.as_os_str()) {
        crate::executable_candidate(&std::path::Path::new(cwd).join(program)).is_some()
    } else {
        let path = server["env"]["PATH"].as_str().unwrap_or(path);
        resolve_program(command, path).is_some()
    }
}

/// Codex has moved this bundle between releases. Resolve its unchanged binary
/// suffix in known install locations; never split a path containing spaces or
/// interpret an imported command through a shell.
fn resolve_program(command: &str, path: &str) -> Option<String> {
    if let Some(found) = crate::resolve_command(command, path) { return Some(found); }
    let home = crate::user_home::directory().ok()?;
    if let Some(relative) = command.strip_prefix("~/") {
        if let Some(found) = crate::executable_candidate(&home.join(relative)) { return Some(found); }
    }
    relocated_computer_use(command, &home)
}
fn relocated_computer_use(command: &str, home: &std::path::Path) -> Option<String> {
    let (_, suffix) = command.split_once("/Codex Computer Use.app/")?;
    let suffix = std::path::Path::new(suffix);
    if !suffix.starts_with("Contents") || suffix.components().any(|part| matches!(part, std::path::Component::ParentDir)) { return None; }
    [home.join(".codex/computer-use"), home.join(".codex"), std::path::PathBuf::from("/Applications")]
        .iter().find_map(|root| crate::executable_candidate(&root.join("Codex Computer Use.app").join(suffix)))
}

fn normalize_server(
    source: &Value,
    protocol: &str,
    capabilities: Option<&Value>,
) -> Result<Value, String> {
    let name = source["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("MCP 服务需要 name")?;
    if protocol == "codex"
        && !name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return Err("Codex MCP 服务名称仅支持字母、数字、下划线和连字符".into());
    }
    let kind = source["type"]
        .as_str()
        .unwrap_or(if source["command"].is_string() {
            "stdio"
        } else {
            "http"
        });
    if !["stdio", "http", "sse"].contains(&kind) {
        return Err(format!("不支持的 MCP 传输：{name}/{kind}"));
    }
    let mut result = json!({"name":name});
    if protocol == "codex" {
        result["required"] = json!(false);
        result["startup_timeout_sec"] = json!(source["startup_timeout_sec"].as_u64().unwrap_or(5).clamp(1, 120));
    }
    if kind == "stdio" {
        let command = source["command"]
            .as_str()
            .filter(|c| !c.trim().is_empty())
            .ok_or_else(|| format!("MCP {name} 缺少 command"))?;
        let args = source.get("args").cloned().unwrap_or(json!([]));
        if !args
            .as_array()
            .is_some_and(|a| a.iter().all(Value::is_string))
        {
            return Err(format!("MCP {name} 的 args 必须是字符串数组"));
        }
        let mut env = source.get("env").cloned().unwrap_or(json!({}));
        if let (Some(inherit), Some(env)) = (source["env_vars"].as_array(), env.as_object_mut()) {
            for key in inherit.iter().filter_map(Value::as_str) {
                if !env.contains_key(key) {
                    if let Ok(value) = std::env::var(key) { env.insert(key.into(), json!(value)); }
                }
            }
        }
        let pairs = string_pairs(&env, name)?;
        result["command"] = json!(command);
        result["args"] = args;
        result["env"] = if protocol == "acp" {
            Value::Array(pairs)
        } else {
            env
        };
        if protocol == "claude" {
            result["type"] = json!("stdio");
        }
    } else {
        let url = source["url"]
            .as_str()
            .ok_or_else(|| format!("MCP {name} 缺少 url"))?;
        crate::oauth::transport_url(url)?;
        if protocol == "codex" && kind == "sse" {
            return Err(format!(
                "Codex 不支持旧版 SSE MCP：{name}，请使用 Streamable HTTP"
            ));
        }
        if protocol == "acp" && !capabilities.is_some_and(|c| c[kind] == true) {
            return Err(format!("该 ACP Agent 未声明支持 {kind} MCP：{name}"));
        }
        result["url"] = json!(url);
        let headers = source
            .get("headers")
            .or_else(|| source.get("http_headers"))
            .cloned()
            .unwrap_or(json!({}));
        let pairs = string_pairs(&headers, name)?;
        if protocol == "codex" {
            result["http_headers"] = headers;
        } else {
            result["type"] = json!(kind);
            result["headers"] = if protocol == "acp" {
                Value::Array(pairs)
            } else {
                headers
            };
        }
    }
    Ok(result)
}
fn string_pairs(value: &Value, name: &str) -> Result<Vec<Value>, String> {
    let object = value
        .as_object()
        .ok_or_else(|| format!("MCP {name} 的 env/headers 必须是对象"))?;
    object
        .iter()
        .map(|(key, value)| {
            value
                .as_str()
                .map(|v| json!({"name":key,"value":v}))
                .ok_or_else(|| format!("MCP {name} 的 {key} 必须是字符串"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn launch_order_is_stable_for_pooled_clients_and_preserves_builtin_order() {
        let server = |name: &str| json!({"name":name,"url":format!("https://example.com/{name}")});
        let source = vec![server("zeta"), server("alpha"), server("lumo_memory"), server("lumo_knowledge")];
        let mut ordered = source.clone();
        ordered.swap(0, 1);
        for protocol in ["codex", "claude"] {
            let mut servers = source.clone();
            assert!(filter_launch(&mut servers, protocol, "", "").is_empty());
            assert_eq!(servers, ordered);
            let mut reordered = ordered.clone();
            assert!(filter_launch(&mut reordered, protocol, "", "").is_empty());
            assert_eq!(reordered, servers);
        }
        for protocol in ["acp", "zcode"] {
            let mut servers = source.clone();
            assert!(filter_launch(&mut servers, protocol, "", "").is_empty());
            assert_eq!(servers, source);
        }
    }
    #[test]
    fn launch_order_keeps_first_valid_server_and_original_notice_order() {
        let first = json!({"name":"zeta","url":"https://example.com/first","headers":{"X-Mode":"one"}});
        let other = json!({"name":"alpha","url":"https://example.com/other"});
        let mut servers = vec![
            json!({"name":"zeta","type":"invalid"}),
            first.clone(),
            other.clone(),
            json!({"name":"alpha","url":"https://example.com/ignored"}),
            json!({"name":"zeta","url":"https://example.com/duplicate"}),
        ];
        let notices = filter_launch(&mut servers, "codex", "", "");
        assert_eq!(servers, vec![other, first]);
        assert_eq!(notices, [
            "已跳过 MCP zeta：配置无效或当前 Agent 不支持此传输",
            "已跳过 MCP alpha：服务名称重复",
            "已跳过 MCP zeta：服务名称重复",
        ]);
    }
    #[test]
    fn relocates_codex_computer_use_without_splitting_spaces_or_allowing_parent_traversal() {
        let root = std::env::temp_dir().join(format!("lumo-mcp-relocation-{}", uuid::Uuid::new_v4()));
        let binary = root.join(".codex/computer-use/Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient");
        std::fs::create_dir_all(binary.parent().unwrap()).unwrap();
        let old = "/Users/old/.codex/./Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient";
        // Windows checks extensionless files for the MZ header.
        #[cfg(windows)]
        {
            std::fs::write(&binary, "fixture").unwrap();
            assert!(relocated_computer_use(old, &root).is_none());
        }
        std::fs::write(&binary, b"MZ-fixture").unwrap();
        assert_eq!(
            relocated_computer_use(old, &root).map(std::path::PathBuf::from),
            Some(binary)
        );
        // The traversal target must exist so a missing file cannot mask a broken guard.
        std::fs::write(root.join(".codex/computer-use/private"), b"MZ-fixture").unwrap();
        assert!(relocated_computer_use("/Codex Computer Use.app/Contents/../../private", &root).is_none());
        assert!(relocated_computer_use("/Unknown.app/Contents/MacOS/tool", &root).is_none());
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn transcodes_stdio_and_http_for_acp_and_codex() {
        let source = vec![
            json!({"name":"files","command":"npx","args":["server"],"env":{"ROOT":"/tmp"}}),
            json!({"name":"remote","url":"https://example.com/mcp","headers":{"Authorization":"Bearer test"}}),
        ];
        let acp = normalize(&source, "acp", Some(&json!({"http":true})), |_| {});
        assert_eq!(acp[0]["env"][0], json!({"name":"ROOT","value":"/tmp"}));
        assert_eq!(acp[1]["type"], "http");
        assert_eq!(
            normalize(&source, "codex", None, |_| {})[1]["http_headers"]["Authorization"],
            "Bearer test"
        );
        let mut skipped = Vec::new();
        let available = normalize(&source, "acp", None, |message| skipped.push(message));
        assert_eq!(available.len(), 1);
        assert!(skipped[0].contains("remote"));
        let mut source = source;
        source.push(json!({"name":"bad","command":"x","env":{"N":4}}));
        let available = normalize(&source, "claude", None, |message| skipped.push(message));
        assert_eq!(available.len(), 2);
        assert!(skipped[1].contains("bad"));
    }
}

#[cfg(test)] mod inventory_tests {
 use super::*;
 #[tokio::test] async fn stdio_handshake_pagination_notifications_and_repeated_cursor() {
  let path=std::env::var("PATH").unwrap_or_default();
  let source=json!({"command":"node","args":[format!("{}/../tests/fixtures/mcp-inventory-peer.mjs",env!("CARGO_MANIFEST_DIR"))]});
  let value=inventory(source.clone(),path.clone()).await.unwrap();assert_eq!(value["tools"],2);assert_eq!(value["toolList"][1]["description"],"第二页工具");
  let mut invalid=source;invalid["env"]=json!({"LUMO_QA_REPEAT_CURSOR":"1"});assert!(inventory(invalid,path).await.unwrap_err().contains("游标重复"));
 }
}
