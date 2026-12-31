//! Is a folder on a disk (a USB drive), and not on the SD card or in the container's own storage?
//!
//! A drive that is taken out leaves its mount folder behind, on the SD card: downloads would go
//! on there and fill it. The mounts of this process (`/proc/self/mountinfo`) say what a folder is
//! kept on: the SD card (`/dev/mmcblk*`, `/dev/root`), an overlay (the container's own layers, an
//! OpenWrt root), or memory are not drives; any other disk or network share is.

use std::path::{Path, PathBuf};

/// File systems that are the container's own layers or memory, not a drive.
const NOT_DRIVES: [&str; 7] = ["overlay", "overlayfs", "tmpfs", "ramfs", "rootfs", "squashfs", "aufs"];

/// May downloads go in `folder`? Always, when `need` (only to a drive) is off.
pub fn allowed(need: bool, folder: &Path) -> bool {
    !need || on_a_drive(folder)
}

/// Is `path` (or the nearest folder of it that exists) kept on a disk that is not the SD card?
/// Where there is no list of mounts (not Linux), it is.
pub fn on_a_drive(path: &Path) -> bool {
    let Ok(list) = std::fs::read_to_string("/proc/self/mountinfo") else {
        return true;
    };
    decide(&list, &existing(path))
}

/// The nearest part of `path` that is there, as the system spells it.
fn existing(path: &Path) -> PathBuf {
    let mut p = path.to_path_buf();
    while !p.exists() {
        if !p.pop() {
            break;
        }
    }
    std::fs::canonicalize(&p).unwrap_or(p)
}

/// The mount `path` is in (the longest mount folder it is inside; of two on the same folder, the
/// later), and whether that is a drive.
fn decide(list: &str, path: &Path) -> bool {
    let mut best: Option<(usize, bool)> = None;
    for line in list.lines() {
        let Some((left, right)) = line.split_once(" - ") else {
            continue;
        };
        let Some(point) = left.split_whitespace().nth(4) else {
            continue;
        };
        let point = PathBuf::from(point.replace("\\040", " "));
        if !path.starts_with(&point) {
            continue;
        }
        let mut fields = right.split_whitespace();
        let (Some(fstype), Some(source)) = (fields.next(), fields.next()) else {
            continue;
        };
        let disk = !(NOT_DRIVES.contains(&fstype)
            || source.starts_with("overlayfs:")
            || source.starts_with("/dev/mmcblk")
            || source == "/dev/root");
        let len = point.as_os_str().len();
        if best.is_none_or(|(n, _)| len >= n) {
            best = Some((len, disk));
        }
    }
    best.is_none_or(|(_, disk)| disk)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MOUNTS: &str = "\
1 0 0:50 / / rw,relatime - overlay overlay rw,lowerdir=/x
2 1 8:1 / /mnt/usb rw,relatime - ext4 /dev/sda1 rw
3 1 179:2 /opt/mdm-config /config rw,relatime - ext4 /dev/mmcblk0p2 rw
4 1 179:2 /mnt/usb/downloads /sdcard-copy rw,relatime - ext4 /dev/mmcblk0p2 rw
5 1 0:60 / /ram rw - tmpfs tmpfs rw
6 1 8:17 / /mnt/my\\040disk rw - fuseblk /dev/sdb1 rw
7 1 0:70 / /openwrt rw - overlay overlayfs:/overlay rw
8 1 0:80 / /nas rw - nfs4 server:/export rw
";

    #[test]
    fn a_drive_is_not_the_sd_card_or_the_containers_own_storage() {
        let yes = |p: &str| decide(MOUNTS, Path::new(p));
        assert!(yes("/mnt/usb/downloads/Video"), "a USB disk");
        assert!(yes("/mnt/my disk/x"), "a name with a space");
        assert!(yes("/nas/files"), "a network share");
        assert!(!yes("/config/x"), "the SD card");
        assert!(!yes("/sdcard-copy"), "the SD card, mounted again");
        assert!(!yes("/ram/x"), "memory");
        assert!(!yes("/openwrt/x"), "an OpenWrt overlay");
        assert!(!yes("/downloads"), "the container's own layers");
        assert!(!yes("/mnt/other"), "a folder in no mount of its own");
    }

    #[test]
    fn with_no_mount_list_everything_counts_as_a_drive() {
        assert!(decide("", Path::new("/anything")));
    }

    #[test]
    fn the_switch_off_allows_anything() {
        assert!(allowed(false, Path::new("/proc/definitely/not/a/drive")));
    }
}
