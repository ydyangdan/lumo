//! A strict background action never requests activation or fights a user's focus.
use serde_json::json;
use std::{sync::mpsc, time::Duration};

fn frontmost(app: &tauri::AppHandle) -> Result<i32, String> {
    fn read() -> Result<i32, String> {
        super::skydive::workspace(&json!({"action":"frontmost"}))?["frontmostPid"]
            .as_i64()
            .and_then(|pid| i32::try_from(pid).ok())
            .filter(|pid| *pid > 0)
            .ok_or_else(|| "仅后台执行无法确认当前前台应用，未发送输入".into())
    }
    if objc2::MainThreadMarker::new().is_some() {
        return read();
    }
    let (sender, receiver) = mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = sender.send(read());
    })
    .map_err(|_| "仅后台执行无法检查前台应用")?;
    receiver
        .recv_timeout(Duration::from_millis(500))
        .map_err(|_| "仅后台执行前台检查超时，已停止输入".to_string())?
}

pub(super) struct Guard {
    front: i32,
    target: i32,
}
impl Guard {
    pub fn start(
        app: &tauri::AppHandle,
        target: i32,
        baseline: &std::sync::Mutex<Option<i32>>,
    ) -> Result<Self, String> {
        Self::from_pid(frontmost(app)?, target, baseline)
    }
    fn from_pid(
        front: i32,
        target: i32,
        baseline: &std::sync::Mutex<Option<i32>>,
    ) -> Result<Self, String> {
        let guard = Self {
            front: *baseline
                .lock()
                .map_err(|_| "仅后台执行状态不可用")?
                .get_or_insert(front),
            target,
        };
        guard.verify_pid(front)?;
        Ok(guard)
    }
    fn verify_pid(&self, front: i32) -> Result<(), String> {
        if front <= 0 || self.target <= 0 || front != self.front {
            return Err(super::FOREGROUND_CHANGED.into());
        }
        if front == self.target {
            return Err(super::FOREGROUND_BLOCKED.into());
        }
        Ok(())
    }
    pub fn verify(&self, app: &tauri::AppHandle) -> Result<(), String> {
        self.verify_pid(frontmost(app)?)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn background_action_requires_a_different_stable_live_foreground() {
        let guard = Guard {
            front: 17,
            target: 23,
        };
        assert!(guard.verify_pid(17).is_ok());
        for pid in [0, -1, 23, 24] {
            assert!(guard.verify_pid(pid).is_err());
        }
        assert!(Guard {
            front: 17,
            target: 17
        }
        .verify_pid(17)
        .is_err());
        assert!(Guard {
            front: 17,
            target: 0
        }
        .verify_pid(17)
        .is_err());
    }
    #[test]
    fn a_batch_cannot_adopt_a_new_foreground_between_steps() {
        let baseline = std::sync::Mutex::new(None);
        assert!(Guard::from_pid(17, 23, &baseline).is_ok());
        assert!(Guard::from_pid(17, 24, &baseline).is_ok());
        assert!(Guard::from_pid(24, 23, &baseline).is_err());
    }
}
