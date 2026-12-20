use sqlx::{Postgres, Transaction};

pub(crate) type Tx = Transaction<'static, Postgres>;
