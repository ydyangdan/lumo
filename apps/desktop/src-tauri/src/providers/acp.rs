use super::*;
pub(super) struct Acp;
impl ProviderAdapter for Acp {
    fn reusable(&self) -> bool { true }
    fn models(&self, p: Arc<Process>) -> ModelFuture {
        Box::pin(async move {
            let cursor = crate::cursor_models::is_cursor(&p.request.agent);
            let init = p.initialize_acp().await?;
            let params = json!({"cwd":p.request.cwd,"mcpServers":[]});
            if cursor {
                // Fallback for CLI versions without a working models command.
                // Discovery must never open Cursor's browser sign-in.
                let initial = p.rpc_wait("session/new", params, Some(8)).await?;
                return Ok(acp_models::catalog(&p.request.agent.id, &initial, &initial));
            }
            let initial = acp_session(&p, &init, "session/new", params).await?;
            let mut selected = initial.clone();
            if let (Some(model), Some(session)) =
                (p.request.native_model.as_deref(), initial["sessionId"].as_str())
            {
                if Some(model) != acp_models::current_model(&initial) {
                    // The model switch can replace the reasoning menu. Probe it without a prompt.
                    if acp_models::set_model(&p, session, &mut selected, model).await.is_err() {
                        selected = initial.clone();
                    }
                }
            }
            Ok(acp_models::catalog(&p.request.agent.id, &initial, &selected))
        })
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            account_limits: false,
            custom_models: false,
            live_steering: false,
            native_goals: false,
            context_fork: false,
        }
    }
    fn configure(&self, _cmd: &mut Command, _req: &RunRequest) -> Result<(), String> {
        Ok(())
    }
    fn configure_model(
        &self,
        _cmd: &mut Command,
        _req: &RunRequest,
        _profile: &Profile,
        _secret: &str,
    ) -> Result<(), String> {
        Err("ACP 不提供自定义模型供应商配置".into())
    }
    fn execute(&self, p: Arc<Process>) -> ProviderFuture {
        Box::pin(async move {
            let r = &p.request;
            let prompt = format!("{}\n\n{}", r.instructions, r.prompt);
            let init = p.initialize_acp().await?;
            if init["protocolVersion"] != 1 {
                return Err("ACP 版本不兼容".into());
            }
            let mcp = crate::mcp::normalize(
                &r.mcp_servers,
                "acp",
                Some(&init["agentCapabilities"]["mcpCapabilities"]),
                |message| p.emit("notice", json!({"message":message})),
            );
            let mut params = json!({"cwd":r.cwd,"mcpServers":mcp});
            let result = if let Some(id) = &p.reused_thread {
                json!({"sessionId":id})
            } else {
                let method = if let Some(id) = &r.resume_id {
                    params["sessionId"] = json!(id);
                    restore_method(&init["agentCapabilities"])
                        .ok_or("该 ACP Agent 不支持恢复，请新建会话")?
                } else {
                    "session/new"
                };
                start_with_optional_mcp(&p, params, |params| {
                    acp_session(&p, &init, method, params)
                })
                .await?
            };
            let product = crate::agent_products::adapter(&r.agent);
            product.validate_acp_session(&result)?;
            if let (Some(expected), Some(actual)) =
                (r.resume_id.as_deref(), result["sessionId"].as_str())
            {
                if expected != actual {
                    return Err("ACP 返回的原生会话与请求的恢复 ID 不一致，已停止任务。".into());
                }
            }
            let id = r
                .resume_id
                .clone()
                .or_else(|| result["sessionId"].as_str().map(str::to_string))
                .ok_or("ACP 未返回 sessionId")?;
            p.bind_native_thread(&id).await?;
            p.emit("session", json!({"id":id}));
            let mut options = if p.reused_thread.is_some() {
                p.connection.acp_options.lock().await.clone()
            } else {
                result
            };
            acp_models::apply(&p, &id, &mut options).await?;
            *p.connection.acp_options.lock().await = options;
            p.authorize_dispatch().await?;
            // session/load replays the native transcript through session/update.
            // Lumo already owns that history; only this prompt's output belongs
            // in its new assistant message (including when switching Agents).
            p.acp_prompt_started.store(true, Ordering::Release);
            let result = p
                .rpc_wait(
                    "session/prompt",
                    json!({"sessionId":id,"prompt":crate::attachments::content("acp", &prompt, &r.attachments, Some(&init["agentCapabilities"]["promptCapabilities"]))?}),
                    None,
                )
                .await?;
            let warning = p.acp_prompt_warning.lock().unwrap().take();
            let stop_reason = result["stopReason"].as_str();
            let diagnostic = product.acp_prompt_error(stop_reason, warning.as_deref());
            let outcome = match (stop_reason, diagnostic) {
                (Some("cancelled"), _) => json!({"status":"cancelled"}),
                (_, Some(error)) => json!({"status":"error","error":error}),
                (Some("end_turn"), None) => json!({"status":"completed","error":null}),
                _ => json!({"status":"error","error":result}),
            };
            p.finish(outcome);
            Ok(())
        })
    }

    fn configure_prefix(&self, cmd: &mut Command, req: &RunRequest) -> Result<(), String> {
        if crate::cursor_models::is_cursor(&req.agent)
            && req.reasoning_effort.is_none() && req.session_id != "model-discovery"
        {
            if let Some(model) = &req.native_model {
                let model = if model == "default" { "auto" } else { model };
                cmd.args(["--model", model]);
            }
        }
        Ok(())
    }

    fn incoming(&self, p: Arc<Process>, v: Value) -> EventFuture {
        Box::pin(async move {
            let method = v["method"].as_str().unwrap_or("");
            let data = &v["params"];
            // A reconnect may receive session events before the agent replies.
            let thread = p.thread.lock().await.clone();
            let expected = (!thread.is_empty())
                .then_some(thread.as_str())
                .or(p.reused_thread.as_deref())
                .or(p.request.resume_id.as_deref());
            // Some older agents send permission requests without a sessionId.
            // Preserve their normal approval flow, but never route a different ID.
            let scoped = method == "session/update"
                || (method == "session/request_permission" && data.get("sessionId").is_some());
            if scoped
                && expected.is_some_and(|id| data["sessionId"].as_str() != Some(id))
            {
                // Requests need a response even when their session is no longer active.
                if method == "session/request_permission" && v.get("id").is_some() {
                    let _ = p
                        .reply(v["id"].clone(), json!({"outcome":{"outcome":"cancelled"}}))
                        .await;
                }
                return;
            }
            if handle_client_request(&p, &v).await {
                return;
            }
            match method {
                "session/update" => {
                    let u = &data["update"];
                    let update = u["sessionUpdate"].as_str().unwrap_or("");
                    if update == "config_option_update" && expected.is_some() {
                        acp_models::adopt_options(&mut *p.connection.acp_options.lock().await, u);
                        return;
                    }
                    if update == "available_commands_update" && p.connection_reused && expected.is_none() {
                        return;
                    }
                    if update != "available_commands_update" {
                        if !p.acp_prompt_started.load(Ordering::Acquire) {
                            return;
                        }
                        if data["sessionId"].as_str() != Some(thread.as_str()) { return; }
                    }
                    match update {
                        "agent_message_chunk" => {
                            if let Some(text) = u["content"]["text"].as_str() {
                                emit_message_chunk(&p, u, text);
                            }
                        }
                        "agent_thought_chunk" => {
                            p.emit("thought", json!({"text":u["content"]["text"]}))
                        }
                        "tool_call" | "tool_call_update" => p.emit("tool", u.clone()),
                        "usage_update" => {
                            if let Some(usage) =
                                crate::agent_usage::acp_context(u, &p.request.run_id)
                            {
                                p.emit("usage", usage);
                            }
                        }
                        "plan" => p.emit("plan", u.clone()),
                        "available_commands_update" => {
                            p.emit("commands", json!({"commands":u["availableCommands"]}))
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        })
    }
}

fn emit_message_chunk(p: &Process, update: &Value, text: &str) {
    let product = crate::agent_products::adapter(&p.request.agent);
    let (previous, current) = product.acp_message(
        update,
        text,
        &mut p.acp_prompt_warning.lock().unwrap(),
    );
    if let Some(previous) = previous {
        p.emit("text", json!({"id":"acp","text":previous,"delta":true}));
    }
    if let Some(current) = current {
        p.emit("text", json!({"id":"acp","text":current,"delta":true}));
    }
}

// ACP v1 resume continues a session without replay. History import still requires loadSession.
fn restore_method(capabilities: &Value) -> Option<&'static str> {
    if capabilities["loadSession"] == true {
        Some("session/load")
    } else if capabilities["sessionCapabilities"]["resume"].is_object() {
        Some("session/resume")
    } else {
        None
    }
}

#[test]
fn restore_only_uses_advertised_acp_methods() {
    let mut caps = json!({"sessionCapabilities":{"resume":{}}});
    assert_eq!(restore_method(&caps), Some("session/resume"));
    caps["loadSession"] = json!(true);
    assert_eq!(restore_method(&caps), Some("session/load"));
    assert_eq!(
        restore_method(&json!({"loadSession":true})),
        Some("session/load")
    );
    assert_eq!(restore_method(&json!({})), None);
    for invalid in [Value::Null, json!(false), json!("yes")] {
        assert_eq!(
            restore_method(&json!({"sessionCapabilities":{"resume":invalid}})),
            None
        );
    }
}

async fn authenticate_acp(p: &Process, init: &Value) -> Result<(), String> {
    // Called only after an explicit authentication-required protocol error.
    if init["authMethods"]
        .as_array()
        .is_some_and(|methods| methods.iter().any(|method| method["id"] == "cursor_login"))
    {
        p.rpc("authenticate", json!({"methodId":"cursor_login"})).await.map_err(|_| "Cursor 认证未完成，请先在「设置 → Agents → Cursor → 账号」中登录，再重新检测；若已登录，请检查网络连接。".to_string())?;
    }
    Ok(())
}

async fn acp_session(
    p: &Process,
    init: &Value,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    match p.rpc(method, params.clone()).await {
        Err(error)
            if serde_json::from_str::<Value>(&error)
                .ok()
                .is_some_and(|value| value["code"] == -32000)
                && init["authMethods"].as_array().is_some_and(|methods| {
                    methods.iter().any(|method| method["id"] == "cursor_login")
                }) =>
        {
            authenticate_acp(p, init).await?;
            p.rpc(method, params).await
        }
        result => result,
    }
}
