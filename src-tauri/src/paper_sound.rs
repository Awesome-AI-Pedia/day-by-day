use objc2::{rc::autoreleasepool, rc::Retained, AnyThread};
use objc2_app_kit::NSSound;
use objc2_foundation::NSData;
use serde::Deserialize;
use std::{
    sync::{mpsc, OnceLock},
    thread,
};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PaperStyle {
    Curl,
    Tear,
}

impl PaperStyle {
    fn decode(self) -> Option<Retained<NSSound>> {
        let bytes: &[u8] = match self {
            Self::Curl => include_bytes!("../assets/paper-curl.aiff"),
            Self::Tear => include_bytes!("../assets/paper-tear.aiff"),
        };
        NSSound::initWithData(NSSound::alloc(), &NSData::with_bytes(bytes))
    }
}

fn sound_worker(requests: mpsc::Receiver<PaperStyle>) {
    let (curl, tear) = autoreleasepool(|_| (PaperStyle::Curl.decode(), PaperStyle::Tear.decode()));
    while let Ok(first) = requests.recv() {
        // If the sound device took time to start, play only the most recent turn.
        let latest = requests.try_iter().last().unwrap_or(first);
        autoreleasepool(|_| {
            let sound = match latest {
                PaperStyle::Curl => &curl,
                PaperStyle::Tear => &tear,
            };
            if let Some(sound) = sound {
                for previous in [&curl, &tear].into_iter().flatten() {
                    if previous.isPlaying() {
                        previous.stop();
                    }
                }
                sound.setCurrentTime(0.0);
                sound.play();
            }
        });
    }
}

#[tauri::command]
pub fn play_paper_sound(style: PaperStyle) -> Result<(), String> {
    static SENDER: OnceLock<Result<mpsc::Sender<PaperStyle>, String>> = OnceLock::new();
    let sender = SENDER.get_or_init(|| {
        let (send, receive) = mpsc::channel();
        thread::Builder::new()
            .name("paper-sound".into())
            .spawn(move || sound_worker(receive))
            .map(|_| send)
            .map_err(|error| error.to_string())
    });
    sender
        .as_ref()
        .map_err(Clone::clone)?
        .send(style)
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_paper_sounds_decode_in_appkit() {
        autoreleasepool(|_| {
            let curl = PaperStyle::Curl.decode().expect("卷页音频可解码");
            let tear = PaperStyle::Tear.decode().expect("撕纸音频可解码");
            assert!((curl.duration() - 0.350).abs() < 0.001);
            assert!((tear.duration() - 0.445).abs() < 0.001);
        });
    }
}
