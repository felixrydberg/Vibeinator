use crate::{home::Election, now, queue::Queue, wire, Error, Result};
use commander_core::dispatcher::{open_commander, Commander};
use commander_protocol::{
    parse_server_request, CommanderEvent as Event, CommanderServerLifecycle as Lifecycle,
    CommanderServerMetadata as Metadata, CommanderServerReply as Reply,
    CommanderServerRequest as Request, CommanderServerStatus as Status,
    CommanderSummaryScopeKind as Scope,
    COMMANDER_SERVER_DEFAULT_MAX_QUEUED_EVENTS as DEFAULT_QUEUE,
    COMMANDER_SERVER_MAX_FRAME_BYTES as MAX_FRAME,
};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::io::BufReader;
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::{sleep_until, timeout, Instant};
use uuid::Uuid;

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

struct Filter {
    project: Option<String>,
    task: Option<String>,
    after: u64,
}

impl Filter {
    fn accepts(&self, event: &Event) -> bool {
        if event.event_seq() <= self.after {
            return false;
        }
        if self.project.is_none() && self.task.is_none() {
            return true;
        }
        let (project, task) = match event {
            Event::ContextRefresh { scope, .. } => match scope.kind {
                Scope::Project => (Some(&scope.id), None),
                Scope::Task => (None, Some(&scope.id)),
            },
            Event::ProjectCreated { project_id, .. } | Event::ProjectUpdated { project_id, .. } => {
                (Some(project_id), None)
            }
            Event::TaskCreated {
                project_id,
                task_id,
                ..
            }
            | Event::TaskUpdated {
                project_id,
                task_id,
                ..
            }
            | Event::TurnPrepared {
                project_id,
                task_id,
                ..
            }
            | Event::TurnTextDelta {
                project_id,
                task_id,
                ..
            }
            | Event::TurnTextPart {
                project_id,
                task_id,
                ..
            }
            | Event::TurnSession {
                project_id,
                task_id,
                ..
            }
            | Event::TurnRoute {
                project_id,
                task_id,
                ..
            }
            | Event::TurnStatus {
                project_id,
                task_id,
                ..
            }
            | Event::TurnFinished {
                project_id,
                task_id,
                ..
            }
            | Event::TurnStopRequested {
                project_id,
                task_id,
                ..
            }
            | Event::TurnSubagent {
                project_id,
                task_id,
                ..
            }
            | Event::TurnActivity {
                project_id,
                task_id,
                ..
            }
            | Event::TurnApproval {
                project_id,
                task_id,
                ..
            }
            | Event::TurnResult {
                project_id,
                task_id,
                ..
            }
            | Event::TurnUsage {
                project_id,
                task_id,
                ..
            }
            | Event::TurnRecovered {
                project_id,
                task_id,
                ..
            }
            | Event::TurnReconciled {
                project_id,
                task_id,
                ..
            } => (Some(project_id), Some(task_id)),
        };
        (self.project.is_none() || self.project.as_ref() == project)
            && (self.task.is_none() || self.task.as_ref() == task)
    }
}

struct Peer {
    queue: Arc<Queue>,
    requests: HashMap<String, Arc<AtomicBool>>,
    subscriptions: HashMap<String, Filter>,
}

impl Peer {
    fn publish(&self, event: &Event) {
        let own = self.requests.contains_key(event.request_id());
        let mut matched = false;
        for (id, filter) in &self.subscriptions {
            if filter.accepts(event) {
                matched = true;
                self.queue.push(Reply::Event {
                    request_id: own.then(|| event.request_id().into()),
                    subscription_id: Some(id.clone()),
                    event: Box::new(event.clone()),
                });
            }
        }
        if own && !matched {
            self.queue.push(Reply::Event {
                request_id: Some(event.request_id().into()),
                subscription_id: None,
                event: Box::new(event.clone()),
            });
        }
    }
}

struct Server {
    peers: Arc<Mutex<HashMap<Uuid, Peer>>>,
    metadata: Metadata,
    token: String,
    started: Instant,
    stopping: watch::Sender<bool>,
    commander: Arc<Commander>,
}

fn error(id: Option<String>, code: &str, message: &str) -> Reply {
    Reply::Error {
        request_id: id,
        code: code.into(),
        message: message.into(),
        details: None,
    }
}

impl Server {
    fn open(election: &Election) -> Result<Arc<Self>> {
        let peers = Arc::new(Mutex::new(HashMap::<Uuid, Peer>::new()));
        let subscribers = peers.clone();
        let commander = open_commander(
            Path::new(&election.metadata.home_dir),
            Arc::new(move |event| {
                for peer in subscribers.lock().unwrap().values() {
                    peer.publish(&event);
                }
            }),
        )
        .map_err(|_| Error::new("SERVER_OPEN_FAILED", "Could not open Commander database"))?;
        Ok(Arc::new(Self {
            metadata: election.metadata.clone(),
            token: election.publish()?,
            started: Instant::now(),
            stopping: watch::channel(false).0,
            peers,
            commander: Arc::new(commander),
        }))
    }

    fn status(&self, peers: &HashMap<Uuid, Peer>) -> Status {
        let m = &self.metadata;
        Status {
            protocol_version: m.protocol_version,
            instance_id: m.instance_id.clone(),
            home_id: m.home_id.clone(),
            home_dir: m.home_dir.clone(),
            pid: m.pid,
            started_at: m.started_at.clone(),
            lifecycle: m.lifecycle,
            transport: m.transport.clone(),
            binary_version: m.binary_version.clone(),
            active_connections: peers.len() as u64,
            active_requests: peers.values().map(|p| p.requests.len() as u64).sum(),
            active_subscriptions: peers.values().map(|p| p.subscriptions.len() as u64).sum(),
            uptime_ms: self.started.elapsed().as_millis() as u64,
        }
    }

    fn register(&self, id: Uuid, request: Request) -> Option<Arc<Queue>> {
        let Request::Hello {
            home_id,
            token,
            max_queued_events,
            ..
        } = request
        else {
            return None;
        };
        if home_id != self.metadata.home_id
            || !bool::from(token.as_bytes().ct_eq(self.token.as_bytes()))
        {
            return None;
        }
        let mut peers = self.peers.lock().unwrap();
        if *self.stopping.borrow() {
            return None;
        }
        let limit = max_queued_events.unwrap_or(DEFAULT_QUEUE);
        let queue = Arc::new(Queue::new(limit));
        queue.push(Reply::HelloOk {
            protocol_version: self.metadata.protocol_version,
            instance_id: self.metadata.instance_id.clone(),
            home_id: self.metadata.home_id.clone(),
            home_dir: self.metadata.home_dir.clone(),
            lifecycle: self.metadata.lifecycle,
            max_frame_bytes: MAX_FRAME,
            max_queued_events: limit,
            server_version: self.metadata.binary_version.clone(),
        });
        peers.insert(
            id,
            Peer {
                queue: queue.clone(),
                requests: HashMap::new(),
                subscriptions: HashMap::new(),
            },
        );
        Some(queue)
    }

    fn handle(self: &Arc<Self>, id: Uuid, frame: Request, jobs: &mut JoinSet<()>) {
        let mut peers = self.peers.lock().unwrap();
        if *self.stopping.borrow() {
            return;
        }
        let peer = peers.get_mut(&id).unwrap();
        let reply = match frame {
            Request::Hello { .. } => error(None, "INVALID_REQUEST", "Already authenticated"),
            Request::Ping { request_id } => Reply::Pong {
                request_id,
                at: now(),
            },
            Request::Status { request_id } => Reply::StatusOk {
                request_id,
                status: Box::new(self.status(&peers)),
            },
            Request::Subscribe {
                request_id,
                project_id,
                task_id,
                after_sequence,
            } => {
                if peer.subscriptions.len() >= 64 {
                    error(
                        Some(request_id),
                        "SUBSCRIPTION_LIMIT",
                        "Too many subscriptions",
                    )
                } else {
                    let subscription_id = Uuid::new_v4().to_string();
                    peer.subscriptions.insert(
                        subscription_id.clone(),
                        Filter {
                            project: project_id,
                            task: task_id,
                            after: after_sequence.unwrap_or(0),
                        },
                    );
                    Reply::SubscribeOk {
                        request_id,
                        subscription_id,
                    }
                }
            }
            Request::Unsubscribe {
                request_id,
                subscription_id,
            } => {
                let removed = peer.subscriptions.remove(&subscription_id).is_some();
                Reply::UnsubscribeOk {
                    request_id,
                    subscription_id,
                    removed,
                }
            }
            Request::Cancel { request_id } => {
                let flag = peer.requests.get(&request_id);
                if let Some(flag) = flag {
                    flag.store(true, Ordering::Release)
                }
                Reply::CancelOk {
                    request_id,
                    accepted: flag.is_some(),
                }
            }
            Request::Dispatch {
                request_id,
                command,
            } => {
                if peers.values().any(|p| p.requests.contains_key(&request_id)) {
                    error(
                        Some(request_id),
                        "DUPLICATE_REQUEST",
                        "Request is already running",
                    )
                } else if peers[&id].requests.len() >= 64 {
                    error(
                        Some(request_id),
                        "REQUEST_LIMIT",
                        "Too many concurrent requests",
                    )
                } else {
                    let flag = Arc::new(AtomicBool::new(false));
                    peers
                        .get_mut(&id)
                        .unwrap()
                        .requests
                        .insert(request_id.clone(), flag.clone());
                    let server = self.clone();
                    jobs.spawn(async move {
                        let commander = server.commander.clone();
                        let req = request_id.clone();
                        let result = tokio::task::spawn_blocking(move || {
                            commander.dispatch(req, *command, flag)
                        })
                        .await;
                        let mut peers = server.peers.lock().unwrap();
                        let peer = peers.get_mut(&id).unwrap();
                        peer.requests.remove(&request_id);
                        peer.queue.push(match result {
                            Ok(result) => Reply::Result {
                                request_id,
                                result: Box::new(result),
                            },
                            Err(_) => error(
                                Some(request_id),
                                "DISPATCH_FAILED",
                                "Dispatch failed. Check task history before retrying.",
                            ),
                        });
                    });
                    return;
                }
            }
            Request::Shutdown {
                request_id,
                if_idle,
                force,
            } => {
                let reason =
                    if if_idle == Some(true) && self.metadata.lifecycle == Lifecycle::Daemon {
                        Some("daemon")
                    } else if if_idle == Some(true)
                        && (peers.len() > 1 || !peers[&id].requests.is_empty())
                    {
                        Some("busy")
                    } else {
                        if force == Some(true) {
                            for flag in peers.values().flat_map(|p| p.requests.values()) {
                                flag.store(true, Ordering::Release)
                            }
                        }
                        self.stopping.send_replace(true);
                        None
                    };
                Reply::ShutdownOk {
                    request_id,
                    accepted: reason.is_none(),
                    reason: reason.map(String::from),
                }
            }
        };
        peers[&id].queue.push(reply);
    }

    async fn serve(self: Arc<Self>, stream: wire::Incoming) {
        let (reader, mut writer) = tokio::io::split(stream);
        let mut reader = BufReader::new(reader);
        let mut partial = Vec::new();
        let mut stop = self.stopping.subscribe();
        if *stop.borrow() {
            return;
        }
        let hello = tokio::select! {
            result = timeout(Duration::from_secs(3), wire::read(&mut reader, &mut partial)) => result,
            _ = stop.changed() => return,
        };
        let id = Uuid::new_v4();
        let request = hello
            .ok()
            .and_then(Result::ok)
            .filter(|frame| frame["type"] == "hello")
            .and_then(|v| parse_server_request(v).ok());
        let Some(queue) = request.and_then(|r| self.register(id, r)) else {
            if *stop.borrow() {
                return;
            }
            let frame = error(
                None,
                "AUTH_FAILED",
                "Commander server authentication failed",
            );
            let _ = timeout(Duration::from_secs(1), wire::write(&mut writer, &frame)).await;
            return;
        };
        let mut jobs = JoinSet::new();
        let outgoing = queue.drain(writer);
        tokio::pin!(outgoing);
        let mut writer_done = false;
        loop {
            let read = async {
                queue.ready().await;
                wire::read(&mut reader, &mut partial).await
            };
            tokio::select! {
                _ = stop.changed() => break,
                _ = &mut outgoing => {
                    writer_done = true;
                    break;
                },
                _ = jobs.join_next(), if !jobs.is_empty() => {},
                frame = read => {
                    let Ok(frame) = frame else { break };
                    let req = frame["requestId"].as_str()
                        .filter(|s| s.encode_utf16().count() <= 256 && !s.is_empty() && !s.chars().any(char::is_control))
                        .map(String::from);
                    match parse_server_request(frame) {
                        Ok(request) => self.handle(id, request, &mut jobs),
                        Err(e) => queue.push(error(req, e.code, "Invalid Commander request")),
                    }
                }
            }
        }
        // Losing a client does not roll back or automatically cancel submitted work.
        self.peers
            .lock()
            .unwrap()
            .get_mut(&id)
            .unwrap()
            .subscriptions
            .clear();
        let drain = async {
            while jobs.join_next().await.is_some() {}
            self.peers.lock().unwrap().remove(&id);
            queue.close();
        };
        tokio::pin!(drain);
        if writer_done {
            drain.await;
            return;
        }
        tokio::select! {
            _ = &mut outgoing => drain.await,
            _ = &mut drain => {
                let _ = timeout(Duration::from_secs(2), outgoing).await;
            }
        }
    }
}

pub async fn run_server(home: &Path, lifecycle: Lifecycle, idle_ms: u64) -> Result<()> {
    let election = Election::acquire(home, lifecycle).await?;
    let mut listener = wire::Listener::bind(election.metadata.transport.path()).map_err(|_| {
        Error::new(
            "SERVER_BIND_FAILED",
            "Could not bind Commander IPC endpoint",
        )
    })?;
    let server = Server::open(&election)?;
    let mut stop = server.stopping.subscribe();
    let mut clients = JoinSet::new();
    let demand = lifecycle == Lifecycle::OnDemand;
    let idle = Duration::from_millis(idle_ms);
    // Allow the launching client time to connect even when its exit policy is immediate.
    let mut expiry = Instant::now() + idle.max(Duration::from_secs(10));
    let interrupt = async {
        if tokio::signal::ctrl_c().await.is_err() {
            std::future::pending::<()>().await;
        }
    };
    tokio::pin!(interrupt);
    let result = loop {
        tokio::select! {
            _ = stop.changed() => break Ok(()),
            _ = &mut interrupt => break Ok(()),
            _ = sleep_until(expiry), if demand && clients.is_empty() => break Ok(()),
            _ = clients.join_next(), if !clients.is_empty() => {
                if clients.is_empty() {
                    expiry = Instant::now() + idle;
                }
            },
            incoming = listener.accept() => {
                let Ok(stream) = incoming else {
                    break Err(Error::new("SERVER_ACCEPT_FAILED", "Could not accept Commander connection"));
                };
                clients.spawn(server.clone().serve(stream));
            }
        }
    };
    drop(listener);
    server.stopping.send_replace(true);
    // No client can answer a request after this, so a waiting turn would never drain.
    server.commander.close_approvals();
    while clients.join_next().await.is_some() {}
    drop(server);
    drop(election);
    result
}
