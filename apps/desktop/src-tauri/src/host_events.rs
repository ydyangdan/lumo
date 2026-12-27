//! Bounded, batched durable publication. Disk I/O stays off protocol readers;
//! live events are published only after the corresponding outbox commit.
use crate::{
    host_store::{HostStore, StoredEvent},
    types::AgentEvent,
};
use serde_json::json;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Condvar, Mutex,
};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;

const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_EVENT: usize = 8 * 1024 * 1024;
const MAX_BATCH: usize = 128;
const BATCH_WINDOW: Duration = Duration::from_millis(12);
pub(crate) type Publish = Arc<dyn Fn(&AgentEvent, u64) + Send + Sync>;
type Complete = Arc<dyn Fn(Vec<StoredEvent>) + Send + Sync>;

pub struct Publisher {
    queue: Arc<(Mutex<Pending>, Condvar)>,
    bytes: Arc<AtomicUsize>,
    failure: watch::Sender<u8>,
    drained: watch::Receiver<bool>,
}
/// Failure recovery waits for already accepted output before appending the
/// fallback terminal event, otherwise that terminal receipt would discard it.
pub(crate) struct Drain {
    queue: Arc<(Mutex<Pending>, Condvar)>,
    finished: watch::Receiver<bool>,
}
impl Drain {
    pub(crate) async fn wait(mut self) {
        {
            let (lock, ready) = &*self.queue;
            if let Ok(mut pending) = lock.lock() {
                pending.closed = true;
                ready.notify_one();
            }
        }
        if !*self.finished.borrow() {
            let _ = self.finished.wait_for(|finished| *finished).await;
        }
    }
}
struct Finished(watch::Sender<bool>);
impl Drop for Finished {
    fn drop(&mut self) { self.0.send_replace(true); }
}

#[derive(Default)]
struct Pending {
    events: VecDeque<(AgentEvent, usize)>,
    closed: bool,
}
/// Returns the serialized bytes appended by a merge. `thought` is the
/// providers' implicit append stream; unlike text it has no `delta` flag.
fn merge_growth(previous: &AgentEvent, next: &AgentEvent) -> Option<usize> {
    if previous.run_id != next.run_id
        || previous.session_id != next.session_id
        || previous.kind != next.kind
        || !matches!(next.kind.as_str(), "text" | "thinking" | "thought")
    {
        return None;
    }
    let delta = |event: &AgentEvent| {
        event.data["delta"] == true
            || (event.kind == "thought" && event.data.get("delta").is_none())
    };
    if !delta(previous) || !delta(next) {
        return None;
    }
    let a = previous.data.as_object()?;
    let b = next.data.as_object()?;
    if a.len() != b.len()
        || b.iter()
            .any(|(key, value)| key != "text" && a.get(key) != Some(value))
    {
        return None;
    }
    a.get("text")?.as_str()?;
    let text = b.get("text")?.as_str()?;
    // Only the encoded text survives the merge. Counting each delta's JSON
    // envelope made a long stream of tiny chunks exhaust the 32 MiB budget
    // even though the retained text occupied a fraction of that space.
    Some(serde_json::to_string(text).ok()?.len() - 2)
}
fn merge_delta(previous: &mut AgentEvent, next: &AgentEvent) {
    let text = next.data["text"].as_str().expect("merge checked text");
    if let serde_json::Value::String(current) = &mut previous.data["text"] {
        current.push_str(text);
    }
}
impl Drop for Publisher {
    fn drop(&mut self) {
        let (lock, ready) = &*self.queue;
        if let Ok(mut pending) = lock.lock() {
            pending.closed = true;
            ready.notify_one();
        }
    }
}
impl Publisher {
    pub(crate) fn drain_handle(&self) -> Drain {
        Drain { queue: self.queue.clone(), finished: self.drained.clone() }
    }
    pub fn submit(&self, event: AgentEvent) {
        if *self.failure.borrow() != 0 {
            return;
        }
        let size = serde_json::to_vec(&event)
            .map(|v| v.len())
            .unwrap_or(MAX_EVENT + 1);
        if size > MAX_EVENT {
            // Large text snapshots are safely representable as one replacement
            // followed by ordered deltas. Never truncate output or split JSON
            // tool records whose meaning depends on the complete object.
            if matches!(event.kind.as_str(), "text" | "thinking" | "thought") {
                if let Some(text) = event.data["text"].as_str() {
                    // JSON may expand one byte to six (for example a control
                    // character). Bound encoded chunks, including the envelope
                    // and the delta flag added after a replacement's first part.
                    let encoded_text = serde_json::to_vec(text).map(|bytes| bytes.len()).unwrap_or(size);
                    let envelope = size.saturating_sub(encoded_text);
                    let chunk_limit = MAX_EVENT.saturating_sub(envelope.saturating_add(32)) / 6;
                    if chunk_limit >= 4 && text.len() > chunk_limit {
                        let mut start = 0;
                        while start < text.len() {
                            let mut end = (start + chunk_limit).min(text.len());
                            while !text.is_char_boundary(end) {
                                end -= 1;
                            }
                            let mut part = event.clone();
                            part.data["text"] = json!(&text[start..end]);
                            if start > 0 && event.kind != "thought" {
                                part.data["delta"] = json!(true);
                            }
                            self.submit(part);
                            start = end;
                        }
                        return;
                    }
                }
            }
            let _ = self.failure.send(4);
            return;
        }
        let (lock, ready) = &*self.queue;
        let Ok(mut pending) = lock.lock() else {
            let _ = self.failure.send(1);
            return;
        };
        let growth = pending.events.back().and_then(|(previous, previous_size)| {
            merge_growth(previous, &event)
                .filter(|growth| previous_size.saturating_add(*growth) <= MAX_EVENT)
        });
        if pending.closed || (growth.is_none() && pending.events.len() >= 2048) {
            let _ = self.failure.send(3);
            return;
        }
        let retained = growth.unwrap_or(size);
        if self
            .bytes
            .try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                current
                    .checked_add(retained)
                    .filter(|total| *total <= MAX_BYTES)
            })
            .is_err()
        {
            let _ = self.failure.send(3);
            return;
        }
        if let Some(growth) = growth {
            let (previous, previous_size) =
                pending.events.back_mut().expect("merge candidate exists");
            merge_delta(previous, &event);
            *previous_size += growth;
        } else {
            pending.events.push_back((event, size));
        }
        ready.notify_one();
    }
}

pub(crate) fn start(store: HostStore, publish: Publish) -> (Publisher, watch::Receiver<u8>) {
    let queue = Arc::new((Mutex::new(Pending::default()), Condvar::new()));
    let receive = queue.clone();
    let bytes = Arc::new(AtomicUsize::new(0));
    let queued = bytes.clone();
    let (failure, failed) = watch::channel(0u8);
    let fail = failure.clone();
    let (finished, drained) = watch::channel(false);
    // Tauri's blocking pool is independent of the WebView lifecycle. The
    // receiver drains after sender drop, including a CLI's final done event.
    tauri::async_runtime::spawn_blocking(move || {
        let _finished = Finished(finished);
        loop {
            let (lock, ready) = &*receive;
            let mut pending = lock.lock().unwrap();
            while pending.events.is_empty() && !pending.closed {
                pending = ready.wait(pending).unwrap();
            }
            if pending.events.is_empty() {
                break;
            }
            // Keep events in the queue until the publication window closes so
            // submit() can merge later deltas into the same queued text block.
            let (mut pending, _) = ready
                .wait_timeout_while(pending, BATCH_WINDOW, |pending| {
                    !pending.closed
                        && pending.events.len() < MAX_BATCH
                        && !pending.events.back().is_some_and(|(event, _)| event.kind == "done")
                })
                .unwrap();
            let mut batch = Vec::new();
            let mut batch_bytes = 0;
            while batch.len() < MAX_BATCH {
                let Some((event, size)) = pending.events.pop_front() else {
                    break;
                };
                let terminal = event.kind == "done";
                batch.push(event);
                batch_bytes += size;
                if terminal {
                    break;
                }
            }
            drop(pending);
            let stored = store.record_agent_events(&batch);
            queued.fetch_sub(batch_bytes, Ordering::AcqRel);
            match stored {
                Ok(records) => {
                    // Stored records exclude late callbacks after a done event.
                    // Pair by stream position, not kind: repeated text/tool
                    // deltas intentionally have the same kind.
                    for (event, record) in batch.iter().zip(records.iter()) {
                        publish(event, record.sequence);
                    }
                    if records
                        .last()
                        .is_some_and(|record| record.kind == "agent.done")
                    {
                        let _ = fail.send(2);
                        break;
                    }
                }
                Err(error) => {
                    let error=error.to_lowercase();
                    let code=if crate::host_store::is_busy_error(&error) {5}
                        else if error.contains("disk is full") || error.contains("disk full") {6}
                        else if error.contains("readonly") || error.contains("permission") {7}
                        else {1};
                    let _ = fail.send(code);
                    break;
                }
            }
        }
    });
    (
        Publisher {
            queue,
            bytes,
            failure,
            drained,
        },
        failed,
    )
}

/// A failed stream cannot carry its own final event. Keep the durable
/// reservation until storage recovers and this terminal event is committed.
/// record_agent_events leaves a completion committed by the writer unchanged.
pub(crate) async fn persist_terminal(store: HostStore, event: AgentEvent) -> Vec<StoredEvent> {
    persist_terminal_with_retry(store, event, || tokio::time::sleep(Duration::from_secs(5))).await
}
async fn persist_terminal_with_retry<F, Wait>(
    store: HostStore,
    event: AgentEvent,
    mut retry: F,
) -> Vec<StoredEvent>
where
    F: FnMut() -> Wait,
    Wait: std::future::Future<Output = ()>,
{
    loop {
        let writing = store.clone();
        let terminal = event.clone();
        if let Ok(Ok(records)) =
            tokio::task::spawn_blocking(move || writing.record_agent_events(&[terminal])).await
        {
            return records;
        }
        retry().await;
    }
}

/// Runs on the durable publisher's blocking worker, after the terminal receipt
/// and before waking executors that may prepare the next turn. No protocol
/// reader or token event waits for workspace I/O.
pub(crate) fn workspace_publication(
    store: HostStore,
    file: PathBuf,
    save_lock: Arc<tokio::sync::Mutex<()>>,
    publish: Publish,
    complete: Complete,
) -> Publish {
    Arc::new(move |event, sequence| {
        publish(event, sequence);
        if event.kind != "done" {
            return;
        }
        let events = {
            let _save = save_lock.blocking_lock();
            match crate::task_inbox::relocation::reconcile(&store, &file, &event.session_id) {
                Ok(events) => {
                    if !events.is_empty() {
                        // Native project/Git tools read the compact file projection.
                        // Rebase it before clients receive the new directory. This
                        // does not advance the unread Agent event cursor.
                        if let Err(reason) = crate::host_snapshot::load_compact(&file, &store) {
                            eprintln!("工作区目录已同步，更新本地会话投影失败：{reason}");
                        }
                    }
                    events
                }
                Err(reason) => {
                    eprintln!("执行结束后同步任务工作区失败：{reason}");
                    vec![]
                }
            }
        };
        // A failed file projection must not suppress an already durable event.
        complete(events);
    })
}

fn app_publication(app: AppHandle, store: HostStore) -> Publish {
    let hub = app.state::<crate::Hub>();
    let file = hub.file.clone();
    let save_lock = hub.save_lock.clone();
    let completed = app.clone();
    workspace_publication(
        store,
        file,
        save_lock,
        Arc::new(move |event, sequence| {
            // Existing clients continue to consume normalized events. New clients
            // can use the durable sequence to bridge live delivery and replay.
            let _ = app.emit("host-event", json!({"sequence":sequence,"event":event}));
            let _ = app.emit("agent-event", event);
            if matches!(event.kind.as_str(), "approval" | "approval_resolved") {
                crate::task_inbox::scheduling_changed(&app);
            }
        }),
        Arc::new(move |events| {
            let relocated = !events.is_empty();
            crate::host_execution::publish(&completed, events);
            if relocated {
                crate::task_inbox::changed(&completed);
            } else {
                crate::task_inbox::scheduling_changed(&completed);
            }
            completed
                .state::<Arc<crate::host_team_runtime::Runtime>>()
                .changed
                .notify_waiters();
        }),
    )
}

pub fn for_app(app: AppHandle, store: HostStore) -> (Publisher, watch::Receiver<u8>) {
    let publish = app_publication(app, store.clone());
    start(store, publish)
}

pub(crate) async fn persist_terminal_for_app(app: AppHandle, store: HostStore, event: AgentEvent) {
    let publish = app_publication(app, store.clone());
    let records = persist_terminal(store, event.clone()).await;
    let _ = tauri::async_runtime::spawn_blocking(move || {
        for record in records {
            publish(&event, record.sequence);
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    #[test]
    fn merges_only_adjacent_deltas_for_the_same_block_without_losing_content() {
        let event = |id: &str, text: &str| AgentEvent { run_id: "r".into(), session_id: "s".into(), kind: "text".into(), data: json!({"id":id,"text":text,"delta":true}) };
        let mut first = event("one", "你好");
        assert!(merge_growth(&first, &event("one", "世界")).is_some());
        merge_delta(&mut first, &event("one", "世界"));
        assert_eq!(first.data["text"], "你好世界");
        assert!(merge_growth(&first, &event("two", "不应合并")).is_none());
        let mut replacement = event("one", "完整快照"); replacement.data["delta"] = json!(false);
        assert!(merge_growth(&first, &replacement).is_none());
    }
    #[tokio::test]
    async fn stream_publication_observes_committed_receipts_and_outbox() {
        let root = std::env::temp_dir().join(format!("lumo-outbox-{}", uuid::Uuid::new_v4()));
        let store = HostStore::open(&root).unwrap();
        store.claim("r", "s", "agent.run", &json!({})).unwrap();
        store.transition("r", "running", &Value::Null).unwrap();
        let check = store.clone();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let (publisher, failed) = start(
            store.clone(),
            Arc::new(move |event, sequence| {
                let replay = check.replay(sequence - 1, None, 1).unwrap();
                assert_eq!(replay.events[0].sequence, sequence);
                if event.kind == "done" {
                    assert_eq!(check.get("r").unwrap().unwrap().status, "succeeded");
                }
                tx.send((event.kind.clone(), sequence)).unwrap();
            }),
        );
        for kind in ["ready", "text", "done"] {
            publisher.submit(AgentEvent {
                run_id: "r".into(),
                session_id: "s".into(),
                kind: kind.into(),
                data: if kind == "done" {
                    json!({"status":"completed"})
                } else {
                    json!({"text":"ok"})
                },
            });
        }
        drop(publisher);
        let mut received = vec![];
        while let Some(event) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
        {
            received.push(event);
        }
        assert_eq!(
            received.iter().map(|e| e.0.as_str()).collect::<Vec<_>>(),
            vec!["ready", "text", "done"]
        );
        assert!(received.windows(2).all(|w| w[1].1 > w[0].1));
        assert_eq!(*failed.borrow(), 2);
        crate::host_store::close_test_store(store).await;
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn refuses_oversized_events_instead_of_unbounded_memory_growth() {
        let root = std::env::temp_dir().join(format!("lumo-outbox-size-{}", uuid::Uuid::new_v4()));
        let store = HostStore::open(&root).unwrap();
        let (publisher, failed) =
            start(store.clone(), Arc::new(|_, _| panic!("oversized event published")));
        publisher.submit(AgentEvent {
            run_id: "r".into(),
            session_id: "s".into(),
            kind: "tool".into(),
            data: json!({"text":"x".repeat(MAX_EVENT)}),
        });
        assert_eq!(*failed.borrow(), 4);
        drop(publisher);
        crate::host_store::close_test_store(store).await;
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn burst_deltas_preserve_all_text_and_commit_completion() {
        let root=std::env::temp_dir().join(format!("lumo-outbox-burst-{}",uuid::Uuid::new_v4()));
        let store=HostStore::open(&root).unwrap();store.claim("r","s","agent.run",&json!({})).unwrap();
        store.transition("r","running",&Value::Null).unwrap();
        let output=Arc::new(Mutex::new(String::new()));let seen=output.clone();
        let (publisher,mut failed)=start(store.clone(),Arc::new(move |event,_| {
            if event.kind=="text" {seen.lock().unwrap().push_str(event.data["text"].as_str().unwrap());}
        }));
        for _ in 0..12000 {publisher.submit(AgentEvent{run_id:"r".into(),session_id:"s".into(),kind:"text".into(),data:json!({"id":"body","text":"中a","delta":true})});}
        publisher.submit(AgentEvent{run_id:"r".into(),session_id:"s".into(),kind:"done".into(),data:json!({"status":"completed"})});
        tokio::time::timeout(Duration::from_secs(10),failed.wait_for(|status|*status!=0)).await.unwrap().unwrap();
        assert_eq!(*failed.borrow(),2);assert_eq!(*output.lock().unwrap(),"中a".repeat(12000));
        drop(publisher);
        crate::host_store::close_test_store(store).await;
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
#[path = "host_events_tests.rs"]
mod recovery_tests;
