//! Records which commit the engine was built from, so results can name the code that made them.
//! `KESTREL_COMMIT` (a Docker build argument, say) wins; otherwise git is asked; otherwise the
//! crate version stands alone.

use std::process::Command;

fn main() {
    println!("cargo:rerun-if-env-changed=KESTREL_COMMIT");
    let commit = std::env::var("KESTREL_COMMIT")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            for file in ["HEAD", "logs/HEAD"] {
                if let Some(path) = git(&["rev-parse", "--git-path", file]) {
                    println!("cargo:rerun-if-changed={path}");
                }
            }
            git(&["rev-parse", "HEAD"])
        });
    if let Some(c) = commit {
        println!(
            "cargo:rustc-env=KESTREL_BUILD_COMMIT={}",
            c.get(..12).unwrap_or(&c)
        );
    }
}

fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    let text = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (out.status.success() && !text.is_empty()).then_some(text)
}
