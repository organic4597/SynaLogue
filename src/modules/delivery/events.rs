use axum::{
    Router,
    extract::{
        State,
        ws::{Message, WebSocketUpgrade},
    },
    http::HeaderMap,
    response::Response,
    routing::get,
};

use crate::platform::{App, Error, auth, forbidden};

/// How often an open WebSocket re-asks whether it may stay open.
pub(crate) fn recheck_timer() -> tokio::time::Interval {
    let every = std::time::Duration::from_secs(10);
    tokio::time::interval_at(tokio::time::Instant::now() + every, every)
}

pub(crate) fn routes() -> Router<App> {
    Router::new().route("/events", get(events))
}

async fn events(
    State(a): State<App>,
    h: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, Error> {
    let origin = h
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(forbidden)?;
    let expected = match &a.public_origin {
        Some(public_origin) => public_origin.clone(),
        None => {
            let host = h
                .get("host")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(forbidden)?;
            format!("http://{host}")
        }
    };
    if origin != expected {
        return Err(forbidden());
    }
    auth(&a, &h).await?.0.commit().await?;
    let mut rx = a.updates.subscribe();
    Ok(ws.on_upgrade(move |mut socket| async move {
        // An open connection is checked again even when nothing happens, so a
        // block that arrives quietly (the seven days running out) closes it.
        let mut recheck = recheck_timer();
        loop {
            let channel = tokio::select! {
                _=recheck.tick()=>{
                    if auth(&a, &h).await.is_err() {
                        break;
                    }
                    continue;
                },
                msg=socket.recv()=>match msg {
                    Some(Ok(Message::Pong(_)|Message::Ping(_)))=>continue,
                    _=>break,
                },
                update=rx.recv()=>match update {Ok(id)=>id,Err(_)=>break},
            };
            let Ok((mut tx, _)) = auth(&a, &h).await else {
                break;
            };
            let Ok(visible) = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT FROM app.team_channels WHERE id=$1)",
            )
            .bind(channel)
            .fetch_one(&mut *tx)
            .await
            else {
                break;
            };
            if tx.commit().await.is_err() {
                break;
            }
            if visible && socket.send(Message::Text("sync".into())).await.is_err() {
                break;
            }
        }
    }))
}
