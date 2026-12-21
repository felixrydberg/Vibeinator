use super::*;
use crate::{connect_or_start, home::Home, inspect_server, stop_server};
use commander_protocol::{
    parse_server_reply, CommanderCommand, CommanderServerClientKind,
    COMMANDER_SERVER_PROTOCOL_VERSION,
};
use tokio::time::sleep;

type Socket = BufReader<wire::Outgoing>;

fn hello(server: &Server, limit: usize) -> Request {
    Request::Hello {
        protocol_version: COMMANDER_SERVER_PROTOCOL_VERSION,
        home_id: server.metadata.home_id.clone(),
        token: server.token.clone(),
        client_kind: CommanderServerClientKind::Desktop,
        client_version: None,
        client_pid: None,
        max_queued_events: Some(limit),
    }
}

async fn connect(server: &Arc<Server>, listener: &mut wire::Listener, request: Request) -> Socket {
    let (incoming, outgoing) = tokio::join!(
        listener.accept(),
        wire::connect(server.metadata.transport.path())
    );
    tokio::spawn(server.clone().serve(incoming.unwrap()));
    let mut socket = BufReader::new(outgoing.unwrap());
    wire::write(socket.get_mut(), &request).await.unwrap();
    socket
}

async fn receive(socket: &mut Socket) -> Reply {
    let frame = timeout(Duration::from_secs(5), wire::read(socket, &mut Vec::new()))
        .await
        .unwrap()
        .unwrap();
    parse_server_reply(frame).unwrap()
}

async fn fixture() -> (tempfile::TempDir, Election, wire::Listener, Arc<Server>) {
    let dir = tempfile::tempdir().unwrap();
    let election = Election::acquire(dir.path(), Lifecycle::Daemon)
        .await
        .unwrap();
    let listener = wire::Listener::bind(election.metadata.transport.path()).unwrap();
    let server = Server::open(&election).unwrap();
    (dir, election, listener, server)
}

#[tokio::test]
async fn rejects_home_mismatch_bad_token_and_dispatch_before_hello() {
    let (_dir, _election, mut listener, server) = fixture().await;
    let other = tempfile::tempdir().unwrap();
    let mut wrong_home = hello(&server, 1);
    let mut wrong_token = hello(&server, 1);
    if let Request::Hello { home_id, .. } = &mut wrong_home {
        *home_id = Home::open(other.path()).unwrap().id;
    }
    if let Request::Hello { token, .. } = &mut wrong_token {
        *token = "0".repeat(64);
    }
    let dispatch = Request::Dispatch {
        request_id: "attempt".into(),
        command: Box::new(CommanderCommand::ProjectsList),
    };
    for request in [wrong_home, wrong_token, dispatch] {
        let mut socket = connect(&server, &mut listener, request).await;
        let reply = receive(&mut socket).await;
        assert!(matches!(&reply,Reply::Error{code,..} if code=="AUTH_FAILED"));
        assert!(!serde_json::to_string(&reply)
            .unwrap()
            .contains(&server.token));
        assert!(server.peers.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn cancel_is_scoped_to_the_originating_connection() {
    let (_dir, _election, mut listener, server) = fixture().await;
    let mut owner = connect(&server, &mut listener, hello(&server, 8)).await;
    assert!(matches!(receive(&mut owner).await, Reply::HelloOk { .. }));
    let flag = Arc::new(AtomicBool::new(false));
    server
        .peers
        .lock()
        .unwrap()
        .values_mut()
        .next()
        .unwrap()
        .requests
        .insert("owned".into(), flag.clone());
    let mut other = connect(&server, &mut listener, hello(&server, 8)).await;
    assert!(matches!(receive(&mut other).await, Reply::HelloOk { .. }));
    for (socket, expected) in [(&mut other, false), (&mut owner, true)] {
        wire::write(
            socket.get_mut(),
            &Request::Cancel {
                request_id: "owned".into(),
            },
        )
        .await
        .unwrap();
        assert!(matches!(receive(socket).await,Reply::CancelOk{accepted,..} if accepted==expected));
        assert_eq!(flag.load(Ordering::Acquire), expected);
    }
}

#[tokio::test]
async fn slow_subscriber_can_miss_events_without_delaying_other_clients() {
    let (_dir, _election, mut listener, server) = fixture().await;
    let mut slow = connect(&server, &mut listener, hello(&server, 1)).await;
    let mut fast = connect(&server, &mut listener, hello(&server, 128)).await;
    for socket in [&mut slow, &mut fast] {
        assert!(matches!(receive(socket).await, Reply::HelloOk { .. }));
        wire::write(
            socket.get_mut(),
            &Request::Subscribe {
                request_id: "subscribe".into(),
                project_id: Some("p".into()),
                task_id: None,
                after_sequence: Some(1),
            },
        )
        .await
        .unwrap();
        assert!(matches!(receive(socket).await, Reply::SubscribeOk { .. }));
    }
    // A burst before either writer polls exercises both limits deterministically.
    for event_seq in 1..=128 {
        let event = Event::ProjectCreated {
            request_id: "publish".into(),
            project_id: "p".into(),
            event_seq,
            at: now(),
        };
        for peer in server.peers.lock().unwrap().values() {
            peer.publish(&event);
        }
    }
    for expected in 2..=128 {
        assert!(
            matches!(receive(&mut fast).await,Reply::Event{event,..} if event.event_seq()==expected)
        );
    }
    assert!(matches!(
        receive(&mut slow).await,
        Reply::EventsDropped {
            dropped_count: 126,
            last_event_seq: Some(127),
            ..
        }
    ));
    assert!(matches!(receive(&mut slow).await,Reply::Event{event,..} if event.event_seq()==128));
}

async fn launch(lifecycle: Lifecycle) -> (tempfile::TempDir, tokio::task::JoinHandle<Result<()>>) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_owned();
    let task = tokio::spawn(async move { run_server(&path, lifecycle, 0).await });
    timeout(Duration::from_secs(5), async {
        while !dir.path().join("runtime/server.json").exists() {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    (dir, task)
}

#[tokio::test]
async fn on_demand_waits_for_last_client_then_exits() {
    let (dir, task) = launch(Lifecycle::OnDemand).await;
    let mut first = connect_or_start(dir.path(), Lifecycle::OnDemand, 0)
        .await
        .unwrap();
    let mut second = connect_or_start(dir.path(), Lifecycle::OnDemand, 0)
        .await
        .unwrap();
    assert!(!first.shutdown(true).await.unwrap());
    drop(first);
    let result = second
        .dispatch(
            CommanderCommand::ProjectsList,
            |_| {},
            std::future::pending(),
        )
        .await
        .unwrap();
    assert!(matches!(
        result,
        commander_protocol::CommanderResult::Ok { .. }
    ));
    drop(second);
    timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(!dir.path().join("runtime/server.lock").exists());
    assert!(!dir.path().join("runtime/server.json").exists());
    assert!(!dir.path().join("runtime/server.token").exists());
}

#[tokio::test]
async fn clients_share_daemon_until_explicit_shutdown() {
    let (dir, task) = launch(Lifecycle::Daemon).await;
    let mut first = connect_or_start(dir.path(), Lifecycle::OnDemand, 0)
        .await
        .unwrap();
    let mut second = connect_or_start(dir.path(), Lifecycle::OnDemand, 0)
        .await
        .unwrap();
    let status = first.status().await.unwrap();
    assert_eq!(status.active_connections, 2);
    assert_eq!(
        status.instance_id,
        second.status().await.unwrap().instance_id
    );
    assert!(!first.shutdown(true).await.unwrap());
    drop(first);
    assert!(!second.shutdown(true).await.unwrap());
    drop(second);
    assert!(inspect_server(dir.path()).await.unwrap().is_some());
    assert!(stop_server(dir.path()).await.unwrap());
    task.await.unwrap().unwrap();
    assert!(inspect_server(dir.path()).await.unwrap().is_none());
}
