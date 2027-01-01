use super::{Caller, PreparedTurn};
mod openclaude;
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::Value;

// Before the first desktop save, hydrate() reconstructs the transcript but not
// nativeIds. The queue correctly ignores outcomes already in context_runs, so
// only this unprojected local turn needs a separate continuation check.
pub(super) fn restore(
    tx: &Transaction<'_>,
    snapshot: &Value,
    session: &Value,
    next: &mut PreparedTurn,
) -> Result<(), String> {
    let openclaude = crate::agent_storage::is_openclaude(&next.request.agent);
    if (!openclaude && next.request.agent.protocol != "acp")
        || next.request.resume_id.is_some()
        || next.assistant["lumoContext"] == true
        || !next.assistant["roleId"].is_null()
        || !session["nativeContextInvalidated"].is_null()
        || !session["checkpointRestore"].is_null()
        || !session["messages"].as_array().is_some_and(Vec::is_empty)
        || !session["nativeIds"]
            .as_object()
            .is_some_and(|ids| ids.is_empty())
    {
        return Ok(());
    }
    let (Some(cursor), Some(run), Some(turn)) = (
        snapshot["hostEventCursor"].as_i64(),
        next.context_runs.last(),
        next.request.logical_turn.as_ref(),
    ) else {
        return Ok(());
    };
    let [before @ .., user, reply] = turn.before_ids.as_slice() else {
        return Ok(());
    };
    // Bind the last pair to the same local submission, successful dispatch
    // and native session receipt. Old or compacted receipts fall back to text.
    let prior: Option<(String, String)> = tx.query_row(
        "SELECT j.document, json_extract(j.outcome,'$.thread')
         FROM host_queue q JOIN host_queue_jobs j USING(message_id)
         JOIN remote_tasks t ON t.message_id=q.message_id AND t.session_id=q.session_id AND t.run_id=j.run_id
         JOIN host_commands c ON c.command_id=j.run_id AND c.session_id=q.session_id
         WHERE q.session_id=?1 AND q.message_id=?2 AND j.run_id=?3 AND t.room=?4
           AND j.dispatch_sequence>?5 AND q.status='completed' AND j.state='completed'
           AND c.kind='agent.run' AND c.status='succeeded'
           AND json_extract(j.outcome,'$.status')='succeeded'
           AND json_type(j.outcome,'$.thread')='text' AND json_extract(j.outcome,'$.thread')=(
               SELECT CASE WHEN ?6 OR json_type(e.data,'$.acpCanRestore')='true' THEN json_extract(e.data,'$.id') END
               FROM host_events e WHERE e.session_id=q.session_id AND e.command_id=j.run_id
               AND e.kind='agent.session' AND e.sequence>j.dispatch_sequence ORDER BY e.sequence DESC LIMIT 1)
           AND NOT EXISTS (SELECT 1 FROM host_events e WHERE e.session_id=q.session_id
               AND e.sequence>j.dispatch_sequence AND (e.kind IN ('queue.turn','team.turn','execution.turn','session.changed')
                 OR (e.kind='command.accepted' AND e.command_id!=j.run_id AND json_extract(e.data,'$.kind')='agent.run')))",
        params![next.request.session_id, user, run, Caller::Local.room(), cursor, openclaude],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(|error| error.to_string())?;
    if let Some((document, thread)) = prior {
        let prior: PreparedTurn = serde_json::from_str(&document).map_err(|e| e.to_string())?;
        if !thread.trim().is_empty()
            && !prior.replay
            && prior.assistant["roleId"].is_null()
            && prior.request.session_id == next.request.session_id
            && prior.request.run_id == *run
            && prior.assistant["id"] == reply.as_str()
            && prior.request.logical_turn.as_ref().is_some_and(|old| {
                old.before_ids == before
                    && old.user_message_id == *user
                    && old.assistant_message_id == *reply
            })
            && prior.identity() == next.identity()
        {
            // OpenClaude emits a session id even when history is disabled.
            // Prove its last persisted answer belongs to this exact run.
            if openclaude {
                let receipt: Option<(String, String)> = tx
                    .query_row(
                        "SELECT json_extract(j.outcome,'$.text'),json_extract(e.data,'$.id')
                     FROM host_queue_jobs j JOIN host_events e ON e.command_id=j.run_id
                     WHERE j.run_id=?1 AND e.session_id=?2 AND e.kind='agent.text'
                       AND e.sequence>j.dispatch_sequence
                     ORDER BY e.sequence DESC LIMIT 1",
                        params![run, next.request.session_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .ok();
                let Some((reply, event)) = receipt else {
                    return Ok(());
                };
                if !openclaude::persisted(
                    &next.request.agent,
                    &next.request.cwd,
                    &thread,
                    &prior.request.prompt,
                    &event,
                    &reply,
                ) {
                    return Ok(());
                }
            }
            next.request.resume_id = Some(thread);
            next.request.prompt = next.resume_prompt.clone();
        }
    }
    Ok(())
}
