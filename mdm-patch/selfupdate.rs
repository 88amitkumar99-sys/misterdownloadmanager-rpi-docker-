//! Help, Update now, for the server in a container: the version, a check of this repository's
//! newest release, and the download of its program.
//!
//! The container starts its program through `mdm-entry.sh`, which runs the one in
//! `<data folder>/update` when it is newer than the one in the image. Update now puts the
//! release's program there (checked against the sha256 the release lists), then stops this one as
//! `docker stop` does (the list is saved first): the container's restart policy starts it again,
//! now the new one.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use serde_json::{Value, json};

/// Where this build's updates are published (`MDM_UPDATE_REPO` says another).
const REPO: &str = "88amitkumar99-sys/misterdownloadmanager-rpi-docker-";
/// The program's name in a release; its checksum is the same name with `.sha256` after.
const PROGRAM: &str = "misterdownloadmanager-linux-arm64";

#[derive(Clone)]
struct Latest {
    build: u64,
    tag: String,
    name: String,
    notes: String,
    program: String,
    sum: String,
}

struct State {
    /// idle, checking, current (up to date), found (a newer one), downloading, ready, error
    phase: &'static str,
    percent: u8,
    message: String,
    latest: Option<Latest>,
}

fn state() -> MutexGuard<'static, State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(|| {
        Mutex::new(State {
            phase: "idle",
            percent: 0,
            message: String::new(),
            latest: None,
        })
    })
    .lock()
    .unwrap_or_else(PoisonError::into_inner)
}

fn repo() -> String {
    std::env::var("MDM_UPDATE_REPO")
        .ok()
        .filter(|r| !r.trim().is_empty())
        .unwrap_or_else(|| REPO.to_owned())
}

/// The build this program was made in, as the entry script tells it; 0 when it was not started
/// that way.
pub fn build() -> u64 {
    std::env::var("MDM_BUILD")
        .ok()
        .and_then(|b| b.trim().parse().ok())
        .unwrap_or(0)
}

fn update_dir() -> Option<PathBuf> {
    mdm_ipc::data_dir().map(|d| d.join("update"))
}

/// Updates need the entry script (it tells the build) and a folder to keep the program in.
pub fn available() -> bool {
    build() > 0 && update_dir().is_some()
}

/// The version and build, and what the last check or update came to.
pub fn status() -> Value {
    let s = state();
    let latest = s.latest.as_ref().map(|l| {
        json!({ "build": l.build, "tag": l.tag, "name": l.name, "notes": l.notes })
    });
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "build": build(),
        "available": available(),
        "phase": s.phase,
        "percent": s.percent,
        "message": s.message,
        "newer": s.latest.as_ref().is_some_and(|l| l.build > build()),
        "latest": latest,
    })
}

fn client(url: &str) -> Result<reqwest::Client, String> {
    let net = mdm_engine::Options {
        connect_timeout: Duration::from_secs(20),
        read_timeout: Duration::from_secs(60),
        ..crate::settings::own_net()
    };
    let url = url::Url::parse(url).map_err(|e| e.to_string())?;
    mdm_engine::http_client(&net, &url).map_err(|e| e.to_string())
}

async fn text(client: &reqwest::Client, url: &str) -> Result<String, String> {
    let resp = client
        .get(url)
        .header("User-Agent", "mdm-update")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("GitHub answered {}", resp.status()));
    }
    resp.text().await.map_err(|e| e.to_string())
}

/// The newest release of the repository, with its program and checksum.
async fn latest() -> Result<Latest, String> {
    let url = format!("https://api.github.com/repos/{}/releases/latest", repo());
    let client = client(&url)?;
    let v: Value = serde_json::from_str(&text(&client, &url).await?).map_err(|e| e.to_string())?;
    let tag = v["tag_name"].as_str().unwrap_or("").to_owned();
    let build = tag
        .trim_start_matches("build-")
        .parse::<u64>()
        .map_err(|_| "the release has no build number".to_owned())?;
    let asset = |name: &str| -> Option<String> {
        v["assets"]
            .as_array()?
            .iter()
            .find(|a| a["name"] == name)?
            .get("browser_download_url")?
            .as_str()
            .map(str::to_owned)
    };
    let program = asset(PROGRAM).ok_or("the release has no program for this device")?;
    let sum_url = asset(&format!("{PROGRAM}.sha256")).ok_or("the release has no checksum")?;
    let sum = text(&client, &sum_url)
        .await?
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if sum.len() != 64 || !sum.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("the release's checksum is not a sha256".to_owned());
    }
    let name = v["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(&tag).to_owned();
    let notes: String = v["body"].as_str().unwrap_or("").trim().chars().take(400).collect();
    Ok(Latest {
        build,
        tag,
        name,
        notes,
        program,
        sum,
    })
}

/// Look for a newer release (the answer is in [`status`] when the check is done).
pub fn check(rt: &tokio::runtime::Handle) {
    {
        let mut s = state();
        if matches!(s.phase, "checking" | "downloading" | "ready") {
            return;
        }
        s.phase = "checking";
        s.percent = 0;
        s.message.clear();
    }
    rt.spawn(async {
        let found = latest().await;
        let mut s = state();
        match found {
            Ok(l) => {
                s.phase = if l.build > build() { "found" } else { "current" };
                s.latest = Some(l);
            }
            Err(e) => {
                tracing::warn!("the update check failed: {e}");
                s.phase = "error";
                s.message = e;
            }
        }
    });
}

/// Download the newer program found by [`check`], then restart.
pub fn apply(rt: &tokio::runtime::Handle) {
    let latest = {
        let mut s = state();
        if matches!(s.phase, "downloading" | "ready") {
            return;
        }
        let Some(l) = s.latest.clone().filter(|l| l.build > build()) else {
            s.phase = "error";
            s.message = "no newer version was found: check first".to_owned();
            return;
        };
        s.phase = "downloading";
        s.percent = 0;
        s.message.clear();
        l
    };
    rt.spawn(async move {
        match install(&latest).await {
            Ok(()) => {
                {
                    let mut s = state();
                    s.phase = "ready";
                    s.percent = 100;
                }
                // The page has time to see it; then the program stops (as docker stop does) and
                // the container's restart policy starts it again.
                tokio::time::sleep(Duration::from_secs(3)).await;
                restart();
            }
            Err(e) => {
                tracing::warn!("the update failed: {e}");
                let mut s = state();
                s.phase = "error";
                s.message = e;
            }
        }
    });
}

async fn install(l: &Latest) -> Result<(), String> {
    if !available() {
        return Err(
            "this container does not start through the update script: update the stack once (Re-pull image)"
                .to_owned(),
        );
    }
    let dir = update_dir().ok_or("there is no data folder")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let part = dir.join("program.part");
    let client = client(&l.program)?;
    let mut resp = client
        .get(&l.program)
        .header("User-Agent", "mdm-update")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("GitHub answered {}", resp.status()));
    }
    let total = resp.content_length().filter(|t| *t > 0);
    let mut file = std::fs::File::create(&part).map_err(|e| e.to_string())?;
    let mut got: u64 = 0;
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        got += chunk.len() as u64;
        if let Some(t) = total {
            state().percent = (got * 100 / t).min(99) as u8;
        }
    }
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    let checked = checked(&part, &l.sum).await;
    if let Err(e) = checked {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&part, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
    }
    std::fs::rename(&part, dir.join("misterdownloadmanager")).map_err(|e| e.to_string())?;
    // The build number last: the entry script takes the program only with both.
    std::fs::write(dir.join("build"), l.build.to_string()).map_err(|e| e.to_string())
}

/// Is the file the program the release listed (its sha256), and a program at all?
async fn checked(path: &std::path::Path, sum: &str) -> Result<(), String> {
    let path = path.to_path_buf();
    let sum = sum.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut head = [0u8; 4];
        let mut f = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        f.read_exact(&mut head).map_err(|e| e.to_string())?;
        if &head != b"\x7fELF" {
            return Err("the download is not a program".to_owned());
        }
        let size = f.metadata().map_err(|e| e.to_string())?.len();
        if size < 1_000_000 {
            return Err("the download is too small to be the program".to_owned());
        }
        let have: String = mdm_engine::verify::digest(&path, mdm_engine::verify::Algo::Sha256)
            .map_err(|e| e.to_string())?
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if have != sum {
            return Err("the download does not match its checksum".to_owned());
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stop this program as `docker stop` does (it saves the list first).
fn restart() {
    let _ = std::process::Command::new("sh")
        .arg("-c")
        .arg(format!("kill -TERM {}", std::process::id()))
        .status();
}

/// The entry script puts a marker down when it starts a downloaded program; once this one has
/// run for a while the marker goes, so the next start trusts it too (a program that stops at
/// once is left behind by the script).
pub fn started(rt: &tokio::runtime::Handle) {
    if let Ok(marker) = std::env::var("MDM_UPDATE_TRY") {
        rt.spawn(async move {
            tokio::time::sleep(Duration::from_secs(20)).await;
            let _ = std::fs::remove_file(marker);
        });
    }
}
