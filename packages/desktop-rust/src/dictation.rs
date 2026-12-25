//! Record only after a user's mic press. Esc discards before upload. Keep
//! samples in RAM, capped at five minutes, and return text to Rune's editor.
use hex_client::{Cmd, Heard, Problem};
use std::sync::{
    Arc, Mutex,
    mpsc::{Receiver, RecvTimeoutError},
};
use std::time::Duration;
#[path = "bc_control.rs"]
mod control;

const RATE: u32 = 16_000;
const MAX: usize = RATE as usize * 300;

fn wave(pcm: &[i16]) -> Vec<u8> {
    let n = (pcm.len() * 2) as u32;
    let mut wav = Vec::with_capacity(44 + n as usize);
    wav.extend(b"RIFF");
    wav.extend((36 + n).to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    wav.extend(RATE.to_le_bytes());
    wav.extend((RATE * 2).to_le_bytes());
    wav.extend(b"\x02\0\x10\0data");
    wav.extend(n.to_le_bytes());
    for sample in pcm {
        wav.extend(sample.to_le_bytes());
    }
    wav
}

pub fn dictate(cmds: &Receiver<Cmd>, heard: &mut dyn FnMut(Heard)) {
    let samples = Arc::new(Mutex::new(Vec::<i16>::with_capacity(MAX)));
    let buffer = samples.clone();
    let config = rune::AudioInputConfig::new(RATE, 1)
        .buffer_capacity_samples(256)
        .on_samples(move |data: &[f32]| {
            let mut out = buffer.lock().unwrap_or_else(|e| e.into_inner());
            let room = MAX - out.len();
            out.extend(
                data.iter()
                    .take(room)
                    .map(|n| (n.clamp(-1.0, 1.0) * 32767.0) as i16),
            );
        });
    let Ok(stream) = rune::AudioInputStream::open(config) else {
        return heard(Heard::Failed(Problem::of(
            "Check your microphone and allow microphone access for BharatCode.",
        )));
    };
    heard(Heard::Ready);
    loop {
        match cmds.recv_timeout(Duration::from_millis(100)) {
            Ok(Cmd::Stop) => break,
            Ok(Cmd::Cancel) | Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
        }
        if !stream.is_running() {
            return heard(Heard::Failed(Problem::of("The microphone stopped.")));
        }
        if samples.lock().unwrap_or_else(|e| e.into_inner()).len() >= MAX {
            return heard(Heard::Failed(Problem::of(
                "Dictation is limited to five minutes. Try a shorter recording.",
            )));
        }
    }
    stream.stop();
    drop(stream);
    if matches!(cmds.try_recv(), Ok(Cmd::Cancel)) {
        return;
    }
    let data = samples.lock().unwrap_or_else(|e| e.into_inner());
    if data.is_empty() {
        return heard(Heard::Failed(Problem::of(
            "No audio captured. Check your microphone.",
        )));
    }
    let wav = wave(&data);
    drop(data);
    let result = match control::post("dictation", "audio/wav", &wav) {
        Some((200, text)) if !text.trim().is_empty() => Heard::Words(text),
        Some((200, _)) => Heard::Failed(Problem::of("No speech detected.")),
        Some((401 | 403, _)) => Heard::Failed(Problem::of(
            "Check your BharatCode sign-in and dictation access.",
        )),
        _ => Heard::Failed(Problem::of(
            "BharatCode dictation is unavailable. Try again.",
        )),
    };
    heard(result);
}
