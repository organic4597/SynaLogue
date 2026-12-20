use sqlx::PgPool;
use tokio::sync::broadcast;
use uuid::Uuid;

#[derive(Clone)]
pub(crate) struct App {
    pub(crate) pool: PgPool,
    pub(crate) updates: broadcast::Sender<Uuid>,
    pub(crate) public_origin: Option<String>,
}
