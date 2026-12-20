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
        loop {
            let channel = tokio::select! {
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
