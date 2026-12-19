
// Hidden check, written from the outcome of the ticket "End quietly when the reader of Fleet's output closes early, as
// with `head`": a reader that closes ends the command with nothing printed about it, and no panic. Another write error,
// such as a full disk, is an error without a panic: `fleet: cannot write the output: <reason>` and exit code 1.

/// A store with one server whose single fact is far larger than a pipe holds, so output goes on after a reader is gone.
fn hidden_large_store() -> Home {
    let home = Home::new("");
    let mut writer = Writer::open(home.dir.path().join("fleet.db")).unwrap();
    let packages: Vec<_> = (0..4000).map(|i| json!({"name": format!("package-{i}"), "version": "1.0.0", "status": "installed"})).collect();
    writer
        .record_run(&ProbeRun {
            host: "web1.example.org",
            probe: "system",
            started_at: at(0),
            finished_at: at(1),
            facts: &[fact("packages", json!(packages), Coverage::Full)],
        })
        .unwrap();
    home
}

fn hidden_fleet(home: &Home, args: &[&str]) -> std::process::Command {
    let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_fleet"));
    command
        .env("HOME", home.dir.path())
        .env_remove("SSH_AUTH_SOCK")
        .arg("--store")
        .arg(home.dir.path().join("fleet.db"))
        .args(args);
    command
}

#[test]
fn hidden_a_reader_that_closes_early_ends_the_command_quietly() {
    use std::io::Read;
    use std::process::Stdio;
    let home = hidden_large_store();
    for args in [&["query", "*", "--json"][..], &["show", "web1.example.org"][..]] {
        let mut child = hidden_fleet(&home, args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        // Take one byte, the way `head -c1` does, and leave: the rest of the output has no reader.
        let mut stdout = child.stdout.take().unwrap();
        stdout.read_exact(&mut [0u8; 1]).unwrap();
        drop(stdout);
        let output = child.wait_with_output().unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!stderr.contains("panicked"), "{args:?}: {stderr}");
        assert!(!stderr.contains("Broken pipe"), "{args:?}: {stderr}");
        assert_eq!(output.status.code(), Some(0), "{args:?}: {stderr}");
    }
}

#[test]
fn hidden_a_write_error_other_than_a_closed_reader_is_an_error_without_a_panic() {
    use std::process::Stdio;
    let home = hidden_large_store();
    let full = std::fs::OpenOptions::new().write(true).open("/dev/full").unwrap();
    let output = hidden_fleet(&home, &["show", "web1.example.org"])
        .stdout(Stdio::from(full))
        .stderr(Stdio::piped())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!stderr.contains("panicked"), "{stderr}");
    assert!(stderr.contains("fleet: cannot write the output: "), "{stderr}");
    assert_eq!(output.status.code(), Some(1), "{stderr}");
}
