use super::{ensure_active, read_config, safe_id, secret, validate_url, AppState};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::{sync::Mutex, time::Duration};
use tauri::{async_runtime::JoinHandle, ipc::Channel, AppHandle, Manager, State};
use tokio::time::timeout;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{
        client::IntoClientRequest,
        http::{header::AUTHORIZATION, HeaderValue, Request},
        protocol::WebSocketConfig,
        Error, Message,
    },
};

static WATCH: Mutex<Option<(String, JoinHandle<()>)>> = Mutex::new(None);
const IO_TIMEOUT: Duration = Duration::from_secs(12);
const HEARTBEAT: Duration = Duration::from_secs(45);
const MAX_FRAME: usize = 1024;

#[derive(Deserialize)]
struct Notice {
    cursor: u64,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum WatchEvent {
    Notice { cursor: u64 },
    Closed { reason: CloseReason },
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CloseReason {
    Retry,
    Legacy,
    Inactive,
    Revoked,
}

fn watch_request(origin: &str, token: &str) -> Result<Request<()>, String> {
    let origin = validate_url(origin)?;
    let socket_origin = origin.replacen("http", "ws", 1);
    let mut request = format!("{socket_origin}/api/sync/watch")
        .into_client_request()
        .map_err(|_| "同步通知地址无效")?;
    let mut authorization =
        HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| "设备授权无效")?;
    authorization.set_sensitive(true);
    request.headers_mut().insert(AUTHORIZATION, authorization);
    Ok(request)
}

async fn watch(
    request: Request<()>,
    active: impl Fn() -> bool,
    mut notify: impl FnMut(u64) -> bool,
) -> CloseReason {
    if !active() {
        return CloseReason::Inactive;
    }
    let ws_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME))
        .max_frame_size(Some(MAX_FRAME));
    let mut socket = match timeout(
        IO_TIMEOUT,
        connect_async_with_config(request, Some(ws_config), false),
    )
    .await
    {
        Ok(Ok((socket, _))) => socket,
        Ok(Err(Error::Http(response))) => match response.status().as_u16() {
            401 => return CloseReason::Revoked,
            404 | 405 | 426 => return CloseReason::Legacy,
            _ => return CloseReason::Retry,
        },
        _ => return CloseReason::Retry,
    };

    // Expect the cursor immediately after connecting, or a pong following a heartbeat.
    let mut awaiting_reply = true;
    loop {
        let wait = if awaiting_reply {
            IO_TIMEOUT
        } else {
            HEARTBEAT
        };
        let incoming = timeout(wait, socket.next()).await;
        if !active() {
            return CloseReason::Inactive;
        }
        match incoming {
            Ok(Some(Ok(Message::Text(text)))) if text == "pong" => awaiting_reply = false,
            Ok(Some(Ok(Message::Text(text)))) => {
                let Ok(notice) = serde_json::from_str::<Notice>(&text) else {
                    return CloseReason::Retry;
                };
                if !notify(notice.cursor) {
                    return CloseReason::Inactive;
                }
                awaiting_reply = false;
            }
            Ok(Some(Ok(Message::Close(Some(frame))))) if u16::from(frame.code) == 4401 => {
                return CloseReason::Revoked;
            }
            Ok(Some(Ok(Message::Ping(_)))) => {
                if !matches!(timeout(IO_TIMEOUT, socket.flush()).await, Ok(Ok(()))) {
                    return CloseReason::Retry;
                }
            }
            Ok(Some(Ok(Message::Pong(_)))) => (),
            Err(_) if !awaiting_reply => {
                if !matches!(
                    timeout(IO_TIMEOUT, socket.send(Message::Text("ping".into()))).await,
                    Ok(Ok(()))
                ) {
                    return CloseReason::Retry;
                }
                awaiting_reply = true;
            }
            _ => return CloseReason::Retry,
        }
    }
}

pub(crate) fn stop(id: Option<&str>) {
    if let Ok(mut active) = WATCH.lock() {
        if active
            .as_ref()
            .is_some_and(|(current, _)| id.is_none() || id == Some(current))
        {
            if let Some((_, task)) = active.take() {
                task.abort();
            }
        }
    }
}

#[tauri::command]
pub(crate) fn sync_watch_start(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    events: Channel<WatchEvent>,
) -> Result<(), String> {
    safe_id(&id)?;
    let config = read_config(&state)?;
    if ensure_active(&state, &config).is_err() {
        let _ = events.send(WatchEvent::Closed {
            reason: CloseReason::Inactive,
        });
        return Ok(());
    }
    let request = watch_request(&config.server_url, &secret(&config.device_id)?)?;
    let mut active = WATCH.lock().map_err(|_| "无法启动同步通知")?;
    #[cfg(target_os = "macos")]
    if !*super::WORKSPACE_VISIBLE.borrow() {
        let _ = events.send(WatchEvent::Closed { reason: CloseReason::Inactive });
        return Ok(());
    }
    if let Some((_, task)) = active.take() {
        task.abort();
    }
    *active = Some((
        id,
        tauri::async_runtime::spawn(async move {
            let reason = watch(
                request,
                || {
                    app.try_state::<AppState>()
                        .is_some_and(|state| ensure_active(&state, &config).is_ok())
                },
                |cursor| events.send(WatchEvent::Notice { cursor }).is_ok(),
            )
            .await;
            let _ = events.send(WatchEvent::Closed { reason });
        }),
    ));
    Ok(())
}

#[tauri::command]
pub(crate) fn sync_watch_stop(id: String) {
    stop(Some(&id));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watch_handshake_uses_the_bound_origin_and_header_only() {
        let request = watch_request("https://sync.example.test:8443", "synthetic").unwrap();
        assert_eq!(
            request.uri().to_string(),
            "wss://sync.example.test:8443/api/sync/watch"
        );
        assert_eq!(request.headers()[AUTHORIZATION], "Bearer synthetic");
        assert!(request.headers()[AUTHORIZATION].is_sensitive());
        assert!(watch_request("http://sync.example.test", "synthetic").is_err());
        assert!(watch_request("https://sync.example.test/redirect", "synthetic").is_err());
        assert!(watch_request("http://127.0.0.1:8787", "synthetic").is_ok());
    }

    #[test]
    fn native_watch_receives_a_cursor_and_observes_revocation() {
        use tokio_tungstenite::{
            accept_hdr_async,
            tungstenite::{
                handshake::server::{Request as Upgrade, Response},
                protocol::{frame::coding::CloseCode, CloseFrame},
            },
        };

        tauri::async_runtime::block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let request = watch_request(
                &format!("http://{}", listener.local_addr().unwrap()),
                "test",
            )
            .unwrap();
            let server = tauri::async_runtime::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket =
                    accept_hdr_async(stream, |upgrade: &Upgrade, response: Response| {
                        assert_eq!(upgrade.uri().path(), "/api/sync/watch");
                        assert_eq!(upgrade.headers()[AUTHORIZATION], "Bearer test");
                        Ok(response)
                    })
                    .await
                    .unwrap();
                socket
                    .send(Message::Text(
                        r#"{"cursor":9,"baseline_changed":true}"#.into(),
                    ))
                    .await
                    .unwrap();
                socket
                    .close(Some(CloseFrame {
                        code: CloseCode::Library(4401),
                        reason: "".into(),
                    }))
                    .await
                    .unwrap();
            });

            let mut cursors = Vec::new();
            let reason = watch(
                request,
                || true,
                |cursor| {
                    cursors.push(cursor);
                    true
                },
            )
            .await;
            server.await.unwrap();
            assert_eq!(cursors, [9]);
            assert_eq!(reason, CloseReason::Revoked);
        });
    }
}
