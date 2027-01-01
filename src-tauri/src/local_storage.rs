//! Checks for app-owned directories and files below the platform data directory.
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::Path;

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and other reparse points also redirect filesystem operations.
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Missing components are allowed for first use. Other inspection failures are errors.
fn inspect(
    path: &Path,
    expected: fn(&fs::Metadata) -> bool,
) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Cannot inspect local storage: {e}")),
        Ok(meta) if !is_link(&meta) && expected(&meta) => Ok(Some(meta)),
        Ok(_) => Err("Expected a regular local storage path.".into()),
    }
}

pub fn check_dir(path: &Path) -> Result<(), String> {
    inspect(path, fs::Metadata::is_dir).map(|_| ())
}

pub fn check_file(path: &Path) -> Result<(), String> {
    inspect(path, fs::Metadata::is_file).map(|_| ())
}

pub fn read_bounded(path: &Path, limit: usize) -> Result<Option<Vec<u8>>, String> {
    let Some(meta) = inspect(path, fs::Metadata::is_file)? else {
        return Ok(None);
    };
    let too_large = "Local storage file exceeds its size limit.";
    if meta.len() > limit as u64 {
        return Err(too_large.into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(limit as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("Cannot read local storage file: {e}"))?;
    if bytes.len() > limit {
        return Err(too_large.into());
    }
    Ok(Some(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_reads_distinguish_missing_oversized_and_exact_limit() {
        let root = std::env::temp_dir().join(format!("aniframe_bounds_{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let file = root.join("data");
        assert_eq!(read_bounded(&file, 4).unwrap(), None);
        fs::write(&file, b"test").unwrap();
        assert_eq!(read_bounded(&file, 4).unwrap().unwrap(), b"test");
        assert!(read_bounded(&file, 3).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rejects_linked_storage_components() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink as link_dir;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_dir as link_dir;

        let root = std::env::temp_dir().join(format!("aniframe_links_{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let dir = root.join("data");
        let link = root.join("alias");
        fs::create_dir(&dir).unwrap();
        let result = link_dir(&dir, &link);
        #[cfg(windows)]
        if result
            .as_ref()
            .is_err_and(|e| e.raw_os_error() == Some(1314))
        {
            eprintln!("Windows symlink privilege unavailable");
            fs::remove_dir_all(root).unwrap();
            return;
        }
        result.unwrap();
        assert!(check_dir(&dir).is_ok());
        assert!(check_dir(&link).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
