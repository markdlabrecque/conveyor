//! Asks the address whether Conveyor is there, and sorts what comes back into
//! the answers the status screen can say something useful about.

use serde::Serialize;
use std::time::Duration;
use tauri::Url;

pub const DEFAULT_ADDRESS: &str = "https://omarchy.tailc0e3c3.ts.net:4680";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", content = "detail", rename_all = "kebab-case")]
pub enum Outcome {
    Ok,
    NameNotFound,
    NoAnswer,
    ServiceDown,
    WrongAddress,
    Other(String),
}

/// An address as the app keeps it: the origin of an http or https URL. A bare
/// name is taken as https.
pub fn parse_address(given: &str) -> Result<Url, String> {
    let given = given.trim();
    let full = if given.contains("://") { given.to_string() } else { format!("https://{given}") };
    let mut url = Url::parse(&full).map_err(|e| format!("That is not an address: {e}."))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("The address must start with https:// or http://.".into());
    }
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    let _ = url.set_username("");
    let _ = url.set_password(None);
    Ok(url)
}

pub fn check(address: &Url, timeout: Duration) -> Outcome {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .http_status_as_error(false)
        .max_redirects(0)
        .proxy(None)
        .build()
        .into();
    let url = format!("{}api/now", address.as_str());
    let mut response = match agent.get(&url).call() {
        Ok(response) => response,
        Err(error) => return failure(error),
    };
    match response.status().as_u16() {
        200 => Outcome::Ok,
        502 => Outcome::ServiceDown,
        403 if response.body_mut().read_to_string().is_ok_and(|body| body.contains("unknown host")) => {
            Outcome::WrongAddress
        }
        status => Outcome::Other(format!("It answered with status {status}.")),
    }
}

fn failure(error: ureq::Error) -> Outcome {
    match error {
        ureq::Error::Timeout(_) => Outcome::NoAnswer,
        ureq::Error::HostNotFound => Outcome::NameNotFound,
        // The system's resolver reports an unknown name as an I/O error.
        ureq::Error::Io(e) if e.to_string().contains("failed to lookup address") => Outcome::NameNotFound,
        other => Outcome::Other(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    //! Intent: the approved plan (FOUN-137): the status screen says which of
    //! name not found, no answer, 502, 403 unknown host or 200 it met.
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    const WAIT: Duration = Duration::from_secs(5);

    /// A local server that answers one request with `status` and `body`, as
    /// packages/web/src/server.ts words them.
    fn server(status: &'static str, body: &'static str) -> Url {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = parse_address(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 2048];
            let read = stream.read(&mut request).unwrap();
            let asked = String::from_utf8_lossy(&request[..read]).starts_with("GET /api/now ");
            let (status, body) = if asked { (status, body) } else { ("404 Not Found", "") };
            write!(stream, "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        address
    }

    #[test]
    fn an_answer_of_200_is_ok() {
        let address = server("200 OK", r#"{"tickets":[],"usual":[],"lastMerged":null}"#);
        assert_eq!(check(&address, WAIT), Outcome::Ok);
    }

    #[test]
    fn a_502_means_the_service_is_not_running() {
        assert_eq!(check(&server("502 Bad Gateway", ""), WAIT), Outcome::ServiceDown);
    }

    #[test]
    fn a_403_unknown_host_means_the_wrong_address() {
        let address = server("403 Forbidden", r#"{"error":"unknown host"}"#);
        assert_eq!(check(&address, WAIT), Outcome::WrongAddress);
    }

    #[test]
    fn another_403_is_not_called_a_wrong_address() {
        let address = server("403 Forbidden", "");
        assert_eq!(check(&address, WAIT), Outcome::Other("It answered with status 403.".into()));
    }

    #[test]
    fn silence_is_no_answer() {
        // Accepted by the system, never read or answered.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = parse_address(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        assert_eq!(check(&address, Duration::from_millis(300)), Outcome::NoAnswer);
    }

    #[test]
    fn a_name_that_does_not_resolve_is_not_found() {
        // RFC 2606 reserves .invalid: no resolver knows it.
        let address = parse_address("https://conveyor.invalid:4680").unwrap();
        assert_eq!(check(&address, WAIT), Outcome::NameNotFound);
    }
}
