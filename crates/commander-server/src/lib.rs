mod client;
mod home;
mod queue;
mod server;
mod wire;

pub use client::{connect_or_start, inspect_server, stop_server, Client};
pub use home::offline_guard;
pub use server::run_server;

use commander_protocol::ServerProtocolError as Error;
type Result<T> = std::result::Result<T, Error>;

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
