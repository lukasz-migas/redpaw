//! The redpaw server as a sidecar: started, watched and stopped by the tray app (ADR 0015).

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

const DEFAULT_PORT: u16 = 4317;
/// Restarts allowed within a minute; one more crash in that minute stops them.
const MAX_RESTARTS: usize = 3;
/// server.log is moved to server.log.1 when the server starts and the log is bigger than this.
const LOG_LIMIT: u64 = 5 * 1024 * 1024;
const WATCH_EVERY: Duration = Duration::from_secs(2);

/// What the tray shows about the server.
#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    Starting,
    /// `own` is false for a server started outside the app, such as `npx redpaw`.
    Running {
        own: bool,
        remote: bool,
    },
    PortTaken,
    Failed,
}

/// Who answers on the port.
#[derive(Debug, PartialEq)]
pub enum Probe {
    Redpaw { remote: bool },
    Other,
    Free,
}

/// The server's settings folder: `REDPAW_HOME`, else `~/.config/redpaw` on every platform.
pub fn home_dir() -> PathBuf {
    match std::env::var_os("REDPAW_HOME") {
        Some(dir) => PathBuf::from(dir),
        None => std::env::home_dir().unwrap_or_default().join(".config").join("redpaw"),
    }
}

/// The port the server will use, worked out the way the server does: `REDPAW_PORT`, then `port` in
/// config.json, then 4317.
pub fn port(home: &Path) -> u16 {
    if let Some(port) = std::env::var("REDPAW_PORT").ok().and_then(|value| value.parse().ok()) {
        return port;
    }
    fs::read_to_string(home.join("config.json"))
        .ok()
        .and_then(|text| config_port(&text))
        .unwrap_or(DEFAULT_PORT)
}

fn config_port(text: &str) -> Option<u16> {
    let config: serde_json::Value = serde_json::from_str(text).ok()?;
    let port = u16::try_from(config.get("port")?.as_u64()?).ok()?;
    (port != 0).then_some(port)
}

/// Ask whatever listens on the port for redpaw's health check.
pub fn probe(port: u16) -> Probe {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_secs(1)) else {
        return Probe::Free;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return Probe::Other;
    }
    let mut response = Vec::new();
    let _ = stream.take(64 * 1024).read_to_end(&mut response);
    parse_health(&String::from_utf8_lossy(&response))
}

/// Read an HTTP response to `/api/health`: redpaw answers 200 with `{"app":"redpaw","remote":…}`.
pub fn parse_health(response: &str) -> Probe {
    let ok = response
        .lines()
        .next()
        .is_some_and(|line| line.split_whitespace().nth(1) == Some("200"));
    let body = response.split_once("\r\n\r\n").map_or("", |(_, body)| body);
    // the body may come in chunks; the one JSON object in it is all that matters
    let json = match (body.find('{'), body.rfind('}')) {
        (Some(start), Some(end)) if start < end => &body[start..=end],
        _ => "",
    };
    match serde_json::from_str::<serde_json::Value>(json) {
        Ok(health) if ok && health.get("app").and_then(|app| app.as_str()) == Some("redpaw") => Probe::Redpaw {
            remote: health
                .get("remote")
                .and_then(|remote| remote.as_bool())
                .unwrap_or(false),
        },
        _ => Probe::Other,
    }
}

#[derive(Default)]
struct State {
    child: Option<Child>,
    crashes: Vec<Instant>,
    failed: bool,
    quitting: bool,
}

/// Starts the server when the port is free, restarts it after a crash and stops it on quit.
pub struct Supervisor {
    port: u16,
    home: PathBuf,
    state: Mutex<State>,
}

impl Supervisor {
    pub fn new(port: u16, home: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            port,
            home,
            state: Mutex::default(),
        })
    }

    /// Check on the server every two seconds until `stop`; `on_status` hears each change.
    pub fn watch(self: &Arc<Self>, mut on_status: impl FnMut(&Status) + Send + 'static) {
        let this = Arc::clone(self);
        thread::spawn(move || {
            let mut last = None;
            while let Some(status) = this.tick() {
                if last.as_ref() != Some(&status) {
                    on_status(&status);
                    last = Some(status);
                }
                thread::sleep(WATCH_EVERY);
            }
        });
    }

    /// Stop the server if this app started it. A server started elsewhere keeps running.
    pub fn stop(&self) {
        let mut state = self.lock();
        state.quitting = true;
        if let Some(mut child) = state.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// One check. None once the app is quitting.
    fn tick(&self) -> Option<Status> {
        let (own, failed) = {
            let mut state = self.lock();
            if state.quitting {
                return None;
            }
            let exited = state.child.as_mut().and_then(|child| child.try_wait().ok().flatten());
            if let Some(exit) = exited {
                state.child = None;
                self.note(&format!("server exited ({exit})"));
                let now = Instant::now();
                state
                    .crashes
                    .retain(|at| now.duration_since(*at) < Duration::from_secs(60));
                state.crashes.push(now);
                state.failed = state.crashes.len() > MAX_RESTARTS;
            }
            (state.child.is_some(), state.failed)
        };
        if failed {
            return Some(Status::Failed);
        }
        // outside the lock, so quitting never waits for it
        match (probe(self.port), own) {
            (Probe::Redpaw { remote }, own) => Some(Status::Running { own, remote }),
            (_, true) => Some(Status::Starting),
            (Probe::Other, false) => Some(Status::PortTaken),
            (Probe::Free, false) => {
                let mut state = self.lock();
                if state.quitting {
                    return None;
                }
                match self.spawn() {
                    Ok(child) => {
                        state.child = Some(child);
                        Some(Status::Starting)
                    }
                    Err(error) => {
                        self.note(&format!("could not start the server: {error}"));
                        state.failed = true;
                        Some(Status::Failed)
                    }
                }
            }
        }
    }

    fn spawn(&self) -> io::Result<Child> {
        let log = self.log_file()?;
        // Tauri puts the sidecar next to the app's own executable
        let name = if cfg!(windows) {
            "redpaw-server.exe"
        } else {
            "redpaw-server"
        };
        let mut command = Command::new(std::env::current_exe()?.with_file_name(name));
        command.stdin(Stdio::null()).stdout(log.try_clone()?).stderr(log);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        command.spawn()
    }

    fn log_file(&self) -> io::Result<File> {
        let dir = self.home.join("logs");
        fs::create_dir_all(&dir)?;
        let path = dir.join("server.log");
        if fs::metadata(&path).is_ok_and(|meta| meta.len() > LOG_LIMIT) {
            fs::rename(&path, dir.join("server.log.1"))?;
        }
        OpenOptions::new().create(true).append(true).open(path)
    }

    /// A line from the tray itself in the server log.
    fn note(&self, line: &str) {
        if let Ok(mut file) = self.log_file() {
            let _ = writeln!(file, "[tray] {line}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_redpaw_by_its_health_check() {
        let plain = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"app\":\"redpaw\",\"remote\":true}";
        assert_eq!(parse_health(plain), Probe::Redpaw { remote: true });
        let chunked = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n1f\r\n{\"app\":\"redpaw\",\"remote\":false}\r\n0\r\n\r\n";
        assert_eq!(parse_health(chunked), Probe::Redpaw { remote: false });
    }

    #[test]
    fn anything_else_is_another_program() {
        assert_eq!(
            parse_health("HTTP/1.1 404 Not Found\r\n\r\n{\"app\":\"redpaw\"}"),
            Probe::Other
        );
        assert_eq!(parse_health("HTTP/1.1 200 OK\r\n\r\n<html></html>"), Probe::Other);
        assert_eq!(parse_health("HTTP/1.1 200 OK\r\n\r\n{\"app\":\"other\"}"), Probe::Other);
        assert_eq!(parse_health(""), Probe::Other);
    }

    #[test]
    fn reads_the_port_from_config_json() {
        assert_eq!(config_port("{\"port\": 5000}"), Some(5000));
        assert_eq!(config_port("{\"port\": 0}"), None);
        assert_eq!(config_port("{\"port\": 70000}"), None);
        assert_eq!(config_port("{\"port\": \"5000\"}"), None);
        assert_eq!(config_port("{}"), None);
        assert_eq!(config_port("not json"), None);
    }
}
