//! Custom `getrandom` backend: Web Crypto `crypto.getRandomValues` on `wasm32`,
//! and `/dev/urandom` on native targets (for `cargo test`).

use getrandom::{register_custom_getrandom, Error};

#[cfg(target_arch = "wasm32")]
fn custom_getrandom(dest: &mut [u8]) -> Result<(), Error> {
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_namespace = crypto, js_name = getRandomValues)]
        fn crypto_get_random_values(buf: &mut [u8]);
    }

    // Web Crypto caps getRandomValues at 65536 bytes per call.
    for chunk in dest.chunks_mut(65536) {
        crypto_get_random_values(chunk);
    }
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
fn custom_getrandom(dest: &mut [u8]) -> Result<(), Error> {
    use core::num::NonZeroU32;
    use std::fs::File;
    use std::io::Read;

    let err = || Error::from(NonZeroU32::new(Error::CUSTOM_START).unwrap());
    let mut f = File::open("/dev/urandom").map_err(|_| err())?;
    f.read_exact(dest).map_err(|_| err())?;
    Ok(())
}

register_custom_getrandom!(custom_getrandom);
