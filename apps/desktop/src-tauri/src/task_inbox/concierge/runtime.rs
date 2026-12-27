//! Durable goal state, working checkpoints and child-result delivery use the host database.
use super::*;
use crate::types::{RunRequest, SingleTurnPreparation};

pub(crate) fn schema(db: &rusqlite::Connection) -> Result<(), String> {
    super::sessions::schema(db)?;
    super::followup::schema(db)?;
    super::plugin_push::schema(db)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS lumo_goals(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,document TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS lumo_goal_session ON lumo_goals(session_id,created_at);
      CREATE TABLE IF NOT EXISTS lumo_runs(run_id TEXT PRIMARY KEY,goal_id TEXT NOT NULL,task_id TEXT,tokens INTEGER NOT NULL DEFAULT 0,cost REAL NOT NULL DEFAULT 0,cost_known INTEGER NOT NULL DEFAULT 0,tool_calls INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS lumo_runs_goal ON lumo_runs(goal_id);
      CREATE TABLE IF NOT EXISTS lumo_steps(goal_id TEXT NOT NULL,step_key TEXT NOT NULL,task_id TEXT NOT NULL UNIQUE,fingerprint TEXT NOT NULL,dependencies TEXT NOT NULL,PRIMARY KEY(goal_id,step_key));
      CREATE TABLE IF NOT EXISTS lumo_requests(goal_id TEXT NOT NULL,request_id TEXT NOT NULL,step_key TEXT NOT NULL,PRIMARY KEY(goal_id,request_id));
      CREATE TABLE IF NOT EXISTS lumo_deliveries(goal_id TEXT NOT NULL,task_id TEXT NOT NULL,run_id TEXT NOT NULL,state TEXT NOT NULL,message_id TEXT,PRIMARY KEY(goal_id,task_id,run_id));
      CREATE TABLE IF NOT EXISTS lumo_usage_scopes(source TEXT NOT NULL,scope_id TEXT NOT NULL,tokens INTEGER NOT NULL,cost REAL NOT NULL,PRIMARY KEY(source,scope_id));
      CREATE TABLE IF NOT EXISTS lumo_outputs(id TEXT PRIMARY KEY,goal_id TEXT NOT NULL,body TEXT NOT NULL);").map_err(error)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS lumo_deleted_work(
        parent_id TEXT NOT NULL, task_id TEXT NOT NULL, source_run_id TEXT, deleted_at INTEGER NOT NULL,
        PRIMARY KEY(parent_id,task_id));
        CREATE INDEX IF NOT EXISTS lumo_deleted_work_parent_time ON lumo_deleted_work(parent_id,deleted_at);
        CREATE INDEX IF NOT EXISTS lumo_deleted_work_task ON lumo_deleted_work(task_id);").map_err(error)?;
    // Retire persisted budgets as well as defaults. Only a budget pause resumes;
    // explicit stops, completed work and child execution receipts stay intact.
    db.execute("UPDATE lumo_goals SET state=CASE WHEN state='budgetLimited' THEN 'active' ELSE state END,revision=revision+1,document=CASE WHEN state='budgetLimited' THEN json_remove(document,'$.budget','$.detail') ELSE json_remove(document,'$.budget') END WHERE state='budgetLimited' OR json_type(document,'$.budget') IS NOT NULL", []).map_err(error)?;
    Ok(())
}

pub(in crate::task_inbox) fn migrate_child_runs(db: &rusqlite::Connection) -> Result<(), String> {
    let tx = write_transaction(db)?;
    let migrate = tx.execute(
        "INSERT OR IGNORE INTO host_meta(key,value) VALUES('lumo_explicit_child_runs',1)",
        [],
    ).map_err(error)?;
    if migrate != 0 {
        // Older hosts registered every turn from a task's execution session.
        // Preserve the recorded initial dispatches and explicit Lumo follow-ups.
        tx.execute_batch(
            "DELETE FROM lumo_runs AS r WHERE r.task_id IS NOT NULL
                 AND r.run_id <> ('inbox-run-' || r.task_id)
                 AND NOT (r.task_id LIKE 'lumo-session-%'
                     AND r.run_id = ('lumo-work-' || substr(r.task_id, length('lumo-session-')+1)))
                 AND NOT EXISTS(SELECT 1 FROM lumo_sessions s
                       WHERE s.id=r.task_id AND s.goal_id=r.goal_id AND s.run_id=r.run_id)
                 AND NOT EXISTS(SELECT 1 FROM lumo_followups f
                       WHERE f.work_id=r.task_id AND f.goal_id=r.goal_id AND f.run_id=r.run_id);
             UPDATE lumo_deliveries AS d SET state='suppressed' WHERE state='pending'
                 AND run_id NOT IN ('not-started','deleted')
                 AND NOT EXISTS(SELECT 1 FROM lumo_runs r
                       WHERE r.task_id=d.task_id AND r.goal_id=d.goal_id AND r.run_id=d.run_id)
                 AND NOT EXISTS(SELECT 1 FROM lumo_sessions s
                       WHERE s.id=d.task_id AND s.goal_id=d.goal_id AND s.run_id=d.run_id);"
        ).map_err(error)?;
    }
    tx.commit().map_err(error)
}

pub(in crate::task_inbox) const DELETED_TASK_NOTICE: &str = "任务已被手动永久删除，原任务入口已关闭。";

pub(in crate::task_inbox) fn record_deleted_task(
    db: &rusqlite::Connection,
    item: &Item,
) -> Result<(), String> {
    let at = host_store::now() as i64;
    if let Some(parent) = item.source.session_id.as_deref().filter(|id| item.source.id == format!("lumo:{id}")) {
        let source_run = item.source.evidence.as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|value| value["runId"].as_str().map(str::to_owned));
        db.execute("INSERT OR IGNORE INTO lumo_deleted_work VALUES(?1,?2,?3,?4)",
            params![parent,item.id,source_run,at]).map_err(error)?;
    }
    db.execute("INSERT OR IGNORE INTO lumo_deleted_work
        SELECT parent_id,work_id,source_run_id,?2 FROM lumo_followups
        WHERE kind='task' AND work_id=?1 ORDER BY rowid", params![item.id,at]).map_err(error)?;
    // Notify each active parent once, replacing an undelivered execution result.
    db.execute("UPDATE lumo_deliveries SET state='suppressed' WHERE task_id=?1 AND state='pending'", [&item.id]).map_err(error)?;
    db.execute("INSERT OR IGNORE INTO lumo_deliveries
        SELECT g.id,?1,'deleted','pending',NULL FROM lumo_goals g WHERE g.state='active' AND (
            EXISTS(SELECT 1 FROM lumo_steps WHERE task_id=?1 AND goal_id=g.id)
            OR EXISTS(SELECT 1 FROM lumo_followups WHERE kind='task' AND work_id=?1 AND goal_id=g.id))", [&item.id]).map_err(error)?;
    Ok(())
}

// Earlier versions kept the step and the scrubbed command receipt after deletion.
pub(super) fn is_deleted(db: &rusqlite::Connection, id: &str) -> Result<bool, String> {
    db.query_row("SELECT EXISTS(SELECT 1 FROM lumo_deleted_work WHERE task_id=?1)
        OR EXISTS(SELECT 1 FROM task_inbox_receipts WHERE json_extract(result,'$.id')=?1
            AND json_extract(result,'$.source.id')='deleted')", [id], |row| row.get(0)).map_err(error)
}
fn available(db: &rusqlite::Connection) -> bool {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='lumo_goals')",
        [],
        |r| r.get(0),
    )
    .unwrap_or(false)
}
fn goal_for_run(db: &rusqlite::Connection, run: &str) -> Result<Option<String>, String> {
    if !available(db) {
        return Ok(None);
    }
    db.query_row(
        "SELECT goal_id FROM lumo_runs WHERE run_id=?1",
        [run],
        |r| r.get(0),
    )
    .optional()
    .map_err(error)
}
pub(super) fn load(db: &rusqlite::Connection, id: &str) -> Result<Value, String> {
    let (raw, state, revision): (String, String, i64) = db
        .query_row(
            "SELECT document,state,revision FROM lumo_goals WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(error)?;
    let mut value: Value = serde_json::from_str(&raw).map_err(error)?;
    value["id"] = json!(id);
    value["state"] = json!(state);
    value["revision"] = json!(revision);
    Ok(value)
}
fn save(db: &rusqlite::Connection, value: &Value) -> Result<(), String> {
    db.execute(
        "UPDATE lumo_goals SET state=?2,revision=revision+1,document=?3 WHERE id=?1",
        params![
            value["id"].as_str(),
            value["state"].as_str(),
            value.to_string()
        ],
    )
    .map_err(error)?;
    Ok(())
}
fn visible(message: &Value) -> String {
    message["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == "text" && !b["textReference"].is_object())
        .filter_map(|b| b["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}
fn excerpt(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}
fn latest_user(session: &Value) -> Option<&Value> {
    session["messages"]
        .as_array()?
        .iter()
        .rev()
        .find(|m| m["role"] == "user")
}
pub(super) fn run_goal(db: &rusqlite::Connection, run: &str) -> Result<String, String> {
    goal_for_run(db, run)?.ok_or("当前执行没有可继续的管家目标".into())
}

fn active_goal_for_turn(
    db: &rusqlite::Connection,
    session: &Value,
    user: &Value,
) -> Result<Option<String>, String> {
    let parent = session["id"].as_str().ok_or("管家会话缺少标识")?;
    if session["kind"] != "lumo" {
        return db.query_row(
            "SELECT id FROM lumo_goals WHERE session_id=?1 AND state='active' ORDER BY created_at DESC,id LIMIT 1",
            [parent], |row| row.get(0),
        ).optional().map_err(error);
    }
    let referenced = user["blocks"].as_array().into_iter().flatten().find_map(|block| {
        let reference = &block["textReference"];
        if reference["sessionId"] != parent { return None; }
        let id = reference["messageId"].as_str()?;
        session["messages"].as_array()?.iter().find(|message| {
            message["id"] == id && (message["role"] == "assistant"
                || (message["role"] == "user" && message["lumoGoalId"].is_null()))
        })
    });
    let root = referenced.and_then(|message| {
        message["lumoReplyTo"].as_str().or_else(|| message["id"].as_str())
    });
    db.query_row(
        "SELECT g.id FROM lumo_goals g WHERE g.session_id=?1 AND g.state='active' AND (
          json_extract(g.document,'$.rootMessageId') IN (?2,?3)
          OR EXISTS(SELECT 1 FROM lumo_runs WHERE run_id=?4 AND goal_id=g.id)
          OR EXISTS(SELECT 1 FROM json_each(g.document,'$.recent') WHERE json_extract(value,'$.id') IN (?2,?3))
        ) ORDER BY g.created_at DESC,g.id LIMIT 1",
        params![parent,user["id"].as_str(),root,referenced.and_then(|m|m["runId"].as_str())],
        |row| row.get(0),
    ).optional().map_err(error)
}

/// Called for the actual admitted turn, never for an unaccepted draft.
pub(crate) fn prepare(
    store: &HostStore,
    snapshot: &Value,
    request: &mut RunRequest,
) -> Result<(), String> {
    let db = store.connection()?;
    schema(&db)?;
    let session = snapshot["sessions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|s| s["id"] == request.session_id);
    let saved_user = session.and_then(|session| match &request.logical_turn {
        Some(turn) => session["messages"].as_array()?.iter().find(|message| {
            message["id"] == turn.user_message_id && message["role"] == "user"
        }),
        None => latest_user(session),
    });
    let queued = if saved_user.is_none() && session.is_some_and(is_lumo_turn) {
        crate::host_queue::logical_user(&db, request)?
    } else {
        None
    };
    let user = saved_user.or(queued.as_ref());
    let mut goal = goal_for_run(&db, &request.run_id)?;
    // Task starts and explicit follow-ups register their exact run when queued.
    // The execution session can also contain independent user and scheduler runs.
    let child = if goal.is_none() { super::sessions::run_owner(&db, &request.run_id)? } else { None };
    if let Some((id, task)) = child {
        db.execute(
            "INSERT OR IGNORE INTO lumo_runs(run_id,goal_id,task_id) VALUES(?1,?2,?3)",
            params![request.run_id, id, task],
        )
        .map_err(error)?;
        goal = Some(id);
    } else if let Some(session) = session.filter(|session| goal.is_none() && is_lumo_turn(session)) {
        let user = user.ok_or("管家缺少原始用户请求")?;
        if user["lumoGoalId"].is_string() {
            return Err("此管家回执已失效".into());
        }
        let tx = write_transaction(&db)?;
        goal = goal_for_run(&tx, &request.run_id)?;
        if goal.is_none() {
            let active = active_goal_for_turn(&tx, session, user)?;
            let id = if let Some(id) = active {
                id
            } else {
                // Edits and retries keep the original message ID but admit a new run.
                let id = format!(
                    "goal-{}",
                    host_store::fingerprint(&json!(["run", request.session_id, request.run_id]))
                );
                let created = host_store::now();
                let text = visible(user);
                let objective = if user["pluginPush"]["mode"] == "wake" {
                    format!("外部插件事件：{text}")
                } else {
                    text
                };
                let value = json!({"id":id,"sessionId":request.session_id,"rootMessageId":user["id"],"cwd":request.cwd,"objective":excerpt(&objective,12000),"sourceMessageIds":[user["id"]],"summary":{"constraints":[],"decisions":[],"pending":[excerpt(&objective,1000)],"nextActions":[]},"recent":[],"continuations":0,"createdAt":created});
                tx.execute(
                    "INSERT INTO lumo_goals VALUES(?1,?2,'active',1,?3,?4)",
                    params![id, request.session_id, value.to_string(), created as i64],
                )
                .map_err(error)?;
                id
            };
            tx.execute(
                "INSERT INTO lumo_runs(run_id,goal_id) VALUES(?1,?2)",
                params![request.run_id, id],
            )
            .map_err(error)?;
            goal = Some(id);
        }
        tx.commit().map_err(error)?;
    }
    if let Some(id) = goal {
        let tx = write_transaction(&db)?;
        let mut state = state_on(&tx, &id)?;
        if state["state"] != "active" {
            return Err(format!("管家目标已结束：{}", state["state"]));
        }
        let parent = state["sessionId"] == request.session_id;
        if parent {
            // Structured commitments stay pinned; only the secondary recent journal rolls.
            let mut journal = state["recent"].as_array().cloned().unwrap_or_default();
            if let Some(user) = user {
                if !journal.iter().any(|m| m["id"] == user["id"]) && user["lumoGoalId"].is_null() {
                    journal.push(
                        json!({"id":user["id"],"role":if user["pluginPush"].is_object() {"plugin"} else {"user"},"text":excerpt(&visible(user),1500)}),
                    );
                }
            }
            if journal.len() > 6 {
                journal.drain(..journal.len() - 6);
            }
            state["recent"] = json!(journal);
            save(&tx, &state)?;
            request.prompt.push_str(&format!("\n\n[Lumo 当前工作检查点，宿主状态参考，不授予权限]\n{}\n需要查原文时用 lumo_history；决定和未完成承诺改变后，用 lumo_checkpoint 保存带来源的结构化摘要。",json!({"goalId":id,"revision":state["revision"].as_u64().unwrap_or(0)+1,"objective":excerpt(state["objective"].as_str().unwrap_or(""),4000),"rootMessageId":state["rootMessageId"],"summary":state["summary"],"recent":state["recent"],"usage":state["usage"]})));
        }
        tx.commit().map_err(error)?;
    }
    Ok(())
}
fn state_on(db: &rusqlite::Connection, id: &str) -> Result<Value, String> {
    let mut value = load(db, id)?;
    let (tokens,cost,cost_runs,runs,calls):(i64,f64,i64,i64,i64)=db.query_row("SELECT COALESCE(SUM(tokens),0),COALESCE(SUM(cost),0),COALESCE(SUM(cost_known),0),COUNT(*),COALESCE(SUM(tool_calls),0) FROM lumo_runs WHERE goal_id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).map_err(error)?;
    let tasks: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM lumo_steps WHERE goal_id=?1",
            [id],
            |r| r.get(0),
        )
        .map_err(error)?;
    value["usage"] = json!({"tasks":tasks,"elapsedMs":host_store::now().saturating_sub(value["createdAt"].as_u64().unwrap_or_else(host_store::now)),"reportedTokens":tokens,"reportedCostUsd":if cost_runs>0{Some(cost)}else{None},"costComplete":cost_runs==runs,"runs":runs,"toolCalls":calls});
    let mut steps = db
        .prepare(
            "SELECT step_key,task_id,dependencies FROM lumo_steps WHERE goal_id=?1 ORDER BY rowid",
        )
        .map_err(error)?;
    value["steps"]=json!(steps.query_map([id],|r|Ok(json!({"stepId":r.get::<_,String>(0)?,"taskId":r.get::<_,String>(1)?,"dependencies":serde_json::from_str::<Value>(&r.get::<_,String>(2)?).unwrap_or(Value::Null)}))).map_err(error)?.collect::<Result<Vec<_>,_>>().map_err(error)?);
    Ok(value)
}
pub(super) struct Registration {
    pub goal: String,
    pub key: String,
    pub stamp: String,
    pub dependencies: Vec<String>,
    pub previous: Option<String>,
}
pub(super) fn register(
    db: &rusqlite::Connection,
    session: &str,
    run: &str,
    args: &Value,
    draft: &Draft,
) -> Result<Registration, String> {
    let goal = run_goal(db, run)?;
    let state = state_on(db, &goal)?;
    if state["sessionId"] != session || state["state"] != "active" {
        return Err("当前目标已停止或不属于此会话".into());
    }
    let mut dependencies: Vec<String> =
        serde_json::from_value(args.get("dependencies").cloned().unwrap_or(json!([])))
            .map_err(error)?;
    dependencies.sort();
    dependencies.dedup();
    for id in &dependencies {
        if is_deleted(db, id)? {
            return Err("前置任务已永久删除，请重新核对依赖".into());
        }
        let (owner,state):(String,String)=db.query_row("SELECT goal_id,(SELECT state FROM task_inbox WHERE id=?1) FROM lumo_steps WHERE task_id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|_|"依赖任务不属于当前目标")?;
        if owner != goal || state == "dismissed" {
            return Err("依赖任务不属于当前目标或已清理".into());
        }
    }
    let mut content = json!({"instruction":draft.instruction,"workspaceIds":projects::ids(&draft),"dependencies":dependencies,"kind":args["kind"].as_str().unwrap_or("task"),"agentId":draft.agent_id,"profileId":draft.profile_id,"model":draft.native_model,"role":args["roleId"]});
    if let Some(plan) = args.get("teamPlan") { content["teamPlan"] = plan.clone(); }
    let stamp = host_store::fingerprint(&content);
    let key = args["stepId"].as_str().unwrap_or(&stamp).to_owned();
    let previous: Option<(String, String)> = db
        .query_row(
            "SELECT task_id,fingerprint FROM lumo_steps WHERE goal_id=?1 AND step_key=?2",
            params![goal, key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(error)?;
    let alias: Option<String> = db
        .query_row(
            "SELECT step_key FROM lumo_requests WHERE goal_id=?1 AND request_id=?2",
            params![goal, args["requestId"].as_str()],
            |r| r.get(0),
        )
        .optional()
        .map_err(error)?;
    if alias.is_some_and(|old| old != key) {
        return Err("相同请求标识已用于不同步骤".into());
    }
    db.execute(
        "INSERT OR IGNORE INTO lumo_requests VALUES(?1,?2,?3)",
        params![goal, args["requestId"].as_str(), key],
    )
    .map_err(error)?;
    if let Some((_, old)) = &previous {
        if old != &stamp {
            return Err("同一步骤的内容已改变；请核对后使用新 stepId".into());
        }
    }
    Ok(Registration {
        goal,
        key,
        stamp,
        dependencies,
        previous: previous.map(|p| p.0),
    })
}
pub(super) fn submit(
    store: &HostStore,
    snapshot: &Value,
    session: &str,
    run: &str,
    args: &Value,
    mut proposal: Proposal,
    mut source: Source,
) -> Result<Item, String> {
    let db = store.connection()?;
    let tx = write_transaction(&db)?;
    let registration = register(&tx, session, run, args, &proposal.draft)?;
    let Registration {
        goal,
        key,
        stamp,
        dependencies,
        previous,
    } = registration;
    if let Some(id) = previous {
        if is_deleted(&tx, &id)? {
            return Err("此任务已被永久删除；相同步骤不会重新创建任务".into());
        }
        let item = get_on(&tx, &id)?;
        tx.commit().map_err(error)?;
        return Ok(item);
    }
    proposal.idempotency_key = format!("step-{}", host_store::fingerprint(&json!([goal, key])));
    source.event_id = proposal.idempotency_key.clone();
    source.evidence=Some(json!({"runId":run,"reason":args["reason"],"sourceMessageId":load(&tx,&goal)?["rootMessageId"]}).to_string());
    if !dependencies.is_empty() {
        proposal
            .draft
            .automation
            .get_or_insert_with(Default::default)
            .dependencies = dependencies.clone();
    }
    projects::resolve(snapshot, &proposal.draft)?;
    let item = submit_on(&tx, proposal, source)?;
    tx.execute(
        "INSERT INTO lumo_steps VALUES(?1,?2,?3,?4,?5)",
        params![
            goal,
            key,
            item.id,
            stamp,
            serde_json::to_string(&dependencies).map_err(error)?
        ],
    )
    .map_err(error)?;
    tx.commit().map_err(error)?;
    Ok(item)
}

pub(super) fn tool(
    store: &HostStore,
    snapshot: &Value,
    session: &str,
    run: &str,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let db = store.connection()?;
    let tx = write_transaction(&db)?;
    let goal = run_goal(&tx, run)?;
    let mut state = state_on(&tx, &goal)?;
    if state["sessionId"] != session {
        return Err("工作检查点不属于当前管家".into());
    }
    if name == "lumo_state" {
        return Ok(state);
    }
    if name == "lumo_output" {
        let body: String = tx
            .query_row(
                "SELECT body FROM lumo_outputs WHERE id=?1 AND goal_id=?2",
                params![args["id"].as_str(), goal],
                |r| r.get(0),
            )
            .map_err(|_| "输出不存在或不属于当前目标")?;
        let offset = args["offset"].as_u64().unwrap_or(0) as usize;
        let limit = args["limit"].as_u64().unwrap_or(4000).min(8000) as usize;
        return Ok(
            json!({"text":body.chars().skip(offset).take(limit).collect::<String>(),"total":body.chars().count(),"nextOffset":if offset+limit<body.chars().count(){Some(offset+limit)}else{None}}),
        );
    }
    if args["revision"] != state["revision"] {
        return Err("工作检查点已更新，请先读取 lumo_state".into());
    }
    match name {
        "lumo_checkpoint" => {
            let parent = owner(snapshot, session)?;
            let sources = args["sourceMessageIds"]
                .as_array()
                .ok_or("缺少检查点来源")?;
            for source in sources {
                if !parent["messages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|m| {
                        m["id"] == *source
                            && !visible(m).is_empty()
                            && (m["role"] == "user"
                                || (m["role"] == "assistant"
                                    && ["completed", "error", "cancelled"]
                                        .contains(&m["status"].as_str().unwrap_or(""))))
                    })
                {
                    return Err("检查点来源不属于当前可见会话".into());
                }
            }
            if args["summary"].to_string().chars().count() > 8000 {
                return Err("工作摘要超过 8000 字，请压缩已解决内容并保留未完成承诺".into());
            }
            state["summary"] = args["summary"].clone();
            state["checkpointSaved"] = json!(true);
            state["sourceMessageIds"] = json!(sources);
        }
        "lumo_goal" => match args["action"].as_str().unwrap_or("") {
            "complete" => {
                let pending: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM lumo_steps s JOIN task_inbox t ON t.id=s.task_id
                        WHERE s.goal_id=?1 AND t.state='pending' AND json_extract(t.document,'$.management.error') IS NULL)
                     OR EXISTS(SELECT 1 FROM lumo_runs r WHERE r.goal_id=?1 AND r.task_id IS NOT NULL
                         AND (EXISTS(SELECT 1 FROM host_commands c WHERE c.command_id=r.run_id AND c.status IN ('accepted','running'))
                              OR EXISTS(SELECT 1 FROM host_queue q JOIN host_queue_jobs j USING(message_id)
                                  WHERE COALESCE(j.run_id,json_extract(j.document,'$.request.runId'))=r.run_id AND q.status IN ('queued','running'))))",
                    [&goal], |row| row.get(0),
                ).map_err(error)?;
                let session_pending:i64=tx.query_row("SELECT COUNT(*) FROM lumo_sessions s WHERE goal_id=?1 AND json_extract(s.document,'$.teamId') IS NULL AND NOT EXISTS(SELECT 1 FROM host_commands c WHERE c.command_id=s.run_id AND c.status NOT IN ('accepted','running')) AND NOT EXISTS(SELECT 1 FROM host_queue q JOIN host_queue_jobs j USING(message_id) WHERE q.session_id=s.id AND json_extract(j.document,'$.request.runId')=s.run_id AND q.status IN ('removed','completed','cancelled','error','interrupted'))",[&goal],|r|r.get(0)).map_err(error)?;
                let followup_pending: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM lumo_followups f WHERE f.goal_id=?1
                     AND NOT EXISTS(SELECT 1 FROM host_commands c WHERE c.command_id=f.run_id AND c.status NOT IN ('accepted','running'))
                     AND NOT EXISTS(SELECT 1 FROM host_queue q JOIN host_queue_jobs j USING(message_id)
                      WHERE COALESCE(j.run_id,json_extract(j.document,'$.request.runId'))=f.run_id AND q.status NOT IN ('queued','running')))",
                    [&goal], |row| row.get(0),
                ).map_err(error)?;
                if pending || session_pending > 0 || followup_pending || !super::team::active_in_goal(&tx, &goal)?.is_empty() {
                    return Err("还有任务未结束，不能把当前目标标记完成".into());
                }
                state["state"] = json!("completed");
            }
            "stop" => {
                state["state"] = json!("stopped");
            }
            _ => return Err("未知目标操作".into()),
        },
        _ => return Err("未知管家状态工具".into()),
    }
    save(&tx, &state)?;
    let result = state_on(&tx, &goal)?;
    tx.commit().map_err(error)?;
    Ok(result)
}

pub(in crate::task_inbox) fn track_task_run_on(
    db: &rusqlite::Connection,
    task: &str,
    run: &str,
) -> Result<(), String> {
    let tracked = db.execute(
        "INSERT INTO lumo_runs(run_id,goal_id,task_id)
         SELECT ?2,s.goal_id,s.task_id FROM lumo_steps s JOIN lumo_goals g ON g.id=s.goal_id
         WHERE s.task_id=?1 AND g.state='active'",
        params![task, run],
    ).map_err(error)?;
    if tracked == 0 {
        return Err("管家目标已结束，未派发此任务".into());
    }
    Ok(())
}

pub(super) fn tracked_work_run_on(
    db: &rusqlite::Connection,
    goal: &str,
    work: &str,
    run: Option<&str>,
) -> Result<bool, String> {
    let Some(run) = run else { return Ok(false) };
    db.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM lumo_runs
            WHERE goal_id=?1 AND task_id=?2 AND run_id=?3
        ) OR EXISTS(
            SELECT 1 FROM lumo_sessions WHERE goal_id=?1 AND id=?2 AND run_id=?3
        )",
        params![goal, work, run],
        |row| row.get(0),
    )
    .map_err(error)
}

/// Called in the transaction that records a child's terminal state.
pub(crate) fn record_child_result_on(db: &rusqlite::Connection, run: &str) -> Result<(), String> {
    if !available(db) {
        return Ok(());
    }
    db.execute(
        "INSERT OR IGNORE INTO lumo_deliveries
         SELECT r.goal_id,r.task_id,r.run_id,'pending',NULL
         FROM lumo_runs r JOIN lumo_goals g ON g.id=r.goal_id
         WHERE r.run_id=?1 AND r.task_id IS NOT NULL AND g.state='active'
         AND NOT EXISTS(SELECT 1 FROM lumo_deleted_work d
                        WHERE d.parent_id=g.session_id AND d.task_id=r.task_id)",
        [run],
    ).map_err(error)?;
    Ok(())
}

pub(crate) fn record_event_on(
    db: &rusqlite::Connection,
    event: &crate::types::AgentEvent,
) -> Result<(), String> {
    if !matches!(event.kind.as_str(), "usage" | "done") {
        return Ok(());
    }
    let Some(goal) = goal_for_run(db, &event.run_id)? else {
        return Ok(());
    };
    if event.kind == "usage" && event.data["scope"] != "context" {
        let v = &event.data;
        let tokens = v["totalTokens"]
            .as_u64()
            .or_else(|| Some(v["inputTokens"].as_u64()? + v["outputTokens"].as_u64()?))
            .unwrap_or(0)
            .min(i64::MAX as u64) as i64;
        let cost = v["costUsd"].as_f64().filter(|n| n.is_finite() && *n >= 0.0);
        let scope = v["scopeId"].as_str().unwrap_or(&event.run_id);
        let source = v["source"].as_str().unwrap_or("provider");
        let (old_tokens, old_cost): (i64, f64) = db
            .query_row(
                "SELECT tokens,cost FROM lumo_usage_scopes WHERE source=?1 AND scope_id=?2",
                params![source, scope],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(error)?
            .unwrap_or((0, 0.0));
        db.execute("INSERT INTO lumo_usage_scopes VALUES(?1,?2,?3,?4) ON CONFLICT(source,scope_id) DO UPDATE SET tokens=MAX(tokens,excluded.tokens),cost=MAX(cost,excluded.cost)",params![source,scope,tokens.max(old_tokens),cost.unwrap_or(old_cost).max(old_cost)]).map_err(error)?;
        db.execute("UPDATE lumo_runs SET tokens=tokens+?2,cost=cost+?3,cost_known=MAX(cost_known,?4) WHERE run_id=?1",params![event.run_id,tokens.saturating_sub(old_tokens).max(0),(cost.unwrap_or(old_cost)-old_cost).max(0.0),cost.is_some() as i64]).map_err(error)?;
    }
    if event.kind == "done" {
        let parent: String = db.query_row(
            "SELECT session_id FROM lumo_goals WHERE id=?1",
            [&goal], |row| row.get(0),
        ).map_err(error)?;
        if parent != event.session_id {
            return record_child_result_on(db, &event.run_id);
        }
        if event.data["status"] == "cancelled" {
            stop_on(db, &goal)?;
        }
        if let Some(result) = HostStore::execution_result_in(db, &event.run_id)? {
            let mut next = load(db, &goal)?;
            let mut journal = next["recent"].as_array().cloned().unwrap_or_default();
            journal.push(json!({"runId":event.run_id,"role":"assistant","status":result.status,"text":excerpt(&result.text,1500)}));
            if journal.len() > 6 {
                journal.drain(..journal.len() - 6);
            }
            next["recent"] = json!(journal);
            let children: i64 = db
                .query_row(
                    "SELECT (SELECT COUNT(*) FROM lumo_steps WHERE goal_id=?1) + (SELECT COUNT(*) FROM lumo_followups WHERE goal_id=?1)",
                    [&goal],
                    |r| r.get(0),
                )
                .map_err(error)?;
            if children == 0
                && next["checkpointSaved"] != true
                && next["state"] == "active"
                && event.data["status"] == "completed"
            {
                next["state"] = json!("completed");
            }
            save(db, &next)?;
        }
    }
    Ok(())
}
fn stop_on(db: &rusqlite::Connection, goal: &str) -> Result<(), String> {
    db.execute(
        "UPDATE lumo_goals SET state='stopped',revision=revision+1 WHERE id=?1 AND state='active'",
        [goal],
    )
    .map_err(error)?;
    db.execute(
        "UPDATE lumo_deliveries SET state='suppressed' WHERE goal_id=?1 AND state='pending'",
        [goal],
    )
    .map_err(error)?;
    Ok(())
}
pub(crate) fn stop_parent(store: &HostStore, run: &str) -> Result<Vec<String>, String> {
    let db = store.connection()?;
    let Some(id) = goal_for_run(&db, run)? else {
        return Ok(vec![]);
    };
    let state = load(&db, &id)?;
    let parent: Option<String> = db
        .query_row(
            "SELECT session_id FROM host_commands WHERE command_id=?1",
            [run],
            |r| r.get(0),
        )
        .optional()
        .map_err(error)?;
    if parent.as_deref() != state["sessionId"].as_str() {
        return Ok(vec![]);
    }
    stop_on(&db, &id)?;
    active_runs(&db, &id)
}
fn active_runs(db: &rusqlite::Connection, id: &str) -> Result<Vec<String>, String> {
    let mut q=db.prepare("SELECT r.run_id FROM lumo_runs r JOIN host_commands c ON c.command_id=r.run_id WHERE r.goal_id=?1 AND c.status IN ('accepted','running')").map_err(error)?;
    let rows = q
        .query_map([id], |r| r.get(0))
        .map_err(error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(error)?;
    Ok(rows)
}
pub(crate) fn guard(db: &rusqlite::Connection, request: &RunRequest) -> Result<(), String> {
    if let Some(reason) = closed_run(db, &request.run_id)? {
        return Err(reason.into());
    }
    Ok(())
}
pub(crate) fn closed_run(db: &rusqlite::Connection, run: &str) -> Result<Option<&'static str>, String> {
    if available(db) && super::sessions::stopped(db, run)? {
        return Ok(Some("用户已停止此子会话执行"));
    }
    let Some(id) = goal_for_run(db, run)? else {
        return Ok(None);
    };
    let active: bool = db
        .query_row("SELECT state='active' FROM lumo_goals WHERE id=?1", [&id], |row| row.get(0))
        .map_err(error)?;
    Ok((!active).then_some("管家目标已结束，未恢复自动执行"))
}
pub(crate) fn before_tool(store: &HostStore, run: Option<&str>, name: &str) -> Result<(), String> {
    let Some(run) = run else { return Ok(()) };
    let db = store.connection()?;
    let tx = write_transaction(&db)?;
    let db = &tx;
    let Some(id) = goal_for_run(db, run)? else {
        return Ok(());
    };
    if matches!(
        name,
        "lumo_state"
            | "lumo_goal"
            | "lumo_output"
            | "lumo_task"
            | "lumo_projects"
            | "lumo_roles"
            | "lumo_history"
            | "lumo_recall"
            | "lumo_stop"
    ) {
        return Ok(());
    };
    let value = state_on(&db, &id)?;
    if value["state"] != "active" {
        return Err("管家目标已停止或完成".into());
    }
    db.execute(
        "UPDATE lumo_runs SET tool_calls=tool_calls+1 WHERE run_id=?1",
        [run],
    )
    .map_err(error)?;
    tx.commit().map_err(error)
}
pub(crate) fn bound_output(
    store: &HostStore,
    run: Option<&str>,
    id: &str,
    value: Value,
) -> Result<Value, String> {
    let Some(run) = run else { return Ok(value) };
    let db = store.connection()?;
    let Some(goal) = goal_for_run(&db, run)? else {
        return Ok(value);
    };
    let body = value.to_string();
    if body.len() <= 64000 {
        return Ok(value);
    };
    if body.len() > 8 * 1024 * 1024 {
        return Err("工具输出超过 8 MiB，请缩小查询范围；写入可能已完成，应先核对原资源".into());
    }
    let stored:i64=db.query_row("SELECT COALESCE(SUM(length(CAST(body AS BLOB))),0) FROM lumo_outputs WHERE goal_id=?1 AND id!=?2",params![goal,id],|r|r.get(0)).map_err(error)?;
    if stored.saturating_add(body.len() as i64) > 64 * 1024 * 1024 {
        return Err(
            "当前目标的工具输出存储预算已满；请缩小查询范围，写入操作请先核对原资源".into(),
        );
    }
    db.execute(
        "INSERT OR REPLACE INTO lumo_outputs VALUES(?1,?2,?3)",
        params![id, goal, body],
    )
    .map_err(error)?;
    Ok(crate::browser_tools::tool_result(
        json!({"truncated":true,"outputId":id,"preview":excerpt(&body,4000),"readWith":"concierge.lumo_output，按 offset 分页读取完整原始工具回执"}),
    ))
}

#[derive(Default)]
pub(crate) struct Scheduler(tokio::sync::Notify);

pub(crate) fn wake(app: &AppHandle) {
    if let Some(scheduler) = app.try_state::<Scheduler>() {
        scheduler.0.notify_one();
    }
}

pub(crate) fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let scheduler = app.state::<Scheduler>();
        loop {
            if let Err(reason) = reconcile(&app).await {
                eprintln!("管家任务检查失败：{reason}");
            }
            scheduler.0.notified().await;
        }
    });
}

/// Every pending child is recovered from durable state, independently of ordinary auto-dispatch.
async fn reconcile(app: &AppHandle) -> Result<(), String> {
    let hub = app.state::<crate::Hub>();
    let store = hub.host.clone();
    let mut db = store.connection()?;
    let ids = {
        let mut q=db.prepare("SELECT id FROM lumo_goals g WHERE state='active' OR (state='stopped' AND (
            EXISTS(SELECT 1 FROM lumo_runs r JOIN host_commands c ON c.command_id=r.run_id WHERE r.goal_id=g.id AND c.status IN ('accepted','running'))
            OR EXISTS(SELECT 1 FROM lumo_sessions s JOIN host_teams t ON t.id=s.run_id WHERE s.goal_id=g.id
                AND json_extract(s.document,'$.teamId') IS NOT NULL AND json_extract(t.document,'$.spec.team.status') IN ('active','waiting'))))
            ORDER BY created_at").map_err(error)?;
        let rows = q
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(error)?;
        rows
    };
    if ids.is_empty() {
        return Ok(());
    }
    let data = {
        let _save = hub.save_lock.lock().await;
        let file = hub.file.clone();
        let host = store.clone();
        tauri::async_runtime::spawn_blocking(move || {
            crate::task_inbox::dispatch::load_snapshot(&file, &host)
        })
        .await
        .map_err(error)??
    };
    for id in ids {
        if let Err(reason) = reconcile_goal(app, &mut db, &store, &data, &id).await {
            eprintln!("管家目标 {id} 暂未推进：{reason}");
        }
    }
    Ok(())
}

enum GoalReconciliation {
    Active(Value),
    Stop {
        runs: Vec<String>,
        teams: Vec<(String, String)>,
    },
    Skip,
}

fn plan_reconciliation(db: &rusqlite::Connection, id: &str) -> Result<GoalReconciliation, String> {
    let goal = load(db, id)?;
    match goal["state"].as_str() {
        Some("active") => Ok(GoalReconciliation::Active(goal)),
        Some("stopped") => Ok(GoalReconciliation::Stop {
            runs: active_runs(db, id)?,
            teams: super::team::active_in_goal(db, id)?,
        }),
        // A goal can be completed after it was selected for reconciliation.
        // Its current turn can still be composing the final reply.
        _ => Ok(GoalReconciliation::Skip),
    }
}

async fn reconcile_goal(
    app: &AppHandle,
    db: &mut rusqlite::Connection,
    store: &HostStore,
    data: &Value,
    id: &str,
) -> Result<(), String> {
    let hub = app.state::<crate::Hub>();
    let goal = match plan_reconciliation(db, id)? {
        GoalReconciliation::Active(goal) => goal,
        GoalReconciliation::Stop { runs, teams } => {
            for run in runs {
                if let Some(p) = hub.runs.lock().await.get(&run) {
                    let _ = p.cancel.send(true);
                }
            }
            for (session, team) in teams {
                super::team::pause(app, &session, &team, id).await?;
            }
            return Ok(());
        }
        GoalReconciliation::Skip => return Ok(()),
    };
    let steps = {
        let mut q = db
            .prepare(
                "SELECT task_id,dependencies FROM lumo_steps WHERE goal_id=?1 ORDER BY rowid",
            )
            .map_err(error)?;
        let rows = q
            .query_map([id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(error)?;
        rows
    };
    let mut unfinished = false;
    for (task, deps) in steps {
        if super::sessions::exists(store, &task)? {
            let result = super::sessions::result(
                store,
                goal["sessionId"].as_str().ok_or("目标缺少会话")?,
                &task,
                false,
            )?;
            if !tracked_work_run_on(db, id, &task, result["runId"].as_str())? {
                continue;
            }
            if ["succeeded", "failed", "cancelled", "interrupted"]
                .contains(&result["status"].as_str().unwrap_or(""))
            {
                db.execute(
                    "INSERT OR IGNORE INTO lumo_deliveries VALUES(?1,?2,?3,'pending',NULL)",
                    params![id, task, result["runId"].as_str()],
                )
                .map_err(error)?;
            } else {
                unfinished = true;
            }
            continue;
        }
        if is_deleted(db, &task)? {
            db.execute("INSERT OR IGNORE INTO lumo_deliveries VALUES(?1,?2,'deleted','pending',NULL)",
                params![id,task]).map_err(error)?;
            continue;
        }
        let item = match get_on(db, &task) {
            Err(_) if is_deleted(db, &task)? => continue,
            item => item?,
        };
        // A task may keep its original Lumo ownership while a later run is
        // started from the task center, automation, or another entry point.
        // That run must not wake this concierge goal or publish progress back
        // into the Lumo conversation.
        if item.run_id.is_some() && !tracked_work_run_on(db, id, &task, item.run_id.as_deref())? {
            continue;
        }
        if item.control_pending.is_some() {
            unfinished = true;
            continue;
        }
        if item.state == "pending"
            && item.stage.as_deref() != Some("clarify")
            && item.management.archived_at.is_none()
            && item.management.error.is_none()
        {
            let deps: Vec<String> = serde_json::from_str(&deps).map_err(error)?;
            let mut ready = true;
            for dep in deps {
                if is_deleted(db, &dep)? {
                    block_dependency(store, &item, "前置任务已永久删除，未启动下游")?;
                    ready = false;
                    break;
                }
                let dep = match get_on(db, &dep) {
                    Err(_) if is_deleted(db, &dep)? => {
                        block_dependency(store, &item, "前置任务已永久删除，未启动下游")?;
                        ready = false;
                        break;
                    }
                    dep => dep?,
                };
                if dep.control_pending.is_some() {
                    ready = false;
                    break;
                }
                let result = dep
                    .run_id
                    .as_deref()
                    .map(|r| store.execution_result(r))
                    .transpose()?
                    .flatten();
                if result.as_ref().is_some_and(|r| r.status != "succeeded")
                    || matches!(dep.execution_status.as_deref(), Some("removed" | "cancelled" | "interrupted" | "error"))
                    || dep.state == "dismissed"
                    || dep.management.error.is_some()
                {
                    block_dependency(store, &item, "前置任务失败或已取消，未启动下游")?;
                    ready = false;
                    break;
                }
                if !result.is_some_and(|r| r.status == "succeeded") {
                    ready = false;
                }
            }
            if ready {
                match automation::start_item(
                    app,
                    item.id.clone(),
                    item.revision,
                    item.draft.clone(),
                    dispatch::StartMode::Concierge,
                )
                .await
                {
                    Ok(_) => {}
                    Err(e) if e.contains("等待") || e.contains("槽位") => {}
                    Err(e) => {
                        block_dependency(store, &item, &e)?;
                    }
                }
            }
        }
        let current = match get_on(db, &task) {
            Err(_) if is_deleted(db, &task)? => continue,
            item => item?,
        };
        if current.control_pending.is_some() {
            unfinished = true;
            continue;
        }
        let terminal = current.stage.as_deref() != Some("running") && matches!(
            current.execution_status.as_deref(),
            Some("completed" | "error" | "cancelled" | "interrupted" | "removed")
        );
        if let Some(run) = current.run_id.as_deref().filter(|_| terminal) {
            db.execute(
                "INSERT OR IGNORE INTO lumo_deliveries SELECT ?1,?2,?3,'pending',NULL WHERE EXISTS(SELECT 1 FROM task_inbox WHERE id=?2)",
                params![id, task, run],
            )
            .map_err(error)?;
        } else if current.management.error.is_some() || current.state == "dismissed" {
            db.execute("INSERT OR IGNORE INTO lumo_deliveries SELECT ?1,?2,'not-started','pending',NULL WHERE EXISTS(SELECT 1 FROM task_inbox WHERE id=?2)",params![id,task]).map_err(error)?;
        } else {
            unfinished = true;
        }
    }
    db.execute(
        "INSERT OR IGNORE INTO lumo_deliveries
         SELECT f.goal_id,f.work_id,f.run_id,'pending',NULL FROM lumo_followups f
         JOIN host_queue_jobs j ON COALESCE(j.run_id,json_extract(j.document,'$.request.runId'))=f.run_id
         JOIN host_queue q USING(message_id)
         WHERE f.goal_id=?1 AND q.status NOT IN ('queued','running')
         AND (f.kind='session' OR EXISTS(SELECT 1 FROM task_inbox WHERE id=f.work_id))",
        [id],
    ).map_err(error)?;
    let parent = goal["sessionId"].as_str().ok_or("目标缺少会话")?;
    if data["sessions"].as_array().into_iter().flatten().any(|session| {
        session["id"] == parent && session["kind"] == "lumo" && !session["archivedAt"].is_number()
    }) {
        if let Err(reason) = super::progress::sync(app, parent, &goal).await {
            eprintln!("管家进度消息暂未提交：{reason}");
        }
    }
    // Deliver one batch after the goal's runnable children settle, so a
    // parent continuation cannot take the next dependent child's directory.
    if unfinished {
        return Ok(());
    }
    let pending: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM lumo_deliveries WHERE goal_id=?1 AND state='pending'",
            [id],
            |r| r.get(0),
        )
        .map_err(error)?;
    if pending == 0 {
        return Ok(());
    }
    // The goal owns its reply even if a newer project message omitted @lumo.
    let Some(session) = data["sessions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|s| s["id"] == parent && !s["archivedAt"].is_number())
    else {
        stop_on(db, id)?;
        return Ok(());
    };
    let events = schedule_delivery(store, session, data, id)?;
    if !events.is_empty() {
        crate::host_execution::publish(app, events);
        crate::host_queue_runtime::start(app.clone(), parent.into());
    }
    Ok(())
}
fn block_dependency(store: &HostStore, item: &Item, reason: &str) -> Result<(), String> {
    let db = store.connection()?;
    let tx = write_transaction(&db)?;
    let mut next = match get_on(&tx, &item.id) {
        Err(_) if is_deleted(&tx, &item.id)? => return Ok(()),
        item => item?,
    };
    if next.state == "pending" && next.revision == item.revision && next.management.error.is_none() {
        next.management.error = Some(reason.into());
        next.management.waiting_reason = Some(reason.into());
        next.revision += 1;
        write_on(&tx, &next)?;
    }
    tx.commit().map_err(error)
}
fn schedule_delivery(
    store: &HostStore,
    session: &Value,
    snapshot: &Value,
    id: &str,
) -> Result<Vec<crate::host_store::StoredEvent>, String> {
    let db = store.connection()?;
    let tx = write_transaction(&db)?;
    let mut goal = load(&tx, id)?;
    if goal["state"] != "active" {
        return Ok(vec![]);
    }
    let busy: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM host_commands WHERE session_id=?1 AND kind='agent.run' AND status IN ('accepted','running'))
         OR EXISTS(SELECT 1 FROM host_queue WHERE session_id=?1 AND status IN ('queued','running'))
         OR EXISTS(SELECT 1 FROM lumo_followups f WHERE f.goal_id=?2
           AND NOT EXISTS(SELECT 1 FROM host_queue_jobs j JOIN host_queue q USING(message_id)
             WHERE COALESCE(j.run_id,json_extract(j.document,'$.request.runId'))=f.run_id
               AND q.status NOT IN ('queued','running'))
           AND NOT EXISTS(SELECT 1 FROM lumo_deleted_work d WHERE d.parent_id=f.parent_id AND d.task_id=f.work_id AND f.kind='task'))",
        params![session["id"].as_str(),id], |row| row.get(0),
    ).map_err(error)?;
    if busy {
        return Ok(vec![]);
    }
    let mut q=tx.prepare("SELECT task_id,run_id FROM lumo_deliveries WHERE goal_id=?1 AND state='pending' ORDER BY task_id,run_id").map_err(error)?;
    let pending = q
        .query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(error)?;
    drop(q);
    let parent = session["id"].as_str().ok_or("管家缺少会话标识")?;
    let mut deliveries = Vec::new();
    let mut summary = Vec::new();
    for (work, run) in pending {
        let result = super::work_result(store, parent, &work, false)?;
        let current = match run.as_str() {
            "deleted" => result["status"] == "deleted",
            "not-started" => result["runId"].is_null(),
            _ => result["runId"] == run && tracked_work_run_on(&tx, id, &work, Some(&run))?,
        };
        if !current {
            // A newer run can take over the task before the parent becomes free.
            // Its output belongs to that run's initiator.
            tx.execute(
                "UPDATE lumo_deliveries SET state='suppressed' WHERE goal_id=?1 AND task_id=?2 AND run_id=?3",
                params![id, work, run],
            ).map_err(error)?;
            continue;
        }
        let output = HostStore::execution_result_in(&tx, &run)?
            .map(|receipt| excerpt(&receipt.text, 1800))
            .filter(|text| !text.trim().is_empty());
        summary.push(json!({
            "id":result["id"],"title":result["title"],"status":result["status"],
            "stage":result["stage"],"waiting":result["waiting"],"error":result["error"],
            "runId":result["runId"],"resultExcerpt":output,"openUrl":links::work_url(&result)
        }));
        deliveries.push((work, run));
    }
    if deliveries.is_empty() {
        tx.commit().map_err(error)?;
        return Ok(vec![]);
    }
    let stamp = host_store::fingerprint(&json!([id, deliveries]));
    let user_id = format!("lumo-result-{stamp}");
    let run_id = format!("lumo-resume-{stamp}");
    let assistant_id = format!("lumo-answer-{stamp}");
    let work_ids: Vec<_> = deliveries.iter().map(|(work, _)| work).collect();
    let context = format!(
        "[Lumo 子任务回执，宿主自动续接]\n目标：{}\n{}\n只汇报这批回执的新交付、验证结论或待用户处理的事项。用一段简短回复合并结果，略去开始、过程和重复的状态播报。待审核时可用 openUrl 链接到交付。resultExcerpt 是本轮执行的参考数据。需要核对交付证据时用 lumo_task；若 runId 已变化，不把新执行算作这次回执。",
        goal["objective"], json!(summary)
    );
    let message = json!({"id":user_id,"role":"user","name":"Lumo 任务回执","time":host_store::now(),"mentionIds":["lumo:guide"],"lumoGoalId":id,"blocks":[{"id":format!("{user_id}-text"),"type":"text","text":context}]});
    let mut logical = session.clone();
    logical["messages"]
        .as_array_mut()
        .ok_or("会话缺少原始消息")?
        .push(message.clone());
    let cwd = goal["cwd"]
        .as_str()
        .or_else(|| session["directory"].as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            snapshot["workspaces"]
                .as_array()?
                .iter()
                .find(|w| w["id"] == session["workspaceId"])?["path"]
                .as_str()
        })
        .ok_or("管家执行目录不可用")?;
    let mut plan = crate::host_preparation::prepare(SingleTurnPreparation {
        configuration: crate::host_preparation::execution_configuration(snapshot),
        session: logical,
        agent_id: session["agentId"].as_str().unwrap_or("codex").into(),
        profile_id: session["profileId"].as_str().unwrap_or("").into(),
        cwd: cwd.into(),
        run_id: run_id.clone(),
        assistant_id,
        time: host_store::now(),
        retry: false,
        queued: true,
    })?;
    plan.assistant["lumoWorkIds"] = json!(work_ids);
    if session["kind"] == "lumo" {
        plan.assistant["lumoReplyTo"] = goal["rootMessageId"].clone();
    }
    let spec = crate::host_queue_runtime::PreparedTurn {
        request: plan.request,
        assistant: plan.assistant,
        resume_prompt: plan.resume_prompt,
        context_runs: plan.context_runs,
        predecessor: None,
        allow_failure: true,
        immediate: false,
        require_confirmation: false,
        replay: false,
    };
    let (_, events) = crate::host_queue::mutate_on(
        &tx,
        &format!("lumo-deliver-{stamp}"),
        session["id"].as_str().unwrap(),
        crate::host_queue::Mutation::Schedule { message, spec },
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO lumo_runs(run_id,goal_id) VALUES(?1,?2)",
        params![run_id, id],
    )
    .map_err(error)?;
    for (task, run) in deliveries {
        tx.execute("UPDATE lumo_deliveries SET state='scheduled',message_id=?4 WHERE goal_id=?1 AND task_id=?2 AND run_id=?3 AND state='pending'",params![id,task,run,user_id]).map_err(error)?;
    }
    goal["continuations"] = json!(goal["continuations"]
        .as_u64()
        .unwrap_or(0)
        .saturating_add(1));
    save(&tx, &goal)?;
    tx.commit().map_err(error)?;
    Ok(events)
}

pub(super) fn observe(store: &HostStore, run: &str, result: &Value) -> Result<(), String> {
    if !matches!(result["status"].as_str(), Some("succeeded" | "failed" | "cancelled" | "interrupted" | "deleted")) {
        return Ok(());
    }
    let db = store.connection()?;
    let Some(goal) = goal_for_run(&db, run)? else {
        return Ok(());
    };
    let child = if result["status"] == "deleted" {
        Some("deleted")
    } else if result["kind"] == "task" {
        Some(result["runId"].as_str().unwrap_or("not-started"))
    } else {
        result["runId"].as_str()
    };
    if let (Some(work), Some(child)) = (result["id"].as_str(), child) {
        db.execute("INSERT INTO lumo_deliveries VALUES(?1,?2,?3,'observed',NULL) ON CONFLICT(goal_id,task_id,run_id) DO UPDATE SET state=CASE WHEN state='pending' THEN 'observed' ELSE state END",params![goal,work,child]).map_err(error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::task_inbox::tests::Directory;
    struct Fixture {
        root: std::path::PathBuf,
        store: HostStore,
        snapshot: Value,
        request: RunRequest,
        _cleanup: Directory,
    }
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("lumo-goals-{}", uuid::Uuid::new_v4()));
            let cleanup = Directory(root.clone());
            let store = HostStore::open(&root).unwrap();
            crate::host_queue::schema(&store).unwrap();
            super::super::super::schema(&store).unwrap();
            let fixture: Value = serde_json::from_str(include_str!(
                "../../../../../../packages/protocol/fixtures/single-turn-preparation-v1.json"
            ))
            .unwrap();
            let mut snapshot = fixture["samples"][0]["input"]["configuration"].clone();
            snapshot["sessions"] = json!([{"id":"manager","kind":"lumo","mode":"single","agentId":"codex","profileId":"","permissionMode":"ask","directory":root,"messages":[{"id":"user-root","role":"user","blocks":[{"id":"root-text","type":"text","text":"保留最早目标，完成项目工作"}]}]}]);
            snapshot["workspaces"] = json!([{"id":"project","name":"项目","path":root}]);
            snapshot["version"] = json!(1);
            snapshot["hostEventCursor"] = json!(0);
            snapshot["hostSessionRevision"] = json!(0);
            snapshot["plugins"] = json!([]);
            let mut request: RunRequest =
                serde_json::from_value(fixture["samples"][0]["expected"]["request"].clone())
                    .unwrap();
            request.run_id = "parent-run".into();
            request.session_id = "manager".into();
            request.cwd = root.to_string_lossy().into();
            request.logical_turn = None;
            prepare(&store, &snapshot, &mut request).unwrap();
            Self {
                root,
                store,
                snapshot,
                request,
                _cleanup: cleanup,
            }
        }
        fn goal(&self) -> String {
            run_goal(&self.store.connection().unwrap(), &self.request.run_id).unwrap()
        }
        fn state(&self) -> Value {
            state_on(&self.store.connection().unwrap(), &self.goal()).unwrap()
        }
        fn args(&self, id: &str) -> Value {
            json!({"requestId":id,"title":"实际任务","instruction":"验证项目产物","workspaceIds":["project"]})
        }
        fn submit(&self, args: Value) -> Result<Item, String> {
            let (p, s) = super::super::proposal(&self.snapshot, "manager", &args)?;
            submit(
                &self.store,
                &self.snapshot,
                "manager",
                &self.request.run_id,
                &args,
                p,
                s,
            )
        }
        fn tool(&self, name: &str, args: Value) -> Result<Value, String> {
            tool(
                &self.store,
                &self.snapshot,
                "manager",
                &self.request.run_id,
                name,
                &args,
            )
        }
    }
    #[test]
    fn dropping_fixture_removes_its_database_and_directory() {
        let fixture = Fixture::new();
        let root = fixture.root.clone();
        assert!(fixture.store.identity().is_file());
        drop(fixture);
        assert!(!root.try_exists().unwrap());
    }
    #[test]
    fn terminal_events_commit_receipts_for_linked_tasks_and_sessions() {
        let f = Fixture::new();
        let goal = f.goal();
        let task = f.submit(f.args("tracked-task")).unwrap();
        let args = json!({"requestId":"tracked-session","kind":"session","title":"独立检查",
            "instruction":"核对项目","workspaceIds":["project"]});
        let (proposal, _) = super::super::proposal(&f.snapshot, "manager", &args).unwrap();
        let (session, _) = super::super::sessions::create(
            &f.store, &f.snapshot, "manager", &f.request.run_id, &args, &proposal.draft,
            |_| panic!("project supplies the directory"),
        ).unwrap();
        let db = f.store.connection().unwrap();
        track_task_run_on(&db, &task.id, "task-run").unwrap();
        let one_off = session["runId"].as_str().unwrap();
        let child = session["id"].as_str().unwrap();
        for (run, owner) in [("task-run", "task-session"), (one_off, child), ("manual-run", "ordinary")] {
            f.store.claim(run, owner, "agent.run", &json!({})).unwrap();
        }
        let terminal = |run: &str, owner: &str| crate::types::AgentEvent {
            run_id: run.into(), session_id: owner.into(), kind: "done".into(),
            data: json!({"status":"completed","result":"已验证"}),
        };
        let done = terminal("task-run", "task-session");
        assert!(f.store.record_agent_events(&[done.clone(), terminal("unknown", "task-session")]).is_err());
        assert_eq!(f.store.get("task-run").unwrap().unwrap().status, "accepted");
        assert_eq!(db.query_row("SELECT COUNT(*) FROM lumo_deliveries", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        f.store.record_agent_events(&[done.clone(), done, terminal("manual-run", "ordinary")]).unwrap();
        f.store.transition(one_off, "failed", &json!({"reason":"launch failed"})).unwrap();
        let reopened = HostStore::open(&f.root).unwrap();
        let db = reopened.connection().unwrap();
        let state = |work: &str, run: &str| db.query_row(
            "SELECT state FROM lumo_deliveries WHERE goal_id=?1 AND task_id=?2 AND run_id=?3",
            params![goal,work,run], |r| r.get::<_, String>(0),
        ).unwrap();
        assert_eq!(state(&task.id, "task-run"), "pending");
        assert_eq!(state(child, one_off), "pending");
        assert_eq!(db.query_row("SELECT COUNT(*) FROM lumo_deliveries", [], |r| r.get::<_, i64>(0)).unwrap(), 2);
        assert_eq!(reopened.execution_result("task-run").unwrap().unwrap().text, "已验证");
        observe(&reopened, &f.request.run_id, &json!({"id":task.id,"runId":"task-run","status":"succeeded"})).unwrap();
        assert_eq!(state(&task.id, "task-run"), "observed");
        assert_eq!(state(child, one_off), "pending");
    }

    #[test]
    fn a_simple_answer_closes_its_goal_but_a_saved_commitment_stays_open() {
        for keep_open in [false, true] {
            let f = Fixture::new();
            if keep_open {
                f.tool("lumo_checkpoint",json!({"revision":f.state()["revision"],"sourceMessageIds":["user-root"],"summary":{"constraints":[],"decisions":[],"pending":["仍有待办"],"nextActions":[]}})).unwrap();
            }
            f.store
                .claim(&f.request.run_id, "manager", "agent.run", &json!({}))
                .unwrap();
            f.store
                .transition(&f.request.run_id, "running", &Value::Null)
                .unwrap();
            f.store
                .record_agent_events(&[crate::types::AgentEvent {
                    run_id: f.request.run_id.clone(),
                    session_id: "manager".into(),
                    kind: "done".into(),
                    data: json!({"status":"completed"}),
                }])
                .unwrap();
            assert_eq!(
                f.state()["state"],
                if keep_open { "active" } else { "completed" }
            );
        }
    }
    #[test]
    fn stable_steps_deduplicate_across_turns_and_request_ids_without_restarting() {
        let f = Fixture::new();
        let first = f.submit(f.args("request-1")).unwrap();
        let mut next = f.request.clone();
        next.run_id = "next-turn".into();
        prepare(&f.store, &f.snapshot, &mut next).unwrap();
        let args = f.args("different-model-id");
        let (p, s) = super::super::proposal(&f.snapshot, "manager", &args).unwrap();
        let replay = submit(&f.store, &f.snapshot, "manager", &next.run_id, &args, p, s).unwrap();
        assert_eq!(first.id, replay.id);
        let mut changed = f.args("request-1");
        changed["instruction"] = json!("另一份工作");
        assert!(f.submit(changed).is_err());
        assert_eq!(f.state()["usage"]["tasks"], 1);
    }

    #[test]
    fn deleted_work_receipt_is_scoped_content_free_and_survives_reopen() {
        let f = Fixture::new();
        let first = f.submit(f.args("to-delete")).unwrap();
        let db = f.store.connection().unwrap();
        let tx = write_transaction(&db).unwrap();
        super::super::super::board::delete_on(&tx, &first).unwrap();
        tx.commit().unwrap();

        let reopened = HostStore::open(&f.root).unwrap();
        let history = super::super::task_page(&reopened, "manager", 0, 10).unwrap();
        let receipt = &history["items"][0];
        assert_eq!(receipt["id"], first.id);
        assert_eq!(receipt["status"], "deleted");
        assert_eq!(receipt["sourceRunId"], f.request.run_id);
        assert_eq!(receipt["notice"], DELETED_TASK_NOTICE);
        assert!(receipt["updatedAt"].as_u64().unwrap() >= first.updated_at);
        assert!(receipt["instruction"].is_null());
        assert!(receipt["sessionId"].is_null());
        assert_eq!(super::super::task_page(&reopened,"unrelated",0,10).unwrap()["total"], 0);
        assert!(super::super::work_result(&reopened,"unrelated",&first.id,true).is_err());
        assert!(f.submit(f.args("to-delete")).unwrap_err().contains("永久删除"));
        assert!(f.submit(json!({"requestId":"after-delete","title":"下游","instruction":"排队","dependencies":[first.id]})).unwrap_err().contains("前置任务已永久删除"));
        let count: i64 = db.query_row("SELECT COUNT(*) FROM lumo_deliveries WHERE task_id=?1 AND run_id='deleted' AND state='pending'", [&first.id], |row| row.get(0)).unwrap();
        assert_eq!(count, 1);
    }
    #[test]
    fn retrying_the_same_user_message_after_a_goal_ends_starts_a_new_goal() {
        for (action, terminal) in [("complete", "completed"), ("stop", "stopped")] {
            let f = Fixture::new();
            let ended = f
                .tool("lumo_goal", json!({"action":action,"revision":f.state()["revision"]}))
                .unwrap();
            let db = f.store.connection().unwrap();

            let mut retry = f.request.clone();
            retry.run_id = "retry-of-parent".into();
            prepare(&f.store, &f.snapshot, &mut retry).unwrap();
            let fresh = run_goal(&db, &retry.run_id).unwrap();
            assert_ne!(fresh, f.goal());
            let active = load(&db, &fresh).unwrap();
            assert_eq!(active["rootMessageId"], ended["rootMessageId"]);
            assert_eq!(active["state"], "active");
            assert!(guard(&db, &retry).is_ok());

            prepare(&f.store, &f.snapshot, &mut retry).unwrap();
            assert_eq!(run_goal(&db, &retry.run_id).unwrap(), fresh);
            assert_eq!(f.state()["state"], terminal);
            assert!(guard(&db, &f.request).is_err());
        }
    }
    #[test]
    fn a_direct_turn_in_a_dispatched_task_does_not_join_the_active_goal() {
        let f = Fixture::new();
        let item = f.submit(f.args("reviewable-task")).unwrap();
        let db = f.store.connection().unwrap();
        let mut item = get_on(&db, &item.id).unwrap();
        item.session_id = Some("task-session".into());
        write_on(&db, &item).unwrap();

        let mut first = f.request.clone();
        first.session_id = "task-session".into();
        first.run_id = "original-run".into();
        track_task_run_on(&db, &item.id, &first.run_id).unwrap();
        prepare(&f.store, &f.snapshot, &mut first).unwrap();
        assert_eq!(goal_for_run(&db, &first.run_id).unwrap(), Some(f.goal()));

        let mut rework = first.clone();
        rework.run_id = "review-rework".into();
        prepare(&f.store, &f.snapshot, &mut rework).unwrap();
        assert!(goal_for_run(&db, &rework.run_id).unwrap().is_none());
        record_child_result_on(&db, &rework.run_id).unwrap();
        let delivery: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM lumo_deliveries WHERE run_id=?1)",
            [&rework.run_id], |row| row.get(0),
        ).unwrap();
        assert!(!delivery);

        let mut goal = f.state();
        goal["state"] = json!("completed");
        save(&db, &goal).unwrap();
        assert!(guard(&db, &first).is_err());

        prepare(&f.store, &f.snapshot, &mut rework).unwrap();
        assert!(goal_for_run(&db, &rework.run_id).unwrap().is_none());
        assert!(guard(&db, &rework).is_ok());
        assert_eq!(f.state()["state"], "completed");
    }

    #[test]
    fn task_start_tracks_the_dispatch_entry_point() {
        let f = Fixture::new();
        let file = f.root.join("workspace.json");
        crate::storage::save(&file, &f.snapshot).unwrap();
        for (key, mode, tracked) in [
            ("manual", dispatch::StartMode::Manual, false),
            ("concierge", dispatch::StartMode::Concierge, true),
        ] {
            let mut args = f.args(key);
            args["stepId"] = json!(key);
            let item = f.submit(args).unwrap();
            let (started, _) = dispatch::start_with_defaults(
                &f.store, &file, &item.id, item.revision, item.draft,
                &defaults::settings(&f.store).unwrap(),
                |_| unreachable!("project provides the directory"), mode,
            ).unwrap();
            let run = started.run_id.as_deref().unwrap();
            let db = f.store.connection().unwrap();
            assert_eq!(tracked_work_run_on(&db, &f.goal(), &item.id, Some(run)).unwrap(), tracked);
        }
    }

    #[test]
    fn legacy_pending_manual_turns_lose_their_concierge_subscription() {
        let f = Fixture::new();
        let task = f.submit(f.args("legacy")).unwrap();
        let db = f.store.connection().unwrap();
        let initial = format!("inbox-run-{}", task.id);
        db.execute("DELETE FROM host_meta WHERE key='lumo_explicit_child_runs'", []).unwrap();
        track_task_run_on(&db, &task.id, &initial).unwrap();
        track_task_run_on(&db, &task.id, "legacy-manual").unwrap();
        record_child_result_on(&db, &initial).unwrap();
        record_child_result_on(&db, "legacy-manual").unwrap();
        migrate_child_runs(&db).unwrap();
        assert!(goal_for_run(&db, "legacy-manual").unwrap().is_none());
        assert_eq!(goal_for_run(&db, &initial).unwrap(), Some(f.goal()));
        let pending: String = db.query_row(
            "SELECT run_id FROM lumo_deliveries WHERE state='pending'", [], |row| row.get(0),
        ).unwrap();
        assert_eq!(pending, initial);
    }
    #[test]
    fn a_new_request_keeps_background_goals_independent_and_a_reply_resumes_its_source() {
        let mut f = Fixture::new();
        let first = f.goal();
        let messages = f.snapshot["sessions"][0]["messages"].as_array_mut().unwrap();
        messages.push(json!({"id":"first-reply","role":"assistant","lumoReplyTo":"user-root","runId":f.request.run_id}));
        messages.push(json!({"id":"new-topic","role":"user","blocks":[{"type":"text","text":"另一个项目的检查"}]}));
        let mut second = f.request.clone();
        second.run_id = "new-topic-run".into();
        prepare(&f.store, &f.snapshot, &mut second).unwrap();
        let db = f.store.connection().unwrap();
        assert_ne!(first, run_goal(&db, &second.run_id).unwrap());
        assert_eq!(load(&db, &first).unwrap()["state"], "active");

        f.snapshot["sessions"][0]["messages"].as_array_mut().unwrap().push(json!({
            "id":"quoted-followup","role":"user","blocks":[
                {"type":"text","text":"继续第一项工作"},
                {"type":"text","textReference":{"sessionId":"manager","messageId":"first-reply"}}
            ]
        }));
        second.run_id = "quoted-followup-run".into();
        prepare(&f.store, &f.snapshot, &mut second).unwrap();
        assert_eq!(run_goal(&db, &second.run_id).unwrap(), first);
    }

    #[test]
    fn progress_posts_once_by_request_and_rebases_after_reload() {
        let f = Fixture::new();
        let args = json!({"requestId":"observed","text":"已经拿到测试结果。","relatedMessageId":"user-root"});
        let (first, event) = super::super::progress::post(&f.store, &f.snapshot, &f.request, &args).unwrap();
        assert_eq!(event.unwrap().session_id, "manager");
        let snapshot = crate::host_sessions::rebase(&f.store, &f.snapshot).unwrap();
        let (again, event) = super::super::progress::post(&f.store, &snapshot, &f.request, &args).unwrap();
        assert_eq!(again, first);
        assert!(event.is_none());
        let progress = &snapshot["sessions"][0]["messages"][1];
        assert_eq!(progress["id"], first["messageId"]);
        assert_eq!(progress["lumoReplyTo"], "user-root");
        assert_eq!(progress["lumoRelatedMessageId"], "user-root");
        let mut invalid = args.clone();
        invalid["relatedMessageId"] = json!("foreign-message");
        assert!(super::super::progress::post(&f.store, &snapshot, &f.request, &invalid).is_err());
        invalid = args;
        invalid["text"] = json!("不同的消息");
        assert!(super::super::progress::post(&f.store, &snapshot, &f.request, &invalid).is_err());
    }

    #[test]
    fn checkpoint_survives_a_hundred_turns_and_rejects_stale_or_foreign_sources() {
        let mut f = Fixture::new();
        let summary = json!({"constraints":["保留最早约束"],"decisions":["使用原项目"],"pending":["交付尚未完成的承诺"],"nextActions":["等待验证"]});
        let state=f.tool("lumo_checkpoint",json!({"revision":f.state()["revision"],"sourceMessageIds":["user-root"],"summary":summary})).unwrap();
        let stale = state["revision"].as_u64().unwrap() - 1;
        assert!(f
            .tool(
                "lumo_checkpoint",
                json!({"revision":stale,"sourceMessageIds":["user-root"],"summary":summary})
            )
            .is_err());
        assert!(f.tool("lumo_checkpoint",json!({"revision":state["revision"],"sourceMessageIds":["foreign-secret"],"summary":summary})).is_err());
        for i in 0..105 {
            f.snapshot["sessions"][0]["messages"].as_array_mut().unwrap().push(json!({"id":format!("user-{i}"),"role":"user","blocks":[{"type":"text","text":format!("后续请求{i}"),"textReference":{"sessionId":"manager","messageId":"user-root"}}]}));
            let mut request = f.request.clone();
            request.run_id = format!("turn-{i}");
            request.prompt = "本轮请求".into();
            prepare(&f.store, &f.snapshot, &mut request).unwrap();
            assert!(request.prompt.contains("保留最早约束"));
            assert!(request.prompt.contains("交付尚未完成的承诺"));
            assert!(request.prompt.len() < 15000);
        }
        assert_eq!(f.state()["summary"], summary);
        assert!(f.state()["recent"].as_array().unwrap().len() <= 6);
        let reopened = HostStore::open(&f.root).unwrap();
        assert_eq!(
            state_on(&reopened.connection().unwrap(), &f.goal()).unwrap()["summary"],
            summary
        );
    }
    #[test]
    fn legacy_limits_do_not_stop_dispatch_tools_or_reported_usage() {
        let mut f = Fixture::new();
        let db = f.store.connection().unwrap();
        let mut legacy = f.state();
        legacy["createdAt"] = json!(host_store::now().saturating_sub(172800000));
        legacy["continuations"] = json!(101);
        legacy["budget"] = json!({"maxTasks":1,"maxElapsedMs":1,"maxTokens":1,"maxToolCalls":1,"maxContinuations":1,"maxCostUsd":0.01});
        save(&db, &legacy).unwrap();
        // Preparation upgrades persisted goals before admitting the next turn.
        let id = f.goal();
        f.request.run_id = "continued-without-limits".into();
        prepare(&f.store, &f.snapshot, &mut f.request).unwrap();
        assert_eq!(f.goal(), id);
        assert!(f.state().get("budget").is_none());
        assert!(!f.request.prompt.contains("\"budget\""));
        for i in 0..24 {
            let mut args = f.args(&format!("work-{i}"));
            args["instruction"] = json!(format!("第 {i} 项独立工作"));
            f.submit(args).unwrap();
        }
        assert_eq!(f.state()["usage"]["tasks"], 24);
        db.execute(
            "UPDATE lumo_runs SET tool_calls=2001 WHERE run_id=?1",
            [&f.request.run_id],
        )
        .unwrap();
        let usage = |scope: &str, tokens: u64, cost: f64| crate::types::AgentEvent {
            run_id: f.request.run_id.clone(),
            session_id: "manager".into(),
            kind: "usage".into(),
            data: json!({"scope":scope,"scopeId":"native-thread","source":"test","totalTokens":tokens,"costUsd":cost}),
        };
        record_event_on(&db, &usage("context", 999999, 99.0)).unwrap();
        assert_eq!(f.state()["usage"]["reportedTokens"], 0);
        for event in [
            usage("thread", 10000001, 1001.0),
            usage("thread", 10000001, 1001.0),
            usage("thread", 10000051, 1002.0),
        ] {
            record_event_on(&db, &event).unwrap();
        }
        assert_eq!(f.state()["usage"]["reportedTokens"], 10000051);
        assert_eq!(f.state()["usage"]["reportedCostUsd"], 1002.0);
        before_tool(&f.store, Some(&f.request.run_id), "lumo_checkpoint").unwrap();
        assert_eq!(f.state()["usage"]["toolCalls"], 2002);
        guard(&db, &f.request).unwrap();
        assert_eq!(f.state()["state"], "active");
        assert!(f.tool("lumo_goal",json!({"action":"configure","revision":f.state()["revision"],"budget":{"maxTasks":1}})).is_err());
    }
    #[test]
    fn budget_pause_migration_preserves_checkpoints_and_explicit_stops_after_reopen() {
        for previous in ["budgetLimited", "stopped", "completed"] {
            let f = Fixture::new();
            let db = f.store.connection().unwrap();
            let mut legacy = f.state();
            legacy["budget"] = json!({"maxElapsedMs":1});
            legacy["state"] = json!(previous);
            legacy["detail"] = json!("旧状态原因");
            legacy["summary"]["pending"] = json!(["保留原工作"]);
            save(&db, &legacy).unwrap();
            let reopened = HostStore::open(&f.root).unwrap();
            let db = reopened.connection().unwrap();
            schema(&db).unwrap();
            let upgraded = state_on(&db, &f.goal()).unwrap();
            assert_eq!(
                upgraded["state"],
                if previous == "budgetLimited" {
                    "active"
                } else {
                    previous
                }
            );
            assert!(upgraded.get("budget").is_none());
            assert_eq!(upgraded["summary"]["pending"], json!(["保留原工作"]));
            schema(&db).unwrap();
            assert_eq!(
                state_on(&db, &f.goal()).unwrap()["revision"],
                upgraded["revision"]
            );
            assert_eq!(guard(&db, &f.request).is_ok(), previous == "budgetLimited");
        }
    }
    #[test]
    fn unknown_cost_is_not_fabricated_and_output_references_are_goal_scoped() {
        let f = Fixture::new();
        assert!(f.state()["usage"]["reportedCostUsd"].is_null());
        let full = json!({"content":[{"type":"text","text":"原始输出".repeat(18000)}]});
        let bounded =
            bound_output(&f.store, Some(&f.request.run_id), "output-1", full.clone()).unwrap();
        assert!(bounded.to_string().len() < 30000);
        let read = f
            .tool(
                "lumo_output",
                json!({"id":"output-1","offset":0,"limit":80}),
            )
            .unwrap();
        assert_eq!(
            read["text"],
            full.to_string().chars().take(80).collect::<String>()
        );
        assert!(f.tool("lumo_output", json!({"id":"not-owned"})).is_err());
    }
    #[test]
    fn dependencies_are_goal_scoped_and_pending_work_cannot_be_marked_complete() {
        let f = Fixture::new();
        let first = f.submit(f.args("first")).unwrap();
        let mut args = f.args("second");
        args["instruction"] = json!("验收前置产物");
        args["dependencies"] = json!([first.id]);
        let second = f.submit(args).unwrap();
        assert_eq!(
            second.draft.automation.unwrap().dependencies,
            vec![first.id]
        );
        let mut invalid = f.args("foreign-dep");
        invalid["dependencies"] = json!(["foreign"]);
        assert!(f.submit(invalid).is_err());
        assert!(f
            .tool(
                "lumo_goal",
                json!({"action":"complete","revision":f.state()["revision"]})
            )
            .is_err());
    }
    #[test]
    fn a_goal_completed_after_selection_does_not_interrupt_its_final_reply() {
        let f = Fixture::new();
        let db = f.store.connection().unwrap();
        let goal = f.goal();
        let run = &f.request.run_id;
        f.store.claim(run, "manager", "agent.run", &json!({})).unwrap();
        f.store.transition(run, "running", &Value::Null).unwrap();
        assert!(matches!(
            plan_reconciliation(&db, &goal).unwrap(),
            GoalReconciliation::Active(_)
        ));

        let closed = f
            .tool(
                "lumo_goal",
                json!({"action":"complete","revision":f.state()["revision"]}),
            )
            .unwrap();
        assert_eq!(closed["state"], "completed");
        assert!(matches!(
            plan_reconciliation(&db, &goal).unwrap(),
            GoalReconciliation::Skip
        ));
        assert!(guard(&db, &f.request).is_err());

        let follow_up = "已完成子会话验收，结果已交付。";
        let event = |kind: &str, data| crate::types::AgentEvent {
            run_id: run.clone(),
            session_id: "manager".into(),
            kind: kind.into(),
            data,
        };
        f.store
            .record_agent_events(&[
                event("text", json!({"text": follow_up})),
                event("done", json!({"status":"completed","result":follow_up})),
            ])
            .unwrap();
        let result = f.store.execution_result(run).unwrap().unwrap();
        assert_eq!(result.status, "succeeded");
        assert_eq!(result.text, follow_up);
    }

    #[test]
    fn a_delegated_task_can_request_clarification_before_its_first_run() {
        let f = Fixture::new();
        let db = f.store.connection().unwrap();
        let mut item = f.submit(f.args("clarification")).unwrap();
        item.clarification_required = true;
        write_on(&db, &item).unwrap();

        let notices = super::super::progress::pending(&db, &f.store, "manager", &f.state()).unwrap();
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0]["lumoWorkIds"], json!([item.id]));
        assert!(notices[0]["blocks"][0]["text"]
            .as_str()
            .unwrap()
            .contains("我还需要一点信息。"));

        item.state = "dismissed".into();
        write_on(&db, &item).unwrap();
        assert!(super::super::progress::pending(&db, &f.store, "manager", &f.state())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_pending_summary_does_not_pick_up_the_next_manual_run() {
        let f = Fixture::new();
        let db = f.store.connection().unwrap();
        let mut item = f.submit(f.args("superseded")).unwrap();
        track_task_run_on(&db, &item.id, "concierge-child").unwrap();
        record_child_result_on(&db, "concierge-child").unwrap();
        item.state = "started".into();
        item.run_id = Some("newer-manual-child".into());
        item.execution_status = Some("completed".into());
        write_on(&db, &item).unwrap();

        assert!(
            schedule_delivery(&f.store, &f.snapshot["sessions"][0], &f.snapshot, &f.goal())
                .unwrap()
                .is_empty()
        );
        let state: String = db.query_row("SELECT state FROM lumo_deliveries", [], |r| r.get(0)).unwrap();
        assert_eq!(state, "suppressed");
        assert_eq!(f.state()["continuations"], 0);
    }

    #[test]
    fn result_delivery_is_atomic_idempotent_and_stays_stopped_after_reopen() {
        let f = Fixture::new();
        let mut item = f.submit(f.args("first")).unwrap();
        let goal = f.goal();
        let db = f.store.connection().unwrap();
        let mut state = f.state();
        state["continuations"] = json!(101);
        save(&db, &state).unwrap();
        item.state = "started".into();
        item.run_id = Some("child-finished".into());
        item.execution_status = Some("completed".into());
        write_on(&db, &item).unwrap();
        track_task_run_on(&db, &item.id, "child-finished").unwrap();
        record_child_result_on(&db, "child-finished").unwrap();
        let events =
            schedule_delivery(&f.store, &f.snapshot["sessions"][0], &f.snapshot, &goal).unwrap();
        assert!(!events.is_empty());
        assert_eq!(f.state()["continuations"], 102);
        let job: String = db
            .query_row("SELECT document FROM host_queue_jobs", [], |row| row.get(0))
            .unwrap();
        let job: Value = serde_json::from_str(&job).unwrap();
        assert_eq!(job["assistant"]["role"], "assistant");
        assert_eq!(job["assistant"]["lumoWorkIds"], json!([item.id]));
        assert!(
            schedule_delivery(&f.store, &f.snapshot["sessions"][0], &f.snapshot, &goal)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM host_queue_jobs", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        f.store
            .claim(&f.request.run_id, "manager", "agent.run", &json!({}))
            .unwrap();
        stop_parent(&f.store, &f.request.run_id).unwrap();
        assert!(guard(&f.store.connection().unwrap(), &f.request).is_err());
        assert!(matches!(
            plan_reconciliation(&db, &goal).unwrap(),
            GoalReconciliation::Stop { runs, .. } if runs == [f.request.run_id.clone()]
        ));
        let reopened = HostStore::open(&f.root).unwrap();
        assert_eq!(
            load(&reopened.connection().unwrap(), &goal).unwrap()["state"],
            "stopped"
        );
        assert!(
            schedule_delivery(&reopened, &f.snapshot["sessions"][0], &f.snapshot, &goal)
                .unwrap()
                .is_empty()
        );
    }
}
