use axum::http::HeaderMap;
use uuid::Uuid;

use crate::platform::{App, Error, Tx, auth, forbidden};

pub(crate) async fn operator(a: &App, h: &HeaderMap) -> Result<(Tx, Uuid), Error> {
    let (mut tx, id) = auth(a, h).await?;
    if !sqlx::query_scalar::<_, bool>("SELECT operator FROM app.user_profiles WHERE user_id=$1")
        .bind(id)
        .fetch_one(&mut *tx)
        .await?
    {
        return Err(forbidden());
    }
    crate::stepup::require(&mut tx, id).await?;
    Ok((tx, id))
}
