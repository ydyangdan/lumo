use crate::{cli_process, language::Locale};
use reqwest::{redirect::Policy, StatusCode};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::{
    future::Future,
    net::{Ipv4Addr, SocketAddr, TcpListener},
    time::Duration,
};
use tokio::{
    process::Command,
    sync::{oneshot, watch, Mutex},
    time::{sleep, timeout},
};

const USERNAME: &str = "lumo";
const RESPONSE_LIMIT: usize = 64 * 1024;
// The default account uses DevEco's shared SQLite state, including at startup.
static PROBE: Mutex<()> = Mutex::const_new(());

pub(crate) struct Server {
    client: reqwest::Client,
    address: SocketAddr,
    password: String,
}

impl Server {
    pub(crate) async fn request<T: DeserializeOwned>(
        &self,
        path: &str,
        body: Option<Value>,
    ) -> Result<T, Option<StatusCode>> {
        let url = format!("http://{}{path}", self.address);
        let request = match body {
            Some(body) => self.client.post(url).json(&body),
            None => self.client.get(url),
        };
        let mut response = request
            .basic_auth(USERNAME, Some(&self.password))
            .send()
            .await
            .map_err(|_| None)?;
        if !response.status().is_success() {
            return Err(Some(response.status()));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| None)? {
            if body.len() + chunk.len() > RESPONSE_LIMIT {
                return Err(None);
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).map_err(|_| None)
    }
}

pub(crate) async fn inspect<T, F>(
    command: impl Fn() -> Command,
    locale: Locale,
    request: impl FnOnce(Server) -> F,
) -> Result<T, String>
where
    F: Future<Output = Result<T, String>>,
{
    let unavailable = locale.text(
        "暂时无法启动 DevEco Code 状态查询，请稍后重试。",
        "Could not start the DevEco Code status check. Try again shortly.",
    );
    let _probe = PROBE.lock().await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| unavailable)?;
    for attempt in 0..3 {
        if attempt > 0 {
            sleep(Duration::from_millis(150 * attempt)).await;
        }
        // DevEco treats port 0 as its default port. Wait for this child to
        // announce the reserved address before sending the authenticated request.
        let reservation = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|_| unavailable)?;
        let address = reservation.local_addr().map_err(|_| unavailable)?;
        let password = uuid::Uuid::new_v4().to_string();
        let mut command = command();
        command
            .args(["serve", "--pure", "--hostname", "127.0.0.1", "--port"])
            .arg(address.port().to_string())
            .env("DEVECO_DISABLE_MODELS_FETCH", "true")
            .env("DEVECO_SERVER_USERNAME", USERNAME)
            .env("DEVECO_SERVER_PASSWORD", &password);
        let (started, ready) = oneshot::channel();
        let (cancel, cancelled) = watch::channel(false);
        let banner = format!("deveco server listening on http://{address}").into_bytes();
        drop(reservation);
        let process = cli_process::output_until_cancelled(
            &mut command,
            Duration::from_secs(25),
            cancelled,
            Some((banner, started)),
        );
        tokio::pin!(process);
        let ready = tokio::select! {
            _ = &mut process => continue,
            ready = timeout(Duration::from_secs(8), ready) => ready,
        };
        match ready {
            Ok(Ok(())) => {
                // Once an operation starts, even a failed response is returned
                // to the caller. In particular, never replay a consent write.
                let request = request(Server {
                    client,
                    address,
                    password,
                });
                return tokio::select! {
                    result = request => {
                        cancel.send_replace(true);
                        let _ = process.await;
                        result
                    }
                    _ = &mut process => Err(unavailable.into()),
                };
            }
            Ok(Err(_)) => {
                // Some DevEco releases exit on a transient SQLite lock.
                // Reap the failed child before attempting another startup.
                cancel.send_replace(true);
                let _ = process.await;
            }
            Err(_) => {
                cancel.send_replace(true);
                let _ = process.await;
                return Err(unavailable.into());
            }
        }
    }
    Err(unavailable.into())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn retries_a_cli_startup_failure_without_replaying_the_request() {
        let starts = AtomicUsize::new(0);
        let requests = AtomicUsize::new(0);
        let result: Result<(), _> = inspect(
            || {
                let mut command = Command::new("/bin/sh");
                let script = if starts.fetch_add(1, Ordering::Relaxed) == 0 {
                    "printf 'database is locked\n' >&2; exit 1"
                } else {
                    "printf 'deveco server listening on http://127.0.0.1:%s\n' \"$5\"; exec /bin/sleep 30"
                };
                command.args(["-c", script]);
                command
            },
            Locale::English,
            |_| async {
                requests.fetch_add(1, Ordering::Relaxed);
                Err("request failed".into())
            },
        )
        .await;
        assert_eq!(result.unwrap_err(), "request failed");
        assert_eq!(starts.load(Ordering::Relaxed), 2);
        assert_eq!(requests.load(Ordering::Relaxed), 1);
    }
}
