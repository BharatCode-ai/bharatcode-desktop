//! Loopback RPC for the private launcher. No account token crosses this boundary.
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

pub fn post(route: &str, mime: &str, body: &[u8]) -> Option<(u16, String)> {
    let port: u16 = std::env::var("BC_PREFERENCES_PORT").ok()?.parse().ok()?;
    let key = std::env::var("BC_PREFERENCES_KEY").ok()?;
    if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut socket = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).ok()?;
    socket
        .set_read_timeout(Some(Duration::from_secs(210)))
        .ok()?;
    socket
        .set_write_timeout(Some(Duration::from_secs(5)))
        .ok()?;
    write!(socket,"POST /{route} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {key}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).ok()?;
    socket.write_all(body).ok()?;
    let mut reply = String::new();
    socket.take(512 * 1024).read_to_string(&mut reply).ok()?;
    let (headers, text) = reply.split_once("\r\n\r\n")?;
    let status = headers.split_whitespace().nth(1)?.parse::<u16>().ok()?;
    Some((status, text.to_owned()))
}
