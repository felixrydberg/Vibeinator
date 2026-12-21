use crate::{
    home::{is_stale, Home},
    wire, Error, Result,
};
use commander_core::process_runtime::{current_env_map, spawn_async_command, AsyncSpawnOptions};
use commander_protocol::{
    parse_server_reply, CommanderCommand, CommanderEvent, CommanderResult,
    CommanderServerClientKind as Kind, CommanderServerLifecycle as Lifecycle,
    CommanderServerLockRecord as Lock, CommanderServerReply as Reply,
    CommanderServerRequest as Request, CommanderServerStatus as Status,
    COMMANDER_SERVER_PROTOCOL_VERSION as VERSION,
};
use std::future::Future;
use std::path::Path;
use std::time::Duration;
use tokio::io::BufReader;
use tokio::time::{sleep, timeout, Instant};
use uuid::Uuid;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const BACKOFF: Duration = Duration::from_millis(25);

fn id() -> String {
    Uuid::new_v4().to_string()
}

fn invalid_reply() -> Error {
    Error::new("INVALID_SERVER_REPLY", "Invalid Commander server reply")
}

fn unavailable() -> Error {
    Error::new("SERVER_UNAVAILABLE", "Commander server is not responding")
}

pub struct Client {
    socket: BufReader<wire::Outgoing>,
    partial: Vec<u8>,
    home: Home,
    instance: String,
}

impl Client {
    async fn connect(home: &Home, lock: &Lock) -> Result<Self> {
        let (meta, token) = home.discover(lock)?;
        let socket = wire::connect(meta.transport.path())
            .await
            .map_err(|_| unavailable())?;
        let mut client = Self {
            socket: BufReader::new(socket),
            partial: Vec::new(),
            home: home.clone(),
            instance: meta.instance_id,
        };
        client
            .send(Request::Hello {
                protocol_version: VERSION,
                home_id: home.id.clone(),
                token: token.token,
                client_kind: Kind::Cli,
                client_version: Some(env!("CARGO_PKG_VERSION").into()),
                client_pid: Some(std::process::id()),
                max_queued_events: None,
            })
            .await?;
        match client.receive().await? {
            Reply::HelloOk {
                home_id,
                home_dir,
                instance_id,
                lifecycle,
                ..
            } if home_id == home.id
                && home_dir == home.dir
                && instance_id == client.instance
                && lifecycle == meta.lifecycle =>
            {
                Ok(client)
            }
            _ => Err(Error::new(
                "SERVER_MISMATCH",
                "Unexpected Commander server identity",
            )),
        }
    }

    async fn send(&mut self, frame: Request) -> Result<()> {
        wire::write(self.socket.get_mut(), &frame).await
    }

    async fn receive(&mut self) -> Result<Reply> {
        loop {
            let frame = wire::read(&mut self.socket, &mut self.partial).await?;
            match parse_server_reply(frame).map_err(|_| invalid_reply())? {
                Reply::Error { code, .. } => {
                    let code = match code.as_str() {
                        "AUTH_FAILED" => "AUTH_FAILED",
                        "FRAME_TOO_LARGE" => "FRAME_TOO_LARGE",
                        "DISPATCH_FAILED" => "DISPATCH_FAILED",
                        _ => "SERVER_ERROR",
                    };
                    return Err(Error::new(code, "Commander server rejected the request"));
                }
                Reply::CancelOk { .. } => continue,
                reply => return Ok(reply),
            }
        }
    }

    pub async fn status(&mut self) -> Result<Status> {
        let req = id();
        self.send(Request::Status {
            request_id: req.clone(),
        })
        .await?;
        match self.receive().await? {
            Reply::StatusOk { request_id, status }
                if request_id == req
                    && status.instance_id == self.instance
                    && status.home_id == self.home.id
                    && status.home_dir == self.home.dir =>
            {
                Ok(*status)
            }
            _ => Err(invalid_reply()),
        }
    }

    pub async fn dispatch(
        &mut self,
        command: CommanderCommand,
        mut on_event: impl FnMut(CommanderEvent),
        cancel: impl Future<Output = ()>,
    ) -> Result<CommanderResult> {
        let req = id();
        self.send(Request::Dispatch {
            request_id: req.clone(),
            command: Box::new(command),
        })
        .await?;
        tokio::pin!(cancel);
        let mut cancelled = false;
        loop {
            tokio::select! {
                _ = &mut cancel, if !cancelled => {
                    cancelled = true;
                    self.send(Request::Cancel { request_id: req.clone() }).await?;
                },
                reply = self.receive() => match reply? {
                    Reply::Result { request_id, result } if request_id == req => return Ok(*result),
                    Reply::Event { request_id: Some(request_id), event, .. } if request_id == req => on_event(*event),
                    Reply::EventsDropped { request_id: Some(request_id), .. } if request_id == req => {},
                    _ => return Err(invalid_reply()),
                }
            }
        }
    }

    pub async fn shutdown(&mut self, if_idle: bool) -> Result<bool> {
        let req = id();
        self.send(Request::Shutdown {
            request_id: req.clone(),
            if_idle: Some(if_idle),
            force: None,
        })
        .await?;
        match self.receive().await? {
            Reply::ShutdownOk {
                request_id,
                accepted,
                ..
            } if request_id == req => {
                if accepted {
                    timeout(Duration::from_secs(30), async {
                        while self
                            .home
                            .lock()?
                            .is_some_and(|lock| lock.instance_id == self.instance)
                        {
                            sleep(BACKOFF).await;
                        }
                        Ok::<_, Error>(())
                    })
                    .await
                    .map_err(|_| {
                        Error::new(
                            "SERVER_STOPPING",
                            "Commander server is still draining requests",
                        )
                    })??;
                }
                Ok(accepted)
            }
            _ => Err(invalid_reply()),
        }
    }
}

async fn existing(home: &Home) -> Result<Option<Client>> {
    let Some(lock) = home.lock()? else {
        return Ok(None);
    };
    if is_stale(&lock).await? {
        return Ok(None);
    }
    timeout(CONNECT_TIMEOUT, Client::connect(home, &lock))
        .await
        .map_err(|_| unavailable())?
        .map(Some)
}

pub async fn inspect_server(path: &Path) -> Result<Option<Status>> {
    let Some(mut client) = existing(&Home::open(path)?).await? else {
        return Ok(None);
    };
    timeout(CONNECT_TIMEOUT, client.status())
        .await
        .map_err(|_| unavailable())?
        .map(Some)
}

pub async fn stop_server(path: &Path) -> Result<bool> {
    let Some(mut client) = existing(&Home::open(path)?).await? else {
        return Ok(false);
    };
    client.shutdown(false).await
}

fn start(home: &Home, lifecycle: Lifecycle, idle_ms: u64) -> Result<tokio::task::JoinHandle<()>> {
    let exe = std::env::current_exe().map_err(|_| unavailable())?;
    let mut env = current_env_map();
    env.insert("VIBEINATOR_HOME".into(), home.dir.clone());
    let mode = match lifecycle {
        Lifecycle::OnDemand => "on-demand",
        Lifecycle::Daemon => "daemon",
    };
    let args = [
        "server".into(),
        "run".into(),
        "--lifecycle".into(),
        mode.into(),
        "--idle-ms".into(),
        idle_ms.to_string(),
    ];
    let (mut child, _) = spawn_async_command(
        exe.to_str().ok_or_else(unavailable)?,
        &args,
        &AsyncSpawnOptions {
            env: Some(env),
            ..Default::default()
        },
    )
    .map_err(|_| Error::new("SERVER_START_FAILED", "Could not launch Commander server"))?;
    drop(child.stdout.take());
    drop(child.stderr.take());
    Ok(tokio::spawn(async move {
        let _ = child.wait().await;
    }))
}

// Only discovery and authentication are retried. Once a dispatch is written,
// a transport error is final even when no events have reached this client.
pub async fn connect_or_start(path: &Path, lifecycle: Lifecycle, idle_ms: u64) -> Result<Client> {
    let home = Home::open(path)?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut candidate: Option<tokio::task::JoinHandle<()>> = None;
    let mut next_launch = Instant::now();
    let mut delay = BACKOFF;
    loop {
        match existing(&home).await {
            Ok(Some(client)) => return Ok(client),
            Ok(None)
                if Instant::now() >= next_launch
                    && candidate.as_ref().is_none_or(|job| job.is_finished()) =>
            {
                // A competing zero-idle server can win and exit before we finish discovery.
                candidate = Some(start(&home, lifecycle, idle_ms)?);
                next_launch = Instant::now() + delay;
                delay = (delay * 2).min(Duration::from_secs(1));
            }
            Ok(None) => {}
            Err(e)
                if matches!(e.code, "AUTH_FAILED" | "SERVER_MISMATCH")
                    || Instant::now() >= deadline =>
            {
                return Err(e)
            }
            Err(_) => {}
        }
        if Instant::now() >= deadline {
            return Err(unavailable());
        }
        sleep(BACKOFF).await;
    }
}
