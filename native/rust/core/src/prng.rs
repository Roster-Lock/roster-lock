//! The seeded RNG selection scripts get (room protocol 8.4): an exact port of
//! the `seedrandom@3` default (ARC4) generator plus plugin-runtime's
//! MultiSeedPRNG on top of it. Every machine must draw the same numbers.

use crate::canonical_json::cmp_utf16;
use crate::Error;

const WIDTH: f64 = 256.0;
const CHUNKS: usize = 6;
const START_DENOM: f64 = 281_474_976_710_656.0; // 256^6
const SIGNIFICANCE: f64 = 4_503_599_627_370_496.0; // 2^52
const OVERFLOW: f64 = 9_007_199_254_740_992.0; // 2^53

/// seedrandom's ARC4: RC4 keyed by the mixed seed, with the first 256 outputs
/// dropped.
struct Arc4 {
    i: u8,
    j: u8,
    s: [u8; 256],
}

impl Arc4 {
    fn new(key: &[u8]) -> Self {
        // The empty key is treated as [0].
        let key: &[u8] = if key.is_empty() { &[0] } else { key };
        let mut s = [0u8; 256];
        for (index, slot) in s.iter_mut().enumerate() {
            *slot = index as u8;
        }
        let mut j: u8 = 0;
        for i in 0..256 {
            let t = s[i];
            j = j.wrapping_add(key[i % key.len()]).wrapping_add(t);
            s[i] = s[j as usize];
            s[j as usize] = t;
        }
        let mut arc4 = Arc4 { i: 0, j: 0, s };
        arc4.g(256);
        arc4
    }

    /// The next `count` outputs concatenated as one number (r * 256 + next),
    /// computed in doubles exactly as the JS does.
    fn g(&mut self, count: usize) -> f64 {
        let mut r = 0.0;
        for _ in 0..count {
            self.i = self.i.wrapping_add(1);
            let t = self.s[self.i as usize];
            self.j = self.j.wrapping_add(t);
            self.s[self.i as usize] = self.s[self.j as usize];
            self.s[self.j as usize] = t;
            let index = self.s[self.i as usize].wrapping_add(t);
            r = r * WIDTH + self.s[index as usize] as f64;
        }
        r
    }
}

/// seedrandom's `mixkey`: folds the seed's UTF-16 code units into a key of
/// at most 256 bytes. A key slot that hasn't been set yet reads as 0 (in JS
/// it's `undefined * 19`, which becomes 0 under `^=`).
fn mix_key(seed: &str) -> Vec<u8> {
    let mut key: Vec<u8> = Vec::new();
    let mut smear: i32 = 0;
    for (j, unit) in seed.encode_utf16().enumerate() {
        let slot = j & 255;
        let existing = key.get(slot).copied().unwrap_or(0) as i32;
        smear ^= existing * 19;
        let mixed = ((smear + unit as i32) & 255) as u8;
        if slot < key.len() {
            key[slot] = mixed;
        } else {
            key.push(mixed);
        }
    }
    key
}

/// `seedrandom(seed)` for a string seed: doubles in [0, 1) with randomness in
/// every mantissa bit.
pub struct SeedRandom {
    arc4: Arc4,
}

impl SeedRandom {
    pub fn new(seed: &str) -> Self {
        SeedRandom {
            arc4: Arc4::new(&mix_key(seed)),
        }
    }

    pub fn next_f64(&mut self) -> f64 {
        let mut n = self.arc4.g(CHUNKS);
        let mut d = START_DENOM;
        let mut x = 0.0;
        while n < SIGNIFICANCE {
            n = (n + x) * WIDTH;
            d *= WIDTH;
            x = self.arc4.g(1);
        }
        while n >= OVERFLOW {
            n /= 2.0;
            d /= 2.0;
            x = ((x as u32) >> 1) as f64;
        }
        (n + x) / d
    }
}

/// What a script is being run for - it decides the RNG's seed prefix, so
/// each purpose (and each user's validation) draws its own stream.
pub enum ScriptPurpose<'a> {
    PieceUserValidation {
        piece_type: &'a str,
        user_id: &'a str,
    },
    PieceMerge {
        piece_type: &'a str,
    },
    GlobalValidation,
}

/// plugin-runtime's MultiSeedPRNG as getScriptGlobals sets it up.
pub struct ScriptRng {
    rng: SeedRandom,
}

impl ScriptRng {
    /// `random_seeds` holds one seed per player (a machine with two players
    /// appears twice), in any order - they're sorted here, by UTF-16 code
    /// units like JS's default sort.
    pub fn new(purpose: &ScriptPurpose, random_seeds: &[String]) -> Self {
        let mut parts: Vec<String> = match purpose {
            ScriptPurpose::PieceUserValidation {
                piece_type,
                user_id,
            } => {
                vec!["validation".into(), (*piece_type).into(), (*user_id).into()]
            }
            ScriptPurpose::PieceMerge { piece_type } => vec!["merge".into(), (*piece_type).into()],
            ScriptPurpose::GlobalValidation => vec!["global-validation".into()],
        };
        let mut seeds = random_seeds.to_vec();
        seeds.sort_by(|a, b| cmp_utf16(a, b));
        parts.extend(seeds);
        ScriptRng {
            rng: SeedRandom::new(&parts.join("|")),
        }
    }

    /// `randomFloat()`: [0, 1).
    pub fn next_float(&mut self) -> f64 {
        self.rng.next_f64()
    }

    /// `randomInt(min, max)`: an integer in [min, max] - max included.
    pub fn next_int(&mut self, min: i64, max: i64) -> Result<i64, Error> {
        if min > max {
            return Err(Error::new(format!(
                "randomInt({min}, {max}): min must not be greater than max"
            )));
        }
        // In f64, like the TS runtime's doubles, so a huge range can't overflow.
        Ok((self.next_float() * (max as f64 - min as f64 + 1.0)).floor() as i64 + min)
    }

    /// `shuffleIndexes(length, offset)`: Fisher-Yates over offset..offset+length.
    pub fn shuffle_indexes(&mut self, length: i64, offset: i64) -> Result<Vec<i64>, Error> {
        if length < 0 {
            return Err(Error::new(format!(
                "shuffleIndexes({length}): length must be non-negative"
            )));
        }
        let mut result: Vec<i64> = (0..length).map(|i| i + offset).collect();
        for i in (1..result.len()).rev() {
            let j = self.next_int(0, i as i64)? as usize;
            result.swap(i, j);
        }
        Ok(result)
    }
}
