use super::*;
use crate::types::Agent;

pub(super) fn tools() -> Vec<Value> {
    vec![
        spec("account_list", "查询本机已配置的 Agent、账号实例和模型配置摘要。", page(), &[], true),
        spec("account_health", "只读探测所选账号的登录与模型可用性。includeQuota 查询订阅额度，供应商不支持时返回原因。", json!({
            "agentId":id(),"accountId":id(),"includeModels":{"type":"boolean"},"includeQuota":{"type":"boolean"}
        }), &["agentId"], true),
    ]
}

fn agent_for(snapshot: &Value, args: &Value) -> Result<Agent, String> {
    let config = record(snapshot, "agents", &args["agentId"]).ok_or("执行器不存在")?;
    let mut agent: Agent = serde_json::from_value(config.clone()).map_err(|_| "执行器配置无效")?;
    agent.instance_id = None;
    if let Some(account) = args["accountId"].as_str() {
        record(snapshot, "providerInstances", &args["accountId"])
            .filter(|record| record["agentId"] == agent.id)
            .ok_or("账号不存在或不属于该执行器")?;
        agent.instance_id = Some(account.into());
    }
    Ok(agent)
}

fn probe(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => json!({"status":"available","value":value}),
        Err(error) => {
            let reason = if error.contains("暂未提供") || error.contains("不支持") {
                "unsupported"
            } else if error.contains("正在登录") {
                "login_in_progress"
            } else if error.contains("超时") {
                "timeout"
            } else if error.contains("没有找到 Agent CLI") {
                "cli_missing"
            } else {
                "provider_unavailable"
            };
            json!({"status":"unavailable","reason":reason})
        }
    }
}

pub(super) async fn dispatch(context: &Context, tool: &str, args: &Value) -> Result<Value, String> {
    let snapshot = context.snapshot().await?;
    if tool == "account_list" {
        let mut result = page_of(entries(&snapshot, "agents").map(|a| json!({
            "id":a["id"],"name":a["name"],"protocol":a["protocol"],
            "accounts": entries(&snapshot,"providerInstances").filter(|i| i["agentId"]==a["id"])
                .map(|i|json!({"id":i["id"],"name":i["name"]})).collect::<Vec<_>>()
        })), args);
        result["profiles"] = json!(entries(&snapshot, "profiles")
            .map(|p| json!({
                "id":p["id"],"name":p["name"],"model":p["model"],"hasKey":p["hasKey"]
            }))
            .collect::<Vec<_>>());
        return Ok(result);
    }
    let agent = agent_for(&snapshot, args)?;
    let app = &context.app;
    let mut result = json!({"agentId":agent.id,"accountId":agent.instance_id});
    let detection = crate::detect_agents(app.state::<Hub>(), vec![agent.clone()])
        .await?
        .into_iter()
        .next()
        .unwrap_or(Value::Null);
    result["installed"] = detection["installed"].clone();
    result["readiness"] = detection
        .get("readiness")
        .cloned()
        .unwrap_or(json!(if detection["installed"] == true {
            "unknown"
        } else {
            "cli_missing"
        }));
    if args["includeModels"] != false {
        result["models"] =
            if agent.protocol == "a2a" {
                json!({"status":"unavailable","reason":"server_selected"})
            } else {
                probe(
                    crate::discover_agent_models(app.state::<Hub>(), agent.clone(), None, None)
                        .await
                        .map(|items| {
                            json!(items.iter().map(|model| json!({
                    "id":model["id"],"model":model["model"],"name":model["name"],
                    "displayName":model["displayName"],"isDefault":model["isDefault"],
                    "reasoningEfforts":model["reasoningEfforts"]
                })).collect::<Vec<_>>())
                        }),
                )
            };
    }
    if args["includeQuota"] == true {
        result["quota"] = probe(crate::agent_quota(app.clone(), app.state::<Hub>(), agent).await.and_then(|quota| {
            if quota["available"]==false || entries(&quota,"limits").next().is_none() {
                Err("当前账号暂未提供可读取的额度".into())
            } else {
                Ok(json!({"limits":quota["limits"],"source":quota["source"],"ordinaryUsageAllowed":quota["ordinaryUsageAllowed"]}))
            }
        }));
    }
    Ok(result)
}
