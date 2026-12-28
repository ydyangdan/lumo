//! Git already owns the complete immutable manifest and exact raw index. Keep
//! only a bounded locator in SQLite, with both checkpoint-commit and blob-OID
//! binding. Legacy inline records remain readable; background CAS migration
//! verifies the existing Git copy before replacing an inline body.
use super::*;
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

const STORAGE: &str = "git-manifest-v1";
// Raw index <=16 MiB (base64 expands it); file names <=8 MiB, <=20k entries.
const MAX_MANIFEST: u64 = 48 * 1024 * 1024;
const BATCH: usize = 4;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reference {
    storage: String,
    root: String,
    git_dir: String,
    common_dir: String,
    format: String,
    commit: String,
    oid: String,
    digest: String,
}

pub(super) struct Location {
    pub root: String,
    pub git_dir: String,
    pub common_dir: String,
    pub format: String,
}
fn valid_oid(format: &str, oid: &str) -> bool {
    let size = match format {
        "sha1" => 40,
        "sha256" => 64,
        _ => return false,
    };
    oid.len() == size
        && oid
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn locator(record: &Checkpoint, m: &Manifest) -> Result<Reference, String> {
    let bytes = serde_json::to_vec(m).map_err(failure)?;
    if bytes.len() as u64 > MAX_MANIFEST {
        return Err("检查点清单超过读取上限".into());
    }
    let reference = Reference {
        storage: STORAGE.into(),
        root: m.root.clone(),
        git_dir: m.git_dir.clone(),
        common_dir: m.common_dir.clone(),
        format: m.format.clone(),
        commit: record.commit.clone().ok_or("检查点缺少原提交")?,
        oid: git::oid(&m.format, &bytes),
        digest: format!("{:x}", Sha256::digest(&bytes)),
    };
    validate(record, &reference)?;
    if m.version != 1 {
        return Err("检查点清单版本不支持".into());
    }
    Ok(reference)
}
fn validate(record: &Checkpoint, r: &Reference) -> Result<(), String> {
    if r.storage != STORAGE
        || record.state != "captured"
        || record.root.as_ref() != Some(&r.root)
        || record.commit.as_ref() != Some(&r.commit)
        || !valid_oid(&r.format, &r.commit)
        || !valid_oid(&r.format, &r.oid)
        || r.digest.len() != 64
        || !r
            .digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || [&r.root, &r.git_dir, &r.common_dir]
            .iter()
            .any(|p| !Path::new(p).is_absolute() || p.contains('\0'))
    {
        return Err("检查点清单引用的身份或完整性无效".into());
    }
    Ok(())
}
fn parse(raw: &str) -> Result<Option<Reference>, String> {
    if raw.len() as u64 > MAX_MANIFEST {
        return Err("检查点清单超过读取上限".into());
    }
    let value: serde_json::Value = serde_json::from_str(raw).map_err(failure)?;
    if value.get("storage").is_some() {
        Ok(Some(serde_json::from_value(value).map_err(failure)?))
    } else {
        Ok(None)
    }
}
pub(super) fn reference(record: &Checkpoint, m: &Manifest) -> Result<String, String> {
    serde_json::to_string(&locator(record, m)?).map_err(failure)
}
fn read(record: &Checkpoint, reference: &Reference, deadline: Instant) -> Result<Manifest, String> {
    validate(record, reference)?;
    if fs::canonicalize(&reference.root).map_err(failure)? != Path::new(&reference.root) {
        return Err("检查点工作区路径已改变".into());
    }
    let git = git::Git {
        cwd: Path::new(&reference.root).into(),
        deadline,
    };
    let (actual_git, actual_common, format) = git.repository_identity()?;
    if actual_git != Path::new(&reference.git_dir)
        || actual_common != Path::new(&reference.common_dir)
        || format != reference.format
    {
        return Err("检查点原仓库身份已改变，无法读取清单".into());
    }
    let bytes = git.output_limited(
        &[
            "cat-file",
            "blob",
            &format!("{}:manifest.json", reference.commit),
        ],
        &[],
        MAX_MANIFEST,
    )?;
    if git::oid(&reference.format, &bytes) != reference.oid
        || format!("{:x}", Sha256::digest(&bytes)) != reference.digest
    {
        return Err("检查点 Git 清单与已保存引用不一致".into());
    }
    let m: Manifest = serde_json::from_slice(&bytes).map_err(failure)?;
    if m.version != 1
        || m.root != reference.root
        || m.git_dir != reference.git_dir
        || m.common_dir != reference.common_dir
        || m.format != reference.format
    {
        return Err("检查点 Git 清单的仓库身份不一致".into());
    }
    Ok(m)
}
pub(super) fn load(record: &Checkpoint, raw: &str) -> Result<Manifest, String> {
    if let Some(reference) = parse(raw)? {
        read(record, &reference, Instant::now() + TIME_LIMIT)
    } else {
        // Old records retain their original validation path. No lazy write or
        // task-launch migration is hidden behind a read.
        serde_json::from_str(raw).map_err(failure)
    }
}
/// Expiry only needs repository metadata. It does not read large Git blobs
/// while holding UI/launch locks, nor make an offline repo a prerequisite.
pub(super) fn location(record: &Checkpoint, raw: &str) -> Result<Location, String> {
    let r = match parse(raw)? {
        Some(r) => {
            validate(record, &r)?;
            r
        }
        None => locator(record, &serde_json::from_str(raw).map_err(failure)?)?,
    };
    Ok(Location {
        root: r.root,
        git_dir: r.git_dir,
        common_dir: r.common_dir,
        format: r.format,
    })
}

pub(super) fn compact(store: &HostStore) -> Result<usize, String> {
    let deadline = Instant::now() + TIME_LIMIT;
    let db = store.connection()?;
    db.execute(
        "INSERT OR IGNORE INTO host_meta(key,value) VALUES('checkpoint_manifest_scan_after',0)",
        [],
    )
    .map_err(failure)?;
    let cursor: i64 = db
        .query_row(
            "SELECT value FROM host_meta WHERE key='checkpoint_manifest_scan_after'",
            [],
            |r| r.get(0),
        )
        .map_err(failure)?;
    let mut query=db.prepare("SELECT rowid,id FROM task_checkpoints WHERE rowid>?1 AND manifest IS NOT NULL AND json_extract(document,'$.state')='captured' AND (CASE WHEN json_valid(manifest) THEN json_type(manifest,'$.storage') END) IS NULL ORDER BY rowid LIMIT ?2").map_err(failure)?;
    let records = query
        .query_map(params![cursor, BATCH as i64], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(failure)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(failure)?;
    drop(query);
    let mut changed = 0;
    if records.is_empty() {
        db.execute(
            "UPDATE host_meta SET value=0 WHERE key='checkpoint_manifest_scan_after'",
            [],
        )
        .map_err(failure)?;
    }
    for (rowid, id) in records {
        if Instant::now() >= deadline {
            break;
        }
        let result = (|| -> Result<usize, String> {
            // Read one full legacy body at a time. Expiry or another collector
            // may have changed it since the lightweight ID scan.
            let row:Option<(String,String)>=db.query_row("SELECT document,manifest FROM task_checkpoints WHERE id=?1 AND manifest IS NOT NULL AND json_extract(document,'$.state')='captured'",[&id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(failure)?;
            let Some((document, raw)) = row else {
                return Ok(0);
            };
            if raw.len() as u64 > MAX_MANIFEST {
                return Err("检查点清单超过读取上限".into());
            }
            let record: Checkpoint = serde_json::from_str(&document).map_err(failure)?;
            if record.id != id {
                return Err("检查点迁移身份不一致".into());
            }
            let m: Manifest = serde_json::from_str(&raw).map_err(failure)?;
            let reference = locator(&record, &m)?;
            read(&record, &reference, deadline)?;
            // Digest validation above binds the exact canonical original bytes,
            // including the full raw index. Never rebuild from current files.
            let compact = serde_json::to_string(&reference).map_err(failure)?;
            db.execute("UPDATE task_checkpoints SET manifest=?4 WHERE id=?1 AND document=?2 AND manifest=?3",params![id,document,raw,compact]).map_err(failure)
        })();
        // An offline/corrupt record stays inline, without replacing its bytes.
        // A later explicit read can surface its ordinary validation error.
        if let Ok(count) = result {
            changed += count;
        }
        db.execute(
            "UPDATE host_meta SET value=?1 WHERE key='checkpoint_manifest_scan_after'",
            [rowid],
        )
        .map_err(failure)?;
    }
    Ok(changed)
}

#[cfg(test)]
mod tests;
