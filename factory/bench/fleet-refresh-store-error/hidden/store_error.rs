
// Hidden check, written from the outcome of the ticket "Keep showing refresh results after one store error": a store
// error for one server is reported on standard error as `<alias>: store error: <error>`, every other server's result is
// printed as before, and the exit code is 1. The save fails for real: a trigger in the store refuses one alias.
#[test]
fn hidden_refresh_goes_on_after_one_store_error() {
    let servers = [Sshd::start().unwrap(), Sshd::start().unwrap(), Sshd::start().unwrap()];
    let known: String = servers.iter().map(|s| format!("{}\n", s.known_hosts_line().unwrap())).collect();
    let home = Home::new(&known);
    let hosts = format!(
        "{}{}{}",
        home.server("web1.example.org", &servers[0], "\"web\""),
        home.server("web2.example.org", &servers[1], "\"web\""),
        home.server("web3.example.org", &servers[2], "\"web\""),
    );
    home.hosts(&hosts);
    let store = home.dir.path().join("fleet.db");
    drop(Writer::open(&store).unwrap());
    rusqlite::Connection::open(&store)
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER refuse_web1 BEFORE INSERT ON host_status
             WHEN NEW.alias = 'web1.example.org'
             BEGIN SELECT RAISE(ABORT, 'refused for web1'); END;",
        )
        .unwrap();
    home.fleet(&["refresh", "tag:web"])
        .assert()
        .code(1)
        .stderr(contains("web1.example.org: store error: "))
        .stderr(contains("refused for web1"))
        .stderr(contains("panicked").not())
        .stdout(contains("web2.example.org: refreshed"))
        .stdout(contains("web3.example.org: refreshed"))
        .stdout(contains("web1").not());
}
