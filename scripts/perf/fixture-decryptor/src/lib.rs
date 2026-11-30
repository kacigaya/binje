#![allow(static_mut_refs)]

const NONCE_BYTES: usize = 12;
const HEAP_BYTES: usize = 64 * 1024;
const PAD_BYTES: usize = 131072;

static mut HEAP: [u8; HEAP_BYTES] = [0; HEAP_BYTES];
static mut HEAP_OFFSET: usize = 0;
static PAD: [u8; PAD_BYTES] = [0x5a; PAD_BYTES];

#[no_mangle]
pub extern "C" fn alloc(len: u32) -> u32 {
    let len = len as usize;
    unsafe {
        let base = HEAP.as_ptr() as usize as u32;
        if len > HEAP_BYTES {
            return u32::MAX;
        }
        if HEAP_OFFSET + len > HEAP_BYTES {
            HEAP_OFFSET = 0;
        }
        let offset = HEAP_OFFSET;
        HEAP_OFFSET += (len + 3) & !3;
        base + offset as u32
    }
}

#[no_mangle]
pub extern "C" fn decrypt(pointer: u32, len: u32) -> u32 {
    if len as usize <= NONCE_BYTES {
        return 0;
    }
    unsafe {
        let base = HEAP.as_ptr() as usize;
        let offset = (pointer as usize).wrapping_sub(base);
        let plain_len = len as usize - NONCE_BYTES;
        if offset + len as usize > HEAP_BYTES {
            return 0;
        }
        let mut seed = u32::from_le_bytes(HEAP[offset..offset + 4].try_into().unwrap());
        seed ^= u32::from_le_bytes(HEAP[offset + 4..offset + 8].try_into().unwrap());
        seed ^= u32::from_le_bytes(HEAP[offset + 8..offset + NONCE_BYTES].try_into().unwrap());
        let mut index = 0;
        while index < plain_len {
            let mut x = (seed ^ (index as u32).wrapping_mul(0x9e37_79b9)) as u64;
            for k in 0..256 {
                x = (x ^ PAD[k] as u64).rotate_left(3);
            }
            let byte = ((x >> 24) as u8) ^ PAD[(index * 61) % PAD_BYTES];
            HEAP[offset + NONCE_BYTES + index] ^= byte;
            index += 1;
        }
    }
    len as u32 - NONCE_BYTES as u32
}
