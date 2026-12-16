use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq)]
struct Identity {
    device: u64,
    inode: u64,
    created: Option<std::time::SystemTime>,
    // Removing children changes a directory's timestamps. Files, on the
    // other hand, must still be unchanged when the user cancels.
    change: Option<(i64, i64)>,
}

impl Identity {
    fn from(meta: &fs::Metadata) -> Self {
        Self {
            device: meta.dev(),
            inode: meta.ino(),
            created: meta.created().ok(),
            change: meta.is_file().then(|| (meta.ctime(), meta.ctime_nsec())),
        }
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct SessionFiles {
    files: Vec<(PathBuf, Identity)>,
    directories: BTreeMap<PathBuf, Identity>,
}

#[derive(Debug)]
pub struct ReceivedFiles {
    save_dir: PathBuf,
    sessions: HashMap<String, SessionFiles>,
}

impl ReceivedFiles {
    pub fn new(save_dir: PathBuf) -> Self {
        Self {
            save_dir,
            sessions: HashMap::new(),
        }
    }

    pub fn record(&mut self, session: &str, path: PathBuf, metadata: &fs::Metadata) {
        if path == self.save_dir || !path.starts_with(&self.save_dir) {
            return;
        }
        let files = self.sessions.entry(session.to_owned()).or_default();
        let id = Identity::from(metadata);
        if metadata.is_file() {
            files.files.push((path, id));
        } else if metadata.is_dir() {
            files.directories.insert(path, id);
        }
    }

    #[cfg(test)]
    fn note_saved(&mut self, session: &str, path: PathBuf) {
        let meta = fs::symlink_metadata(&path).unwrap();
        self.record(session, path, &meta);
    }

    pub fn finish(&mut self, session: &str) -> SessionFiles {
        self.sessions.remove(session).unwrap_or_default()
    }
}

// Pin each parent while walking it, without following a substituted symlink.
// Keep the descriptor live through the unlink, even if a directory is moved.
fn remove_owned(base: &Path, path: &Path, id: &Identity) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::Component;
    let Ok(relative) = path.strip_prefix(base) else {
        return Ok(());
    };
    let mut parts = relative.components().peekable();
    let open_dir = |p: &Path| {
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY | libc::O_PATH)
            .open(p)
    };
    let mut parent = open_dir(base)?;
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Ok(());
        };
        let entry = PathBuf::from(format!("/proc/self/fd/{}", parent.as_raw_fd())).join(name);
        if parts.peek().is_some() {
            parent = open_dir(&entry)?;
            continue;
        }
        let meta = fs::symlink_metadata(&entry)?;
        if Identity::from(&meta) != *id {
            return Ok(());
        }
        if meta.is_file() {
            return fs::remove_file(entry);
        }
        if meta.is_dir() {
            return fs::remove_dir(entry);
        }
    }
    Ok(())
}

pub fn discard(save_dir: &Path, session: SessionFiles) {
    // Descendants sort after their parents. Never infer ownership of ancestors.
    for (path, id) in session
        .files
        .into_iter()
        .chain(session.directories.into_iter().rev())
    {
        if let Err(e) = remove_owned(save_dir, &path, &id)
            && !matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::DirectoryNotEmpty
            )
        {
            eprintln!("could not remove cancelled entry: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "omarchy-nearby-received-{}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn write(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"bytes").unwrap();
    }

    #[test]
    fn discard_preserves_replacement() {
        let save = folder("replacement");
        let file = save.join("a");
        write(&file);
        let mut received = ReceivedFiles::new(save.clone());
        received.note_saved("s", file.clone());
        fs::rename(&file, save.join("moved")).unwrap();
        write(&file);
        discard(&save, received.finish("s"));
        assert!(file.exists());
        fs::remove_dir_all(save).unwrap();
    }

    #[test]
    fn discard_preserves_preexisting_directory() {
        let save = folder("existing");
        let file = save.join("old/a");
        write(&file);
        let mut received = ReceivedFiles::new(save.clone());
        received.note_saved("s", file.clone());
        discard(&save, received.finish("s"));
        assert!(save.join("old").is_dir());
        fs::remove_dir_all(save).unwrap();
    }

    #[test]
    fn a_cancelled_receive_leaves_the_folder_as_it_was() {
        let save = folder("whole");
        let mine = save.join("mine.txt");
        write(&mine);
        let mut received = ReceivedFiles::new(save.clone());
        for name in ["photo.jpg", "Trip/day 1/a.jpg", "Trip/day 2/b.jpg"] {
            let path = save.join(name);
            write(&path);
            if name.starts_with("Trip/") {
                received.note_saved("s", save.join("Trip"));
                received.note_saved("s", path.parent().unwrap().to_owned());
            }
            received.note_saved("s", path);
        }

        discard(&save, received.finish("s"));

        let left: Vec<_> = fs::read_dir(&save)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(left, vec![mine], "only what was there before may remain");
        fs::remove_dir_all(save).unwrap();
    }

    #[test]
    fn folders_created_for_a_file_still_in_progress_are_removed() {
        let save = folder("in-progress");
        fs::create_dir_all(save.join("Trip/day 1")).unwrap();
        let mut received = ReceivedFiles::new(save.clone());
        received.note_saved("s", save.join("Trip"));
        received.note_saved("s", save.join("Trip/day 1"));

        discard(&save, received.finish("s"));

        assert!(!save.join("Trip").exists());
        assert!(save.exists(), "the save folder itself always stays");
        fs::remove_dir_all(save).unwrap();
    }

    #[test]
    fn a_shared_folder_keeps_what_was_already_in_it() {
        let save = folder("merged");
        let mine = save.join("Trip/mine.jpg");
        write(&mine);
        let collision = save.join("Trip/mine (1).jpg");
        write(&collision);
        let mut received = ReceivedFiles::new(save.clone());
        received.note_saved("s", collision.clone());

        discard(&save, received.finish("s"));

        assert!(mine.exists(), "a merged folder keeps the user's file");
        assert!(!collision.exists());
        fs::remove_dir_all(save).unwrap();
    }

    #[test]
    fn nothing_outside_the_save_folder_is_touched() {
        let save = folder("bounds");
        let outside = folder("bounds-outside");
        let file = outside.join("keep.txt");
        write(&file);
        let mut received = ReceivedFiles::new(save.clone());
        received.note_saved("s", file.clone());

        discard(&save, received.finish("s"));

        assert!(file.exists());
        fs::remove_dir_all(save).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn a_symlink_recorded_in_place_of_a_file_is_left_alone() {
        let save = folder("symlink");
        let target = save.join("target.txt");
        write(&target);
        let link = save.join("link.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let mut received = ReceivedFiles::new(save.clone());
        received.note_saved("s", link.clone());

        discard(&save, received.finish("s"));

        assert!(link.is_symlink());
        assert!(target.exists());
        fs::remove_dir_all(save).unwrap();
    }

    #[test]
    fn sessions_are_kept_apart_and_finish_once() {
        let save = folder("sessions");
        let first = save.join("first.txt");
        let second = save.join("second.txt");
        write(&first);
        write(&second);
        let mut received = ReceivedFiles::new(save.clone());
        received.note_saved("one", first.clone());
        received.note_saved("two", second.clone());

        discard(&save, received.finish("one"));

        assert!(!first.exists());
        assert!(second.exists(), "another session's files must stay");
        assert_eq!(received.finish("one"), SessionFiles::default());
        fs::remove_dir_all(save).unwrap();
    }
}
