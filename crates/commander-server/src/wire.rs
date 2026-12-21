use crate::{Error, Result};
use commander_protocol::{validate_frame_size, COMMANDER_SERVER_MAX_FRAME_BYTES};
use serde::Serialize;
use serde_json::Value;
use std::io;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

#[cfg(unix)]
pub type Incoming = tokio::net::UnixStream;
#[cfg(unix)]
pub type Outgoing = tokio::net::UnixStream;

#[cfg(windows)]
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
#[cfg(windows)]
pub type Incoming = NamedPipeServer;
#[cfg(windows)]
pub type Outgoing = NamedPipeClient;

pub struct Listener {
    #[cfg(unix)]
    socket: tokio::net::UnixListener,
    #[cfg(windows)]
    pipe: NamedPipeServer,
    #[cfg(windows)]
    path: String,
}

impl Listener {
    #[cfg(unix)]
    pub fn bind(path: &str) -> io::Result<Self> {
        use std::os::unix::fs::PermissionsExt;
        let socket = tokio::net::UnixListener::bind(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        Ok(Self { socket })
    }

    #[cfg(windows)]
    pub fn bind(path: &str) -> io::Result<Self> {
        let pipe = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(path)?;
        Ok(Self {
            pipe,
            path: path.into(),
        })
    }

    #[cfg(unix)]
    pub async fn accept(&mut self) -> io::Result<Incoming> {
        self.socket.accept().await.map(|(socket, _)| socket)
    }

    #[cfg(windows)]
    pub async fn accept(&mut self) -> io::Result<Incoming> {
        self.pipe.connect().await?;
        let next = ServerOptions::new()
            .reject_remote_clients(true)
            .create(&self.path)?;
        Ok(std::mem::replace(&mut self.pipe, next))
    }
}

pub async fn connect(path: &str) -> io::Result<Outgoing> {
    #[cfg(windows)]
    return ClientOptions::new().open(path);
    #[cfg(unix)]
    tokio::net::UnixStream::connect(path).await
}

pub fn disconnected() -> Error {
    Error::new(
        "SERVER_DISCONNECTED",
        "Commander server disconnected. Check task history before retrying.",
    )
}

// Keep the partial line in the caller so cancellation never loses a split frame.
pub async fn read<R: AsyncBufRead + Unpin>(reader: &mut R, partial: &mut Vec<u8>) -> Result<Value> {
    let remaining = COMMANDER_SERVER_MAX_FRAME_BYTES + 1 - partial.len();
    let count = reader
        .take(remaining as u64)
        .read_until(b'\n', partial)
        .await
        .map_err(|_| disconnected())?;
    if count == 0 {
        return Err(disconnected());
    }
    if partial.pop() != Some(b'\n') {
        return Err(if count == remaining {
            Error::new("FRAME_TOO_LARGE", "IPC frame too large")
        } else {
            disconnected()
        });
    }
    validate_frame_size(partial.len())?;
    let value = serde_json::from_slice(partial)
        .map_err(|_| Error::new("INVALID_FRAME", "Invalid JSON frame"));
    partial.clear();
    value
}

pub async fn write<W: AsyncWrite + Unpin>(writer: &mut W, frame: &impl Serialize) -> Result<()> {
    let mut bytes = serde_json::to_vec(frame)
        .map_err(|_| Error::new("INVALID_FRAME", "Cannot serialize frame"))?;
    validate_frame_size(bytes.len())?;
    bytes.push(b'\n');
    writer.write_all(&bytes).await.map_err(|_| disconnected())
}
