use crate::{now, wire, Error, Result};
use commander_core::process_runtime::{inspect_process, ProcessPresence};
use commander_protocol::{
    is_uuid_v4, parse_server_lock_record, parse_server_metadata, parse_server_token_record,
    CommanderServerLifecycle as Lifecycle, CommanderServerLockRecord as Lock,
    CommanderServerMetadata as Metadata, CommanderServerTokenRecord as Token,
    CommanderServerTransport as Transport, COMMANDER_SERVER_PROTOCOL_VERSION as VERSION,
};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::time::timeout;
use uuid::Uuid;

const LOCK: &str = "server.lock";
const TOKEN: &str = "server.token";
const METADATA: &str = "server.json";

fn io_error(e: io::Error) -> Error {
    Error::new(
        "SERVER_HOME",
        format!("Commander runtime file error ({})", e.kind()),
    )
}

fn invalid() -> Error {
    Error::new(
        "INVALID_SERVER_STATE",
        "Unreadable or inconsistent Commander runtime files",
    )
}

fn busy() -> Error {
    Error::new(
        "SERVER_BUSY",
        "Commander home is in use or the server owner cannot be verified",
    )
}

fn options() -> OpenOptions {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.write(true);
    options
}

fn read(path: &Path) -> Result<Option<Value>> {
    // A symlink or FIFO is not a discovery record. Never follow it or block on open.
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() || meta.len() > 65_536 => return Err(invalid()),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_error(e)),
    }
    let file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_error(e)),
    };
    let mut bytes = Vec::new();
    file.take(65537).read_to_end(&mut bytes).map_err(io_error)?;
    if bytes.len() > 65536 {
        return Err(invalid());
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| invalid())
}

fn create(path: &Path, record: &impl Serialize) -> Result<()> {
    let mut file = options().create_new(true).open(path).map_err(io_error)?;
    let bytes = serde_json::to_vec(record).map_err(|_| invalid())?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(io_error)
}

fn atomic(path: &Path, record: &impl Serialize) -> Result<()> {
    let temp = path.with_extension(Uuid::new_v4().to_string());
    let result = create(&temp, record).and_then(|_| fs::rename(&temp, path).map_err(io_error));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(windows)]
fn normalize(path: String) -> String {
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    let mut dir = path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned();
    if dir.as_bytes().get(1) == Some(&b':') {
        dir[..1].make_ascii_uppercase();
    }
    dir
}

#[derive(Clone)]
pub struct Home {
    pub dir: String,
    pub id: String,
    runtime: PathBuf,
}

impl Home {
    pub fn open(path: &Path) -> Result<Self> {
        fs::create_dir_all(path).map_err(io_error)?;
        let dir = fs::canonicalize(path)
            .map_err(io_error)?
            .into_os_string()
            .into_string()
            .map_err(|_| invalid())?;
        #[cfg(windows)]
        let dir = normalize(dir);
        let runtime = Path::new(&dir).join("runtime");
        let builder = fs::DirBuilder::new();
        #[cfg(unix)]
        let builder = {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = builder;
            builder.mode(0o700);
            builder
        };
        if let Err(e) = builder.create(&runtime) {
            if e.kind() != io::ErrorKind::AlreadyExists {
                return Err(io_error(e));
            }
        }
        if !fs::symlink_metadata(&runtime).map_err(io_error)?.is_dir() {
            return Err(invalid());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).map_err(io_error)?;
        }
        let id = hex::encode(&Sha256::digest(dir.as_bytes())[..16]);
        Ok(Self { dir, id, runtime })
    }

    fn transport(&self, instance: &str) -> Transport {
        #[cfg(windows)]
        return Transport::NamedPipe {
            path: format!(
                r"\\.\pipe\vibeinator-commander-{}-{}",
                &self.id[..16],
                &instance[..12]
            ),
        };
        #[cfg(unix)]
        {
            let path = self.runtime.join(format!("server-{instance}.sock"));
            let path = if path.as_os_str().len() > 100 {
                std::env::temp_dir().join(format!(
                    "vibeinator-commander-{}-{}.sock",
                    &self.id[..16],
                    &instance[..12]
                ))
            } else {
                path
            };
            Transport::UnixSocket {
                path: path.to_string_lossy().into_owned(),
            }
        }
    }

    pub fn lock(&self) -> Result<Option<Lock>> {
        let Some(value) = read(&self.runtime.join(LOCK))? else {
            return Ok(None);
        };
        let lock = parse_server_lock_record(value).map_err(|_| invalid())?;
        if lock.home_id != self.id
            || !is_uuid_v4(&lock.instance_id)
            || self.transport(&lock.instance_id) != lock.transport
        {
            return Err(invalid());
        }
        Ok(Some(lock))
    }

    pub fn discover(&self, lock: &Lock) -> Result<(Metadata, Token)> {
        let meta = parse_server_metadata(read(&self.runtime.join(METADATA))?.ok_or_else(busy)?)
            .map_err(|_| invalid())?;
        if meta.home_dir != self.dir
            || meta.home_id != lock.home_id
            || meta.instance_id != lock.instance_id
            || meta.pid != lock.pid
            || meta.transport != lock.transport
            || meta.lifecycle != lock.lifecycle
            || meta.started_at != lock.started_at
        {
            return Err(invalid());
        }
        let token = parse_server_token_record(read(&self.runtime.join(TOKEN))?.ok_or_else(busy)?)
            .map_err(|_| invalid())?;
        if token.instance_id != lock.instance_id {
            return Err(invalid());
        }
        Ok((meta, token))
    }

    fn cleanup(&self, lock: &Lock) {
        if self.lock().ok().flatten().as_ref() != Some(lock) {
            return;
        }
        for name in [METADATA, TOKEN] {
            let path = self.runtime.join(name);
            if let Ok(Some(value)) = read(&path) {
                if value["instanceId"] == lock.instance_id {
                    let _ = fs::remove_file(path);
                }
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileTypeExt;
            let path = lock.transport.path();
            if fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_socket()) {
                let _ = fs::remove_file(path);
            }
        }
        let _ = fs::remove_file(self.runtime.join(LOCK));
    }

    // The guard serializes stale checks, create_new, shutdown and offline imports.
    // The permanent guard file is never replaced, even after a crash.
    async fn guard(&self) -> Result<File> {
        let file = options()
            .create(true)
            .truncate(false)
            .open(self.runtime.join("server.guard"))
            .map_err(io_error)?;
        file.try_lock().map_err(|_| busy())?;
        if let Some(lock) = self.lock()? {
            if !is_stale(&lock).await? {
                return Err(busy());
            }
            self.cleanup(&lock);
            if self.lock()?.is_some() {
                return Err(busy());
            }
        }
        Ok(file)
    }
}

pub async fn is_stale(lock: &Lock) -> Result<bool> {
    if inspect_process(lock.pid) != ProcessPresence::Dead {
        return Ok(false);
    }
    // A reachable endpoint with a dead owner must never receive the stored token.
    match timeout(Duration::from_secs(1), wire::connect(lock.transport.path())).await {
        Ok(Err(e))
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            Ok(true)
        }
        _ => Err(busy()),
    }
}

pub async fn offline_guard(home: &Path) -> Result<File> {
    Home::open(home)?.guard().await
}

pub struct Election {
    home: Home,
    _guard: File,
    lock: Lock,
    pub metadata: Metadata,
}

impl Election {
    pub async fn acquire(path: &Path, lifecycle: Lifecycle) -> Result<Self> {
        let home = Home::open(path)?;
        let guard = home.guard().await?;
        let instance_id = Uuid::new_v4().to_string();
        let lock = Lock {
            protocol_version: VERSION,
            home_id: home.id.clone(),
            transport: home.transport(&instance_id),
            instance_id,
            pid: std::process::id(),
            lifecycle,
            started_at: now(),
            binary_version: Some(env!("CARGO_PKG_VERSION").into()),
        };
        let metadata = Metadata {
            protocol_version: VERSION,
            instance_id: lock.instance_id.clone(),
            home_id: lock.home_id.clone(),
            home_dir: home.dir.clone(),
            transport: lock.transport.clone(),
            pid: lock.pid,
            lifecycle,
            started_at: lock.started_at.clone(),
            binary_version: env!("CARGO_PKG_VERSION").into(),
        };
        create(&home.runtime.join(LOCK), &lock)?;
        Ok(Self {
            home,
            _guard: guard,
            lock,
            metadata,
        })
    }

    pub fn publish(&self) -> Result<String> {
        let record = Token {
            protocol_version: VERSION,
            instance_id: self.lock.instance_id.clone(),
            token: hex::encode(rand::random::<[u8; 32]>()),
            created_at: now(),
        };
        atomic(&self.home.runtime.join(TOKEN), &record)?;
        atomic(&self.home.runtime.join(METADATA), &self.metadata)?;
        Ok(record.token)
    }
}

impl Drop for Election {
    fn drop(&mut self) {
        self.home.cleanup(&self.lock);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_launches_and_offline_migration_have_one_winner() {
        let dir = tempfile::tempdir().unwrap();
        let mut contenders = tokio::task::JoinSet::new();
        for _ in 0..8 {
            let path = dir.path().to_owned();
            contenders.spawn(async move { Election::acquire(&path, Lifecycle::Daemon).await });
        }
        let mut winners = Vec::new();
        while let Some(outcome) = contenders.join_next().await {
            match outcome.unwrap() {
                Ok(winner) => winners.push(winner),
                Err(e) => assert_eq!(e.code, "SERVER_BUSY"),
            }
        }
        assert_eq!(winners.len(), 1);
        assert!(offline_guard(dir.path()).await.is_err());
        drop(winners);
        let guard = offline_guard(dir.path()).await.unwrap();
        assert!(Election::acquire(dir.path(), Lifecycle::Daemon)
            .await
            .is_err());
        drop(guard);
        fs::write(dir.path().join("runtime/server.lock"), "{").unwrap();
        assert!(offline_guard(dir.path()).await.is_err());
        assert!(Election::acquire(dir.path(), Lifecycle::Daemon)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn stale_cleanup_requires_explicit_death_and_unreachable_socket() {
        let dir = tempfile::tempdir().unwrap();
        let old = Election::acquire(dir.path(), Lifecycle::Daemon)
            .await
            .unwrap();
        old.publish().unwrap();
        let runtime = old.home.runtime.clone();
        let mut lock = old.lock.clone();
        lock.pid = 1;
        fs::write(runtime.join(LOCK), serde_json::to_vec(&lock).unwrap()).unwrap();
        drop(old);
        assert!(Election::acquire(dir.path(), Lifecycle::Daemon)
            .await
            .is_err());
        assert!(runtime.join(TOKEN).exists());
        lock.pid = 0x7fff_fffc;
        assert_eq!(inspect_process(lock.pid), ProcessPresence::Dead);
        fs::write(runtime.join(LOCK), serde_json::to_vec(&lock).unwrap()).unwrap();
        let listener = wire::Listener::bind(lock.transport.path()).unwrap();
        assert!(Election::acquire(dir.path(), Lifecycle::Daemon)
            .await
            .is_err());
        assert!(runtime.join(METADATA).exists());
        drop(listener);
        let new = Election::acquire(dir.path(), Lifecycle::Daemon)
            .await
            .unwrap();
        assert_ne!(new.lock.instance_id, lock.instance_id);
        assert!(!runtime.join(TOKEN).exists());
        assert!(!runtime.join(METADATA).exists());
    }

    #[tokio::test]
    async fn discovery_never_leaks_token_and_cleanup_preserves_foreign_files() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Election::acquire(dir.path(), Lifecycle::OnDemand)
            .await
            .unwrap();
        let token = owner.publish().unwrap();
        let runtime = owner.home.runtime.clone();
        for name in [LOCK, METADATA] {
            assert!(!fs::read_to_string(runtime.join(name))
                .unwrap()
                .contains(&token));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                runtime.metadata().unwrap().permissions().mode() & 0o777,
                0o700
            );
            for name in [LOCK, METADATA, TOKEN] {
                assert_eq!(
                    runtime.join(name).metadata().unwrap().permissions().mode() & 0o777,
                    0o600
                );
            }
        }
        fs::write(runtime.join(TOKEN), r#"{"instanceId":"foreign"}"#).unwrap();
        drop(owner);
        assert!(runtime.join(TOKEN).exists());
        assert!(!runtime.join(LOCK).exists());
    }
}
