//! Shared HTTP clients and endpoint rules for the sanctioned egress seams
//! (providers, reader, search). One pooled client per purpose keeps the TLS
//! handshake off every request, and the reader applies host rules to every
//! redirect hop instead of trusting the final destination.

use std::net::IpAddr;
use std::sync::OnceLock;

static API_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
static READER_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
static SEARCH_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn cached(
    slot: &'static OnceLock<reqwest::Client>,
    build: impl FnOnce() -> Result<reqwest::Client, String>,
) -> Result<reqwest::Client, String> {
    if let Some(client) = slot.get() {
        return Ok(client.clone());
    }
    let client = build()?;
    let _ = slot.set(client.clone());
    Ok(client)
}

/// Provider calls: generous read deadline, no cookie store.
pub fn api_client() -> Result<reqwest::Client, String> {
    cached(&API_CLIENT, || {
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .read_timeout(std::time::Duration::from_secs(60))
            .build()
            .map_err(|err| format!("could not create the HTTP client: {err}"))
    })
}

/// Page fetches: browser user agent, redirects disabled at the client so the
/// reader can validate every hop (loopback and private networks are refused).
pub fn reader_client() -> Result<reqwest::Client, String> {
    cached(&READER_CLIENT, || {
        reqwest::Client::builder()
            .user_agent(crate::reader::USER_AGENT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|err| err.to_string())
    })
}

/// Search backends: browser user agent, a hard 15 s deadline per request.
pub fn search_client() -> Result<reqwest::Client, String> {
    cached(&SEARCH_CLIENT, || {
        reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .user_agent(crate::reader::USER_AGENT)
            .build()
            .map_err(|err| err.to_string())
    })
}

/// Endpoints that receive credentials or user content: https anywhere, plain
/// http only for this machine. Rejects whitespace and control characters so a
/// pasted URL cannot smuggle a second value.
pub fn validate_endpoint(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("enter a URL".into());
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err("the URL must not contain spaces or control characters".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "enter a valid URL".to_string())?;
    match parsed.scheme() {
        "https" => Ok(()),
        "http" => {
            let host = parsed.host_str().unwrap_or("");
            if host.eq_ignore_ascii_case("localhost")
                || host
                    .parse::<IpAddr>()
                    .map(|ip| ip.is_loopback())
                    .unwrap_or(false)
            {
                Ok(())
            } else {
                Err(
                    "use https for remote endpoints; plain http is only allowed for this machine"
                        .into(),
                )
            }
        }
        _ => Err("use an http(s) URL".into()),
    }
}

// Test-only switch: wiremock servers listen on loopback. Production builds
// never compile this, and the IP rules themselves stay unit-tested.
#[cfg(test)]
thread_local! {
    static ALLOW_LOCAL_FETCH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub(crate) fn set_allow_local_fetch(allow: bool) {
    ALLOW_LOCAL_FETCH.with(|flag| flag.set(allow));
}

/// Refuses loopback, private, link-local, carrier-grade NAT, benchmark and
/// documentation ranges: a shared link must not become a local port scanner.
pub async fn ensure_public_url(url: &reqwest::Url) -> Result<(), String> {
    #[cfg(test)]
    if ALLOW_LOCAL_FETCH.with(|flag| flag.get()) {
        return Ok(());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "the URL has no host".to_string())?;
    let port = url.port_or_known_default().unwrap_or(443);
    if let Ok(ip) = host.parse::<IpAddr>() {
        return public_ip(ip);
    }
    let resolved = tokio::net::lookup_host((host, port))
        .await
        .map_err(|err| format!("could not resolve the host: {err}"))?
        .map(|address| address.ip())
        .collect::<Vec<_>>();
    if resolved.is_empty() {
        return Err("the host did not resolve".into());
    }
    for ip in resolved {
        public_ip(ip)?;
    }
    Ok(())
}

fn public_ip(ip: IpAddr) -> Result<(), String> {
    let blocked = match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
                || octets[0] == 0
                // Carrier-grade NAT 100.64.0.0/10
                || (octets[0] == 100 && (64..=127).contains(&octets[1]))
                // Benchmarking 198.18.0.0/15
                || (octets[0] == 198 && (18..=19).contains(&octets[1]))
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return public_ip(IpAddr::V4(v4));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                // Unique local fc00::/7 and link-local fe80::/10
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
                // Documentation 2001:db8::/32
                || (v6.segments()[0] == 0x2001 && v6.segments()[1] == 0x0db8)
        }
    };
    if blocked {
        Err("refusing to fetch a private or local address".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_rules_allow_https_and_loopback_http() {
        assert!(validate_endpoint("https://api.example.com/v1").is_ok());
        assert!(validate_endpoint("http://127.0.0.1:11434/v1").is_ok());
        assert!(validate_endpoint("http://localhost:8765/v1").is_ok());
    }

    #[test]
    fn endpoint_rules_refuse_remote_plain_http_and_other_schemes() {
        assert!(validate_endpoint("http://api.example.com/v1").is_err());
        assert!(validate_endpoint("file:///C:/secret").is_err());
        assert!(validate_endpoint("javascript:alert(1)").is_err());
        assert!(validate_endpoint("https://api.example.com /v1").is_err());
        assert!(validate_endpoint("").is_err());
    }

    #[tokio::test]
    async fn the_guard_refuses_local_addresses_without_network_access() {
        let blocked = reqwest::Url::parse("http://127.0.0.1:9/x").unwrap();
        assert!(ensure_public_url(&blocked).await.is_err());
        let allowed = reqwest::Url::parse("https://93.184.216.34/").unwrap();
        assert!(ensure_public_url(&allowed).await.is_ok());
    }

    #[test]
    fn private_addresses_are_identified() {
        for blocked in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "198.18.0.1",
            "224.0.0.1",
            "::1",
            "fc00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            let ip: IpAddr = blocked.parse().unwrap();
            assert!(public_ip(ip).is_err(), "{blocked} should be refused");
        }
        for allowed in ["93.184.216.34", "2606:4700:4700::1111"] {
            let ip: IpAddr = allowed.parse().unwrap();
            assert!(public_ip(ip).is_ok(), "{allowed} should be allowed");
        }
    }
}
