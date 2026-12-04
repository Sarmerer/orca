use serde::Deserialize;
use std::fs::{self, ReadDir};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

const MAX_REQUEST_BYTES: u64 = 256 * 1024;
const CURSOR_OVERHEAD_BYTES: usize = 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    home: PathBuf,
    history_dirs: Vec<String>,
    pending_suffix: String,
    aside_prefixes: Vec<String>,
    prompt_history: String,
    linked_prompt_history: bool,
    max_entries: usize,
    max_cursor_bytes: usize,
}

struct Directory {
    entries: ReadDir,
    remaining: usize,
    cursor_bytes: usize,
}

fn limit_error() -> io::Error {
    io::Error::other("retained history exceeds the measurement limit")
}

fn open_directory(path: &Path, request: &Request, live_bytes: &mut usize) -> io::Result<Directory> {
    let cursor_bytes = CURSOR_OVERHEAD_BYTES + path.as_os_str().len() * 2;
    let next = live_bytes
        .checked_add(cursor_bytes)
        .filter(|&size| size <= request.max_cursor_bytes)
        .ok_or_else(limit_error)?;
    let entries = fs::read_dir(path)?;
    *live_bytes = next;
    Ok(Directory {
        entries,
        remaining: request.max_entries,
        cursor_bytes,
    })
}

fn is_retained(name: &str, is_directory: bool, request: &Request) -> bool {
    name.ends_with(&request.pending_suffix)
        || request
            .aside_prefixes
            .iter()
            .any(|prefix| name.starts_with(prefix))
        || (is_directory && request.history_dirs.iter().any(|dir| dir == name))
        || (!is_directory && name == request.prompt_history && !request.linked_prompt_history)
}

fn measure(request: &Request) -> io::Result<u64> {
    let home = fs::symlink_metadata(&request.home)?;
    if !home.is_dir() || home.file_type().is_symlink() {
        return Ok(0);
    }
    let mut live_bytes = 0;
    let mut directories = vec![open_directory(&request.home, request, &mut live_bytes)?];
    let mut bytes = 0_u64;
    while let Some(directory) = directories.last_mut() {
        let Some(entry) = directory.entries.next() else {
            live_bytes -= directory.cursor_bytes;
            directories.pop();
            continue;
        };
        directory.remaining = directory.remaining.checked_sub(1).ok_or_else(limit_error)?;
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_symlink()
            || (directories.len() == 1
                && !is_retained(&entry.file_name().to_string_lossy(), kind.is_dir(), request))
        {
            continue;
        }
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        if metadata.is_dir() {
            directories.push(open_directory(&path, request, &mut live_bytes)?);
        } else {
            bytes = bytes.checked_add(metadata.len()).ok_or_else(limit_error)?;
        }
    }
    Ok(bytes)
}

pub fn run() -> io::Result<()> {
    let request = serde_json::from_reader(io::stdin().lock().take(MAX_REQUEST_BYTES))?;
    println!("{}", measure(&request)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn measures_private_history_and_refuses_wide_directories() -> io::Result<()> {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("orca-claude-history-{}-{nonce}", std::process::id()));
        fs::create_dir(&root)?;
        let fixture = Fixture(root);
        let home = fixture.0.join("managed account");
        let projects = home.join("projects.orca-profile-merge");
        fs::create_dir_all(&projects)?;
        fs::write(projects.join("conflict.jsonl"), b"private")?;
        fs::write(home.join("history.jsonl"), b"shared")?;
        fs::write(home.join("history.jsonl.orca-profile-merge-1"), b"aside")?;
        fs::write(home.join("settings.json"), b"settings")?;
        #[cfg(unix)]
        {
            let elsewhere = fixture.0.join("elsewhere");
            fs::write(&elsewhere, b"outside")?;
            std::os::unix::fs::symlink(elsewhere, projects.join("link"))?;
        }
        let mut request = Request {
            home,
            history_dirs: vec!["projects".into()],
            pending_suffix: ".orca-profile-merge".into(),
            aside_prefixes: vec!["history.jsonl.orca-profile-merge".into()],
            prompt_history: "history.jsonl".into(),
            linked_prompt_history: true,
            max_entries: 4,
            max_cursor_bytes: 64 * 1024,
        };
        assert_eq!(measure(&request)?, 12);
        request.linked_prompt_history = false;
        assert_eq!(measure(&request)?, 18);

        for width in [10, 100] {
            for index in 0..width {
                fs::write(projects.join(format!("fixture-{index}")), b"x")?;
            }
            assert_eq!(
                measure(&request).unwrap_err().to_string(),
                "retained history exceeds the measurement limit"
            );
        }
        Ok(())
    }
}
